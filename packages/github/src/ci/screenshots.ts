import { execFile } from "node:child_process";
import { copyFile, mkdir, readdir, readFile, stat } from "node:fs/promises";
import { basename, join, resolve, sep } from "node:path";

/**
 * PR screenshots without touching the PR head.
 *
 * The capture command a repository declares (`type: "screenshots"` in
 * `repo.environment.checks`) writes one `<surface>.png` per surface at the
 * default viewport and one `<surface>@<viewport>.png` per additional
 * viewport (mobile by default) into `$DF_SCREENSHOTS_DIR`, plus an optional
 * `manifest.json`. DarkFactory owns
 * everything after capture: the bridge uploads the PNGs as a workflow
 * artifact, this module upserts one marker comment on the PR linking that
 * artifact, and the canonical one-per-surface files in the repository are
 * replaced only from a default-branch landing push or an explicit dispatch,
 * through a dedicated branch and pull request. Nothing here ever commits to
 * a pull request head, so exact-head checks are never reset by screenshots.
 */

/** Hidden marker identifying the one screenshots comment DarkFactory owns per PR. */
export const SCREENSHOT_COMMENT_MARKER = "<!-- darkfactory-screenshots -->";

/** One screenshot viewport: the exact PNG pixel dimensions a capture must have. */
export interface ScreenshotViewport {
	width: number;
	height: number;
}

/**
 * Resolved screenshot viewports for one check.
 *
 * `default` is the plain `<surface>.png`; every other named viewport is
 * `<surface>@<name>.png`. `surfaces` overrides a viewport per surface, or
 * disables it for that surface with `false`. A named viewport set to `false`
 * at the top level is disabled for every surface.
 */
export interface ScreenshotViewports {
	default: ScreenshotViewport;
	[name: string]: ScreenshotViewport | false | Record<string, Record<string, ScreenshotViewport | false>> | undefined;
	surfaces?: Record<string, Record<string, ScreenshotViewport | false>>;
}

/**
 * DarkFactory-default screenshot viewports: desktop plus mobile.
 *
 * A screenshots declaration that names no `viewports` captures both. The
 * declaration overrides either dimension set, adds named viewports, disables
 * mobile (`"mobile": false`), or overrides/disables a viewport per surface
 * under `viewports.surfaces`.
 */
export const DEFAULT_SCREENSHOT_VIEWPORTS: ScreenshotViewports = {
	default: { width: 1600, height: 1000 },
	mobile: { width: 390, height: 844 },
};

const VIEWPORT_NAME = /^[a-z][a-z0-9-]*$/u;
const SURFACE_NAME = /^[a-z0-9][a-z0-9-]*$/u;

function parseViewport(value: unknown, label: string): ScreenshotViewport {
	if (!value || typeof value !== "object" || Array.isArray(value))
		throw new Error(`${label} must be an object with width and height`);
	const { width, height, ...rest } = value as Record<string, unknown>;
	if (Object.keys(rest).length > 0) throw new Error(`${label} has unknown fields: ${Object.keys(rest).join(", ")}`);
	for (const [field, dimension] of [
		["width", width],
		["height", height],
	] as const) {
		if (!Number.isSafeInteger(dimension) || (dimension as number) < 1 || (dimension as number) > 10000)
			throw new Error(`${label}.${field} must be an integer between 1 and 10000`);
	}
	return { width: width as number, height: height as number };
}

/**
 * Parse a screenshots check's `viewports` declaration over the DarkFactory
 * defaults (desktop 1600x1000 plus mobile 390x844).
 *
 * @param raw The declared `viewports` value, or undefined for the defaults.
 * @returns The resolved viewports, safe to hand to a capture command as JSON.
 */
export function parseScreenshotViewports(raw: unknown): ScreenshotViewports {
	if (raw === undefined || raw === null)
		return { default: { ...DEFAULT_SCREENSHOT_VIEWPORTS.default }, mobile: { width: 390, height: 844 } };
	if (typeof raw !== "object" || Array.isArray(raw)) throw new Error("viewports must be an object");
	const resolved: ScreenshotViewports = {
		default: { ...DEFAULT_SCREENSHOT_VIEWPORTS.default },
		mobile: { width: 390, height: 844 },
	};
	for (const [name, value] of Object.entries(raw as Record<string, unknown>)) {
		if (name === "surfaces") continue;
		if (!VIEWPORT_NAME.test(name)) throw new Error(`viewports.${name} is not a valid viewport name`);
		if (value === false) {
			if (name === "default") throw new Error("viewports.default cannot be disabled");
			resolved[name] = false;
		} else resolved[name] = parseViewport(value, `viewports.${name}`);
	}
	const surfaces = (raw as Record<string, unknown>).surfaces;
	if (surfaces !== undefined) {
		if (!surfaces || typeof surfaces !== "object" || Array.isArray(surfaces))
			throw new Error("viewports.surfaces must be an object keyed by surface id");
		const parsed: Record<string, Record<string, ScreenshotViewport | false>> = {};
		for (const [surface, overrides] of Object.entries(surfaces as Record<string, unknown>)) {
			if (!SURFACE_NAME.test(surface)) throw new Error(`viewports.surfaces.${surface} is not a valid surface id`);
			if (!overrides || typeof overrides !== "object" || Array.isArray(overrides))
				throw new Error(`viewports.surfaces.${surface} must be an object keyed by viewport name`);
			parsed[surface] = {};
			for (const [name, value] of Object.entries(overrides as Record<string, unknown>)) {
				if (!VIEWPORT_NAME.test(name))
					throw new Error(`viewports.surfaces.${surface}.${name} is not a valid viewport name`);
				if (value === false) {
					if (name === "default") throw new Error(`viewports.surfaces.${surface}.default cannot be disabled`);
					parsed[surface][name] = false;
				} else parsed[surface][name] = parseViewport(value, `viewports.surfaces.${surface}.${name}`);
			}
		}
		resolved.surfaces = parsed;
	}
	return resolved;
}

/**
 * The viewport one surface must be captured at, after per-surface overrides.
 *
 * @param viewports Resolved viewports.
 * @param surface Surface id.
 * @param name Viewport name (`default`, `mobile`, ...).
 * @returns The dimensions, or null when that viewport is disabled for the surface.
 */
export function resolveScreenshotViewport(
	viewports: ScreenshotViewports,
	surface: string,
	name: string,
): ScreenshotViewport | null {
	const override = viewports.surfaces?.[surface]?.[name];
	if (override !== undefined) return override === false ? null : override;
	const base = viewports[name];
	if (base === undefined || base === false) return null;
	return base as ScreenshotViewport;
}

/**
 * Apply per-pull-request viewport overrides from PR labels.
 *
 * `screenshots:mobile=430x932` and `screenshots:default=1440x900` override a
 * viewport for this PR only, `screenshots:shell@mobile=430x932` overrides one
 * surface, and `=off` disables a non-default viewport. A label carrying the
 * `screenshots:` prefix that does not parse is a configuration error, never
 * silently ignored, so a typo cannot quietly capture the wrong dimensions.
 *
 * @param viewports Resolved declared viewports.
 * @param labels Pull request label names.
 * @returns A new resolved config with the label overrides applied.
 */
export function applyScreenshotLabelOverrides(
	viewports: ScreenshotViewports,
	labels: readonly string[],
): ScreenshotViewports {
	const next: ScreenshotViewports = JSON.parse(JSON.stringify(viewports)) as ScreenshotViewports;
	for (const label of labels) {
		if (!label.startsWith("screenshots:")) continue;
		const match = /^screenshots:(?:([a-z0-9][a-z0-9-]*)@)?([a-z][a-z0-9-]*)=(off|[0-9]+x[0-9]+)$/u.exec(label);
		if (!match)
			throw new Error(
				`label ${JSON.stringify(label)} is not a screenshot viewport override; expected screenshots:[<surface>@]<viewport>=<width>x<height> or =off`,
			);
		const [, surface, name, value] = match as unknown as [string, string | undefined, string, string];
		const parsed: ScreenshotViewport | false =
			value === "off"
				? false
				: parseViewport(
						{ width: Number(value.split("x")[0]), height: Number(value.split("x")[1]) },
						`label ${JSON.stringify(label)}`,
					);
		if (parsed === false && name === "default")
			throw new Error(`label ${JSON.stringify(label)} cannot disable the default viewport`);
		if (surface) {
			next.surfaces ??= {};
			next.surfaces[surface] ??= {};
			next.surfaces[surface][name] = parsed;
		} else next[name] = parsed;
	}
	return next;
}

/** One captured surface: a PNG file plus any errors the capture recorded for it. */
export interface ScreenshotCapture {
	/** Surface id, derived from the PNG file name (`shell@mobile.png` -> `shell`). */
	surface: string;
	/** Viewport name from the file name; `default` for a plain `<surface>.png`. */
	viewport: string;
	/** File name inside the screenshots directory. */
	file: string;
	/** PNG pixel dimensions read from the IHDR chunk. */
	width: number;
	height: number;
	/** PNG size in bytes. */
	bytes: number;
	/** Capture errors recorded in `manifest.json` for this surface, if any. */
	errors: readonly string[];
}

const SURFACE_FILE = /^([a-z0-9][a-z0-9-]*)(?:@([a-z][a-z0-9-]*))?\.png$/u;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

async function manifestErrors(dir: string): Promise<Map<string, string[]>> {
	const errors = new Map<string, string[]>();
	let raw: string;
	try {
		raw = await readFile(join(dir, "manifest.json"), "utf8");
	} catch {
		return errors;
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw) as unknown;
	} catch {
		throw new Error("screenshots manifest.json is not valid JSON");
	}
	const surfaces =
		parsed && typeof parsed === "object" && Array.isArray((parsed as { surfaces?: unknown }).surfaces)
			? ((parsed as { surfaces: unknown[] }).surfaces as unknown[])
			: [];
	for (const entry of surfaces) {
		if (!entry || typeof entry !== "object") continue;
		const { id, errors: entryErrors } = entry as { id?: unknown; errors?: unknown };
		if (typeof id !== "string" || !Array.isArray(entryErrors)) continue;
		errors.set(
			id,
			entryErrors.filter((error): error is string => typeof error === "string" && error.trim() !== ""),
		);
	}
	return errors;
}

/**
 * List the captures in a screenshots directory, sorted by surface and viewport.
 *
 * A missing directory is an empty capture set (the change touched no UI
 * surface). Anything that is not `<surface>.png`, `<surface>@<viewport>.png`
 * or `manifest.json`, and any `.png` that is not actually PNG bytes with an
 * IHDR chunk, is a configuration error: silently publishing or canonizing
 * junk would be worse than failing the job. When resolved `viewports` are
 * given, every capture must be a configured viewport for its surface at
 * exactly the configured pixel dimensions (per-surface overrides included),
 * so a capture command that ignores the mobile viewport fails closed
 * instead of publishing desktop-sized evidence under a mobile name.
 *
 * @param dir Directory the capture command wrote into.
 * @param viewports Resolved viewports to validate dimensions against, if any.
 * @returns Captures sorted by surface id, then viewport name.
 */
export async function listScreenshotCaptures(
	dir: string,
	viewports?: ScreenshotViewports,
): Promise<ScreenshotCapture[]> {
	let names: string[];
	try {
		names = await readdir(dir);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
	const errors = await manifestErrors(dir);
	const captures: ScreenshotCapture[] = [];
	for (const name of names.sort()) {
		if (name === "manifest.json") continue;
		const match = SURFACE_FILE.exec(name);
		if (!match)
			throw new Error(
				`screenshots directory contains ${JSON.stringify(name)}; expected one <surface>.png per surface plus optional <surface>@<viewport>.png captures and manifest.json`,
			);
		const surface = match[1] as string;
		const viewport = match[2] ?? "default";
		const path = join(dir, name);
		const meta = await stat(path);
		if (!meta.isFile()) throw new Error(`screenshot ${name} is not a regular file`);
		const bytes = await readFile(path);
		if (!bytes.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE))
			throw new Error(`screenshot ${name} is not PNG bytes`);
		// IHDR is the mandatory first chunk: length(4) type(4) width(4) height(4).
		if (bytes.length < 24 || bytes.subarray(12, 16).toString("ascii") !== "IHDR")
			throw new Error(`screenshot ${name} has no PNG IHDR chunk`);
		const width = bytes.readUInt32BE(16);
		const height = bytes.readUInt32BE(20);
		if (width === 0 || height === 0) throw new Error(`screenshot ${name} has zero PNG dimensions`);
		if (viewports) {
			const expected = resolveScreenshotViewport(viewports, surface, viewport);
			if (!expected)
				throw new Error(
					`screenshot ${name} is viewport ${JSON.stringify(viewport)}, which is not configured for surface ${JSON.stringify(surface)}`,
				);
			if (width !== expected.width || height !== expected.height)
				throw new Error(
					`screenshot ${name} is ${width}x${height}; viewport ${JSON.stringify(viewport)} for surface ${JSON.stringify(surface)} is configured ${expected.width}x${expected.height}`,
				);
		}
		captures.push({
			surface,
			viewport,
			file: name,
			width,
			height,
			bytes: meta.size,
			errors: errors.get(viewport === "default" ? surface : `${surface}@${viewport}`) ?? errors.get(surface) ?? [],
		});
	}
	return captures.sort((a, b) => a.surface.localeCompare(b.surface) || a.viewport.localeCompare(b.viewport));
}

/** Inputs for the one screenshots comment on a pull request. */
export interface ScreenshotCommentInput {
	/** Exact PR head SHA the captures were taken at. */
	headSha: string;
	/** Captures for that head; empty means the change touched no UI surface. */
	captures: readonly ScreenshotCapture[];
	/** Workflow artifact URL holding the PNGs, when an artifact was uploaded. */
	artifactUrl?: string;
	/** Workflow run URL, the check-run evidence for this head. */
	runUrl?: string;
	/** Canonical directory the landing job replaces, named for the reviewer. */
	canonicalDir?: string;
}

/**
 * Render the screenshots comment body for one exact head.
 *
 * @param input Head, captures and evidence links.
 * @returns Markdown body carrying {@link SCREENSHOT_COMMENT_MARKER}.
 */
export function renderScreenshotComment(input: ScreenshotCommentInput): string {
	const lines = [SCREENSHOT_COMMENT_MARKER, `## UI screenshots — \`${input.headSha.slice(0, 9)}\``, ""];
	if (input.captures.length === 0) {
		lines.push("No UI surface was captured for this head.");
	} else {
		lines.push(
			"| Surface | Viewport | Dimensions | File | Size | Capture errors |",
			"| --- | --- | --- | --- | ---: | --- |",
		);
		for (const capture of input.captures) {
			const errors = capture.errors.length > 0 ? capture.errors.join("; ") : "—";
			lines.push(
				`| ${capture.surface} | ${capture.viewport} | ${capture.width}x${capture.height} | \`${capture.file}\` | ${capture.bytes} B | ${errors} |`,
			);
		}
		lines.push("");
		if (input.artifactUrl) lines.push(`[Download the screenshot artifact](${input.artifactUrl})`);
	}
	if (input.runUrl) lines.push(`[Screenshot check run](${input.runUrl})`);
	lines.push(
		"",
		"Published as an artifact and this comment only: DarkFactory never commits screenshots to the PR head, so exact-head checks are not reset." +
			(input.canonicalDir
				? ` Canonical files in \`${input.canonicalDir}/\` are replaced only on default-branch landing or explicit dispatch, through their own pull request.`
				: ""),
	);
	return lines.join("\n") + "\n";
}

/** Comment operations the publisher needs; `GitHubRepository` satisfies this. */
export interface ScreenshotCommentStore {
	/** List comments on an issue or pull request. */
	listComments(number: number): Promise<readonly { id: number; body?: string | null }[]>;
	/** Create a comment on an issue or pull request. */
	createComment(number: number, body: string): Promise<{ id: number }>;
	/** Replace a comment body. */
	editComment(commentId: number, body: string): Promise<{ id: number }>;
}

/**
 * Upsert the one screenshots comment on a pull request.
 *
 * An empty capture set posts nothing new; it only updates a marker comment
 * that already exists, so a head that stopped touching UI never keeps stale
 * evidence from an earlier head and non-UI PRs stay comment-free.
 *
 * @param store Comment operations for the repository.
 * @param pr Pull request number.
 * @param input Head, captures and evidence links.
 * @returns What happened, and the comment id when one was written.
 */
export async function publishScreenshotComment(
	store: ScreenshotCommentStore,
	pr: number,
	input: ScreenshotCommentInput,
): Promise<{ action: "created" | "updated" | "skipped"; commentId?: number }> {
	const existing = (await store.listComments(pr)).find((comment) =>
		(comment.body ?? "").includes(SCREENSHOT_COMMENT_MARKER),
	);
	if (input.captures.length === 0 && !existing) return { action: "skipped" };
	const body = renderScreenshotComment(input);
	if (existing) {
		await store.editComment(existing.id, body);
		return { action: "updated", commentId: existing.id };
	}
	const created = await store.createComment(pr, body);
	return { action: "created", commentId: created.id };
}

/**
 * Validate a canonical screenshots directory declaration.
 *
 * @param canonicalDir Repository-relative directory, e.g. `.dev/screenshots`.
 * @returns The directory unchanged.
 */
export function validateCanonicalDir(canonicalDir: string): string {
	if (
		typeof canonicalDir !== "string" ||
		!canonicalDir ||
		canonicalDir.startsWith("/") ||
		canonicalDir.includes("\\") ||
		canonicalDir.split("/").some((segment) => segment === "" || segment === "." || segment === "..")
	)
		throw new Error("canonical screenshots directory must be a relative repository path");
	if (canonicalDir.split("/")[0] === ".git") throw new Error("canonical screenshots directory must not target .git");
	return canonicalDir;
}

/**
 * Replace canonical one-per-surface screenshots with fresh captures.
 *
 * Only surfaces captured this run are replaced, in place, under their surface
 * file name; surfaces not captured keep their existing canonical file, and
 * nothing accumulates. Byte-identical captures change nothing.
 *
 * @param options Repository root, capture directory and canonical directory.
 * @returns Repository-relative paths whose bytes changed, sorted.
 */
export async function replaceCanonicalScreenshots(options: {
	repoRoot: string;
	dir: string;
	canonicalDir: string;
	viewports?: ScreenshotViewports;
}): Promise<string[]> {
	const canonicalDir = validateCanonicalDir(options.canonicalDir);
	const captures = await listScreenshotCaptures(options.dir, options.viewports);
	if (captures.length === 0) return [];
	const root = resolve(options.repoRoot);
	const targetDir = resolve(root, canonicalDir);
	if (!targetDir.startsWith(root + sep)) throw new Error("canonical screenshots directory escapes the repository");
	await mkdir(targetDir, { recursive: true });
	const changed: string[] = [];
	for (const capture of captures) {
		const source = join(options.dir, capture.file);
		const target = join(targetDir, basename(capture.file));
		const next = await readFile(source);
		let current: Buffer | null = null;
		try {
			current = await readFile(target);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
		if (current?.equals(next)) continue;
		await copyFile(source, target);
		changed.push(`${canonicalDir}/${capture.file}`);
	}
	return changed.sort();
}

/** Runs one command in a directory; injectable so canonical publishing is testable. */
export type ScreenshotCommandRunner = (
	command: readonly string[],
	cwd: string,
) => Promise<{ code: number; stdout: string; stderr: string }>;

const defaultRunner: ScreenshotCommandRunner = (command, cwd) =>
	new Promise((resolvePromise) => {
		const [program, ...args] = command;
		if (!program) {
			resolvePromise({ code: 1, stdout: "", stderr: "empty command" });
			return;
		}
		execFile(program, args, { cwd, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
			resolvePromise({
				code: error ? ((error as { code?: number }).code ?? 1) : 0,
				stdout: String(stdout),
				stderr: String(stderr),
			});
		});
	});

/** Pull-request operations canonical publishing needs; `GitHubRepository` satisfies this. */
export interface ScreenshotPullRequestStore {
	/** List pull requests, optionally by head branch and state. */
	listPullRequests(options: {
		head?: string;
		state?: "open" | "closed" | "all";
	}): Promise<readonly { number: number }[]>;
	/** Create a pull request. */
	createPullRequest(input: { title: string; head: string; base: string; body?: string }): Promise<{ number: number }>;
	/** Update a pull request. */
	updatePullRequest(number: number, input: { title?: string; body?: string }): Promise<{ number: number }>;
}

/**
 * Publish canonical screenshot replacement as its own pull request.
 *
 * This is the only path that commits screenshots, and it refuses pull-request
 * events outright: replacement happens on a default-branch landing push or an
 * explicit dispatch, on a dedicated `darkfactory/screenshots-<sha>` branch,
 * never on a PR head and never directly on the protected default branch.
 * Re-running for the same landing is idempotent: the dedicated branch is
 * force-pushed and its open pull request updated in place.
 *
 * @param options Repository, capture/canonical directories, base branch, bound issue, landing SHA and event.
 * @returns Changed canonical paths and the pull request number, when one was opened or updated.
 */
export async function openCanonicalScreenshotPullRequest(options: {
	repoRoot: string;
	dir: string;
	canonicalDir: string;
	base: string;
	issue: number;
	headSha: string;
	eventName: string;
	viewports?: ScreenshotViewports;
	store: ScreenshotPullRequestStore;
	run?: ScreenshotCommandRunner;
}): Promise<{ changed: string[]; branch?: string; pullRequest?: number }> {
	if (options.eventName !== "push" && options.eventName !== "workflow_dispatch")
		throw new Error(
			`canonical screenshots are replaced only on default-branch landing or explicit dispatch, never on ${JSON.stringify(options.eventName)}`,
		);
	if (!Number.isSafeInteger(options.issue) || options.issue <= 0)
		throw new Error("canonical screenshots need a positive bound issue number");
	if (!/^[a-zA-Z0-9._/-]+$/u.test(options.base) || options.base.startsWith("darkfactory/screenshots-"))
		throw new Error("canonical screenshots base must be the default branch, not a screenshots branch");
	const changed = await replaceCanonicalScreenshots(options);
	if (changed.length === 0) return { changed };
	const run = options.run ?? defaultRunner;
	const branch = `darkfactory/screenshots-${options.headSha.slice(0, 9)}`;
	const git = async (...args: string[]) => {
		const result = await run(["git", ...args], options.repoRoot);
		if (result.code !== 0)
			throw new Error(
				`git ${args[0]} failed for canonical screenshots: ${result.stderr.trim() || result.stdout.trim()}`,
			);
		return result;
	};
	await git("config", "user.name", "darkfactory[bot]");
	await git("config", "user.email", "darkfactory[bot]@users.noreply.github.com");
	await git("checkout", "-B", branch);
	await git("add", "--", options.canonicalDir);
	await git("commit", "-m", "screenshots: replace canonical UI screenshots");
	await git("push", "--force", "origin", `HEAD:${branch}`);
	const title = "screenshots: replace canonical UI screenshots";
	const body = [
		`Advances #${options.issue}`,
		"",
		`- [x] Canonical screenshots replaced in place, one file per captured surface (${changed.length} changed)`,
		"- [ ] Exact-head CI green before merge",
		"",
		...changed.map((path) => `- \`${path}\``),
		"",
		`Captured at \`${options.headSha.slice(0, 9)}\` on ${options.eventName === "push" ? "default-branch landing" : "explicit dispatch"}. ` +
			"DarkFactory never commits screenshots to a pull request head; this dedicated branch is the only canonical replacement path.",
		"",
	].join("\n");
	const existing = await options.store.listPullRequests({ head: branch, state: "open" });
	if (existing[0]) {
		await options.store.updatePullRequest(existing[0].number, { title, body });
		return { changed, branch, pullRequest: existing[0].number };
	}
	const created = await options.store.createPullRequest({ title, head: branch, base: options.base, body });
	return { changed, branch, pullRequest: created.number };
}

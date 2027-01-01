import { execFile } from "node:child_process";
import { copyFile, mkdir, readdir, readFile, stat } from "node:fs/promises";
import { basename, join, resolve, sep } from "node:path";
import { mobileViewportForSurface, type ResolvedScreenshotViewports } from "./screenshot-viewports.mjs";

export {
	DEFAULT_MOBILE_SCREENSHOT_VIEWPORT,
	mobileViewportForSurface,
	parseScreenshotViewportsEnv,
	resolveScreenshotViewports,
	type ResolvedScreenshotViewports,
	type ScreenshotViewport,
	screenshotViewportsEnv,
} from "./screenshot-viewports.mjs";

/**
 * PR screenshots without touching the PR head.
 *
 * The capture command a repository declares (`type: "screenshots"` in
 * `repo.environment.checks`) writes one `<surface>.png` per surface into
 * `$DF_SCREENSHOTS_DIR`, plus one `<surface>-mobile.png` per surface at the
 * resolved mobile viewport (`$DF_SCREENSHOT_VIEWPORTS`, canonical definition
 * in `screenshot-viewports.mjs`: a named default dimension with per-repo and
 * per-surface overrides), plus an optional `manifest.json`. DarkFactory owns
 * everything after capture: the bridge uploads the PNGs as a workflow
 * artifact, this module upserts one marker comment on the PR linking that
 * artifact, and the canonical one-per-surface files in the repository are
 * replaced only from a default-branch landing push or an explicit dispatch,
 * through a dedicated branch and pull request. Nothing here ever commits to
 * a pull request head, so exact-head checks are never reset by screenshots.
 */

/** Hidden marker identifying the one screenshots comment DarkFactory owns per PR. */
export const SCREENSHOT_COMMENT_MARKER = "<!-- darkfactory-screenshots -->";

/** One captured surface: a PNG file plus any errors the capture recorded for it. */
export interface ScreenshotCapture {
	/** Surface id (`shell.png` and `shell-mobile.png` are both surface `shell`). */
	surface: string;
	/** Which viewport this capture is: the surface's own, or the resolved mobile dimension. */
	viewport: "desktop" | "mobile";
	/** File name inside the screenshots directory. */
	file: string;
	/** Actual PNG width in pixels, read from the IHDR chunk. */
	width: number;
	/** Actual PNG height in pixels, read from the IHDR chunk. */
	height: number;
	/** PNG size in bytes. */
	bytes: number;
	/** Capture errors recorded in `manifest.json` for this surface, if any. */
	errors: readonly string[];
}

const SURFACE_FILE = /^([a-z0-9][a-z0-9-]*)\.png$/u;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** Actual pixel dimensions from a PNG's IHDR chunk, or null when absent/malformed. */
function pngDimensions(bytes: Buffer): { width: number; height: number } | null {
	if (bytes.length < 24 || bytes.toString("ascii", 12, 16) !== "IHDR") return null;
	const width = bytes.readUInt32BE(16);
	const height = bytes.readUInt32BE(20);
	return width > 0 && height > 0 ? { width, height } : null;
}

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
 * List the captures in a screenshots directory, sorted by surface.
 *
 * A missing directory is an empty capture set (the change touched no UI
 * surface). Anything that is not `<surface>.png`, `<surface>-mobile.png` or
 * `manifest.json`, and any `.png` that is not actually PNG bytes with an IHDR
 * dimension, is a configuration error: silently publishing or canonizing
 * junk would be worse than failing the job.
 *
 * @param dir Directory the capture command wrote into.
 * @returns Captures sorted by surface id.
 */
export async function listScreenshotCaptures(dir: string): Promise<ScreenshotCapture[]> {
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
		const stem = SURFACE_FILE.exec(name)?.[1];
		if (!stem)
			throw new Error(
				`screenshots directory contains ${JSON.stringify(name)}; expected one <surface>.png plus one <surface>-mobile.png per surface, plus optional manifest.json`,
			);
		const path = join(dir, name);
		const meta = await stat(path);
		if (!meta.isFile()) throw new Error(`screenshot ${name} is not a regular file`);
		const bytes = await readFile(path);
		if (!bytes.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE))
			throw new Error(`screenshot ${name} is not PNG bytes`);
		const dimensions = pngDimensions(bytes);
		if (!dimensions) throw new Error(`screenshot ${name} has no PNG IHDR dimensions`);
		const mobile = stem.endsWith("-mobile");
		const surface = mobile ? stem.slice(0, -"-mobile".length) : stem;
		captures.push({
			surface,
			viewport: mobile ? "mobile" : "desktop",
			file: name,
			width: dimensions.width,
			height: dimensions.height,
			bytes: meta.size,
			errors: errors.get(stem) ?? errors.get(surface) ?? [],
		});
	}
	return captures;
}

/**
 * Fail closed unless every captured surface also has its mobile capture at
 * exactly the resolved dimension.
 *
 * The resolved viewports come from the one canonical definition
 * (`screenshot-viewports.mjs`): the named default mobile dimension unless the
 * declaration overrode it per repository or per surface, or disabled mobile
 * capture for that surface. A mobile PNG at any other dimension — including
 * the default when an override was declared — is a configuration error, as
 * is a mobile capture for a surface that was not captured, or one whose
 * mobile capture is disabled.
 *
 * @param captures Captures listed from the screenshots directory.
 * @param viewports Resolved viewports for this repository declaration.
 */
export function validateScreenshotViewports(
	captures: readonly ScreenshotCapture[],
	viewports: ResolvedScreenshotViewports,
): void {
	const desktop = new Set(captures.filter((capture) => capture.viewport === "desktop").map((c) => c.surface));
	const mobile = new Map(
		captures.filter((capture) => capture.viewport === "mobile").map((capture) => [capture.surface, capture]),
	);
	for (const surface of desktop) {
		const expected = mobileViewportForSurface(viewports, surface);
		const capture = mobile.get(surface);
		if (!expected) {
			if (capture)
				throw new Error(
					`screenshot ${capture.file} exists but mobile capture is disabled for surface ${JSON.stringify(surface)}`,
				);
			continue;
		}
		if (!capture)
			throw new Error(
				`surface ${JSON.stringify(surface)} has no mobile capture; expected ${surface}-mobile.png at ` +
					`${expected.width}x${expected.height} (resolved mobile viewport)`,
			);
		if (capture.width !== expected.width || capture.height !== expected.height)
			throw new Error(
				`screenshot ${capture.file} is ${capture.width}x${capture.height}; expected the resolved mobile ` +
					`viewport ${expected.width}x${expected.height} for surface ${JSON.stringify(surface)}`,
			);
	}
	for (const capture of mobile.values())
		if (!desktop.has(capture.surface))
			throw new Error(
				`screenshot ${capture.file} has no desktop capture for surface ${JSON.stringify(capture.surface)}`,
			);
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
	/** Resolved viewports; when present, mobile captures are validated before publishing. */
	viewports?: ResolvedScreenshotViewports;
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
			"| Surface | Viewport | File | Dimensions | Size | Capture errors |",
			"| --- | --- | --- | --- | ---: | --- |",
		);
		for (const capture of input.captures) {
			const errors = capture.errors.length > 0 ? capture.errors.join("; ") : "—";
			lines.push(
				`| ${capture.surface} | ${capture.viewport} | \`${capture.file}\` | ${capture.width}x${capture.height} | ${capture.bytes} B | ${errors} |`,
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
	if (input.viewports) validateScreenshotViewports(input.captures, input.viewports);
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
 * @param options Repository root, capture directory, canonical directory and
 * resolved viewports (mobile captures validated when present).
 * @returns Repository-relative paths whose bytes changed, sorted.
 */
export async function replaceCanonicalScreenshots(options: {
	repoRoot: string;
	dir: string;
	canonicalDir: string;
	viewports?: ResolvedScreenshotViewports;
}): Promise<string[]> {
	const canonicalDir = validateCanonicalDir(options.canonicalDir);
	const captures = await listScreenshotCaptures(options.dir);
	if (options.viewports) validateScreenshotViewports(captures, options.viewports);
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
	viewports?: ResolvedScreenshotViewports;
	base: string;
	issue: number;
	headSha: string;
	eventName: string;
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

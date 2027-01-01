import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { configBlock, parseConfigDocument, resolveConfigDocumentPath } from "../../../protocol/src/config-document.ts";

type JsonObject = Record<string, unknown>;
export type NativeConfigState = "in_sync" | "missing" | "unmanaged" | "modified" | "outdated" | "undeclared";
export interface NativeConfigStatus {
	file: string;
	state: NativeConfigState;
	message: string;
}
export type NativeFileFormat = "json" | "yaml" | "toml" | "text";

/**
 * One rendered projection. `sealable` formats (yaml, toml, text) may carry the
 * SHA-256 seal header, which is what lets a later run distinguish an untouched
 * stale output ("outdated", rewritable) from a hand edit ("modified", refused).
 * JSON has no comment syntax and must stay exact — `package.json` gains no
 * header and no invented field — so a differing JSON file is always
 * "unmanaged" and is never overwritten. Text declared without a comment
 * prefix is exact in the same way, although a previously sealed text output
 * is still recognised by its seal.
 */
interface NativeOutput {
	content: string;
	sealable: boolean;
	/** Declared git file mode (0o644 or 0o755), e.g. for generated hooks. */
	mode?: number;
}

// Seal header, with an optional closing comment token for block comments:
//   # darkfactory-native-sha256: <sha256>
//   <!-- darkfactory-native-sha256: <sha256> -->
//   /* darkfactory-native-sha256: <sha256> */
const MARKER =
	/^(#![^\n]*\n)?(?:(\S{1,16}) darkfactory-native-sha256: ([0-9a-f]{64}) (\S{1,16})\n\2 Generated from repo\.dfconfig; do not edit directly\. \4\n|(\S{1,16}) darkfactory-native-sha256: ([0-9a-f]{64})\n\5 Generated from repo\.dfconfig; do not edit directly\.\n)/u;

function object(value: unknown, label: string): JsonObject {
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(label + " must be a JSON object");
	return value as JsonObject;
}

/** Content comes from a JSON document; reject anything JSON could not have carried. */
function assertJsonValue(value: unknown, label: string, seen = new Set<object>()): void {
	if (value === null || typeof value === "string" || typeof value === "boolean") return;
	if (typeof value === "number") {
		if (!Number.isFinite(value)) throw new Error(label + " must contain only finite numbers");
		return;
	}
	if (Array.isArray(value) || (value !== null && typeof value === "object")) {
		if (seen.has(value)) throw new Error(label + " must not contain circular references");
		seen.add(value);
		const children = Array.isArray(value) ? value : Object.values(value as JsonObject);
		for (const child of children) assertJsonValue(child, label, seen);
		seen.delete(value);
		return;
	}
	throw new Error(label + " must contain only JSON values (object, array, string, number, boolean, null)");
}

function key(name: string): string {
	return /^[A-Za-z0-9_-]+$/u.test(name) ? name : JSON.stringify(name);
}

function scalar(value: unknown): string {
	if (typeof value === "string") return JSON.stringify(value);
	if (typeof value === "boolean") return String(value);
	if (typeof value === "number" && Number.isFinite(value)) return String(value);
	if (Array.isArray(value)) return "[" + value.map(scalar).join(", ") + "]";
	if (value && typeof value === "object") {
		const fields = Object.entries(value as JsonObject).map(([k, v]) => key(k) + " = " + scalar(v));
		return "{ " + fields.join(", ") + " }";
	}
	throw new Error("Unsupported TOML value: null, nonfinite number or undefined");
}

function renderToml(value: unknown, label: string, rootScalars: boolean): string {
	assertJsonValue(value, label);
	const tables = object(value, label);
	const lines: string[] = [];
	function renderTable(path: string[], table: JsonObject): void {
		const entries = Object.entries(table);
		const direct = entries.filter(([, v]) => !v || typeof v !== "object" || Array.isArray(v));
		const nested = entries.filter(([, v]) => v !== null && typeof v === "object" && !Array.isArray(v));
		if (path.length) {
			if (lines.length > 0) lines.push("");
			lines.push("[" + path.map(key).join(".") + "]");
		} else if (direct.length && !rootScalars) {
			throw new Error("pyproject root must contain named TOML tables");
		}
		for (const [k, v] of direct) lines.push(key(k) + " = " + scalar(v));
		for (const [k, v] of nested) renderTable([...path, k], object(v, k));
	}
	renderTable([], tables);
	return lines.join("\n") + "\n";
}

/** Render only declarative JSON values. No raw TOML snippets or executable configuration. */
export function renderPyproject(value: unknown): string {
	return renderToml(value, "repo.environment.native_pyproject", false);
}

/** Generic TOML projection (Cargo.toml, bunfig.toml, …); root-level scalars are allowed. */
export function renderNativeToml(value: unknown, label = "native TOML content"): string {
	return renderToml(value, label, true);
}

/** YAML 1.2 is a superset of JSON; emitting strict JSON avoids ambiguous YAML scalar coercions. */
function renderDocumentationYaml(value: unknown, site: unknown, owner: "native_properdocs" | "native_mkdocs"): string {
	const config = { ...object(value, `docs.${owner}`) };
	if ("site_name" in config || "site_description" in config) {
		throw new Error(`Site metadata belongs exclusively to docs.site, not docs.${owner}`);
	}
	const metadata = site === undefined ? {} : object(site, "docs.site");
	if (typeof metadata.name !== "string" || !metadata.name.trim())
		throw new Error(`docs.site.name is required when docs.${owner} is declared`);
	if (metadata.description !== undefined && typeof metadata.description !== "string")
		throw new Error("docs.site.description must be a string");
	return (
		JSON.stringify(
			{
				site_name: metadata.name,
				...(metadata.description !== undefined ? { site_description: metadata.description } : {}),
				...config,
			},
			null,
			2,
		) + "\n"
	);
}

/** Render the supported ProperDocs-native settings without duplicating site identity. */
export function renderProperdocs(value: unknown, site: unknown): string {
	return renderDocumentationYaml(value, site, "native_properdocs");
}

/** Render MkDocs-native settings for consumers using the MkDocs build toolchain. */
export function renderMkdocs(value: unknown, site: unknown): string {
	return renderDocumentationYaml(value, site, "native_mkdocs");
}

function sealed(body: string, prefix = "#", suffix?: string | null, preamble = ""): string {
	// The hash covers the preamble too, so editing a shebang line is a
	// modification, not a stale-but-untouched output.
	const sha = createHash("sha256")
		.update(preamble + body)
		.digest("hex");
	const close = suffix ? ` ${suffix}` : "";
	return `${preamble}${prefix} darkfactory-native-sha256: ${sha}${close}\n${prefix} Generated from repo.dfconfig; do not edit directly.${close}\n${body}`;
}

/**
 * A declared native file path must stay inside the repository: relative POSIX
 * path, no traversal, no backslashes, no empty or dot segments, and never
 * inside `.git`. The configuration document itself is refused separately,
 * where its resolved path is known.
 */
export function validateNativeFilePath(path: string, label = "native file path"): string {
	if (typeof path !== "string" || !path) throw new Error(`${label} must be a non-empty relative path`);
	if (path.includes("\\") || path.includes("\0")) throw new Error(`${label} must use forward slashes: ${path}`);
	if (path.startsWith("/") || /^[A-Za-z]:/u.test(path)) throw new Error(`${label} must be relative: ${path}`);
	const segments = path.split("/");
	if (segments.some((segment) => segment === "" || segment === "." || segment === ".."))
		throw new Error(`${label} must not contain empty, "." or ".." segments: ${path}`);
	if (segments[0] === ".git") throw new Error(`${label} must not target .git: ${path}`);
	return path;
}

function validateCommentToken(
	value: unknown,
	label: string,
	field: "comment_prefix" | "comment_suffix",
): string | null {
	if (value === undefined || value === null) return null;
	if (typeof value !== "string" || !/^\S{1,16}$/u.test(value))
		throw new Error(
			`${label}.${field} must be a comment token such as "#", "//", "<!--" or "-->", or null for exact text`,
		);
	return value;
}

/** Git file modes are the only modes a projection may declare: regular or executable. */
function validateNativeFileMode(value: unknown, label: string): number | undefined {
	if (value === undefined) return undefined;
	if (value === "100644") return 0o644;
	if (value === "100755") return 0o755;
	throw new Error(`${label}.mode must be "100644" or "100755" when declared`);
}

/**
 * Render one `repo.environment.native_files` declaration.
 *
 * - `json`: exact `JSON.stringify(content, null, 2)` plus a trailing newline.
 *   No header, no extra field; `package.json` stays a plain package.json.
 * - `yaml`: seal header plus the strict JSON subset of YAML, so a workflow's
 *   `"on"` key and `${{ … }}` strings can never be scalar-coerced.
 * - `toml`: seal header plus TOML tables, root scalars allowed.
 * - `text`: the authored string byte-exact, preceded by the seal header in
 *   the declared `comment_prefix` (`//`, `#`, …) and optional
 *   `comment_suffix` for block comments (`<!--` … `-->`, slash-star pairs); with
 *   no prefix the text is exact and unsealed, like JSON.
 *
 * Any format may also declare `"mode": "100644" | "100755"` (generated hooks
 * need the executable bit): the mode is applied on write and drift-checked
 * where the platform supports it. Without a declared mode the file mode is
 * not owned.
 *
 * Authored key order is preserved in every structured format; rendering the
 * same declaration always produces the same bytes.
 */
export function renderNativeFile(path: string, declaration: unknown): NativeOutput {
	const label = `repo.environment.native_files[${JSON.stringify(path)}]`;
	const declared = object(declaration, label);
	const format = declared.format;
	if (format !== "json" && format !== "yaml" && format !== "toml" && format !== "text")
		throw new Error(`${label}.format must be one of "json", "yaml", "toml", "text"`);
	const allowed =
		format === "text"
			? ["format", "content", "comment_prefix", "comment_suffix", "mode"]
			: ["format", "content", "mode"];
	for (const name of Object.keys(declared))
		if (!allowed.includes(name)) throw new Error(`${label} has unknown field ${JSON.stringify(name)}`);
	if (!("content" in declared)) throw new Error(`${label}.content is required`);
	const mode = validateNativeFileMode(declared.mode, label);
	const content = declared.content;
	switch (format) {
		case "json":
			assertJsonValue(content, `${label}.content`);
			return { content: JSON.stringify(content, null, 2) + "\n", sealable: false, mode };
		case "yaml":
			assertJsonValue(content, `${label}.content`);
			return { content: sealed(JSON.stringify(content, null, 2) + "\n"), sealable: true, mode };
		case "toml":
			return { content: sealed(renderNativeToml(content, `${label}.content`)), sealable: true, mode };
		case "text": {
			if (typeof content !== "string") throw new Error(`${label}.content must be a string for format "text"`);
			const prefix = validateCommentToken(declared.comment_prefix, label, "comment_prefix");
			const suffix = validateCommentToken(declared.comment_suffix, label, "comment_suffix");
			if (suffix && !prefix) throw new Error(`${label}.comment_suffix requires a comment_prefix`);
			if (!prefix) return { content, sealable: true, mode };
			// A shebang must stay on the first line or the kernel will not
			// execute the generated hook; the seal follows it.
			if (content.startsWith("#!")) {
				const newline = content.indexOf("\n");
				const preamble = newline === -1 ? content + "\n" : content.slice(0, newline + 1);
				return { content: sealed(content.slice(preamble.length), prefix, suffix, preamble), sealable: true, mode };
			}
			return { content: sealed(content, prefix, suffix), sealable: true, mode };
		}
	}
}

/** Expand `{a,b}` alternations (no nesting) in an inventory include pattern. */
function expandBraces(pattern: string, label: string): string[] {
	const open = pattern.indexOf("{");
	if (open === -1) {
		if (pattern.includes("}")) throw new Error(`${label} has an unbalanced "}": ${pattern}`);
		return [pattern];
	}
	const close = pattern.indexOf("}", open);
	if (close === -1) throw new Error(`${label} has an unbalanced "{": ${pattern}`);
	const alternatives = pattern.slice(open + 1, close).split(",");
	if (alternatives.some((alternative) => !alternative || alternative.includes("{")))
		throw new Error(`${label} brace alternatives must be non-empty and unnested: ${pattern}`);
	return alternatives.flatMap((alternative) =>
		expandBraces(pattern.slice(0, open) + alternative + pattern.slice(close + 1), label),
	);
}

function globToRegExp(pattern: string, label: string): RegExp {
	if (typeof pattern !== "string" || !pattern) throw new Error(`${label} must be a non-empty glob pattern`);
	if (pattern.includes("\\") || pattern.startsWith("/") || /^[A-Za-z]:/u.test(pattern))
		throw new Error(`${label} must be a relative forward-slash glob: ${pattern}`);
	const alternatives = expandBraces(pattern, label).map((expanded) => {
		const segments = expanded.split("/");
		if (segments.some((segment) => segment === "" || segment === "." || segment === ".."))
			throw new Error(`${label} must not contain empty, "." or ".." segments: ${pattern}`);
		let source = "";
		segments.forEach((segment, index) => {
			const last = index === segments.length - 1;
			if (segment === "**") {
				// "**" as a whole segment spans zero or more directories.
				if (segments.length === 1) source += ".*";
				else source += last ? "(?:/.*)?" : index === 0 ? "(?:.*/)?" : "(?:/[^/]+)*/";
				return;
			}
			if (index > 0 && segments[index - 1] !== "**") source += "/";
			for (const char of segment) {
				if (char === "*") source += "[^/]*";
				else if (char === "?") source += "[^/]";
				else source += char.replace(/[.*+^${}()|[\]\\]/gu, "\\$&");
			}
		});
		return source;
	});
	return new RegExp(`^(?:${alternatives.join("|")})$`, "u");
}

interface NativeInventory {
	include: RegExp[];
	exceptions: Map<string, string>;
}

function parseInventory(value: unknown): NativeInventory | undefined {
	if (value === undefined) return undefined;
	const label = "repo.environment.native_file_inventory";
	const inventory = object(value, label);
	for (const name of Object.keys(inventory))
		if (name !== "include" && name !== "exceptions")
			throw new Error(`${label} has unknown field ${JSON.stringify(name)}`);
	if (!Array.isArray(inventory.include) || inventory.include.length === 0)
		throw new Error(`${label}.include must be a non-empty array of glob patterns`);
	const include = inventory.include.map((pattern, index) => {
		if (typeof pattern !== "string") throw new Error(`${label}.include[${index}] must be a string`);
		return globToRegExp(pattern, `${label}.include[${index}]`);
	});
	const exceptions = new Map<string, string>();
	if (inventory.exceptions !== undefined) {
		for (const [path, reason] of Object.entries(object(inventory.exceptions, `${label}.exceptions`))) {
			validateNativeFilePath(path, `${label}.exceptions key`);
			if (typeof reason !== "string" || !reason.trim())
				throw new Error(`${label}.exceptions[${JSON.stringify(path)}] must name why the file stays hand-authored`);
			exceptions.set(path, reason);
		}
	}
	return { include, exceptions };
}

interface NativePlan {
	outputs: Map<string, NativeOutput>;
	inventory?: NativeInventory;
}

/** No declaration means no ownership: native tool files stay entirely user-managed. */
async function nativePlan(root: string): Promise<NativePlan> {
	const path = resolveConfigDocumentPath(root);
	if (!path) return { outputs: new Map() };
	const document = parseConfigDocument(await readFile(path, "utf8"), path);
	const repo = configBlock(document, "repo", path) ?? {};
	const docs = configBlock(document, "docs", path) ?? {};
	const environment = repo.environment === undefined ? {} : object(repo.environment, "repo.environment");
	const outputs = new Map<string, NativeOutput>();
	const claim = (file: string, output: NativeOutput) => {
		for (const existing of outputs.keys()) {
			if (existing === file) throw new Error(`Native file ${file} is declared twice; one projection owns each file`);
			if (existing.toLowerCase() === file.toLowerCase())
				throw new Error(`Native files ${existing} and ${file} collide on case-insensitive filesystems`);
		}
		outputs.set(file, output);
	};
	if (environment.native_pyproject !== undefined)
		claim("pyproject.toml", { content: sealed(renderPyproject(environment.native_pyproject)), sealable: true });
	if (docs.native_properdocs !== undefined && docs.native_mkdocs !== undefined)
		throw new Error("Declare only one documentation tool projection: docs.native_properdocs or docs.native_mkdocs");
	if (docs.native_properdocs !== undefined)
		claim("properdocs.yml", { content: sealed(renderProperdocs(docs.native_properdocs, docs.site)), sealable: true });
	if (docs.native_mkdocs !== undefined)
		claim("mkdocs.yml", { content: sealed(renderMkdocs(docs.native_mkdocs, docs.site)), sealable: true });
	if (environment.native_files !== undefined) {
		const files = object(environment.native_files, "repo.environment.native_files");
		for (const file of Object.keys(files).sort()) {
			validateNativeFilePath(file, "repo.environment.native_files key");
			if (resolve(root, file) === resolve(path))
				throw new Error(`Native file ${file} is the configuration document itself; it cannot project over itself`);
			claim(file, renderNativeFile(file, files[file]));
		}
	}
	const inventory = parseInventory(environment.native_file_inventory);
	if (inventory) {
		for (const exception of inventory.exceptions.keys()) {
			for (const declared of outputs.keys())
				if (declared.toLowerCase() === exception.toLowerCase())
					throw new Error(
						`Native file ${exception} is both declared and a native_file_inventory exception; keep exactly one`,
					);
		}
	}
	return { outputs, inventory };
}

/** Rendered contents of every declared projection, keyed by repository-relative path. */
export async function nativeConfigOutputs(root: string): Promise<Map<string, string>> {
	const { outputs } = await nativePlan(root);
	return new Map([...outputs].map(([file, output]) => [file, output.content]));
}

/**
 * Every existing ancestor of a target must be a real directory. Writing
 * through a symlinked directory would escape the repository even when the
 * declared path itself is clean.
 */
async function parentState(root: string, file: string): Promise<"ok" | "missing" | "blocked"> {
	const segments = file.split("/").slice(0, -1);
	let current = root;
	for (const segment of segments) {
		current = join(current, segment);
		let meta: Awaited<ReturnType<typeof lstat>>;
		try {
			meta = await lstat(current);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return "missing";
			throw error;
		}
		if (meta.isSymbolicLink() || !meta.isDirectory()) return "blocked";
	}
	return "ok";
}

interface Inspection {
	state: NativeConfigState;
	modeDrift: boolean;
}

async function inspect(root: string, file: string, expected: NativeOutput): Promise<Inspection> {
	const parents = await parentState(root, file);
	if (parents === "blocked") return { state: "unmanaged", modeDrift: false };
	if (parents === "missing") return { state: "missing", modeDrift: false };
	let existing: string;
	let modeDrift = false;
	try {
		const meta = await lstat(join(root, file));
		if (!meta.isFile() || meta.isSymbolicLink()) return { state: "unmanaged", modeDrift: false };
		// Windows has no executable bit to own; elsewhere a declared mode is
		// part of the projection, so a hook that lost +x is drift.
		modeDrift = expected.mode !== undefined && process.platform !== "win32" && (meta.mode & 0o777) !== expected.mode;
		existing = await readFile(join(root, file), "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { state: "missing", modeDrift: false };
		throw error;
	}
	if (existing === expected.content)
		return modeDrift ? { state: "outdated", modeDrift } : { state: "in_sync", modeDrift };
	if (!expected.sealable) return { state: "unmanaged", modeDrift };
	const match = MARKER.exec(existing);
	if (!match) return { state: "unmanaged", modeDrift };
	const body = existing.slice(match[0].length);
	const digest = createHash("sha256")
		.update((match[1] ?? "") + body)
		.digest("hex");
	return { state: digest === (match[3] ?? match[6]) ? "outdated" : "modified", modeDrift };
}

/**
 * Tracked files from git when the root is a checkout; otherwise a filesystem
 * walk that skips `.git` and `node_modules` and never follows symlinked
 * directories. Paths are repository-relative POSIX paths.
 */
async function listRepositoryFiles(root: string): Promise<string[]> {
	const tracked = await new Promise<string[] | undefined>((resolvePromise) => {
		execFile("git", ["-C", root, "ls-files", "-z"], { maxBuffer: 64 * 1024 * 1024 }, (error, stdout) => {
			if (error) resolvePromise(undefined);
			else resolvePromise(stdout.split("\0").filter(Boolean));
		});
	});
	if (tracked) return tracked;
	const files: string[] = [];
	async function walk(directory: string, prefix: string): Promise<void> {
		const entries = await readdir(directory, { withFileTypes: true });
		for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
			const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
			if (entry.isDirectory()) {
				if (entry.name !== ".git" && entry.name !== "node_modules") await walk(join(directory, entry.name), relative);
			} else {
				files.push(relative);
			}
		}
	}
	await walk(root, "");
	return files;
}

/**
 * Inventory completeness: every tracked file matching an include pattern must
 * be declared (generic or legacy projection) or named as an exception with a
 * reason. Anything else is "undeclared" drift, so a new hand-authored config
 * cannot slip in next to the canonical document. Exceptions that no longer
 * match a tracked included file are stale and fail closed as a config error.
 */
async function undeclaredFiles(root: string, plan: NativePlan): Promise<string[]> {
	if (!plan.inventory) return [];
	const { include, exceptions } = plan.inventory;
	const matched = (await listRepositoryFiles(root)).filter((file) => include.some((pattern) => pattern.test(file)));
	for (const exception of exceptions.keys())
		if (!matched.includes(exception))
			throw new Error(
				`repo.environment.native_file_inventory exception ${exception} matches no tracked included file; remove the stale exception`,
			);
	return matched.filter((file) => !plan.outputs.has(file) && !exceptions.has(file)).sort();
}

const DRIFT_MESSAGES: Record<Exclude<NativeConfigState, "in_sync">, string> = {
	missing: "declared in repo.dfconfig but missing; run df ci native-config --write",
	outdated: "stale generated file; run df ci native-config --write",
	modified:
		"generated file was edited; move the change into repo.dfconfig, then remove the file and re-run with --write",
	unmanaged:
		"differs from repo.dfconfig and is not a sealed generated file; review it, then remove it and re-run with --write to adopt",
	undeclared:
		"matches a native_file_inventory include pattern but is neither declared in native_files nor a named exception",
};

/**
 * Safe, idempotent projection. Only missing files or untouched previously generated
 * (sealed) files may be written. User-owned files, modified generated files and
 * symlinks are never overwritten. In check mode, every mismatch — including an
 * undeclared file caught by the inventory gate — is visible to CI as a non-green status.
 */
export async function reconcileNativeConfigs(root: string, write = false): Promise<NativeConfigStatus[]> {
	const plan = await nativePlan(root);
	const planned = await Promise.all(
		[...plan.outputs].map(async ([file, output]) => ({ file, output, ...(await inspect(root, file, output)) })),
	);
	const undeclared = await undeclaredFiles(root, plan);
	// A mixed safe/unsafe update is an all-or-nothing refusal. Do not generate one
	// file while leaving another declaration or inventory entry in conflict.
	const blocked =
		undeclared.length > 0 || planned.some((entry) => entry.state === "unmanaged" || entry.state === "modified");
	const results: NativeConfigStatus[] = [];
	for (const { file, output, state, modeDrift } of planned) {
		if (write && !blocked && (state === "missing" || state === "outdated")) {
			const target = join(root, file);
			await mkdir(dirname(target), { recursive: true });
			// Re-check after creating parents: a directory that appeared as a
			// symlink in the meantime must not be written through.
			if ((await parentState(root, file)) !== "ok")
				throw new Error(`Refusing to write through a symlinked directory: ${file}`);
			await writeFile(target, output.content, { flag: state === "missing" ? "wx" : "w" });
			if (output.mode !== undefined && process.platform !== "win32") await chmod(target, output.mode);
			results.push({ file, state: "in_sync", message: state === "missing" ? "generated" : "synchronized" });
		} else {
			results.push({
				file,
				state,
				message:
					state === "in_sync"
						? "verified"
						: modeDrift && state === "outdated"
							? "file mode differs from the declared mode; run df ci native-config --write"
							: DRIFT_MESSAGES[state],
			});
		}
	}
	for (const file of undeclared) results.push({ file, state: "undeclared", message: DRIFT_MESSAGES.undeclared });
	return results;
}

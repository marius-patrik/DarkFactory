import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import type { Dirent } from "node:fs";
import { chmod, lstat, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import {
	configBlock,
	discoverNestedConfigDocuments,
	parseConfigDocument,
	resolveConfigDocumentPath,
} from "../../../protocol/src/config-document.ts";

type JsonObject = Record<string, unknown>;
export type NativeConfigState =
	| "in_sync"
	| "missing"
	| "unmanaged"
	| "modified"
	| "outdated"
	| "undeclared"
	| "tracked";
export interface NativeConfigStatus {
	file: string;
	state: NativeConfigState;
	message: string;
}
export type NativeFileFormat = "json" | "yaml" | "toml" | "text";

/**
 * One rendered projection. Rendering is exact content only: the generator
 * never adds seal/header comment lines to a file. `repo.dfconfig` is the
 * canonical source and a declared native file is a materialized projection
 * of it (locally and in CI), not a second authored copy in the repository.
 * Whether a differing file may be rewritten is decided by git tracking, not
 * by a header: an untracked file is a stale materialization ("outdated"),
 * a tracked file is source and is refused ("unmanaged"), and under
 * `materialize_only` a tracked declared file is a blocking violation
 * ("tracked"). Outside a git checkout there is no tracking signal, so a
 * differing file is refused unless it is a previously sealed output.
 */
interface NativeOutput {
	content: string;
	/** Declared git file mode (0o644 or 0o755), e.g. for generated hooks. */
	mode?: number;
}

// Legacy seal header, recognised for migration only — never generated. An
// untouched previously sealed file is "outdated" and is rewritten unsealed
// (the seal lines are removed, not kept); a sealed file whose body no longer
// matches its seal was hand-edited and stays "modified" outside a checkout.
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
		if (!Array.isArray(value) && !isPlainObject(value))
			throw new Error(label + " must contain only JSON values (object, array, string, number, boolean, null)");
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
 * Minimal, DRY native-file declarations.
 *
 * A declaration in `repo.environment.native_files` (root document) or in a
 * nested `*.dfconfig` scope document (paths relative to that document's
 * directory) may carry, besides the original `format`/`content`/`mode`:
 *
 * - `template`: name of a shared declaration in
 *   `repo.environment.native_file_templates`, inherited from ancestor scopes
 *   (root document, then ancestor nested documents, nearer shadowing
 *   farther). A template may itself name a parent `template`. The file's own
 *   `content` deep-merges over the template content (JSON Merge Patch
 *   semantics: objects merge recursively, arrays and scalars replace, `null`
 *   deletes a key; template key order is preserved, new keys append).
 * - `vars`: string variables substituted as `${name}` in template content,
 *   in merged content, and in derive key/value templates. Shared defaults
 *   come from `repo.environment.native_file_vars` (inherited the same way)
 *   and from template `vars` defaults; precedence is template defaults <
 *   inherited environment vars < group vars < file vars. `${dir}` (parent
 *   directory name), `${parent}` (parent directory path) and `${path}` (the
 *   file's repository-relative path) are reserved automatic variables.
 *   `$${name}` escapes to a literal `${name}`; a `${name}` that no layer
 *   declares is left literal (shell and GitHub Actions syntax in workflow
 *   templates needs no escaping). A template lists mandatory variables in
 *   `required_vars`; one that no layer provides is an error, as is a
 *   group/file variable nothing consumes.
 * - `derive`: filesystem-derived content. Each key is a dotted path into the
 *   merged content whose placeholder (`{}` for a map, `[]` for an array) is
 *   replaced by entries derived from the tree beside the file, for example
 *   package `exports` from `src/**` or tsconfig `paths`/`references` from
 *   workspace directories. See `DeriveSpec`.
 *
 * `repo.environment.native_file_groups` declares one declaration for many
 * files: `{ "paths": "plugins/*\/tsconfig.json", "template": "plugin-tsconfig" }`
 * where each `*` segment matches one existing directory. A `native_files`
 * entry for the same path, in the same or a nearer scope, merges over the
 * group declaration. Declarations for one file from several scopes merge in
 * scope order (root, ancestors, nearest), so a per-package
 * `package.dfconfig` only states what differs from the shared defaults.
 *
 * Everything fails closed: unknown fields, unknown templates or variables,
 * unused group/file variables, stale groups/excludes, empty derivations,
 * duplicate derived keys and symlinked derivation sources are errors, never
 * silently ignored. A declaration with only `format`/`content`/`mode`
 * renders exactly as it always has, with no substitution.
 */

const DECLARATION_FIELDS = [
	"format",
	"content",
	"template",
	"vars",
	"derive",
	"mode",
	"comment_prefix",
	"comment_suffix",
] as const;

const RESERVED_VARS = ["dir", "parent", "path"] as const;
const VAR_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/u;
const PLACEHOLDER = /\$\$\{|\$\{([A-Za-z_][A-Za-z0-9_]*)\}/gu;

function isPlainObject(value: unknown): value is JsonObject {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const prototype = Object.getPrototypeOf(value) as unknown;
	return prototype === Object.prototype || prototype === null;
}

function setOwn(target: JsonObject, key: string, value: unknown): void {
	Object.defineProperty(target, key, { value, writable: true, enumerable: true, configurable: true });
}

function cloneJson<T>(value: T): T {
	return structuredClone(value);
}

/** JSON Merge Patch deep merge: objects merge, arrays/scalars replace, null deletes. */
function mergeContent(base: unknown, override: unknown): unknown {
	if (!isPlainObject(override)) return cloneJson(override);
	const result: JsonObject = isPlainObject(base) ? { ...base } : {};
	for (const [key, value] of Object.entries(override)) {
		if (value === null) delete result[key];
		else setOwn(result, key, mergeContent(result[key], value));
	}
	return result;
}

function placeholdersIn(value: unknown, into = new Set<string>()): Set<string> {
	if (typeof value === "string") {
		for (const match of value.matchAll(PLACEHOLDER)) if (match[1]) into.add(match[1]);
	} else if (Array.isArray(value)) {
		for (const child of value) placeholdersIn(child, into);
	} else if (isPlainObject(value)) {
		for (const [key, child] of Object.entries(value)) {
			placeholdersIn(key, into);
			placeholdersIn(child, into);
		}
	}
	return into;
}

function substituteString(text: string, vars: Record<string, string>, label: string, strict: boolean): string {
	return text.replace(PLACEHOLDER, (match, name: string | undefined) => {
		if (name === undefined) return "${";
		if (name in vars) return vars[name] as string;
		if (strict) throw new Error(`${label} references unknown variable \${${name}}`);
		return match;
	});
}

function substituteValue(value: unknown, vars: Record<string, string>, label: string, strict: boolean): unknown {
	if (typeof value === "string") return substituteString(value, vars, label, strict);
	if (Array.isArray(value)) return value.map((child) => substituteValue(child, vars, label, strict));
	if (isPlainObject(value)) {
		const result: JsonObject = {};
		for (const [key, child] of Object.entries(value)) {
			const substituted = substituteString(key, vars, label, strict);
			if (Object.hasOwn(result, substituted))
				throw new Error(`${label} produces duplicate key ${JSON.stringify(substituted)} after substitution`);
			setOwn(result, substituted, substituteValue(child, vars, label, strict));
		}
		return result;
	}
	return value;
}

function parseVars(value: unknown, label: string): Record<string, string> {
	if (value === undefined) return {};
	const vars = object(value, label);
	const result: Record<string, string> = {};
	for (const [name, entry] of Object.entries(vars)) {
		if (!VAR_NAME.test(name)) throw new Error(`${label} variable name ${JSON.stringify(name)} is not an identifier`);
		if ((RESERVED_VARS as readonly string[]).includes(name))
			throw new Error(`${label}.${name} is a reserved automatic variable and cannot be declared`);
		if (name === "__proto__" || name === "constructor" || name === "prototype")
			throw new Error(`${label}.${name} is not an allowed variable name`);
		if (typeof entry !== "string") throw new Error(`${label}.${name} must be a string`);
		result[name] = entry;
	}
	return result;
}

function parseRequiredVars(value: unknown, label: string): string[] {
	if (value === undefined) return [];
	if (!Array.isArray(value)) throw new Error(`${label} must be an array of variable names`);
	const names = value.map((name) => {
		if (typeof name !== "string" || !VAR_NAME.test(name))
			throw new Error(`${label} entries must be variable names: ${JSON.stringify(name)}`);
		if ((RESERVED_VARS as readonly string[]).includes(name))
			throw new Error(`${label}.${name} is a reserved automatic variable and cannot be required`);
		if (name === "__proto__" || name === "constructor" || name === "prototype")
			throw new Error(`${label}.${name} is not an allowed variable name`);
		return name;
	});
	if (new Set(names).size !== names.length) throw new Error(`${label} contains duplicates`);
	return names;
}

/**
 * Resolve variable values, which may reference other variables and the
 * automatic variables (`"name": "@scope/plugin-${dir}"`). Unknown references
 * and reference cycles are errors; `$${name}` is the literal escape.
 */
function resolveVars(
	raw: Record<string, string>,
	automatic: Record<string, string>,
	label: string,
): Record<string, string> {
	const resolved: Record<string, string> = {};
	const visiting = new Set<string>();
	const resolveOne = (name: string): string => {
		if (name in automatic) return automatic[name] as string;
		if (name in resolved) return resolved[name] as string;
		if (!(name in raw)) throw new Error(`${label} references unknown variable \${${name}}`);
		if (visiting.has(name)) throw new Error(`${label} variable \${${name}} references itself in a cycle`);
		visiting.add(name);
		const value = (raw[name] as string).replace(PLACEHOLDER, (_match, reference: string | undefined) => {
			if (reference === undefined) return "${";
			return resolveOne(reference);
		});
		visiting.delete(name);
		resolved[name] = value;
		return value;
	};
	for (const name of Object.keys(raw)) resolveOne(name);
	return { ...resolved, ...automatic };
}

/**
 * One filesystem derivation. Exactly one source:
 *
 * - `files`: a directory (or list) relative to the generated file's
 *   directory, walked recursively. `extensions` filters by suffix (longest
 *   match wins; omitted means every file), `exclude` globs match the path
 *   relative to the source directory, and `index: "collapse"` (the default)
 *   maps `foo/index.ts` to module `foo` and `index.ts` to the root module.
 *   Template variables: `${file}` (relative path with extension),
 *   `${path}` (path from the generated file's directory), `${module}`
 *   (extensionless, index-collapsed), `${subpath}` ("" for the root module,
 *   else "/"+module), `${name}`, `${dir}`, `${ext}`.
 * - `dirs`: immediate subdirectories of each listed directory, for workspace
 *   lists, tsconfig `references`/`paths` and the like. Variables:
 *   `${dir}`/`${name}` (directory name), `${path}` (from the generated
 *   file's directory), `${parent}` (the listed directory).
 *
 * `key` is required when the content placeholder is `{}` and forbidden when
 * it is `[]`; `value` is any JSON value. Both are variable templates and
 * unknown variables there are errors. Map entries sort by rendered key,
 * array entries keep source order (listed directories in order, names
 * sorted within). An empty derivation, a missing source directory, a
 * symlinked source, or duplicate rendered keys fail closed.
 */
interface DeriveSpec {
	files?: string[];
	dirs?: string[];
	extensions?: string[];
	exclude: RegExp[];
	index: "collapse" | "keep";
	key?: string;
	value: unknown;
}

function parseDeriveSpecs(value: unknown, label: string): Record<string, DeriveSpec> {
	if (value === undefined) return {};
	const specs = object(value, label);
	const result: Record<string, DeriveSpec> = {};
	for (const [target, rawSpec] of Object.entries(specs)) {
		const specLabel = `${label}[${JSON.stringify(target)}]`;
		if (!target || target.split(".").some((segment) => !segment))
			throw new Error(`${specLabel} target must be a dotted content path such as "exports" or "compilerOptions.paths"`);
		if (
			target
				.split(".")
				.some((segment) => segment === "__proto__" || segment === "constructor" || segment === "prototype")
		)
			throw new Error(`${specLabel} target must not traverse ${JSON.stringify(target)}`);
		const spec = object(rawSpec, specLabel);
		for (const name of Object.keys(spec))
			if (!["files", "dirs", "extensions", "exclude", "index", "key", "value"].includes(name))
				throw new Error(`${specLabel} has unknown field ${JSON.stringify(name)}`);
		if ((spec.files === undefined) === (spec.dirs === undefined))
			throw new Error(`${specLabel} must declare exactly one of "files" or "dirs"`);
		if (!("value" in spec)) throw new Error(`${specLabel}.value is required`);
		assertJsonValue(spec.value, `${specLabel}.value`);
		if (spec.key !== undefined && typeof spec.key !== "string")
			throw new Error(`${specLabel}.key must be a string template`);
		if (spec.index !== undefined && spec.index !== "collapse" && spec.index !== "keep")
			throw new Error(`${specLabel}.index must be "collapse" or "keep"`);
		const sources = (spec.files ?? spec.dirs) as unknown;
		const sourceList = Array.isArray(sources) ? sources : [sources];
		if (sourceList.length === 0) throw new Error(`${specLabel} source list must not be empty`);
		for (const source of sourceList) {
			if (typeof source !== "string" || !source)
				throw new Error(`${specLabel} sources must be relative directory paths`);
			if (source !== ".") validateNativeFilePath(source, `${specLabel} source`);
		}
		let extensions: string[] | undefined;
		if (spec.extensions !== undefined) {
			if (spec.files === undefined) throw new Error(`${specLabel}.extensions only applies to "files" derivations`);
			if (!Array.isArray(spec.extensions) || spec.extensions.length === 0)
				throw new Error(`${specLabel}.extensions must be a non-empty array such as [".ts", ".tsx"]`);
			extensions = spec.extensions.map((extension) => {
				if (typeof extension !== "string" || !/^\.[A-Za-z0-9]+(?:\.[A-Za-z0-9]+)*$/u.test(extension))
					throw new Error(`${specLabel}.extensions entries must look like ".ts": ${JSON.stringify(extension)}`);
				return extension;
			});
			if (new Set(extensions).size !== extensions.length)
				throw new Error(`${specLabel}.extensions contains duplicates`);
		}
		const exclude: RegExp[] = [];
		if (spec.exclude !== undefined) {
			if (!Array.isArray(spec.exclude)) throw new Error(`${specLabel}.exclude must be an array of glob patterns`);
			spec.exclude.forEach((pattern, index) => {
				if (typeof pattern !== "string") throw new Error(`${specLabel}.exclude[${index}] must be a string`);
				exclude.push(globToRegExp(pattern, `${specLabel}.exclude[${index}]`));
			});
		}
		result[target] = {
			...(spec.files !== undefined ? { files: sourceList as string[] } : { dirs: sourceList as string[] }),
			...(extensions ? { extensions } : {}),
			exclude,
			index: spec.index === "keep" ? "keep" : "collapse",
			...(spec.key !== undefined ? { key: spec.key as string } : {}),
			value: spec.value,
		};
	}
	const targets = Object.keys(result);
	for (const target of targets)
		for (const other of targets)
			if (target !== other && other.startsWith(target + "."))
				throw new Error(`${label} targets ${JSON.stringify(target)} and ${JSON.stringify(other)} overlap`);
	return result;
}

/** Validate one declaration's shape; unknown fields fail closed, as before. */
function validateDeclaration(declared: JsonObject, label: string, extraFields: string[] = []): void {
	const allowed = [...DECLARATION_FIELDS, ...extraFields];
	for (const name of Object.keys(declared))
		if (!allowed.includes(name)) throw new Error(`${label} has unknown field ${JSON.stringify(name)}`);
	if (
		declared.format !== undefined &&
		declared.format !== "json" &&
		declared.format !== "yaml" &&
		declared.format !== "toml" &&
		declared.format !== "text"
	)
		throw new Error(`${label}.format must be one of "json", "yaml", "toml", "text"`);
	if (declared.template !== undefined && (typeof declared.template !== "string" || !declared.template))
		throw new Error(`${label}.template must be a template name`);
	parseVars(declared.vars, `${label}.vars`);
	if (declared.required_vars !== undefined) parseRequiredVars(declared.required_vars, `${label}.required_vars`);
	parseDeriveSpecs(declared.derive, `${label}.derive`);
	if ("content" in declared) assertJsonValue(declared.content, `${label}.content`);
	validateNativeFileMode(declared.mode, label);
	validateCommentToken(declared.comment_prefix, label, "comment_prefix");
	validateCommentToken(declared.comment_suffix, label, "comment_suffix");
	if (declared.comment_suffix !== undefined && declared.comment_suffix !== null && !declared.comment_prefix)
		throw new Error(`${label}.comment_suffix requires a comment_prefix`);
}

function renderFormat(
	format: NativeFileFormat,
	content: unknown,
	mode: number | undefined,
	label: string,
	commentPrefix: unknown,
	commentSuffix: unknown,
): NativeOutput {
	switch (format) {
		case "json":
		case "yaml":
			assertJsonValue(content, `${label}.content`);
			return { content: JSON.stringify(content, null, 2) + "\n", mode };
		case "toml":
			return { content: renderNativeToml(content, `${label}.content`), mode };
		case "text": {
			if (typeof content !== "string") throw new Error(`${label}.content must be a string for format "text"`);
			const prefix = validateCommentToken(commentPrefix, label, "comment_prefix");
			const suffix = validateCommentToken(commentSuffix, label, "comment_suffix");
			if (suffix && !prefix) throw new Error(`${label}.comment_suffix requires a comment_prefix`);
			return { content, mode };
		}
	}
}

/**
 * Render one standalone `native_files` declaration with exact content only
 * (see the minimal-declaration documentation above for the template, vars,
 * derive and group forms, which need repository context and are resolved by
 * `reconcileNativeConfigs`/`nativeConfigOutputs`).
 *
 * - `json`: exact `JSON.stringify(content, null, 2)` plus a trailing newline.
 * - `yaml`: the strict JSON subset of YAML, so a workflow's `"on"` key and
 *   `${{ … }}` strings can never be scalar-coerced.
 * - `toml`: TOML tables, root scalars allowed.
 * - `text`: the authored string byte-exact; `comment_prefix`/`comment_suffix`
 *   are accepted for compatibility but emit nothing.
 *
 * `"mode": "100644" | "100755"` may accompany any format. Authored key order
 * is preserved; the same declaration always renders the same bytes.
 */
export function renderNativeFile(path: string, declaration: unknown): NativeOutput {
	const label = `repo.environment.native_files[${JSON.stringify(path)}]`;
	const declared = object(declaration, label);
	validateDeclaration(declared, label);
	for (const field of ["template", "vars", "derive"] as const)
		if (declared[field] !== undefined)
			throw new Error(
				`${label}.${field} needs repository context (templates, variables and filesystem derivation); it is resolved by reconcileNativeConfigs/nativeConfigOutputs, not renderNativeFile`,
			);
	const format = declared.format;
	if (format !== "json" && format !== "yaml" && format !== "toml" && format !== "text")
		throw new Error(`${label}.format must be one of "json", "yaml", "toml", "text"`);
	if (format !== "text" && (declared.comment_prefix !== undefined || declared.comment_suffix !== undefined))
		throw new Error(
			`${label} has unknown field ${JSON.stringify(declared.comment_prefix !== undefined ? "comment_prefix" : "comment_suffix")}`,
		);
	if (!("content" in declared)) throw new Error(`${label}.content is required`);
	return renderFormat(
		format,
		declared.content,
		validateNativeFileMode(declared.mode, label),
		label,
		declared.comment_prefix,
		declared.comment_suffix,
	);
}

/** One configuration scope: the root document or one nested `*.dfconfig`. */
interface NativeScope {
	order: number;
	/** Repository-relative directory declarations are relative to; "" for the root document. */
	directory: string;
	/** Error-message prefix naming the declaring document. */
	label: string;
	isRoot: boolean;
	environment: JsonObject;
	docs: JsonObject;
	templates: Map<string, JsonObject>;
	vars: Record<string, string>;
	chain: NativeScope[];
	effectiveTemplates: Map<string, JsonObject>;
	effectiveVars: Record<string, string>;
	effectiveSite: JsonObject | undefined;
}

interface DeclarationLayer {
	scope: NativeScope;
	kind: "group" | "file";
	label: string;
	declared: JsonObject;
}

const NATIVE_ENVIRONMENT_FIELDS = [
	"native_files",
	"native_file_templates",
	"native_file_vars",
	"native_file_groups",
	"native_pyproject",
] as const;
const ROOT_ONLY_ENVIRONMENT_FIELDS = [
	"materialize_only",
	"native_file_inventory",
	"dfconfig_discovery_exclude",
] as const;

function parseScope(
	document: Record<string, unknown>,
	directory: string,
	label: string,
	isRoot: boolean,
	order: number,
): NativeScope {
	if (!isRoot) {
		for (const block of Object.keys(document))
			if (block !== "repo" && block !== "docs")
				throw new Error(
					`${label} nested configuration may only declare "repo" and "docs" blocks; ${JSON.stringify(block)} belongs in the root document`,
				);
		const repoBlock = document.repo === undefined ? {} : object(document.repo, `${label}repo`);
		for (const field of Object.keys(repoBlock))
			if (field !== "environment")
				throw new Error(
					`${label}repo.${field} belongs in the root document; a nested document only scopes repo.environment native declarations`,
				);
		const docsBlock = document.docs === undefined ? {} : object(document.docs, `${label}docs`);
		for (const field of Object.keys(docsBlock))
			if (field !== "site" && field !== "native_properdocs" && field !== "native_mkdocs")
				throw new Error(`${label}docs.${field} belongs in the root document`);
	}
	const repo = configBlock(document, "repo", label || "repo.dfconfig") ?? {};
	const docs = configBlock(document, "docs", label || "repo.dfconfig") ?? {};
	const environment = repo.environment === undefined ? {} : object(repo.environment, `${label}repo.environment`);
	if (!isRoot) {
		for (const field of Object.keys(environment)) {
			if ((ROOT_ONLY_ENVIRONMENT_FIELDS as readonly string[]).includes(field))
				throw new Error(`${label}repo.environment.${field} is root-document only`);
			if (!(NATIVE_ENVIRONMENT_FIELDS as readonly string[]).includes(field))
				throw new Error(
					`${label}repo.environment has unknown field ${JSON.stringify(field)}; a nested document may declare ${NATIVE_ENVIRONMENT_FIELDS.join(", ")}`,
				);
		}
	}
	const templates = new Map<string, JsonObject>();
	if (environment.native_file_templates !== undefined) {
		const declared = object(environment.native_file_templates, `${label}repo.environment.native_file_templates`);
		for (const [name, template] of Object.entries(declared)) {
			if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(name))
				throw new Error(
					`${label}repo.environment.native_file_templates name ${JSON.stringify(name)} must be a simple template name`,
				);
			const templateObject = object(
				template,
				`${label}repo.environment.native_file_templates[${JSON.stringify(name)}]`,
			);
			validateDeclaration(templateObject, `${label}repo.environment.native_file_templates[${JSON.stringify(name)}]`, [
				"required_vars",
			]);
			templates.set(name, templateObject);
		}
	}
	if (environment.native_files !== undefined) object(environment.native_files, `${label}repo.environment.native_files`);
	if (environment.native_file_groups !== undefined && !Array.isArray(environment.native_file_groups))
		throw new Error(`${label}repo.environment.native_file_groups must be an array of group declarations`);
	return {
		order,
		directory,
		label,
		isRoot,
		environment,
		docs,
		templates,
		vars: parseVars(environment.native_file_vars, `${label}repo.environment.native_file_vars`),
		chain: [],
		effectiveTemplates: new Map(),
		effectiveVars: {},
		effectiveSite: undefined,
	};
}

interface ResolvedTemplate {
	format: NativeFileFormat | undefined;
	hasContent: boolean;
	content: unknown;
	vars: Record<string, string>;
	requiredVars: string[];
	derive: Record<string, DeriveSpec>;
	mode: number | undefined;
	commentPrefix: unknown;
	commentSuffix: unknown;
}

function resolveTemplate(name: string, scope: NativeScope, label: string, seen: string[] = []): ResolvedTemplate {
	if (seen.includes(name)) throw new Error(`${label} template cycle: ${[...seen, name].join(" -> ")}`);
	const declared = scope.effectiveTemplates.get(name);
	if (!declared)
		throw new Error(
			`${label} references unknown template ${JSON.stringify(name)}; declare it in repo.environment.native_file_templates in this document or an ancestor scope`,
		);
	const templateLabel = `native_file_templates[${JSON.stringify(name)}]`;
	const parent =
		declared.template !== undefined
			? resolveTemplate(declared.template as string, scope, label, [...seen, name])
			: undefined;
	const format = (declared.format as NativeFileFormat | undefined) ?? parent?.format;
	if (parent?.format && declared.format !== undefined && declared.format !== parent.format)
		throw new Error(
			`${templateLabel}.format ${JSON.stringify(declared.format)} conflicts with its parent template format ${JSON.stringify(parent.format)}`,
		);
	const hasContent = "content" in declared || (parent?.hasContent ?? false);
	const content =
		"content" in declared
			? parent?.hasContent
				? mergeContent(cloneJson(parent.content), declared.content)
				: cloneJson(declared.content)
			: parent?.content;
	const ownComment = declared.comment_prefix !== undefined || declared.comment_suffix !== undefined;
	return {
		format,
		hasContent,
		content,
		vars: { ...parent?.vars, ...parseVars(declared.vars, `${templateLabel}.vars`) },
		requiredVars: [
			...new Set([
				...(parent?.requiredVars ?? []),
				...parseRequiredVars(declared.required_vars, `${templateLabel}.required_vars`),
			]),
		],
		derive: { ...parent?.derive, ...parseDeriveSpecs(declared.derive, `${templateLabel}.derive`) },
		mode: validateNativeFileMode(declared.mode, templateLabel) ?? parent?.mode,
		commentPrefix: ownComment ? declared.comment_prefix : parent?.commentPrefix,
		commentSuffix: ownComment ? declared.comment_suffix : parent?.commentSuffix,
	};
}

function joinPosix(directory: string, relative: string): string {
	if (relative === ".") return directory;
	return directory ? `${directory}/${relative}` : relative;
}

async function assertDeriveSourceDirectory(root: string, relativeDirectory: string, label: string): Promise<void> {
	let current = root;
	for (const segment of relativeDirectory.split("/").filter(Boolean)) {
		current = join(current, segment);
		let meta: Awaited<ReturnType<typeof lstat>>;
		try {
			meta = await lstat(current);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT")
				throw new Error(`${label} derivation source ${JSON.stringify(relativeDirectory)} does not exist`);
			throw error;
		}
		if (meta.isSymbolicLink() || !meta.isDirectory())
			throw new Error(
				`${label} derivation source ${JSON.stringify(relativeDirectory)} passes through ${segment}, which is not a real directory; symlinked derivation sources are refused`,
			);
	}
}

interface DerivedEntry {
	key: string | undefined;
	value: unknown;
}

async function deriveEntries(
	root: string,
	file: string,
	target: string,
	spec: DeriveSpec,
	vars: Record<string, string>,
	label: string,
): Promise<DerivedEntry[]> {
	const specLabel = `${label}.derive[${JSON.stringify(target)}]`;
	const slash = file.lastIndexOf("/");
	const fileDirectory = slash === -1 ? "" : file.slice(0, slash);
	const entries: DerivedEntry[] = [];
	const render = (deriveVars: Record<string, string>): DerivedEntry => {
		const merged = { ...vars, ...deriveVars };
		return {
			key: spec.key === undefined ? undefined : substituteString(spec.key, merged, `${specLabel}.key`, true),
			value: substituteValue(cloneJson(spec.value), merged, `${specLabel}.value`, true),
		};
	};
	if (spec.files) {
		for (const source of spec.files) {
			const base = joinPosix(fileDirectory, source);
			await assertDeriveSourceDirectory(root, base, specLabel);
			const found: string[] = [];
			async function walk(relativeDirectory: string): Promise<void> {
				const absolute = relativeDirectory ? join(root, relativeDirectory) : root;
				const children = await readdir(absolute, { withFileTypes: true });
				for (const child of children.sort((a, b) => a.name.localeCompare(b.name))) {
					const childRelative = relativeDirectory ? `${relativeDirectory}/${child.name}` : child.name;
					if (child.isDirectory()) {
						if (child.name !== ".git" && child.name !== "node_modules") await walk(childRelative);
					} else if (child.isSymbolicLink()) {
						const meta = await lstat(join(root, childRelative));
						if (!meta.isFile())
							throw new Error(
								`${specLabel} derivation source contains symlinked directory ${childRelative}; symlinked derivation sources are refused`,
							);
						found.push(childRelative);
					} else if (child.isFile()) {
						found.push(childRelative);
					}
				}
			}
			await walk(base);
			const prefix = base ? base + "/" : "";
			for (const absoluteRelative of found) {
				const relative = absoluteRelative.slice(prefix.length);
				if (spec.exclude.some((pattern) => pattern.test(relative))) continue;
				let ext = "";
				if (spec.extensions) {
					const matches = spec.extensions
						.filter((extension) => relative.endsWith(extension))
						.sort((a, b) => b.length - a.length);
					if (matches.length === 0) continue;
					ext = matches[0] as string;
				} else {
					const dot = relative.lastIndexOf(".");
					const nameStart = relative.lastIndexOf("/") + 1;
					ext = dot > nameStart ? relative.slice(dot) : "";
				}
				const stem = ext ? relative.slice(0, -ext.length) : relative;
				const stemSlash = stem.lastIndexOf("/");
				const name = stemSlash === -1 ? stem : stem.slice(stemSlash + 1);
				const dir = stemSlash === -1 ? "" : stem.slice(0, stemSlash);
				const module = spec.index === "collapse" && name === "index" ? dir : stem;
				entries.push(
					render({
						file: relative,
						path: absoluteRelative.slice(fileDirectory ? fileDirectory.length + 1 : 0),
						module,
						subpath: module ? `/${module}` : "",
						name,
						dir,
						ext,
					}),
				);
			}
		}
	} else {
		for (const source of spec.dirs as string[]) {
			const base = joinPosix(fileDirectory, source);
			await assertDeriveSourceDirectory(root, base, specLabel);
			const absolute = base ? join(root, base) : root;
			const children = await readdir(absolute, { withFileTypes: true });
			for (const child of children.sort((a, b) => a.name.localeCompare(b.name))) {
				if (!child.isDirectory() || child.name === ".git" || child.name === "node_modules") continue;
				const path = joinPosix(source === "." ? "" : source, child.name);
				if (spec.exclude.some((pattern) => pattern.test(child.name) || pattern.test(path))) continue;
				entries.push(render({ dir: child.name, name: child.name, path, parent: source === "." ? "" : source }));
			}
		}
	}
	if (entries.length === 0)
		throw new Error(`${specLabel} derived no entries; the source is empty or every entry is excluded`);
	return entries;
}

async function applyDerive(
	root: string,
	file: string,
	content: unknown,
	specs: Record<string, DeriveSpec>,
	vars: Record<string, string>,
	label: string,
): Promise<unknown> {
	if (Object.keys(specs).length === 0) return content;
	if (!isPlainObject(content))
		throw new Error(`${label}.derive requires object content with a placeholder for each derived target`);
	for (const [target, spec] of Object.entries(specs)) {
		const segments = target.split(".");
		let parent: JsonObject = content;
		for (const segment of segments.slice(0, -1)) {
			const next = parent[segment];
			if (!isPlainObject(next))
				throw new Error(`${label}.derive target ${JSON.stringify(target)} has no object placeholder in the content`);
			parent = next;
		}
		const last = segments[segments.length - 1] as string;
		if (!(last in parent))
			throw new Error(
				`${label}.derive target ${JSON.stringify(target)} has no placeholder in the content; declare "${last}": {} (map) or [] (array) where the derived value belongs`,
			);
		const placeholder = parent[last];
		const entries = await deriveEntries(root, file, target, spec, vars, label);
		if (isPlainObject(placeholder)) {
			if (Object.keys(placeholder).length > 0)
				throw new Error(`${label}.derive target ${JSON.stringify(target)} placeholder must be an empty object {}`);
			if (spec.key === undefined)
				throw new Error(`${label}.derive[${JSON.stringify(target)}].key is required for a map placeholder {}`);
			const map: JsonObject = {};
			for (const entry of [...entries].sort((a, b) => (a.key as string).localeCompare(b.key as string))) {
				if (Object.hasOwn(map, entry.key as string))
					throw new Error(
						`${label}.derive[${JSON.stringify(target)}] derives duplicate key ${JSON.stringify(entry.key)}; exclude one source or change the key template`,
					);
				setOwn(map, entry.key as string, entry.value);
			}
			setOwn(parent, last, map);
		} else if (Array.isArray(placeholder)) {
			if (placeholder.length > 0)
				throw new Error(`${label}.derive target ${JSON.stringify(target)} placeholder must be an empty array []`);
			if (spec.key !== undefined)
				throw new Error(`${label}.derive[${JSON.stringify(target)}].key must be omitted for an array placeholder []`);
			setOwn(
				parent,
				last,
				entries.map((entry) => entry.value),
			);
		} else {
			throw new Error(`${label}.derive target ${JSON.stringify(target)} placeholder must be {} (map) or [] (array)`);
		}
	}
	return content;
}

/** Expand one group pattern; each `*` segment matches one existing directory. */
async function expandGroup(root: string, scope: NativeScope, group: JsonObject, label: string): Promise<string[]> {
	const pattern = group.paths;
	if (typeof pattern !== "string" || !pattern)
		throw new Error(`${label}.paths must be a pattern such as "plugins/*/tsconfig.json"`);
	if (pattern.includes("\\") || pattern.startsWith("/") || /^[A-Za-z]:/u.test(pattern))
		throw new Error(`${label}.paths must be a relative forward-slash pattern: ${pattern}`);
	const segments = pattern.split("/");
	if (segments.some((segment) => segment === "" || segment === "." || segment === ".."))
		throw new Error(`${label}.paths must not contain empty, "." or ".." segments: ${pattern}`);
	const last = segments[segments.length - 1] as string;
	if (last.includes("*") || last.includes("?"))
		throw new Error(`${label}.paths final segment must be a literal file name: ${pattern}`);
	for (const segment of segments.slice(0, -1))
		if (segment !== "*" && (segment.includes("*") || segment.includes("?")))
			throw new Error(`${label}.paths directory segments must be literal or a whole "*": ${pattern}`);
	let directories = [scope.directory];
	for (const segment of segments.slice(0, -1)) {
		const next: string[] = [];
		for (const directory of directories) {
			if (segment !== "*") {
				next.push(joinPosix(directory, segment));
				continue;
			}
			let children: Dirent<string>[];
			try {
				children = await readdir(directory ? join(root, directory) : root, { withFileTypes: true });
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
				throw error;
			}
			for (const child of children.sort((a, b) => a.name.localeCompare(b.name)))
				if (child.isDirectory() && child.name !== ".git" && child.name !== "node_modules")
					next.push(joinPosix(directory, child.name));
		}
		directories = next;
	}
	let matches = directories.map((directory) => joinPosix(directory, last)).sort();
	for (const match of matches) validateNativeFilePath(match, `${label}.paths match`);
	if (matches.length === 0)
		throw new Error(`${label}.paths ${JSON.stringify(pattern)} matches no directory; remove the stale group`);
	if (group.exclude !== undefined) {
		if (!Array.isArray(group.exclude)) throw new Error(`${label}.exclude must be an array of paths`);
		for (const excluded of group.exclude) {
			if (typeof excluded !== "string") throw new Error(`${label}.exclude entries must be paths`);
			validateNativeFilePath(excluded, `${label}.exclude entry`);
			const file = joinPosix(scope.directory, excluded);
			if (!matches.includes(file))
				throw new Error(
					`${label}.exclude entry ${JSON.stringify(excluded)} matches no grouped file; remove the stale exclusion`,
				);
			matches = matches.filter((match) => match !== file);
		}
		if (matches.length === 0)
			throw new Error(`${label}.paths ${JSON.stringify(pattern)} is fully excluded; remove the group`);
	}
	return matches;
}

async function renderDeclaration(root: string, file: string, layers: DeclarationLayer[]): Promise<NativeOutput> {
	const label = layers[layers.length - 1]?.label ?? file;
	const templateLayer = [...layers].reverse().find((layer) => layer.declared.template !== undefined);
	const template = templateLayer
		? resolveTemplate(templateLayer.declared.template as string, templateLayer.scope, templateLayer.label)
		: undefined;
	const layerFormats = new Set(layers.map((layer) => layer.declared.format).filter((format) => format !== undefined));
	if (layerFormats.size > 1)
		throw new Error(`${label} declarations disagree on format: ${[...layerFormats].join(", ")}`);
	const layerFormat = [...layerFormats][0] as NativeFileFormat | undefined;
	if (template?.format && layerFormat && template.format !== layerFormat)
		throw new Error(
			`${label}.format ${JSON.stringify(layerFormat)} conflicts with template format ${JSON.stringify(template.format)}`,
		);
	const format = layerFormat ?? template?.format;
	if (!format)
		throw new Error(`${label}.format is required when neither the declaration nor its template declares one`);
	for (const layer of layers)
		if (
			format !== "text" &&
			(layer.declared.comment_prefix !== undefined || layer.declared.comment_suffix !== undefined)
		)
			throw new Error(
				`${layer.label} has unknown field ${JSON.stringify(layer.declared.comment_prefix !== undefined ? "comment_prefix" : "comment_suffix")}`,
			);
	if (template && format !== "text" && (template.commentPrefix !== undefined || template.commentSuffix !== undefined))
		throw new Error(`${label} template declares comment_prefix/comment_suffix for a non-text format`);

	let hasContent = template?.hasContent ?? false;
	let content: unknown = template?.hasContent ? cloneJson(template.content) : undefined;
	for (const layer of layers) {
		if (!("content" in layer.declared)) continue;
		content = hasContent ? mergeContent(content, layer.declared.content) : cloneJson(layer.declared.content);
		hasContent = true;
	}
	if (!hasContent)
		throw new Error(`${label}.content is required when neither the declaration nor its template declares content`);

	const nearestScope = layers[layers.length - 1]?.scope as NativeScope;
	const layerVars: Record<string, string> = {};
	for (const layer of layers) Object.assign(layerVars, parseVars(layer.declared.vars, `${layer.label}.vars`));
	const rawVars: Record<string, string> = {
		...template?.vars,
		...nearestScope.effectiveVars,
		...layerVars,
	};
	const slash = file.lastIndexOf("/");
	const parent = slash === -1 ? "" : file.slice(0, slash);
	const parentSlash = parent.lastIndexOf("/");
	const automatic: Record<string, string> = {
		dir: parentSlash === -1 ? parent : parent.slice(parentSlash + 1),
		parent,
		path: file,
	};
	const vars = resolveVars(rawVars, automatic, label);
	const derive: Record<string, DeriveSpec> = { ...template?.derive };
	for (const layer of layers) Object.assign(derive, parseDeriveSpecs(layer.declared.derive, `${layer.label}.derive`));

	const substitutionActive =
		template !== undefined || Object.keys(rawVars).length > 0 || Object.keys(derive).length > 0;
	if (substitutionActive) {
		const contentPlaceholders = placeholdersIn(content);
		for (const required of template?.requiredVars ?? []) {
			if (!(required in rawVars) && !(required in automatic))
				throw new Error(
					`${label} template requires variable \${${required}} that no layer provides; declare it in vars, native_file_vars, or the template defaults`,
				);
		}
		const consumed = new Set(contentPlaceholders);
		for (const spec of Object.values(derive)) {
			if (spec.key) placeholdersIn(spec.key, consumed);
			placeholdersIn(spec.value, consumed);
		}
		// Variables referenced by consumed variables are consumed transitively.
		let grew = true;
		while (grew) {
			grew = false;
			for (const name of [...consumed]) {
				if (!(name in rawVars)) continue;
				for (const reference of placeholdersIn(rawVars[name]))
					if (!consumed.has(reference)) {
						consumed.add(reference);
						grew = true;
					}
			}
		}
		for (const name of Object.keys(layerVars))
			if (!consumed.has(name))
				throw new Error(
					`${label}.vars.${name} is never used by the template, content, or derivation; remove it or fix the placeholder name`,
				);
		content = substituteValue(content, vars, label, false);
	}
	content = await applyDerive(root, file, content, derive, vars, label);

	let mode = template?.mode;
	let commentPrefix = template?.commentPrefix;
	let commentSuffix = template?.commentSuffix;
	for (const layer of layers) {
		mode = validateNativeFileMode(layer.declared.mode, layer.label) ?? mode;
		if (layer.declared.comment_prefix !== undefined || layer.declared.comment_suffix !== undefined) {
			commentPrefix = layer.declared.comment_prefix;
			commentSuffix = layer.declared.comment_suffix;
		}
	}
	return renderFormat(format, content, mode, label, commentPrefix, commentSuffix);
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
	/**
	 * Opt-in `repo.environment.materialize_only`: declared native files are
	 * materialized locally/CI only and must not be tracked in the repository.
	 */
	materializeOnly: boolean;
}

/**
 * Build the projection plan from every configuration document in the
 * repository: the root document (`repo.dfconfig`/`config.dfconfig`/`.dfconfig`,
 * JSON or YAML) plus every nested `*.dfconfig` scope document discovered in
 * the tree (for example `packages/lib/package.dfconfig`, either syntax).
 * Nested declarations are relative to their document's directory and inherit
 * templates, shared variables and site metadata from ancestor scopes; a file
 * declared in several scopes merges layer by layer, nearest last.
 * `materialize_only`, `native_file_inventory` and
 * `dfconfig_discovery_exclude` are root-document declarations.
 *
 * No declaration anywhere means no ownership: native tool files stay
 * entirely user-managed.
 */
async function nativePlan(root: string): Promise<NativePlan> {
	const rootPath = resolveConfigDocumentPath(root);
	const rootDocument =
		rootPath === undefined ? undefined : parseConfigDocument(await readFile(rootPath, "utf8"), rootPath);
	const scopes: NativeScope[] = [];
	let rootScope: NativeScope | undefined;
	if (rootDocument !== undefined) {
		rootScope = parseScope(rootDocument, "", "", true, 0);
		scopes.push(rootScope);
	}

	const excludePatterns: RegExp[] = [];
	const rawExclude = rootScope?.environment.dfconfig_discovery_exclude;
	if (rawExclude !== undefined) {
		const label = "repo.environment.dfconfig_discovery_exclude";
		if (!Array.isArray(rawExclude)) throw new Error(`${label} must be an array of glob patterns`);
		rawExclude.forEach((pattern, index) => {
			if (typeof pattern !== "string") throw new Error(`${label}[${index}] must be a string`);
			excludePatterns.push(globToRegExp(pattern, `${label}[${index}]`));
		});
	}
	const discovered = discoverNestedConfigDocuments(root, rootPath);
	const excludeMatched = new Set<number>();
	const nestedDocuments = discovered.filter((document) => {
		let excluded = false;
		excludePatterns.forEach((pattern, index) => {
			if (pattern.test(document.relativePath)) {
				excluded = true;
				excludeMatched.add(index);
			}
		});
		return !excluded;
	});
	excludePatterns.forEach((_pattern, index) => {
		if (!excludeMatched.has(index))
			throw new Error(
				`repo.environment.dfconfig_discovery_exclude[${index}] ${JSON.stringify((rawExclude as string[])[index])} matches no nested dfconfig document; remove the stale exclusion`,
			);
	});
	for (const document of nestedDocuments) {
		const parsed = parseConfigDocument(await readFile(document.path, "utf8"), document.path);
		scopes.push(parseScope(parsed, document.directory, `${document.relativePath} `, false, scopes.length));
	}
	if (scopes.length === 0) return { outputs: new Map(), materializeOnly: false };

	// Inheritance chains: root document, then ancestor nested scopes
	// (shallower first), then the scope itself. A nested document at the
	// repository root scopes only root-level files, so it is not an ancestor
	// of deeper scopes.
	for (const scope of scopes) {
		scope.chain = scopes.filter(
			(candidate) =>
				candidate.order <= scope.order &&
				(candidate.isRoot ||
					candidate === scope ||
					(candidate.directory !== "" &&
						(scope.directory === candidate.directory || scope.directory.startsWith(candidate.directory + "/")))),
		);
		for (const ancestor of scope.chain) {
			for (const [name, template] of ancestor.templates) scope.effectiveTemplates.set(name, template);
			Object.assign(scope.effectiveVars, ancestor.vars);
			if (isPlainObject(ancestor.docs.site)) scope.effectiveSite = { ...scope.effectiveSite, ...ancestor.docs.site };
		}
		// Every declared template must resolve in its defining scope, used or
		// not: a broken template is a configuration error, not dead text.
		for (const name of scope.templates.keys())
			resolveTemplate(name, scope, `${scope.label}repo.environment.native_file_templates`);
	}

	const configDocuments = new Set<string>(nestedDocuments.map((document) => document.relativePath));
	if (rootPath !== undefined) {
		const relativeRoot = rootPath.startsWith(resolve(root) + "/")
			? rootPath.slice(resolve(root).length + 1).replaceAll("\\", "/")
			: undefined;
		if (relativeRoot) configDocuments.add(relativeRoot);
	}

	const outputs = new Map<string, NativeOutput>();
	const claim = (file: string, output: NativeOutput) => {
		for (const existing of outputs.keys()) {
			if (existing === file) throw new Error(`Native file ${file} is declared twice; one projection owns each file`);
			if (existing.toLowerCase() === file.toLowerCase())
				throw new Error(`Native files ${existing} and ${file} collide on case-insensitive filesystems`);
		}
		outputs.set(file, output);
	};

	// Legacy single-purpose projections, per scope: a nested document's
	// native_pyproject generates that directory's pyproject.toml, and its
	// documentation projection inherits site metadata from ancestors.
	for (const scope of scopes) {
		if (scope.environment.native_pyproject !== undefined)
			claim(joinPosix(scope.directory, "pyproject.toml"), {
				content: renderPyproject(scope.environment.native_pyproject),
			});
		if (scope.docs.native_properdocs !== undefined && scope.docs.native_mkdocs !== undefined)
			throw new Error(
				`${scope.label}declare only one documentation tool projection: docs.native_properdocs or docs.native_mkdocs`,
			);
		if (scope.docs.native_properdocs !== undefined)
			claim(joinPosix(scope.directory, "properdocs.yml"), {
				content: renderProperdocs(scope.docs.native_properdocs, scope.effectiveSite),
			});
		if (scope.docs.native_mkdocs !== undefined)
			claim(joinPosix(scope.directory, "mkdocs.yml"), {
				content: renderMkdocs(scope.docs.native_mkdocs, scope.effectiveSite),
			});
	}

	const layersByFile = new Map<string, DeclarationLayer[]>();
	const addLayer = (file: string, layer: DeclarationLayer) => {
		validateNativeFilePath(file, "native file path");
		if (configDocuments.has(file))
			throw new Error(`Native file ${file} is a configuration document itself; it cannot project over itself`);
		const layers = layersByFile.get(file) ?? [];
		layers.push(layer);
		layersByFile.set(file, layers);
	};
	const groupClaims = new Map<string, NativeScope>();
	for (const scope of scopes) {
		const groups = (scope.environment.native_file_groups as unknown[] | undefined) ?? [];
		for (const [index, rawGroup] of groups.entries()) {
			const label = `${scope.label}repo.environment.native_file_groups[${index}]`;
			const group = object(rawGroup, label);
			validateDeclaration(group, label, ["paths", "exclude"]);
			for (const file of await expandGroup(root, scope, group, label)) {
				const claimedBy = groupClaims.get(file);
				if (claimedBy === scope)
					throw new Error(
						`Native file ${file} is claimed by two native_file_groups in ${scope.label || "the root document"}; one group owns each file per scope`,
					);
				groupClaims.set(file, scope);
				addLayer(file, { scope, kind: "group", label, declared: group });
			}
		}
		const files =
			scope.environment.native_files === undefined
				? {}
				: object(scope.environment.native_files, `${scope.label}repo.environment.native_files`);
		for (const relativeFile of Object.keys(files).sort()) {
			validateNativeFilePath(relativeFile, `${scope.label}repo.environment.native_files key`);
			const label = `${scope.label}repo.environment.native_files[${JSON.stringify(relativeFile)}]`;
			const declared = object(files[relativeFile], label);
			validateDeclaration(declared, label);
			addLayer(joinPosix(scope.directory, relativeFile), { scope, kind: "file", label, declared });
		}
	}
	for (const file of [...layersByFile.keys()].sort()) {
		const layers = (layersByFile.get(file) as DeclarationLayer[]).sort(
			(a, b) => a.scope.order - b.scope.order || (a.kind === b.kind ? 0 : a.kind === "group" ? -1 : 1),
		);
		claim(file, await renderDeclaration(root, file, layers));
	}

	if (
		rootScope?.environment.materialize_only !== undefined &&
		typeof rootScope.environment.materialize_only !== "boolean"
	)
		throw new Error("repo.environment.materialize_only must be a boolean when declared");
	const materializeOnly = rootScope?.environment.materialize_only === true;
	const inventory = parseInventory(rootScope?.environment.native_file_inventory);
	if (inventory) {
		for (const exception of inventory.exceptions.keys()) {
			for (const declared of outputs.keys())
				if (declared.toLowerCase() === exception.toLowerCase())
					throw new Error(
						`Native file ${exception} is both declared and a native_file_inventory exception; keep exactly one`,
					);
		}
	}
	return { outputs, inventory, materializeOnly };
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

async function inspect(
	root: string,
	file: string,
	expected: NativeOutput,
	tracked: Set<string> | null,
	materializeOnly: boolean,
): Promise<Inspection> {
	// Materialize-only is about repository membership, not bytes: a tracked
	// declared file violates it even when its content happens to be exact, and
	// even when the working-tree copy was deleted but the index entry remains.
	if (materializeOnly && tracked?.has(file)) return { state: "tracked", modeDrift: false };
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
	// Differing content. In a checkout, tracking decides ownership: an
	// untracked declared file is a materialized projection and is rewritten;
	// a tracked one is source and is never overwritten. Outside a checkout
	// there is no tracking signal, so only an untouched previously sealed
	// output may be rewritten (unsealed); anything else is refused.
	if (tracked !== null) return { state: tracked.has(file) ? "unmanaged" : "outdated", modeDrift };
	const match = MARKER.exec(existing);
	if (!match) return { state: "unmanaged", modeDrift };
	const body = existing.slice(match[0].length);
	const digest = createHash("sha256")
		.update((match[1] ?? "") + body)
		.digest("hex");
	return { state: digest === (match[3] ?? match[6]) ? "outdated" : "modified", modeDrift };
}

/**
 * Files tracked by git when the root is inside a checkout, as
 * repository-relative POSIX paths; `null` when it is not a checkout, which
 * is the signal that tracking-based ownership does not apply.
 */
async function trackedFiles(root: string): Promise<Set<string> | null> {
	return new Promise((resolvePromise) => {
		execFile(
			"git",
			["-c", "core.hooksPath=/dev/null", "-C", root, "ls-files", "-z"],
			{ maxBuffer: 64 * 1024 * 1024 },
			(error, stdout) => {
				if (error) resolvePromise(null);
				else resolvePromise(new Set(stdout.split("\0").filter(Boolean)));
			},
		);
	});
}

/** Filesystem walk fallback outside a checkout: skips `.git` and `node_modules`, never follows symlinked directories. */
async function walkRepositoryFiles(root: string): Promise<string[]> {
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
async function undeclaredFiles(root: string, plan: NativePlan, tracked: Set<string> | null): Promise<string[]> {
	if (!plan.inventory) return [];
	const { include, exceptions } = plan.inventory;
	const repositoryFiles = tracked !== null ? [...tracked] : await walkRepositoryFiles(root);
	const matched = repositoryFiles.filter((file) => include.some((pattern) => pattern.test(file)));
	for (const exception of exceptions.keys())
		if (!matched.includes(exception))
			throw new Error(
				`repo.environment.native_file_inventory exception ${exception} matches no tracked included file; remove the stale exception`,
			);
	return matched.filter((file) => !plan.outputs.has(file) && !exceptions.has(file)).sort();
}

const DRIFT_MESSAGES: Record<Exclude<NativeConfigState, "in_sync">, string> = {
	missing: "declared in repo.dfconfig but missing; run df ci native-config --write",
	outdated: "stale materialized file; run df ci native-config --write",
	modified:
		"previously generated file was edited; move the change into repo.dfconfig, then remove the file and re-run with --write",
	unmanaged:
		"differs from repo.dfconfig and is tracked in git or not a previously generated file; review it, then remove it from the repo and re-run with --write to materialize",
	undeclared:
		"matches a native_file_inventory include pattern but is neither declared in native_files nor a named exception",
	tracked:
		"generated file tracked in git, but repo.environment.materialize_only is true: dfconfig is canonical and this file is materialized locally/CI only; remove it from the repo (git rm --cached) and gitignore it",
};

/**
 * Safe, idempotent materialization. Missing files and stale materialized
 * (untracked, or previously sealed outside a checkout) files may be written
 * with exact rendered content. Tracked differing files, hand-edited sealed
 * files outside a checkout, symlinks, and — under `materialize_only` — any
 * tracked declared file are never overwritten or silently accepted; a mixed
 * safe/unsafe set writes nothing. In check mode every mismatch is visible to
 * CI as a non-green status.
 */
export async function reconcileNativeConfigs(root: string, write = false): Promise<NativeConfigStatus[]> {
	const plan = await nativePlan(root);
	const tracked = plan.outputs.size > 0 || plan.inventory ? await trackedFiles(root) : null;
	const planned = await Promise.all(
		[...plan.outputs].map(async ([file, output]) => ({
			file,
			output,
			...(await inspect(root, file, output, tracked, plan.materializeOnly)),
		})),
	);
	const undeclared = await undeclaredFiles(root, plan, tracked);
	// A mixed safe/unsafe update is an all-or-nothing refusal. Do not generate one
	// file while leaving another declaration or inventory entry in conflict.
	const blocked =
		undeclared.length > 0 ||
		planned.some((entry) => entry.state === "unmanaged" || entry.state === "modified" || entry.state === "tracked");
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

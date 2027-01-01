import { type Dirent, existsSync, lstatSync, readdirSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { parse as parseYaml } from "yaml";

/** Recognized semantic blocks in a DarkFactory combined configuration document. */
export type DarkFactoryConfigBlock = "repo" | "docs" | "providers" | "plugins";

/**
 * The DarkFactory directory holding plugins, skills and the configuration document, relative to the
 * repository root and normalized to forward slashes without a leading `./` or trailing slash.
 *
 * `DF_CONFIG_DIR` is the single place this is decided, so a repository that keeps its configuration
 * under another name does not need a code change to have its plugins found alongside it. Anything
 * that reaches into the DarkFactory directory reads it from here rather than repeating the
 * environment lookup, which is how three copies of this logic drifted apart.
 */
export function darkFactoryDirectory(env: Readonly<Record<string, string | undefined>> = process.env): string {
	return (env.DF_CONFIG_DIR?.trim() || ".agents").replaceAll("\\", "/").replace(/^\.\//u, "").replace(/\/$/u, "");
}

/** JSON/YAML document containing DarkFactory configuration blocks. */
export interface DarkFactoryConfigDocument {
	repo?: unknown;
	docs?: unknown;
	providers?: unknown;
	plugins?: unknown;
	[key: string]: unknown;
}

/** Resolves the single combined DarkFactory configuration document selected for a repository. */
export function resolveConfigDocumentPath(
	root: string,
	env: Readonly<Record<string, string | undefined>> = process.env,
): string | undefined {
	const repositoryRoot = resolve(root);
	const configDirectory = resolve(repositoryRoot, darkFactoryDirectory(env));
	const candidatesIn = (directory: string): string[] =>
		["repo.dfconfig", "config.dfconfig", ".dfconfig"]
			.map((name) => join(directory, name))
			.filter((path) => existsSync(path));
	const rootCandidates = candidatesIn(repositoryRoot);
	const folderCandidates =
		configDirectory === repositoryRoot || !existsSync(configDirectory) ? [] : candidatesIn(configDirectory);

	if (rootCandidates.length > 0 && folderCandidates.length > 0) {
		throw new Error(
			`Ambiguous DarkFactory configuration: candidates exist in both the repository root (${rootCandidates.join(", ")}) and ${configDirectory} (${folderCandidates.join(", ")}); remove all but one config.dfconfig, repo.dfconfig, or .dfconfig location.`,
		);
	}
	const candidates = rootCandidates.length > 0 ? rootCandidates : folderCandidates;
	if (candidates.length > 1) {
		const scope = rootCandidates.length > 0 ? repositoryRoot : configDirectory;
		throw new Error(
			`Ambiguous DarkFactory configuration aliases in ${scope}: ${candidates.join(", ")}; keep only repo.dfconfig, config.dfconfig, or .dfconfig.`,
		);
	}
	return candidates[0];
}

/**
 * One nested `*.dfconfig` document discovered below the repository root, for
 * example `packages/lib/package.dfconfig`. `directory` is the
 * repository-relative POSIX directory the document scopes ("" at the root);
 * declarations inside it are relative to that directory and inherit from the
 * root document and any ancestor nested documents.
 */
export interface NestedConfigDocument {
	/** Absolute path of the document. */
	path: string;
	/** Repository-relative POSIX path of the document. */
	relativePath: string;
	/** Repository-relative POSIX directory the document scopes; "" at the root. */
	directory: string;
}

/**
 * Discover every nested `*.dfconfig` document in a repository, in
 * ancestor-before-descendant order (shallower directory first, then path), so
 * callers can build inheritance chains by directory ancestry. The root
 * document itself is excluded; any other `*.dfconfig` file is a nested scope
 * document, whatever its basename (`package.dfconfig`, `repo.dfconfig` in a
 * subdirectory, `.dfconfig`, …). `.git` and `node_modules` are never entered,
 * symlinked directories are never followed, and a symlinked `*.dfconfig`
 * file is refused rather than read through: configuration must live in the
 * repository it configures.
 */
export function discoverNestedConfigDocuments(root: string, rootDocumentPath?: string): NestedConfigDocument[] {
	const repositoryRoot = resolve(root);
	const excluded = rootDocumentPath === undefined ? undefined : resolve(rootDocumentPath);
	const found: NestedConfigDocument[] = [];
	function walk(directory: string): void {
		let entries: Dirent<string>[];
		try {
			entries = readdirSync(directory, { withFileTypes: true });
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
			throw error;
		}
		for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
			const path = join(directory, entry.name);
			if (entry.isDirectory()) {
				if (entry.name !== ".git" && entry.name !== "node_modules") walk(path);
				continue;
			}
			if (!entry.name.endsWith(".dfconfig")) continue;
			if (excluded !== undefined && resolve(path) === excluded) continue;
			if (entry.isSymbolicLink() || !lstatSync(path).isFile())
				throw new Error(
					`Nested DarkFactory configuration ${relative(repositoryRoot, path)} is not a regular file; symlinked configuration is refused.`,
				);
			const relativePath = relative(repositoryRoot, path).replaceAll("\\", "/");
			const slash = relativePath.lastIndexOf("/");
			found.push({ path, relativePath, directory: slash === -1 ? "" : relativePath.slice(0, slash) });
		}
	}
	walk(repositoryRoot);
	const depth = (document: NestedConfigDocument): number =>
		document.directory === "" ? 0 : document.directory.split("/").length;
	return found.sort((a, b) => depth(a) - depth(b) || a.relativePath.localeCompare(b.relativePath));
}

/**
 * Parses one DarkFactory configuration document. Both JSON and YAML syntax
 * are accepted in every `*.dfconfig` file, root or nested, and documents of
 * either syntax inherit from each other freely: JSON is a subset of YAML, so
 * one YAML 1.2 parser reads both. Parsing fails closed: duplicate mapping
 * keys, multiple documents, tabs in indentation and any other syntax error
 * are rejected, never partially read. YAML anchors, aliases and merge keys
 * are resolved by the parser. The document must contain one object.
 */
export function parseConfigDocument(source: string, path: string): DarkFactoryConfigDocument {
	let value: unknown;
	try {
		value = parseYaml(source, { uniqueKeys: true, merge: true }) as unknown;
	} catch (error) {
		throw new Error(`Invalid DarkFactory configuration (JSON or YAML) at ${path}: ${String(error)}`);
	}
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		throw new Error(`DarkFactory configuration at ${path} must contain an object.`);
	}
	return value as DarkFactoryConfigDocument;
}

/** Selects one recognized semantic block from a combined configuration document. */
export function configBlock(
	document: DarkFactoryConfigDocument,
	block: DarkFactoryConfigBlock,
	path: string,
): Record<string, unknown> | undefined {
	const value = document[block];
	if (value === undefined || value === null) return undefined;
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		throw new Error(`DarkFactory configuration block ${block} at ${path} must contain an object.`);
	}
	return value as Record<string, unknown>;
}

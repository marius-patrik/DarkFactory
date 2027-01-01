import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	configBlock,
	discoverNestedConfigDocuments,
	parseConfigDocument,
	resolveConfigDocumentPath,
} from "../../../../../packages/protocol/src/config-document.ts";

const roots: string[] = [];

async function fixture(): Promise<string> {
	const root = await mkdtemp(join(tmpdir(), "df-config-document-"));
	roots.push(root);
	return root;
}

async function writeConfig(root: string, relative: string, blocks: Record<string, unknown> = {}): Promise<string> {
	const path = join(root, relative);
	await mkdir(join(path, ".."), { recursive: true });
	await writeFile(path, JSON.stringify(blocks), "utf8");
	return path;
}

afterEach(async () => {
	for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

describe("combined DarkFactory configuration", () => {
	test("selects canonical root repo.dfconfig", async () => {
		const root = await fixture();
		const expected = await writeConfig(root, "repo.dfconfig");
		expect(resolveConfigDocumentPath(root, {})).toBe(expected);
	});

	test("accepts root config.dfconfig as the same logical document", async () => {
		const root = await fixture();
		const expected = await writeConfig(root, "config.dfconfig");
		expect(resolveConfigDocumentPath(root, {})).toBe(expected);
	});

	test("accepts the empty-basename root alias", async () => {
		const root = await fixture();
		const expected = await writeConfig(root, ".dfconfig");
		expect(resolveConfigDocumentPath(root, {})).toBe(expected);
	});

	test("uses a custom DF_CONFIG_DIR", async () => {
		const root = await fixture();
		const expected = await writeConfig(root, "configuration/repo.dfconfig");
		expect(resolveConfigDocumentPath(root, { DF_CONFIG_DIR: "configuration" })).toBe(expected);
	});

	test("falls back to the default .agents directory", async () => {
		const root = await fixture();
		const expected = await writeConfig(root, ".agents/config.dfconfig");
		expect(resolveConfigDocumentPath(root, {})).toBe(expected);
	});

	test("rejects duplicate aliases in one scope", async () => {
		const root = await fixture();
		await writeConfig(root, "repo.dfconfig");
		await writeConfig(root, "config.dfconfig");
		await writeConfig(root, ".dfconfig");
		expect(() => resolveConfigDocumentPath(root, {})).toThrow("Ambiguous DarkFactory configuration aliases");
	});

	test("rejects root and folder candidates together", async () => {
		const root = await fixture();
		await writeConfig(root, "repo.dfconfig");
		await writeConfig(root, ".agents/config.dfconfig");
		expect(() => resolveConfigDocumentPath(root, {})).toThrow("candidates exist in both the repository root");
	});

	test("does not accept legacy .df configuration paths", async () => {
		const root = await fixture();
		await writeConfig(root, "repo.df");
		await writeConfig(root, "config.df");
		expect(resolveConfigDocumentPath(root, {})).toBeUndefined();
	});

	test("resolves the same combined document for every supported filename", async () => {
		const blocks = {
			repo: { identity: { repo: "example" } },
			docs: { version: 1, home: "README.md" },
			providers: { defaultChain: "example/model@default" },
		};
		for (const filename of ["repo.dfconfig", "config.dfconfig", ".dfconfig"]) {
			const root = await fixture();
			const expected = await writeConfig(root, filename, blocks);
			expect(resolveConfigDocumentPath(root, {})).toBe(expected);
			const document = parseConfigDocument(await readFile(expected, "utf8"), expected);
			expect(configBlock(document, "repo", expected)).toEqual(blocks.repo);
			expect(configBlock(document, "docs", expected)).toEqual(blocks.docs);
			expect(configBlock(document, "providers", expected)).toEqual(blocks.providers);
		}
	});

	test("consumers select repo, docs, and providers independently", () => {
		const document = parseConfigDocument(
			JSON.stringify({
				repo: { identity: { repo: "example" } },
				docs: { version: 1, home: "README.md" },
				providers: { defaultChain: "example/model@default" },
			}),
			"repo.dfconfig",
		);
		expect(configBlock(document, "repo", "repo.dfconfig")).toEqual({ identity: { repo: "example" } });
		expect(configBlock(document, "docs", "repo.dfconfig")).toEqual({ version: 1, home: "README.md" });
		expect(configBlock(document, "providers", "repo.dfconfig")).toEqual({
			defaultChain: "example/model@default",
		});
	});
});

describe("JSON and YAML configuration documents", () => {
	test("parses YAML and JSON syntax to the same document", () => {
		const yaml = [
			"repo:",
			"  identity:",
			"    repo: example",
			"  environment:",
			"    materialize_only: true",
			"    native_files:",
			"      package.json:",
			"        format: json",
			"        content: { name: example, private: true }",
			"docs:",
			"  site: { name: Example }",
			"",
		].join("\n");
		const json = JSON.stringify({
			repo: {
				identity: { repo: "example" },
				environment: {
					materialize_only: true,
					native_files: { "package.json": { format: "json", content: { name: "example", private: true } } },
				},
			},
			docs: { site: { name: "Example" } },
		});
		expect(parseConfigDocument(yaml, "repo.dfconfig")).toEqual(parseConfigDocument(json, "repo.dfconfig"));
		// YAML 1.2 scalars: "on"/"yes" stay strings, dates stay strings.
		expect(parseConfigDocument("on: yes\ndate: 2027-01-01\n", "x.dfconfig")).toEqual({
			on: "yes",
			date: "2027-01-01",
		});
	});

	test("resolves YAML anchors, aliases and merge keys", () => {
		const document = parseConfigDocument(
			"base: &base\n  format: json\n  content: { private: true }\nchild:\n  <<: *base\n  content: { private: false }\n",
			"repo.dfconfig",
		);
		expect(document.child).toEqual({ format: "json", content: { private: false } });
	});

	test("fails closed on invalid documents in either syntax", () => {
		for (const source of [
			"repo: [unclosed\n",
			"a: 1\na: 2\n", // duplicate YAML keys
			'{"a": 1, "a": 2}', // duplicate JSON keys
			"a: 1\n---\nb: 2\n", // multiple documents
			"a:\n\tb: 1\n", // tab indentation
			"",
			"just a scalar\n",
			"- a\n- list\n",
			"{not json or yaml: [}",
		]) {
			expect(() => parseConfigDocument(source, "repo.dfconfig")).toThrow(
				/Invalid DarkFactory configuration|must contain an object/u,
			);
		}
	});
});

describe("nested dfconfig discovery", () => {
	test("discovers nested documents ancestor-first, excluding the root document", async () => {
		const root = await fixture();
		const rootDocument = await writeConfig(root, "repo.dfconfig");
		await writeConfig(root, "packages/package.dfconfig");
		await writeConfig(root, "packages/lib/package.dfconfig");
		await writeConfig(root, "plugins/vector/package.dfconfig");
		await writeConfig(root, "node_modules/dep/package.dfconfig");
		await writeConfig(root, ".git/package.dfconfig");
		const discovered = discoverNestedConfigDocuments(root, rootDocument);
		expect(discovered.map((document) => document.relativePath)).toEqual([
			"packages/package.dfconfig",
			"packages/lib/package.dfconfig",
			"plugins/vector/package.dfconfig",
		]);
		expect(discovered.map((document) => document.directory)).toEqual(["packages", "packages/lib", "plugins/vector"]);
	});

	test("refuses a symlinked nested document", async () => {
		const root = await fixture();
		const target = await writeConfig(root, "elsewhere.dfconfig");
		await mkdir(join(root, "packages/lib"), { recursive: true });
		await symlink(target, join(root, "packages/lib/package.dfconfig"));
		expect(() => discoverNestedConfigDocuments(root)).toThrow("symlinked configuration is refused");
	});
});

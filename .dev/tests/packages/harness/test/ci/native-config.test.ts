import { afterEach, describe, expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { runCiCli } from "../../../../../../apps/cli/src/ci.ts";
import {
	reconcileNativeConfigs,
	renderMkdocs,
	renderNativeFile,
	renderProperdocs,
	renderPyproject,
} from "../../../../../../packages/github/src/ci/native-config.ts";

const execFileAsync = promisify(execFile);

const roots: string[] = [];
async function fixture() {
	const root = await mkdtemp(join(tmpdir(), "df-native-config-"));
	roots.push(root);
	const config = {
		repo: {
			environment: {
				native_pyproject: {
					"build-system": {
						requires: ["setuptools>=69", "setuptools-scm>=8"],
						"build-backend": "setuptools.build_meta",
					},
					project: {
						name: "chesswithquests",
						dynamic: ["version"],
						"requires-python": ">=3.10",
						dependencies: [],
						authors: [{ name: "marius-patrik" }],
						urls: { Homepage: "https://example.com" },
						"gui-scripts": { chesswithquests: "engine.app:main" },
						"entry-points": { "boardgameswithquests.games": { chess: "chess", checkers: "checkers" } },
					},
					tool: {
						setuptools_scm: {},
						setuptools: {
							"package-dir": { "": "packages" },
							packages: { find: { where: ["packages"], include: ["engine*", "chess*", "checkers*"] } },
							"package-data": { chess: ["config.json"], checkers: ["config.json"] },
						},
						pytest: { ini_options: { testpaths: ["tests"], pythonpath: ["packages", "."] } },
						black: {
							"line-length": 100,
							"target-version": ["py310", "py311"],
							"extend-exclude": "/(\\.git|dist)/",
						},
					},
				},
			},
		},
		docs: {
			site: { name: "BoardGamesWithQuests", description: "A generated documentation site" },
			native_properdocs: {
				theme: { name: null, custom_dir: ".github/docs-ui" },
				hooks: [".dev/scripts/.github/scripts/docs_hooks.py"],
				markdown_extensions: ["admonition", { toc: { permalink: true, toc_depth: "2-4" } }],
				plugins: [
					"search",
					{ mkdocstrings: { handlers: { python: { paths: [], options: { docstring_style: "google" } } } } },
				],
			},
		},
		providers: {},
	};
	await writeFile(join(root, "repo.dfconfig"), JSON.stringify(config, null, 2));
	return { root, config };
}
afterEach(async () => {
	await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("native tool configuration from the canonical repository document", () => {
	test("renders installable Python package metadata with nested entry points and package data", async () => {
		const { config } = await fixture();
		const toml = renderPyproject(config.repo.environment.native_pyproject);
		const parsed = Bun.TOML.parse(toml) as Record<string, any>;
		expect(parsed["build-system"].requires).toEqual(["setuptools>=69", "setuptools-scm>=8"]);
		expect(parsed.project.dynamic).toEqual(["version"]);
		expect(parsed.project.authors).toEqual([{ name: "marius-patrik" }]);
		expect(parsed.project["gui-scripts"].chesswithquests).toBe("engine.app:main");
		expect(parsed.project["entry-points"]["boardgameswithquests.games"].chess).toBe("chess");
		expect(parsed.tool.setuptools_scm).toEqual({});
		expect(parsed.tool.setuptools["package-dir"][""]).toBe("packages");
		expect(parsed.tool.setuptools.packages.find.where).toEqual(["packages"]);
		expect(parsed.tool.setuptools["package-data"].chess).toEqual(["config.json"]);
		expect(parsed.tool.pytest.ini_options.pythonpath).toEqual(["packages", "."]);
		expect(parsed.tool.black["extend-exclude"]).toBe("/(\\.git|dist)/");
	});

	test("preserves ProperDocs hook, theme, Markdown extension, mkdocstrings and site metadata", async () => {
		const { config } = await fixture();
		const source = renderProperdocs(config.docs.native_properdocs, config.docs.site);
		const parsed = Bun.YAML.parse(source) as Record<string, any>;
		expect(parsed.site_name).toBe("BoardGamesWithQuests");
		expect(parsed.site_description).toBe("A generated documentation site");
		expect(parsed.theme.custom_dir).toBe(".github/docs-ui");
		expect(parsed.hooks).toEqual([".dev/scripts/.github/scripts/docs_hooks.py"]);
		expect(parsed.markdown_extensions[1].toc.toc_depth).toBe("2-4");
		expect(parsed.plugins[1].mkdocstrings.handlers.python.options.docstring_style).toBe("google");
		expect(() => renderProperdocs({ site_name: "duplicate" }, config.docs.site)).toThrow();
	});

	test("projects MkDocs themes, asset paths, hooks and extensions without duplicate site metadata", async () => {
		const { root, config } = await fixture();
		const mkdocs = {
			docs_dir: ".github/docs-ui",
			theme: { name: "material", custom_dir: ".github/docs-ui" },
			extra_css: ["assets/theme.css"],
			extra_javascript: ["assets/theme.js"],
			hooks: [".dev/scripts/.github/scripts/docs_hooks.py"],
			markdown_extensions: ["admonition", { toc: { permalink: true, toc_depth: "2-4" } }],
			plugins: ["search", { mkdocstrings: { handlers: { python: { paths: [] } } } }],
		};
		const parsed = Bun.YAML.parse(renderMkdocs(mkdocs, config.docs.site)) as Record<string, any>;
		expect(parsed.site_name).toBe("BoardGamesWithQuests");
		expect(parsed.theme).toEqual({ name: "material", custom_dir: ".github/docs-ui" });
		expect(parsed.extra_css).toEqual(["assets/theme.css"]);
		expect(parsed.markdown_extensions[1].toc.toc_depth).toBe("2-4");
		expect(() => renderMkdocs({ ...mkdocs, site_description: "conflicting" }, config.docs.site)).toThrow(
			"Site metadata",
		);
		const docs = config.docs as Record<string, unknown>;
		delete docs.native_properdocs;
		docs.native_mkdocs = mkdocs;
		await writeFile(join(root, "repo.dfconfig"), JSON.stringify(config));
		const initial = await reconcileNativeConfigs(root);
		expect(initial.map((item) => item.file)).toEqual(["pyproject.toml", "mkdocs.yml"]);
		expect((await reconcileNativeConfigs(root, true)).every((item) => item.state === "in_sync")).toBe(true);
		expect(Bun.YAML.parse(await readFile(join(root, "mkdocs.yml"), "utf8"))).toEqual(parsed);
		await writeFile(join(root, "mkdocs.yml"), (await readFile(join(root, "mkdocs.yml"), "utf8")) + "# manual\\n");
		expect((await reconcileNativeConfigs(root, true)).find((item) => item.file === "mkdocs.yml")?.state).toBe(
			"modified",
		);
		docs.native_properdocs = { hooks: [] };
		await writeFile(join(root, "repo.dfconfig"), JSON.stringify(config));
		await expect(reconcileNativeConfigs(root)).rejects.toThrow("only one documentation tool projection");
	});

	test("requires explicit installation; does not overwrite unmanaged files", async () => {
		const { root } = await fixture();
		const before = await reconcileNativeConfigs(root);
		expect(before.map((item) => item.state)).toEqual(["missing", "missing"]);
		await writeFile(join(root, "pyproject.toml"), "[project]\nname = 'user-owned'\n");
		const attempted = await reconcileNativeConfigs(root, true);
		expect(attempted.find((item) => item.file === "pyproject.toml")?.state).toBe("unmanaged");
		expect(await readFile(join(root, "pyproject.toml"), "utf8")).toContain("user-owned");
		expect(attempted.find((item) => item.file === "properdocs.yml")?.state).toBe("missing");
		expect(await reconcileNativeConfigs(root)).toEqual(attempted);
	});

	test("generated files are idempotent, drift-checkable and reject edits to signed content", async () => {
		const { root, config } = await fixture();
		expect((await reconcileNativeConfigs(root, true)).every((item) => item.state === "in_sync")).toBe(true);
		const first = await readFile(join(root, "pyproject.toml"), "utf8");
		expect((await reconcileNativeConfigs(root)).every((item) => item.state === "in_sync")).toBe(true);

		config.repo.environment.native_pyproject.project.name = "renamed";
		await writeFile(join(root, "repo.dfconfig"), JSON.stringify(config));
		expect((await reconcileNativeConfigs(root)).find((item) => item.file === "pyproject.toml")?.state).toBe("outdated");
		await reconcileNativeConfigs(root, true);
		expect(await readFile(join(root, "pyproject.toml"), "utf8")).not.toBe(first);

		await writeFile(
			join(root, "pyproject.toml"),
			(await readFile(join(root, "pyproject.toml"), "utf8")) + "# manual\n",
		);
		const changes = await reconcileNativeConfigs(root, true);
		expect(changes.find((item) => item.file === "pyproject.toml")?.state).toBe("modified");
		expect(await readFile(join(root, "pyproject.toml"), "utf8")).toContain("# manual");
	});

	test("refuses symlinks and does not touch tool config in an unconfigured repository", async () => {
		const { root, config } = await fixture();
		await symlink("repo.dfconfig", join(root, "pyproject.toml"));
		expect((await reconcileNativeConfigs(root, true)).find((item) => item.file === "pyproject.toml")?.state).toBe(
			"unmanaged",
		);
		delete (config.repo.environment as Record<string, unknown>).native_pyproject;
		delete (config.docs as Record<string, unknown>).native_properdocs;
		await writeFile(join(root, "repo.dfconfig"), JSON.stringify(config));
		expect(await reconcileNativeConfigs(root, true)).toEqual([]);
	});

	test("CI reports native drift rather than silently accepting duplicated authority", async () => {
		const { root } = await fixture();
		const errors: string[] = [];
		const result = await runCiCli(["native-config", "--repo", root], { log: () => {}, error: (s) => errors.push(s) });
		expect(result).toBe(1);
		expect(errors.join("")).toContain("pyproject.toml");
		expect(await runCiCli(["native-config", "--repo", root, "--write"], { log: () => {} })).toBe(0);
		expect(await runCiCli(["native-config", "--repo", root], { log: () => {} })).toBe(0);
	});
});

async function genericFixture(environment: Record<string, unknown>) {
	const root = await mkdtemp(join(tmpdir(), "df-native-files-"));
	roots.push(root);
	await writeFile(join(root, "repo.dfconfig"), JSON.stringify({ repo: { environment } }, null, 2));
	return root;
}

describe("generic native file projections", () => {
	test("renders package.json exact, workflow YAML sealed JSON-subset, TOML root scalars and prefixed text", async () => {
		const packageJson = { name: "example", private: true, scripts: { test: "bun test" }, dependencies: {} };
		const workflow = {
			name: "CI",
			on: { push: { branches: ["dev"] } },
			jobs: {
				test: {
					"runs-on": "ubuntu-latest",
					// biome-ignore lint/suspicious/noTemplateCurlyInString: this is a GitHub Actions expression, asserted as the literal text it is
					steps: [{ run: "echo ${{ github.sha }}" }],
				},
			},
		};
		const root = await genericFixture({
			native_files: {
				"package.json": { format: "json", content: packageJson },
				".github/workflows/ci.yml": { format: "yaml", content: workflow },
				"bunfig.toml": { format: "toml", content: { telemetry: false, install: { exact: true } } },
				Dockerfile: { format: "text", comment_prefix: "#", content: "FROM oven/bun:1\n" },
				"src/generated.ts": { format: "text", comment_prefix: "//", content: "export const answer = 42;\n" },
				".nvmrc": { format: "text", content: "24\n" },
				".github/pull_request_template.md": {
					format: "text",
					comment_prefix: "<!--",
					comment_suffix: "-->",
					content: "## Summary\n",
				},
			},
		});
		const written = await reconcileNativeConfigs(root, true);
		expect(written.map((item) => item.file)).toEqual([
			".github/pull_request_template.md",
			".github/workflows/ci.yml",
			".nvmrc",
			"Dockerfile",
			"bunfig.toml",
			"package.json",
			"src/generated.ts",
		]);
		expect(written.every((item) => item.state === "in_sync")).toBe(true);

		// JSON is exact: two-space stringify plus newline, no header, no extra field.
		const packageSource = await readFile(join(root, "package.json"), "utf8");
		expect(packageSource).toBe(JSON.stringify(packageJson, null, 2) + "\n");
		expect(JSON.parse(packageSource)).toEqual(packageJson);

		const workflowSource = await readFile(join(root, ".github/workflows/ci.yml"), "utf8");
		expect(workflowSource).toMatch(/^# darkfactory-native-sha256: [0-9a-f]{64}\n# Generated from repo\.dfconfig/u);
		expect(Bun.YAML.parse(workflowSource)).toEqual(workflow);
		expect((Bun.YAML.parse(workflowSource) as Record<string, unknown>).on).toEqual({ push: { branches: ["dev"] } });

		const tomlSource = await readFile(join(root, "bunfig.toml"), "utf8");
		expect(Bun.TOML.parse(tomlSource)).toEqual({ telemetry: false, install: { exact: true } });

		expect(await readFile(join(root, "Dockerfile"), "utf8")).toContain("# darkfactory-native-sha256:");
		expect(await readFile(join(root, "src/generated.ts"), "utf8")).toStartWith("// darkfactory-native-sha256:");
		expect(await readFile(join(root, ".nvmrc"), "utf8")).toBe("24\n");
		const template = await readFile(join(root, ".github/pull_request_template.md"), "utf8");
		expect(template).toMatch(
			/^<!-- darkfactory-native-sha256: [0-9a-f]{64} -->\n<!-- Generated from repo\.dfconfig; do not edit directly\. -->\n## Summary\n$/u,
		);
		expect((await reconcileNativeConfigs(root)).every((item) => item.state === "in_sync")).toBe(true);
	});

	test("sealed YAML/TOML/text go outdated and rewrite; edited seals and differing JSON/text refuse", async () => {
		const environment: Record<string, any> = {
			native_files: {
				"package.json": { format: "json", content: { name: "before" } },
				".github/workflows/ci.yml": { format: "yaml", content: { name: "before" } },
				".gitignore": { format: "text", comment_prefix: "#", content: "dist/\n" },
				".nvmrc": { format: "text", content: "22\n" },
				".github/pull_request_template.md": {
					format: "text",
					comment_prefix: "<!--",
					comment_suffix: "-->",
					content: "## Before\n",
				},
			},
		};
		const root = await genericFixture(environment);
		await reconcileNativeConfigs(root, true);

		// Declaration changes: sealed files are provably untouched, JSON and
		// unprefixed text cannot prove it and stay unmanaged, blocking all writes.
		environment.native_files["package.json"].content.name = "after";
		environment.native_files[".github/workflows/ci.yml"].content.name = "after";
		environment.native_files[".gitignore"].content = "build/\n";
		environment.native_files[".nvmrc"].content = "24\n";
		environment.native_files[".github/pull_request_template.md"].content = "## After\n";
		await writeFile(join(root, "repo.dfconfig"), JSON.stringify({ repo: { environment } }));
		const drift = await reconcileNativeConfigs(root, true);
		expect(Object.fromEntries(drift.map((item) => [item.file, item.state]))).toEqual({
			".github/workflows/ci.yml": "outdated",
			".gitignore": "outdated",
			".github/pull_request_template.md": "outdated",
			".nvmrc": "unmanaged",
			"package.json": "unmanaged",
		});
		expect(JSON.parse(await readFile(join(root, "package.json"), "utf8")).name).toBe("before");
		expect(await readFile(join(root, ".github/workflows/ci.yml"), "utf8")).toContain('"before"');

		// Reviewed adoption of the unsealed files unblocks the sealed rewrites.
		await rm(join(root, "package.json"));
		await rm(join(root, ".nvmrc"));
		expect((await reconcileNativeConfigs(root, true)).every((item) => item.state === "in_sync")).toBe(true);
		expect(JSON.parse(await readFile(join(root, "package.json"), "utf8")).name).toBe("after");
		expect(Bun.YAML.parse(await readFile(join(root, ".github/workflows/ci.yml"), "utf8"))).toEqual({ name: "after" });
		expect(await readFile(join(root, ".github/pull_request_template.md"), "utf8")).toEndWith("## After\n");

		// A hand edit inside a sealed body is modified, never overwritten.
		await writeFile(join(root, ".gitignore"), (await readFile(join(root, ".gitignore"), "utf8")) + "manual/\n");
		const edited = await reconcileNativeConfigs(root, true);
		expect(edited.find((item) => item.file === ".gitignore")?.state).toBe("modified");
		expect(await readFile(join(root, ".gitignore"), "utf8")).toContain("manual/");

		// A pre-existing hand-authored workflow is unmanaged, not adopted silently.
		const adopted = await genericFixture({
			native_files: { ".github/workflows/ci.yml": { format: "yaml", content: { name: "CI" } } },
		});
		await mkdir(join(adopted, ".github/workflows"), { recursive: true });
		await writeFile(join(adopted, ".github/workflows/ci.yml"), "name: hand-authored\n");
		expect((await reconcileNativeConfigs(adopted, true))[0]?.state).toBe("unmanaged");
		expect(await readFile(join(adopted, ".github/workflows/ci.yml"), "utf8")).toBe("name: hand-authored\n");
	});

	test("rejects traversal, absolute, .git, self, duplicate and malformed declarations", async () => {
		for (const path of [
			"../escape.json",
			"a/../../escape.json",
			"/abs.json",
			"a\\b.json",
			".git/config",
			"a//b.json",
			"./a.json",
			"a/./b.json",
			"",
		]) {
			const root = await genericFixture({ native_files: { [path]: { format: "json", content: {} } } });
			await expect(reconcileNativeConfigs(root)).rejects.toThrow(/native_files/u);
		}
		const self = await genericFixture({ native_files: { "repo.dfconfig": { format: "json", content: {} } } });
		await expect(reconcileNativeConfigs(self)).rejects.toThrow("configuration document itself");

		const duplicate = await genericFixture({
			native_pyproject: { project: { name: "example" } },
			native_files: { "pyproject.toml": { format: "toml", content: { project: { name: "example" } } } },
		});
		await expect(reconcileNativeConfigs(duplicate)).rejects.toThrow("declared twice");

		const caseFold = await genericFixture({
			native_files: {
				"Package.json": { format: "json", content: {} },
				"package.json": { format: "json", content: {} },
			},
		});
		await expect(reconcileNativeConfigs(caseFold)).rejects.toThrow("case-insensitive");

		expect(() => renderNativeFile("x.json", { format: "json" })).toThrow("content is required");
		expect(() => renderNativeFile("x.json", { format: "json", content: {}, comment_prefix: "#" })).toThrow(
			"unknown field",
		);
		expect(() => renderNativeFile("x.txt", { format: "text", content: "x", comment_prefix: "# " })).toThrow(
			"comment_prefix",
		);
		expect(() => renderNativeFile("x.md", { format: "text", content: "x", comment_suffix: "-->" })).toThrow(
			"comment_suffix requires a comment_prefix",
		);
		expect(
			renderNativeFile("x.css", { format: "text", content: "a {}\n", comment_prefix: "/*", comment_suffix: "*/" })
				.content,
		).toStartWith("/* darkfactory-native-sha256:");
		expect(() => renderNativeFile("x.yml", { format: "yaml", content: undefined })).toThrow("JSON values");
		expect(() => renderNativeFile("x.toml", { format: "toml", content: { a: null } })).toThrow(
			"Unsupported TOML value",
		);
	});

	test("refuses symlinked targets and symlinked parent directories", async () => {
		const root = await genericFixture({
			native_files: {
				"package.json": { format: "json", content: {} },
				".github/workflows/ci.yml": { format: "yaml", content: { name: "CI" } },
			},
		});
		await symlink("repo.dfconfig", join(root, "package.json"));
		const outside = await mkdtemp(join(tmpdir(), "df-native-outside-"));
		roots.push(outside);
		await symlink(outside, join(root, ".github"));
		const states = await reconcileNativeConfigs(root, true);
		expect(states.every((item) => item.state === "unmanaged")).toBe(true);
		expect(await readFile(join(root, "repo.dfconfig"), "utf8")).toContain("native_files");
		await expect(readFile(join(outside, "workflows/ci.yml"), "utf8")).rejects.toThrow();
	});

	test("inventory gate fails on undeclared tracked config, honours named exceptions, rejects stale ones", async () => {
		const environment: Record<string, any> = {
			native_files: {
				"package.json": { format: "json", content: { name: "example" } },
				".github/workflows/ci.yml": { format: "yaml", content: { name: "CI" } },
			},
			native_file_inventory: {
				include: ["**/*.{json,yml,yaml,toml}", ".github/workflows/**"],
				exceptions: { "legacy.json": "vendored fixture, regenerated by its own tool" },
			},
		};
		const root = await genericFixture(environment);
		await writeFile(join(root, "legacy.json"), "{}\n");
		await reconcileNativeConfigs(root, true);
		// No git checkout here: the walk fallback enumerates the same files.
		expect((await reconcileNativeConfigs(root)).every((item) => item.state === "in_sync")).toBe(true);

		await mkdir(join(root, "apps/web"), { recursive: true });
		await writeFile(join(root, "apps/web/tsconfig.json"), "{}\n");
		const drift = await reconcileNativeConfigs(root, true);
		expect(drift.find((item) => item.file === "apps/web/tsconfig.json")).toMatchObject({ state: "undeclared" });
		const errors: string[] = [];
		expect(await runCiCli(["native-config", "--repo", root], { log: () => {}, error: (s) => errors.push(s) })).toBe(1);
		expect(errors.join("")).toContain("apps/web/tsconfig.json (undeclared)");

		// Declaring it clears the gate; a declared file deleted from disk is missing.
		environment.native_files["apps/web/tsconfig.json"] = { format: "json", content: {} };
		await writeFile(join(root, "repo.dfconfig"), JSON.stringify({ repo: { environment } }));
		await rm(join(root, "apps/web/tsconfig.json"));
		expect((await reconcileNativeConfigs(root)).find((item) => item.file === "apps/web/tsconfig.json")?.state).toBe(
			"missing",
		);
		await reconcileNativeConfigs(root, true);
		expect((await reconcileNativeConfigs(root)).every((item) => item.state === "in_sync")).toBe(true);

		// Stale or reasonless exceptions and declared/exception conflicts fail closed.
		environment.native_file_inventory.exceptions = { "gone.json": "no longer exists" };
		await writeFile(join(root, "repo.dfconfig"), JSON.stringify({ repo: { environment } }));
		await expect(reconcileNativeConfigs(root)).rejects.toThrow("stale exception");
		environment.native_file_inventory.exceptions = { "legacy.json": "  " };
		await writeFile(join(root, "repo.dfconfig"), JSON.stringify({ repo: { environment } }));
		await expect(reconcileNativeConfigs(root)).rejects.toThrow("must name why");
		environment.native_file_inventory.exceptions = { "package.json": "also declared" };
		await writeFile(join(root, "repo.dfconfig"), JSON.stringify({ repo: { environment } }));
		await expect(reconcileNativeConfigs(root)).rejects.toThrow("both declared");
	});

	test("inventory enumerates git-tracked files, ignoring untracked ones", async () => {
		const root = await genericFixture({
			native_files: { "package.json": { format: "json", content: { name: "example" } } },
			native_file_inventory: { include: ["**/*.json"] },
		});
		await reconcileNativeConfigs(root, true);
		await execFileAsync("git", ["init", "-q"], { cwd: root });
		await execFileAsync("git", ["add", "repo.dfconfig", "package.json"], { cwd: root });
		await writeFile(join(root, "untracked.json"), "{}\n");
		expect((await reconcileNativeConfigs(root)).every((item) => item.state === "in_sync")).toBe(true);
		await writeFile(join(root, "tracked.json"), "{}\n");
		await execFileAsync("git", ["add", "tracked.json"], { cwd: root });
		const drift = await reconcileNativeConfigs(root);
		expect(drift.find((item) => item.file === "tracked.json")?.state).toBe("undeclared");
		expect(dirname(join(root, "tracked.json"))).toBe(root);
	});
});

describe("native file modes", () => {
	test("declared executable mode is applied on write and drift-checked", async () => {
		const root = await genericFixture({
			native_files: {
				".githooks/pre-commit": {
					format: "text",
					comment_prefix: "#",
					mode: "100755",
					content: "#!/bin/sh\nexec bun test\n",
				},
				"package.json": { format: "json", mode: "100644", content: { name: "example" } },
			},
		});
		expect((await reconcileNativeConfigs(root, true)).every((item) => item.state === "in_sync")).toBe(true);
		// The shebang stays on the first line; the seal follows it.
		expect(await readFile(join(root, ".githooks/pre-commit"), "utf8")).toMatch(
			/^#!\/bin\/sh\n# darkfactory-native-sha256: [0-9a-f]{64}\n# Generated from repo\.dfconfig; do not edit directly\.\nexec bun test\n$/u,
		);
		if (process.platform !== "win32") {
			expect((await lstat(join(root, ".githooks/pre-commit"))).mode & 0o777).toBe(0o755);
			expect((await lstat(join(root, "package.json"))).mode & 0o777).toBe(0o644);
			// Losing the executable bit is drift even though the bytes are exact,
			// and --write restores it without touching the sealed content.
			await chmod(join(root, ".githooks/pre-commit"), 0o644);
			const drift = await reconcileNativeConfigs(root);
			expect(drift.find((item) => item.file === ".githooks/pre-commit")).toMatchObject({ state: "outdated" });
			expect(drift.find((item) => item.file === ".githooks/pre-commit")?.message).toContain("file mode");
			expect((await reconcileNativeConfigs(root, true)).every((item) => item.state === "in_sync")).toBe(true);
			expect((await lstat(join(root, ".githooks/pre-commit"))).mode & 0o111).not.toBe(0);
		}
		expect(() => renderNativeFile("hook", { format: "text", content: "x", mode: "755" })).toThrow(
			'mode must be "100644" or "100755"',
		);
		expect(() => renderNativeFile("hook", { format: "text", content: "x", mode: "100777" })).toThrow("mode");
	});
});

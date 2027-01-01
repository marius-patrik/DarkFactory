import { afterEach, describe, expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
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
		expect(await readFile(join(root, "mkdocs.yml"), "utf8")).not.toContain("darkfactory-native-sha256");
		expect(await readFile(join(root, "pyproject.toml"), "utf8")).not.toContain("darkfactory-native-sha256");
		await writeFile(join(root, "mkdocs.yml"), (await readFile(join(root, "mkdocs.yml"), "utf8")) + "# manual\\n");
		// Outside a git checkout a differing unsealed file cannot be proven
		// generated, so it is refused rather than overwritten.
		expect((await reconcileNativeConfigs(root, true)).find((item) => item.file === "mkdocs.yml")?.state).toBe(
			"unmanaged",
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

	test("materialized files are idempotent; untracked drift rewrites, declaration changes included", async () => {
		const { root, config } = await fixture();
		await execFileAsync("git", ["-c", "core.hooksPath=/dev/null", "init", "-q"], { cwd: root });
		expect((await reconcileNativeConfigs(root, true)).every((item) => item.state === "in_sync")).toBe(true);
		const first = await readFile(join(root, "pyproject.toml"), "utf8");
		expect(first).not.toContain("darkfactory-native-sha256");
		expect((await reconcileNativeConfigs(root)).every((item) => item.state === "in_sync")).toBe(true);

		config.repo.environment.native_pyproject.project.name = "renamed";
		await writeFile(join(root, "repo.dfconfig"), JSON.stringify(config));
		expect((await reconcileNativeConfigs(root)).find((item) => item.file === "pyproject.toml")?.state).toBe("outdated");
		await reconcileNativeConfigs(root, true);
		expect(await readFile(join(root, "pyproject.toml"), "utf8")).not.toBe(first);

		// An untracked declared file is a materialized projection, not source:
		// a hand edit to it is stale output and --write overwrites it exact.
		await writeFile(
			join(root, "pyproject.toml"),
			(await readFile(join(root, "pyproject.toml"), "utf8")) + "# manual\n",
		);
		const changes = await reconcileNativeConfigs(root, true);
		expect(changes.find((item) => item.file === "pyproject.toml")?.state).toBe("in_sync");
		expect(await readFile(join(root, "pyproject.toml"), "utf8")).not.toContain("# manual");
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
	test("renders every format exact with no seal lines: JSON, YAML JSON-subset, TOML root scalars, prefixed text", async () => {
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
		expect(workflowSource).toBe(JSON.stringify(workflow, null, 2) + "\n");
		expect(Bun.YAML.parse(workflowSource)).toEqual(workflow);
		expect((Bun.YAML.parse(workflowSource) as Record<string, unknown>).on).toEqual({ push: { branches: ["dev"] } });

		const tomlSource = await readFile(join(root, "bunfig.toml"), "utf8");
		expect(Bun.TOML.parse(tomlSource)).toEqual({ telemetry: false, install: { exact: true } });
		expect(tomlSource).not.toContain("darkfactory-native-sha256");

		// comment_prefix/comment_suffix are accepted declarations but emit
		// nothing: text renders byte-exact, with no added comment lines.
		expect(await readFile(join(root, "Dockerfile"), "utf8")).toBe("FROM oven/bun:1\n");
		expect(await readFile(join(root, "src/generated.ts"), "utf8")).toBe("export const answer = 42;\n");
		expect(await readFile(join(root, ".nvmrc"), "utf8")).toBe("24\n");
		expect(await readFile(join(root, ".github/pull_request_template.md"), "utf8")).toBe("## Summary\n");
		expect((await reconcileNativeConfigs(root)).every((item) => item.state === "in_sync")).toBe(true);
	});

	test("differing files outside a checkout refuse; removal plus --write regenerates exact", async () => {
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

		// No git checkout here, so no tracking signal proves these files are
		// materialized projections: every differing file is unmanaged and the
		// all-or-nothing write refuses, leaving every byte untouched.
		for (const file of Object.keys(environment.native_files)) {
			const declaration = environment.native_files[file];
			if (declaration.format === "text") declaration.content = declaration.content.replace(/before|dist|22/iu, "after");
			else declaration.content.name = "after";
		}
		await writeFile(join(root, "repo.dfconfig"), JSON.stringify({ repo: { environment } }));
		const drift = await reconcileNativeConfigs(root, true);
		expect(Object.fromEntries(drift.map((item) => [item.file, item.state]))).toEqual({
			".github/workflows/ci.yml": "unmanaged",
			".gitignore": "unmanaged",
			".github/pull_request_template.md": "unmanaged",
			".nvmrc": "unmanaged",
			"package.json": "unmanaged",
		});
		expect(JSON.parse(await readFile(join(root, "package.json"), "utf8")).name).toBe("before");
		expect(await readFile(join(root, ".github/workflows/ci.yml"), "utf8")).toContain('"before"');

		// Reviewed removal regenerates the exact declared content, unsealed.
		for (const file of Object.keys(environment.native_files)) await rm(join(root, file));
		expect((await reconcileNativeConfigs(root, true)).every((item) => item.state === "in_sync")).toBe(true);
		expect(JSON.parse(await readFile(join(root, "package.json"), "utf8")).name).toBe("after");
		expect(await readFile(join(root, ".github/workflows/ci.yml"), "utf8")).toBe(
			JSON.stringify({ name: "after" }, null, 2) + "\n",
		);
		expect(await readFile(join(root, ".github/pull_request_template.md"), "utf8")).toBe("## after\n");

		// A hand edit outside a checkout is refused, never overwritten.
		await writeFile(join(root, ".gitignore"), (await readFile(join(root, ".gitignore"), "utf8")) + "manual/\n");
		const edited = await reconcileNativeConfigs(root, true);
		expect(edited.find((item) => item.file === ".gitignore")?.state).toBe("unmanaged");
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
		).toBe("a {}\n");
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

describe("materialize-only model: tracking decides ownership, old seals migrate", () => {
	function legacySealed(body: string, prefix = "#", suffix = ""): string {
		const sha = createHash("sha256").update(body).digest("hex");
		const close = suffix ? ` ${suffix}` : "";
		return `${prefix} darkfactory-native-sha256: ${sha}${close}\n${prefix} Generated from repo.dfconfig; do not edit directly.${close}\n${body}`;
	}

	test("previously sealed files are outdated and rewritten with the seal lines removed", async () => {
		const root = await genericFixture({
			native_pyproject: { project: { name: "example" } },
			native_files: {
				".github/workflows/ci.yml": { format: "yaml", content: { name: "CI" } },
				".github/pull_request_template.md": {
					format: "text",
					comment_prefix: "<!--",
					comment_suffix: "-->",
					content: "## Summary\n",
				},
			},
		});
		// Byte shapes the old generator wrote, outside any git checkout.
		await writeFile(join(root, "pyproject.toml"), legacySealed('[project]\nname = "example"\n'));
		await mkdir(join(root, ".github/workflows"), { recursive: true });
		await writeFile(
			join(root, ".github/workflows/ci.yml"),
			legacySealed(JSON.stringify({ name: "CI" }, null, 2) + "\n"),
		);
		await writeFile(join(root, ".github/pull_request_template.md"), legacySealed("## Summary\n", "<!--", "-->"));

		const drift = await reconcileNativeConfigs(root);
		expect(drift.map((item) => item.state)).toEqual(["outdated", "outdated", "outdated"]);
		expect((await reconcileNativeConfigs(root, true)).every((item) => item.state === "in_sync")).toBe(true);
		expect(await readFile(join(root, "pyproject.toml"), "utf8")).toBe('[project]\nname = "example"\n');
		expect(await readFile(join(root, ".github/workflows/ci.yml"), "utf8")).toBe(
			JSON.stringify({ name: "CI" }, null, 2) + "\n",
		);
		expect(await readFile(join(root, ".github/pull_request_template.md"), "utf8")).toBe("## Summary\n");

		// A sealed body that no longer matches its seal was hand-edited; outside
		// a checkout that stays a refusal, not a silent rewrite.
		await writeFile(join(root, "pyproject.toml"), legacySealed('[project]\nname = "example"\n') + "# manual\n");
		const edited = await reconcileNativeConfigs(root, true);
		expect(edited.find((item) => item.file === "pyproject.toml")?.state).toBe("modified");
		expect(await readFile(join(root, "pyproject.toml"), "utf8")).toContain("# manual");
	});

	test("untracked differing files overwrite; tracked differing files refuse all-or-nothing", async () => {
		const environment: Record<string, any> = {
			native_files: {
				"package.json": { format: "json", content: { name: "example" } },
				"tsconfig.json": { format: "json", content: { compilerOptions: { strict: true } } },
			},
		};
		const root = await genericFixture(environment);
		await execFileAsync("git", ["-c", "core.hooksPath=/dev/null", "init", "-q"], { cwd: root });

		// Missing declared files generate; untracked drift is stale materialization.
		expect((await reconcileNativeConfigs(root)).map((item) => item.state)).toEqual(["missing", "missing"]);
		expect((await reconcileNativeConfigs(root, true)).every((item) => item.state === "in_sync")).toBe(true);
		await writeFile(join(root, "package.json"), '{"name":"hand-edited"}\n');
		expect((await reconcileNativeConfigs(root)).find((item) => item.file === "package.json")?.state).toBe("outdated");
		await reconcileNativeConfigs(root, true);
		expect(JSON.parse(await readFile(join(root, "package.json"), "utf8")).name).toBe("example");

		// Once tracked, the same differing file is source: refuse, and the
		// all-or-nothing write does not generate the other missing file either.
		await execFileAsync("git", ["-c", "core.hooksPath=/dev/null", "add", "package.json"], { cwd: root });
		await writeFile(join(root, "package.json"), '{"name":"tracked-source"}\n');
		await rm(join(root, "tsconfig.json"));
		const refused = await reconcileNativeConfigs(root, true);
		expect(refused.find((item) => item.file === "package.json")?.state).toBe("unmanaged");
		expect(refused.find((item) => item.file === "tsconfig.json")?.state).toBe("missing");
		expect(JSON.parse(await readFile(join(root, "package.json"), "utf8")).name).toBe("tracked-source");
		await expect(readFile(join(root, "tsconfig.json"), "utf8")).rejects.toThrow();
	});

	test("materialize_only makes any tracked declared file a blocking violation", async () => {
		const environment: Record<string, any> = {
			materialize_only: true,
			native_files: {
				"package.json": { format: "json", content: { name: "example" } },
				"tsconfig.json": { format: "json", content: { compilerOptions: { strict: true } } },
			},
		};
		const root = await genericFixture(environment);
		await execFileAsync("git", ["-c", "core.hooksPath=/dev/null", "init", "-q"], { cwd: root });
		await reconcileNativeConfigs(root, true);
		await execFileAsync("git", ["-c", "core.hooksPath=/dev/null", "add", "package.json"], { cwd: root });
		await rm(join(root, "tsconfig.json"));

		// Exact bytes do not excuse tracking: check mode reports the violation
		// and write mode refuses all-or-nothing, generating nothing.
		const checked = await reconcileNativeConfigs(root);
		const violation = checked.find((item) => item.file === "package.json");
		expect(violation?.state).toBe("tracked");
		expect(violation?.message).toContain("generated file tracked");
		expect(violation?.message).toContain("remove it from the repo");
		expect(violation?.message).toContain("gitignore it");
		const refused = await reconcileNativeConfigs(root, true);
		expect(refused.find((item) => item.file === "package.json")?.state).toBe("tracked");
		await expect(readFile(join(root, "tsconfig.json"), "utf8")).rejects.toThrow();

		// Removing it from the repo (the file stays on disk, gitignored in a real
		// consumer) unblocks materialization of every declared file.
		await execFileAsync("git", ["-c", "core.hooksPath=/dev/null", "rm", "--cached", "-q", "package.json"], {
			cwd: root,
		});
		expect((await reconcileNativeConfigs(root, true)).every((item) => item.state === "in_sync")).toBe(true);

		environment.materialize_only = "yes";
		await writeFile(join(root, "repo.dfconfig"), JSON.stringify({ repo: { environment } }));
		await expect(reconcileNativeConfigs(root)).rejects.toThrow("materialize_only must be a boolean");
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
		// Exact content only: the shebang is the first line and no seal follows it.
		expect(await readFile(join(root, ".githooks/pre-commit"), "utf8")).toBe("#!/bin/sh\nexec bun test\n");
		if (process.platform !== "win32") {
			expect((await lstat(join(root, ".githooks/pre-commit"))).mode & 0o777).toBe(0o755);
			expect((await lstat(join(root, "package.json"))).mode & 0o777).toBe(0o644);
			// Losing the executable bit is drift even though the bytes are exact,
			// and --write restores it without touching the exact content.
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

async function rawFixture(files: Record<string, string>): Promise<string> {
	const root = await mkdtemp(join(tmpdir(), "df-native-minimal-"));
	roots.push(root);
	for (const [relative, content] of Object.entries(files)) {
		await mkdir(join(root, dirname(relative)), { recursive: true });
		await writeFile(join(root, relative), content);
	}
	return root;
}

describe("minimal DRY declarations: templates, vars, groups, derivation, nested scopes", () => {
	test("DockFlow-shaped fixture: YAML root + per-package package.dfconfig renders byte-identical", async () => {
		const rootConfig = [
			"repo:",
			"  environment:",
			"    materialize_only: true",
			"    native_file_vars:",
			"      version: 0.1.6241",
			"      license: AGPL-3.0-only",
			"    native_file_templates:",
			"      package:",
			"        format: json",
			"        required_vars: [version, license]",
			"        vars: { scope: '@dockflow' }",
			"        content:",
			"          name: '${scope}/${dir}'",
			"          version: '${version}'",
			"          private: true",
			"          type: module",
			"          license: '${license}'",
			"          exports: {}",
			"          scripts:",
			"            typecheck: tsc --noEmit -p tsconfig.json",
			"      plugin-package:",
			"        template: package",
			"        content:",
			"          name: '@dockflow/plugin-${dir}'",
			"          scripts:",
			"            build: bun build src/index.ts",
			"      package-tsconfig:",
			"        format: json",
			"        content: { extends: ../../tsconfig.json, include: [src] }",
			"      plugin-tsconfig:",
			"        format: json",
			"        content: { extends: ../../tsconfig.app.json, include: [src] }",
			"    native_file_groups:",
			"      - { paths: 'packages/*/tsconfig.json', template: package-tsconfig }",
			"      - { paths: 'plugins/*/tsconfig.json', template: plugin-tsconfig }",
			"",
		].join("\n");
		const deriveExports = [
			"        derive:",
			"          exports:",
			"            files: src",
			"            extensions: ['.ts', '.tsx']",
			"            exclude: ['**/*.test.*', '**/*.d.ts']",
			"            key: '.${subpath}'",
			"            value: { types: './src/${file}', default: './src/${file}' }",
		];
		const libConfig = [
			"repo:",
			"  environment:",
			"    native_files:",
			"      package.json:",
			"        template: package",
			...deriveExports,
			"        content:",
			"          dependencies: { zod: 4.6.6 }",
			"",
		].join("\n");
		const vectorConfig = [
			"repo:",
			"  environment:",
			"    native_files:",
			"      package.json:",
			"        template: plugin-package",
			...deriveExports,
			"        content:",
			"          dependencies: { '@dockflow/lib': 'workspace:*', react: '^18.2.0' }",
			"",
		].join("\n");
		// Mixed syntax: this nested document is JSON under a YAML root, and it
		// overrides the grouped tsconfig for its own directory only.
		const appearanceConfig = JSON.stringify(
			{
				repo: {
					environment: {
						native_files: {
							"package.json": {
								template: "plugin-package",
								derive: {
									exports: {
										files: "src",
										extensions: [".ts", ".tsx"],
										exclude: ["**/*.test.*", "**/*.d.ts"],
										key: ".${subpath}",
										value: { types: "./src/${file}", default: "./src/${file}" },
									},
								},
								content: { dependencies: {} },
							},
							"tsconfig.json": { content: { include: ["src", "tests"] } },
						},
					},
				},
			},
			null,
			2,
		);

		const files: Record<string, string> = {
			"repo.dfconfig": rootConfig,
			"packages/lib/package.dfconfig": libConfig,
			"packages/lib/src/index.ts": "export {};\n",
			"packages/lib/src/util/index.ts": "export {};\n",
			"packages/lib/src/components/button.tsx": "export {};\n",
			"packages/lib/src/foo.test.ts": "export {};\n",
			"packages/lib/src/types.d.ts": "export {};\n",
			"plugins/vector/package.dfconfig": vectorConfig,
			"plugins/vector/src/index.ts": "export {};\n",
			"plugins/vector/src/client.ts": "export {};\n",
			"plugins/vector/src/server/index.ts": "export {};\n",
			"plugins/appearance/package.dfconfig": appearanceConfig,
			"plugins/appearance/src/index.ts": "export {};\n",
		};
		const libModules: string[] = [];
		for (let index = 0; index < 60; index++) {
			const name = `mod-${String(index).padStart(2, "0")}`;
			libModules.push(name);
			files[`packages/lib/src/${name}.ts`] = "export {};\n";
		}
		const root = await rawFixture(files);

		const exportEntry = (file: string) => ({ types: `./src/${file}`, default: `./src/${file}` });
		const libExports: Record<string, unknown> = {
			".": exportEntry("index.ts"),
			"./components/button": exportEntry("components/button.tsx"),
		};
		for (const name of libModules) libExports[`./${name}`] = exportEntry(`${name}.ts`);
		libExports["./util"] = exportEntry("util/index.ts");
		const expected: Record<string, unknown> = {
			"packages/lib/package.json": {
				name: "@dockflow/lib",
				version: "0.1.6241",
				private: true,
				type: "module",
				license: "AGPL-3.0-only",
				exports: libExports,
				scripts: { typecheck: "tsc --noEmit -p tsconfig.json" },
				dependencies: { zod: "4.6.6" },
			},
			"packages/lib/tsconfig.json": { extends: "../../tsconfig.json", include: ["src"] },
			"plugins/vector/package.json": {
				name: "@dockflow/plugin-vector",
				version: "0.1.6241",
				private: true,
				type: "module",
				license: "AGPL-3.0-only",
				exports: {
					".": exportEntry("index.ts"),
					"./client": exportEntry("client.ts"),
					"./server": exportEntry("server/index.ts"),
				},
				scripts: { typecheck: "tsc --noEmit -p tsconfig.json", build: "bun build src/index.ts" },
				dependencies: { "@dockflow/lib": "workspace:*", react: "^18.2.0" },
			},
			"plugins/vector/tsconfig.json": { extends: "../../tsconfig.app.json", include: ["src"] },
			"plugins/appearance/package.json": {
				name: "@dockflow/plugin-appearance",
				version: "0.1.6241",
				private: true,
				type: "module",
				license: "AGPL-3.0-only",
				exports: { ".": exportEntry("index.ts") },
				scripts: { typecheck: "tsc --noEmit -p tsconfig.json", build: "bun build src/index.ts" },
				dependencies: {},
			},
			"plugins/appearance/tsconfig.json": { extends: "../../tsconfig.app.json", include: ["src", "tests"] },
		};

		const written = await reconcileNativeConfigs(root, true);
		expect(written.map((item) => item.file).sort()).toEqual(Object.keys(expected).sort());
		expect(written.every((item) => item.state === "in_sync")).toBe(true);
		for (const [file, content] of Object.entries(expected))
			expect(await readFile(join(root, file), "utf8")).toBe(JSON.stringify(content, null, 2) + "\n");
		expect((await reconcileNativeConfigs(root)).every((item) => item.state === "in_sync")).toBe(true);

		// Line savings on this fixture: the four dfconfig documents against a
		// verbatim native_files declaration of the same six files (content
		// lines plus three declaration lines per file).
		const minimalLines = [rootConfig, libConfig, vectorConfig, appearanceConfig].reduce<number>(
			(total, document) => total + document.split("\n").length,
			0,
		);
		const verbatimLines = Object.values(expected).reduce<number>(
			(total, content) => total + JSON.stringify(content, null, 2).split("\n").length + 3,
			0,
		);
		expect(minimalLines).toBeLessThan(verbatimLines / 2);
		expect({ minimalLines, verbatimLines }).toEqual({ minimalLines: 106, verbatimLines: 351 });
	});

	test("templates deep-merge, substitute vars, and leave shell/Actions syntax literal", async () => {
		const root = await genericFixture({
			native_file_vars: { runner: "ubuntu-latest" },
			native_file_templates: {
				workflow: {
					format: "yaml",
					vars: { runner: "template-default" },
					content: {
						name: "${name}",
						on: { push: { branches: ["dev"] } },
						jobs: {
							test: {
								"runs-on": "${runner}",
								steps: [
									// biome-ignore lint/suspicious/noTemplateCurlyInString: GitHub Actions expression, asserted literal
									{ run: "echo $HOME ${HOME} ${{ github.sha }} $${literal}" },
									{ run: "bun test" },
								],
							},
						},
					},
				},
				unit: {
					format: "text",
					vars: { port: "8080" },
					content: "[Unit]\nDescription=${description}\n[Service]\nExecStart=/usr/bin/${binary} --port ${port}\n",
				},
			},
			native_files: {
				".github/workflows/ci.yml": {
					template: "workflow",
					vars: { name: "CI" },
					content: { jobs: { test: { steps: [{ run: "bun run check" }] } } },
				},
				".github/workflows/nightly.yml": {
					template: "workflow",
					vars: { name: "Nightly", runner: "self-hosted" },
					content: { on: { push: null, schedule: [{ cron: "0 0 * * *" }] } },
				},
				"ops/systemd/app.service": {
					template: "unit",
					vars: { description: "App", binary: "app" },
				},
				"ops/systemd/worker.service": {
					template: "unit",
					mode: "100644",
					vars: { description: "Worker", binary: "worker", port: "9090" },
				},
			},
		});
		expect((await reconcileNativeConfigs(root, true)).every((item) => item.state === "in_sync")).toBe(true);
		const ci = JSON.parse(await readFile(join(root, ".github/workflows/ci.yml"), "utf8")) as Record<string, any>;
		expect(ci.name).toBe("CI");
		// Environment vars beat template defaults; arrays replace, not concat.
		expect(ci.jobs.test["runs-on"]).toBe("ubuntu-latest");
		expect(ci.jobs.test.steps).toEqual([{ run: "bun run check" }]);
		const nightly = JSON.parse(await readFile(join(root, ".github/workflows/nightly.yml"), "utf8")) as Record<
			string,
			any
		>;
		expect(nightly.jobs.test["runs-on"]).toBe("self-hosted");
		// null deletes (merge patch); the inherited steps keep shell and
		// Actions syntax literal and the escape renders one literal ${...}.
		expect(nightly.on).toEqual({ schedule: [{ cron: "0 0 * * *" }] });
		expect(nightly.jobs.test.steps[0].run).toBe("echo $HOME ${HOME} ${{ github.sha }} ${literal}");
		expect(await readFile(join(root, "ops/systemd/app.service"), "utf8")).toBe(
			"[Unit]\nDescription=App\n[Service]\nExecStart=/usr/bin/app --port 8080\n",
		);
		expect(await readFile(join(root, "ops/systemd/worker.service"), "utf8")).toContain("--port 9090");
	});

	test("derives workspace lists, tsconfig paths and references from directories", async () => {
		const root = await rawFixture({
			"repo.dfconfig": JSON.stringify({
				repo: {
					environment: {
						native_files: {
							"package.json": {
								format: "json",
								content: { name: "root", private: true, workspaces: [] },
								derive: {
									workspaces: { dirs: ["packages", "plugins"], exclude: ["legacy"], value: "${path}" },
								},
							},
							"tsconfig.json": {
								format: "json",
								content: { compilerOptions: { paths: {} }, references: [] },
								derive: {
									"compilerOptions.paths": {
										dirs: "packages",
										key: "@scope/${dir}",
										value: ["./${path}/src/index.ts"],
									},
									references: {
										dirs: ["packages", "plugins"],
										exclude: ["legacy"],
										value: { path: "./${path}" },
									},
								},
							},
						},
					},
				},
			}),
			"packages/lib/src/index.ts": "export {};\n",
			"packages/core/src/index.ts": "export {};\n",
			"plugins/vector/src/index.ts": "export {};\n",
			"plugins/legacy/src/index.ts": "export {};\n",
		});
		expect((await reconcileNativeConfigs(root, true)).every((item) => item.state === "in_sync")).toBe(true);
		expect(JSON.parse(await readFile(join(root, "package.json"), "utf8"))).toEqual({
			name: "root",
			private: true,
			workspaces: ["packages/core", "packages/lib", "plugins/vector"],
		});
		expect(JSON.parse(await readFile(join(root, "tsconfig.json"), "utf8"))).toEqual({
			compilerOptions: {
				paths: { "@scope/core": ["./packages/core/src/index.ts"], "@scope/lib": ["./packages/lib/src/index.ts"] },
			},
			references: [{ path: "./packages/core" }, { path: "./packages/lib" }, { path: "./plugins/vector" }],
		});
	});

	test("nested scopes inherit and shadow templates and vars across mixed syntax", async () => {
		const root = await rawFixture({
			"repo.dfconfig": [
				"repo:",
				"  environment:",
				"    native_file_vars: { who: root-env }",
				"    native_file_templates:",
				'      greeting: { format: text, vars: { who: template-default }, content: "root ${who}\\n" }',
				"",
			].join("\n"),
			"packages/package.dfconfig": [
				"repo:",
				"  environment:",
				"    native_file_vars: { who: packages }",
				"    native_file_templates:",
				'      greeting: { format: text, content: "packages ${who} ${dir}\\n" }',
				"",
			].join("\n"),
			"packages/lib/package.dfconfig": JSON.stringify({
				repo: { environment: { native_files: { "hello.txt": { template: "greeting" } } } },
			}),
			"plugins/vector/package.dfconfig": [
				"repo:",
				"  environment:",
				"    native_files:",
				"      hello.txt: { template: greeting, vars: { who: vector } }",
				"",
			].join("\n"),
		});
		expect((await reconcileNativeConfigs(root, true)).every((item) => item.state === "in_sync")).toBe(true);
		// Ancestor scope shadows the template and the shared variable.
		expect(await readFile(join(root, "packages/lib/hello.txt"), "utf8")).toBe("packages packages lib\n");
		// Outside that ancestor, the root template applies; file vars win.
		expect(await readFile(join(root, "plugins/vector/hello.txt"), "utf8")).toBe("root vector\n");
	});

	test("JSON root inherits into a YAML nested document; discovery exclude skips fixtures", async () => {
		const root = await rawFixture({
			"repo.dfconfig": JSON.stringify({
				repo: {
					environment: {
						dfconfig_discovery_exclude: ["tests/fixtures/**"],
						native_file_templates: {
							note: { format: "text", content: "note for ${dir}\n" },
						},
					},
				},
			}),
			"packages/lib/package.dfconfig": "repo:\n  environment:\n    native_files:\n      note.txt: { template: note }\n",
			"tests/fixtures/demo/package.dfconfig":
				"repo:\n  environment:\n    native_files:\n      note.txt: { template: note }\n",
		});
		const written = await reconcileNativeConfigs(root, true);
		expect(written.map((item) => item.file)).toEqual(["packages/lib/note.txt"]);
		expect(await readFile(join(root, "packages/lib/note.txt"), "utf8")).toBe("note for lib\n");
	});

	test("nested documents work without a root document", async () => {
		const root = await rawFixture({
			"packages/lib/package.dfconfig":
				'repo:\n  environment:\n    native_files:\n      note.txt: { format: text, content: "nested only\\n" }\n',
		});
		expect((await reconcileNativeConfigs(root, true)).map((item) => item.file)).toEqual(["packages/lib/note.txt"]);
		expect(await readFile(join(root, "packages/lib/note.txt"), "utf8")).toBe("nested only\n");
	});

	test("minimal declarations fail closed", async () => {
		const cases: Array<[Record<string, unknown>, string]> = [
			[{ native_files: { "x.json": { format: "json", content: {}, bogus: 1 } } }, "unknown field"],
			[{ native_files: { "x.json": { template: "missing" } } }, "unknown template"],
			[
				{
					native_file_templates: { t: { format: "json", required_vars: ["needed"], content: { name: "${needed}" } } },
					native_files: { "x.json": { template: "t" } },
				},
				"no layer provides",
			],
			[
				{
					native_file_templates: { t: { format: "json", content: { name: "x" } } },
					native_files: { "x.json": { template: "t", vars: { unused: "1" } } },
				},
				"never used",
			],
			[
				{
					native_file_templates: { t: { format: "json", content: { name: "${dir}" } } },
					native_files: { "x.json": { template: "t", vars: { dir: "nope" } } },
				},
				"reserved automatic variable",
			],
			[
				{
					native_file_templates: {
						a: { template: "b", content: {} },
						b: { template: "a", content: {} },
					},
					native_files: { "x.json": { template: "a" } },
				},
				"template cycle",
			],
			[
				{
					native_file_templates: { t: { format: "text", content: "${a}\n" } },
					native_files: { "x.txt": { template: "t", vars: { a: "${b}", b: "${a}" } } },
				},
				"references itself in a cycle",
			],
			[
				{
					native_files: {
						"x.json": {
							format: "json",
							content: { exports: {} },
							derive: { exports: { files: "src", bogus: true, key: ".${subpath}", value: "./${file}" } },
						},
					},
				},
				"unknown field",
			],
			[
				{
					native_files: {
						"x.json": {
							format: "json",
							content: {},
							derive: { exports: { files: "src", key: ".${subpath}", value: "./${file}" } },
						},
					},
				},
				"no placeholder",
			],
			[
				{
					native_file_groups: [{ paths: "nowhere/*/x.json", format: "json", content: {} }],
				},
				"matches no directory",
			],
			[
				{
					native_file_groups: [
						{ paths: "x.json", format: "json", content: {} },
						{ paths: "x.json", format: "json", content: {} },
					],
				},
				"two native_file_groups",
			],
			[{ dfconfig_discovery_exclude: ["tests/**"] }, "matches no nested dfconfig"],
		];
		for (const [environment, message] of cases) {
			const root = await genericFixture(environment);
			await mkdir(join(root, "src"), { recursive: true });
			await writeFile(join(root, "src/index.ts"), "export {};\n");
			await expect(reconcileNativeConfigs(root)).rejects.toThrow(message);
		}

		// Derivation failures: duplicate keys, empty and missing sources,
		// unknown derive variables.
		const duplicate = await rawFixture({
			"repo.dfconfig": JSON.stringify({
				repo: {
					environment: {
						native_files: {
							"package.json": {
								format: "json",
								content: { exports: {} },
								derive: {
									exports: { files: "src", extensions: [".ts"], key: ".${subpath}", value: "./src/${file}" },
								},
							},
						},
					},
				},
			}),
			"src/foo.ts": "export {};\n",
			"src/foo/index.ts": "export {};\n",
		});
		await expect(reconcileNativeConfigs(duplicate)).rejects.toThrow("duplicate key");

		const empty = await rawFixture({
			"repo.dfconfig": JSON.stringify({
				repo: {
					environment: {
						native_files: {
							"package.json": {
								format: "json",
								content: { exports: {} },
								derive: {
									exports: {
										files: "src",
										extensions: [".ts"],
										exclude: ["**/*.test.ts"],
										key: ".${subpath}",
										value: "./src/${file}",
									},
								},
							},
						},
					},
				},
			}),
			"src/foo.test.ts": "export {};\n",
		});
		await expect(reconcileNativeConfigs(empty)).rejects.toThrow("derived no entries");

		const missingSource = await genericFixture({
			native_files: {
				"package.json": {
					format: "json",
					content: { exports: {} },
					derive: { exports: { files: "nope", key: ".${subpath}", value: "./${file}" } },
				},
			},
		});
		await expect(reconcileNativeConfigs(missingSource)).rejects.toThrow("does not exist");

		const unknownDeriveVar = await rawFixture({
			"repo.dfconfig": JSON.stringify({
				repo: {
					environment: {
						native_files: {
							"package.json": {
								format: "json",
								content: { exports: {} },
								derive: { exports: { files: "src", key: "./${nope}", value: "./src/${file}" } },
							},
						},
					},
				},
			}),
			"src/index.ts": "export {};\n",
		});
		await expect(reconcileNativeConfigs(unknownDeriveVar)).rejects.toThrow("unknown variable");

		// Nested documents fail closed on root-only and unknown declarations.
		for (const [nested, message] of [
			["repo:\n  environment:\n    materialize_only: true\n", "root-document only"],
			["repo:\n  environment:\n    bogus: {}\n", "unknown field"],
			["native_files: {}\n", "may only declare"],
			["repo:\n  identity: { repo: x }\n", "belongs in the root document"],
		] as Array<[string, string]>) {
			const root = await rawFixture({
				"repo.dfconfig": "{}\n",
				"packages/lib/package.dfconfig": nested,
			});
			await expect(reconcileNativeConfigs(root)).rejects.toThrow(message);
		}

		// Standalone rendering refuses context-dependent declarations.
		expect(() => renderNativeFile("x.json", { template: "t" })).toThrow("needs repository context");
	});
});

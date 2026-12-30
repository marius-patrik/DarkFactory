import { describe, expect, it, test } from "bun:test";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { nativeAssetCandidates } from "../../../../scripts/packages/harness/scripts/package-assets.ts";

const repoRoot = join(import.meta.dir, "..", "..", "..", "..", "..");

describe("standalone packaging", () => {
	test("selects native pi-tui layouts for Darwin, Linux, and Windows", () => {
		expect(nativeAssetCandidates("darwin", "arm64").map((entry) => entry.file)).toContain("darwin-platform.node");
		expect(nativeAssetCandidates("linux", "x64").map((entry) => entry.file)).toContain("linux-platform-x11.node");
		expect(nativeAssetCandidates("win32", "x64").map((entry) => entry.file)).toContain("win32-platform.node");
	});

	test("retains pinned-package legacy native layouts as compatible fallbacks", () => {
		expect(nativeAssetCandidates("darwin", "arm64").map((entry) => entry.file)).toContain("darwin-modifiers.node");
		expect(nativeAssetCandidates("win32", "arm64").map((entry) => entry.file)).toContain("win32-console-mode.node");
	});

	test("compiles the worker under the exact path used by pi at runtime", async () => {
		// Bun's compiled worker identity must match the constructor's exact specifier.
		// The CLI entry forwards to the harness implementation without duplicating it.
		const build = await readFile(
			new URL("../../../../scripts/packages/harness/scripts/build.ts", import.meta.url),
			"utf8",
		);
		const cli = await readFile(new URL("../../../../../apps/cli/src/cli.ts", import.meta.url), "utf8");
		const entry = await readFile(
			new URL("../../../../../apps/cli/src/image-resize-worker.ts", import.meta.url),
			"utf8",
		);
		expect(build).toContain("./apps/cli/src/image-resize-worker.ts");
		expect(cli).toContain('new Worker(new URL("./image-resize-worker.ts", import.meta.url))');
		expect(entry).toContain('import "../../../packages/harness/src/image-resize-worker.ts"');
	});
});

describe("packageAssets without a native pi-tui module", () => {
	test("builds instead of failing when the platform has no prebuilt helper (Linux CI)", async () => {
		const { mkdtemp, mkdir: makeDir, writeFile, rm } = await import("node:fs/promises");
		const { tmpdir } = await import("node:os");
		const { join } = await import("node:path");
		const { existsSync } = await import("node:fs");
		const { packageAssets } = await import("../../../../scripts/packages/harness/scripts/package-assets.ts");
		const root = await mkdtemp(join(tmpdir(), "df-pack-"));
		try {
			await makeDir(join(root, "node_modules", "@silvia-odwyer", "photon-node"), { recursive: true });
			await writeFile(join(root, "node_modules", "@silvia-odwyer", "photon-node", "photon_rs_bg.wasm"), "wasm");
			await makeDir(join(root, "assets"), { recursive: true });
			await writeFile(join(root, "assets", "a.json"), "{}");
			await packageAssets(root, "linux", "x64");
			expect(existsSync(join(root, "dist", "photon_rs_bg.wasm"))).toBe(true);
			expect(existsSync(join(root, "dist", "assets", "a.json"))).toBe(true);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});
});

describe("biome configuration", () => {
	const harnessDir = join(import.meta.dir, "..", "..", "..", "..", "..", "packages", "harness");

	test("uses tabs, width 120, double quotes and blocks unused imports and variables", async () => {
		const json = JSON.parse(await readFile(new URL("../../../../../biome.json", import.meta.url), "utf8"));
		expect(json.formatter).toMatchObject({ indentStyle: "tab", lineWidth: 120 });
		expect(json.javascript.formatter.quoteStyle).toBe("double");
		expect(json.linter.rules.preset ?? json.linter.rules.recommended).toBe("recommended");
		expect(json.linter.rules.correctness).toMatchObject({ noUnusedImports: "error", noUnusedVariables: "error" });
	});

	test("the pinned Biome accepts the configuration and formats with it", () => {
		const result = Bun.spawnSync([process.execPath, "x", "biome", "format", "--stdin-file-path=sample.ts"], {
			cwd: harnessDir,
			stdin: Buffer.from("const a = 'x'; export function f() { return a }\n"),
		});
		expect(result.exitCode).toBe(0);
		expect(result.stdout.toString()).toBe('const a = "x";\nexport function f() {\n\treturn a;\n}\n');
	});

	test("package.json pins Biome and exposes format, lint and check", async () => {
		// One manifest, at the repository root, pins the formatter for the whole tree.
		const pkg = JSON.parse(await readFile(new URL("../../../../../package.json", import.meta.url), "utf8"));
		expect(pkg.devDependencies["@biomejs/biome"]).toMatch(/^\d+\.\d+\.\d+$/);
		expect(pkg.scripts).toMatchObject({ format: "biome format --write .", lint: "biome lint .", check: "biome ci ." });
	});
});

describe("the build and the verifier agree on where dist is", () => {
	// The build wrote `./dist/<asset>` (the build runs from the repository root) while
	// `verify-target.ts`, `packageAssets`, and the packaging smoke all resolved
	// `packages/harness/dist`. The release then failed on all five targets with
	// `ENOENT ... posix_spawn '.../packages/harness/dist/df-linux-x64'` — after `bun build`
	// reported success *and* after the build's own existence guard passed, because the guard
	// looked in the same wrong place.
	//
	// Both scripts are read as text rather than executed: a `bun build --compile` is far too slow
	// for a unit test, and the defect is precisely that two constants disagree.
	const build = readFileSync(join(repoRoot, ".dev/scripts/packages/harness/scripts/build.ts"), "utf8");
	const verify = readFileSync(join(repoRoot, ".dev/scripts/packages/harness/scripts/verify-target.ts"), "utf8");
	const assets = readFileSync(join(repoRoot, ".dev/scripts/packages/harness/scripts/package-assets.ts"), "utf8");

	it("the build compiles into packages/harness/dist, not the repository root", () => {
		expect(build).toContain('join(root, "packages", "harness", "dist")');
		expect(build).not.toContain('join("dist", asset)');
	});

	it("the verifier reads the directory the build writes", () => {
		expect(verify).toContain('const dist = join(harnessRoot, "dist")');
		// The verifier script lives under .dev/scripts/, mirroring packages/harness, so it
		// derives the repository root five directories up and names packages/harness from there;
		// dirname(import.meta.dir) would name the .dev mirror, where no VERSION or dist exists.
		expect(verify).toContain('const repositoryRoot = resolve(import.meta.dir, "..", "..", "..", "..", "..")');
		expect(verify).toContain('const harnessRoot = join(repositoryRoot, "packages", "harness")');
		expect(verify).not.toContain("const harnessRoot = dirname(import.meta.dir)");
	});

	it("all three derive dist from packages/harness", () => {
		expect(assets).toContain('const harnessRoot = join(root, "packages", "harness")');
		expect(assets).toContain('const dist = existsSync(harnessRoot) ? join(harnessRoot, "dist") : join(root, "dist")');
	});
});

describe("the packaging smoke agrees with the packager about the native module", () => {
	// `packageAssets` treats the prebuilt native helper as optional and warns when it is missing;
	// `packagingSmoke` required one. All five release targets failed on
	// `Packaged pi-tui native module is missing for <platform>-<arch>`, and pi-tui 0.85.1 ships no
	// `linux/` directory at all, so on Linux there was nothing to find by design.
	const cli = readFileSync(join(repoRoot, "apps/cli/src/cli.ts"), "utf8");
	const assets = readFileSync(join(repoRoot, ".dev/scripts/packages/harness/scripts/package-assets.ts"), "utf8");

	it("the packager treats the native module as optional", () => {
		expect(assets).toContain("building without it");
	});

	it("the smoke does not fail a build that legitimately has none", () => {
		// The error string survives in a comment explaining the fix, so assert on the code: no
		// `throw` carries it.
		expect(cli).not.toMatch(/throw new Error\(`Packaged pi-tui native module is missing/);
	});

	it("the smoke still refuses a native module that is present but broken", () => {
		// Optional is not unchecked: a module that exists must still load.
		expect(cli).toContain("Packaged pi-tui native module did not load");
	});
});

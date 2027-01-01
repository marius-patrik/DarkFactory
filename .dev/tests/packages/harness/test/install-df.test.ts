import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { chmod, cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BINARY_NAME, stage, WRAPPER_NAME } from "../../../../scripts/packages/harness/scripts/install";

const binaryName = process.platform === "win32" ? `${BINARY_NAME}.exe` : BINARY_NAME;
const wrapperName = process.platform === "win32" ? `${WRAPPER_NAME}.cmd` : WRAPPER_NAME;

const roots: string[] = [];
afterEach(async () => {
	for (const path of roots.splice(0)) await rm(path, { recursive: true, force: true });
});

/** Builds the minimal `dist/` + `.dev/scripts/` shape a staged install reads. */
async function harnessFixture(): Promise<string> {
	const root = await mkdtemp(join(tmpdir(), "df-install-test-"));
	roots.push(root);
	await mkdir(join(root, "dist", "assets", "skills"), { recursive: true });
	await mkdir(join(root, "dist", "native", "darwin", "prebuilds"), { recursive: true });
	await mkdir(join(root, "scripts"), { recursive: true });
	await writeFile(
		join(root, "dist", process.platform === "win32" ? "df.exe" : "df"),
		"#!/bin/sh\nprintf 'runtime:%s\\n' \"$*\"\n",
	);
	await chmod(join(root, "dist", process.platform === "win32" ? "df.exe" : "df"), 0o755);
	await writeFile(join(root, "dist", "assets", "graph.darkfactory.json"), "{}");
	await writeFile(join(root, "dist", "native", "darwin", "prebuilds", "darwin-platform.node"), "");
	await mkdir(join(root, ".dev", "scripts"), { recursive: true });
	await writeFile(join(root, ".dev/scripts", "df-wrapper.sh"), "#!/bin/sh\nprintf 'wrapper:%s\\n' \"$*\"\n");
	await writeFile(join(root, ".dev/scripts", "df-wrapper.cmd"), "#!/bin/sh\nprintf 'wrapper:%s\\n' \"$*\"\n");
	return root;
}

describe("staging the df runtime", () => {
	test("stages the wrapper, the binary and both resource trees", async () => {
		const root = await harnessFixture();
		const prefix = join(root, "prefix");
		const result = await stage({ root, prefix });

		expect(result.bin).toBe(join(prefix, "bin"));
		expect(result.installed).toEqual([binaryName, wrapperName, "assets", "native"]);
		for (const entry of [wrapperName, binaryName, "assets", "native"]) {
			expect(existsSync(join(result.bin, entry))).toBe(true);
		}
		expect(await readFile(join(result.bin, "assets", "graph.darkfactory.json"), "utf8")).toBe("{}");
		expect(existsSync(join(result.bin, "native", "darwin", "prebuilds", "darwin-platform.node"))).toBe(true);
	});

	test("the staged wrapper and binary are both executable", async () => {
		const root = await harnessFixture();
		const { bin } = await stage({ root, prefix: join(root, "prefix") });
		for (const entry of [wrapperName, binaryName]) {
			expect(existsSync(join(bin, entry))).toBe(true);
		}
		// A staged runtime that is not executable fails at exec, not at install. Windows
		// has no executable mode bits; there the .cmd/.exe names are the exec contract.
		if (process.platform !== "win32") {
			const { mode } = await Bun.file(join(bin, wrapperName)).stat();
			expect(mode! & 0o111).not.toBe(0);
		}
	});

	test("an unbuilt harness fails at install rather than staging a broken runtime", async () => {
		const root = await mkdtemp(join(tmpdir(), "df-install-test-"));
		roots.push(root);
		await expect(stage({ root, prefix: join(root, "prefix") })).rejects.toThrow(/bun run build/);
	});

	test("the staged wrapper is the repository wrapper, not a private copy", async () => {
		const root = await harnessFixture();
		// Derived from this file, not process.cwd(). The wrapper moved with the harness workspace, and a
		// test that reads the repository through the working directory passes or fails depending on
		// where it was launched from.
		const wrapperFile = process.platform === "win32" ? "df-wrapper.cmd" : "df-wrapper.sh";
		const repositoryWrapper = join(import.meta.dir, "..", "..", "..", "..", "scripts", wrapperFile);
		await cp(repositoryWrapper, join(root, ".dev/scripts", wrapperFile));
		const { bin } = await stage({ root, prefix: join(root, "prefix") });
		expect(await readFile(join(bin, wrapperName), "utf8")).toBe(await readFile(repositoryWrapper, "utf8"));
	});
});

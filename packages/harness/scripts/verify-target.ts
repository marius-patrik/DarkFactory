/**
 * Proves one built `df` actually runs, and records what was built.
 *
 * Compiling for a platform is not the same as working on it: a bundle can build for all five
 * targets and still fail on one of them because a native module is missing, a worker cannot be
 * found, or the file landed under a name nothing executes. Each target is therefore built on a
 * runner that is natively that platform and architecture, and the binary is run here before it is
 * allowed to become a release artifact.
 */
import { copyFile, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { RECORD_SUFFIX, writeReleaseChecksums } from "./release-checksums.ts";
import { releaseAssetName, requireReleaseTarget } from "./release-targets.ts";

const harnessRoot = dirname(import.meta.dir);
// The wrapper is a repository-level script, two directories above plugins/harness.
const repositoryRoot = resolve(harnessRoot, "..", "..");
const dist = join(harnessRoot, "dist");
const args = process.argv.slice(2);
const targetName = args[args.indexOf("--target") + 1] ?? `${process.platform}-${process.arch}`;
const target = requireReleaseTarget(targetName);
const asset = releaseAssetName(target.name);
const binary = join(dist, asset);

async function run(command: string[], label: string, quiet = false, cwd = harnessRoot): Promise<void> {
	// The image-resize worker is resolved against the working directory at run time, so the smoke
	// runs from the harness root where that path exists. A packaged df installed anywhere else
	// cannot find it; that is a separate defect and not something this step should hide.
	const child = Bun.spawn(command, { cwd, stdout: "pipe", stderr: "pipe" });
	const [code, out, err] = await Promise.all([
		child.exited,
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
	]);
	if (code !== 0) {
		throw new Error(`${label} failed for ${target.name} with exit ${code}: ${(err || out).trim()}`);
	}
	process.stdout.write(`${label}: ${quiet ? "ok" : (out || "").trim() || "ok"}\n`);
}

// `--help` is a multi-page usage dump, so only its exit status is interesting here.
const declaredVersion = (process.env.DF_BUILD_VERSION ?? process.env.DF_RELEASE_VERSION ?? "").replace(/^v/, "");
await run([binary, "--version"], "release version", false);
await run([binary, "--help"], "help", true);
await run([binary, "__packaging-smoke"], "packaging smoke");

/**
 * Windows may keep a transient executable mapped briefly after the launched
 * wrapper exits. Limit cleanup retries to disposable verification staging only.
 */
async function removeWrapperStage(stage: string): Promise<void> {
	for (let attempt = 0; attempt < 12; attempt++) {
		try {
			await rm(stage, { recursive: true, force: true });
			return;
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (process.platform !== "win32" || (code !== "EBUSY" && code !== "EPERM")) throw error;
			if (attempt === 11) {
				console.warn(`Windows retained temporary smoke executable: ${stage}`);
				return;
			}
			await Bun.sleep(250);
		}
	}
}

if (target.platform === "win32") {
	// The Windows wrapper is only executable on Windows, so this is the one place its contract can
	// actually be checked rather than read. It is staged the way an install stages it: the wrapper
	// named `df` on PATH with the DarkFactory binary beside it as `df-bin.exe`.
	const stage = await mkdtemp(join(tmpdir(), "df-wrapper-"));
	try {
		await copyFile(join(repositoryRoot, ".dev/scripts", "df-wrapper.cmd"), join(stage, "df.cmd"));
		await copyFile(binary, join(stage, "df-bin.exe"));
		const child = Bun.spawn([join(stage, "df.cmd"), "providers"], { cwd: stage, stdout: "pipe", stderr: "pipe" });
		const [code, , err] = await Promise.all([
			child.exited,
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
		]);
		if (code !== 0) throw new Error(`df.cmd providers failed for ${target.name} with exit ${code}: ${err.trim()}`);
		process.stdout.write("df.cmd: reached the DarkFactory binary\n");
	} finally {
		await removeWrapperStage(stage);
	}
}

// Ship the complete runtime, not only a compiled executable: the image worker, assets,
// wasm and optional native prebuilds are resolved next to the running binary.
const bundle = `${asset}.tar.gz`;
const contents = (await readdir(dist))
	.filter((entry) => entry !== bundle && !entry.endsWith(RECORD_SUFFIX) && entry !== "checksums.txt")
	.sort();
for (const required of [asset, "assets", "plugins", "schemas", "photon_rs_bg.wasm"]) {
	if (!contents.includes(required)) throw new Error(`df bundle is missing ${required}`);
}
async function tarCommand(args: string[], cwd: string): Promise<void> {
	const child = Bun.spawn(["tar", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
	const [exit, stdout, stderr] = await Promise.all([
		child.exited,
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
	]);
	if (exit !== 0) throw new Error(`tar ${args[0]} failed: ${stderr || stdout}`);
}
await tarCommand(["-czf", bundle, ...contents], dist);

// Unpack in an unrelated temporary directory and execute from there. This catches source-tree
// relative lookups and archive layout problems before publishing the release.
const standalone = await mkdtemp(join(tmpdir(), "df-standalone-"));
try {
	// Git for Windows tar interprets a drive-prefixed -f path as remote host syntax.
	// Extract the archive by a local filename; the package is still run from this unrelated temp root.
	await copyFile(join(dist, bundle), join(standalone, bundle));
	await tarCommand(["-xzf", bundle, "-C", standalone], standalone);
	await rm(join(standalone, bundle));
	const installed = join(standalone, asset);
	if ((await readdir(standalone)).includes("packages") || (await readdir(standalone)).includes("node_modules"))
		throw new Error("Source-free archive incorrectly includes a development checkout");
	await run([installed, "__packaging-smoke"], "standalone packaging smoke", true, standalone);
	await run([installed, "--help"], "standalone help", true, standalone);
	await run([installed, "providers"], "standalone provider discovery", true, standalone);
	await run([installed, "graph", "validate"], "standalone canonical graph", true, standalone);
	await run([installed, "plugin", "list", "--json"], "standalone official plugin discovery", true, standalone);
	// A bounded graph transition must be executable without a GitHub token or source checkout.
	const eventPath = join(standalone, "graph-event.json");
	const statePath = join(standalone, "graph-state.json");
	await writeFile(
		eventPath,
		JSON.stringify({ type: "node.completed", node: "request-intake", outcome: "success", outputs: {} }),
	);
	await writeFile(
		statePath,
		JSON.stringify({
			run_id: "df17-local-transition",
			current_node: "request-intake",
			outputs: {},
			hints: [],
		}),
	);
	const lifecycle = Bun.spawn([installed, "graph", "plan", "--event", eventPath, "--state", statePath], {
		cwd: standalone,
		stdout: "pipe",
		stderr: "pipe",
	});
	const [planExit, planStdout, planStderr] = await Promise.all([
		lifecycle.exited,
		new Response(lifecycle.stdout).text(),
		new Response(lifecycle.stderr).text(),
	]);
	if (planExit !== 0) throw new Error(`Standalone graph plan failed: ${planStderr || planStdout}`);
	const next = JSON.parse(planStdout) as { type?: string; nodes?: string[] };
	if (next.type !== "run" || !next.nodes?.includes("planning"))
		throw new Error(`Standalone graph did not advance request-intake to planning: ${planStdout}`);
	await writeFile(
		eventPath,
		JSON.stringify({ type: "node.completed", node: "planning", outcome: "quota_exhausted", outputs: {} }),
	);
	await writeFile(
		statePath,
		JSON.stringify({
			run_id: "df17-local-transition",
			current_node: "planning",
			outputs: {},
			hints: [],
		}),
	);
	const blocked = Bun.spawn([installed, "graph", "plan", "--event", eventPath, "--state", statePath], {
		cwd: standalone,
		stdout: "pipe",
		stderr: "pipe",
	});
	const [blockedExit, blockedOutput, blockedError] = await Promise.all([
		blocked.exited,
		new Response(blocked.stdout).text(),
		new Response(blocked.stderr).text(),
	]);
	if (blockedExit !== 0) throw new Error(`Quota-blocked graph plan failed: ${blockedError}`);
	const quota = JSON.parse(blockedOutput) as { type?: string; status?: string };
	if (quota.type !== "comment" || quota.status !== "Blocked")
		throw new Error(`Quota exhaustion was not checkpoint-blocked: ${blockedOutput}`);
	process.stdout.write("standalone graph: request-to-planning transition and quota block validated\\n");
	// Negative acceptance is executable: invalid input must fail rather than producing a false pass.
	const invalidGraph = join(standalone, "invalid-graph.json");
	await writeFile(invalidGraph, "{not json");
	const invalid = Bun.spawn([installed, "graph", "validate", invalidGraph], {
		cwd: standalone,
		stdout: "pipe",
		stderr: "pipe",
	});
	const [invalidExit, invalidStdout, invalidStderr] = await Promise.all([
		invalid.exited,
		new Response(invalid.stdout).text(),
		new Response(invalid.stderr).text(),
	]);
	if (invalidExit === 0)
		throw new Error(`Invalid graph was accepted by extracted binary: ${invalidStdout} ${invalidStderr}`);
	process.stdout.write("standalone invalid graph: rejected as required\\n");
	const child = Bun.spawn([join(standalone, asset), "--version"], { cwd: standalone, stdout: "pipe", stderr: "pipe" });
	const [exit, output, diagnostics] = await Promise.all([
		child.exited,
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
	]);
	if (exit !== 0 || (declaredVersion !== "" && output.trim() !== `df v${declaredVersion}`)) {
		throw new Error(
			`Source-free version mismatch: expected df v${declaredVersion}, observed ${output.trim()} ${diagnostics.trim()}`,
		);
	}
	// The extracted source-free binary must discover AND execute real capability actions
	// against a separate consumer directory. Matrix discovery alone is not proof that the
	// packaged scheduler or subprocess runner works.
	const consumer = join(standalone, "consumer");
	await mkdir(consumer, { recursive: true });
	const manifest = {
		name: "df-release-smoke",
		packageManager: "bun@1.4.4",
		version: "1.0.0",
		private: true,
		scripts: {
			test: "bun -e \"console.log('real test')\"",
			lint: "bun -e \"console.log('real lint')\"",
			typecheck: "bun -e \"console.log('real typecheck')\"",
			"format:check": "bun -e \"console.log('real formatting')\"",
		},
	};
	await writeFile(join(consumer, "package.json"), JSON.stringify(manifest));
	await run(["bun", "install"], "fixture dependency resolution", true, consumer);
	await run([installed, "ci", "matrix", "--repo", consumer], "standalone capability discovery", true, consumer);

	async function qualitySummary(): Promise<{
		planned: number;
		executed: number;
		passed: number;
		failed: number;
		blocked: number;
	}> {
		// Source-free df cannot infer the Bun installation of the test runner. Explicitly
		// provide the external consumer toolchain, including on Windows where Path/PATH
		// duplicates can cause cmd.exe to choose a stale PATH value.
		const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toUpperCase() !== "PATH"));
		env.PATH = [dirname(process.execPath), process.env.PATH ?? process.env.Path ?? ""].join(delimiter);
		const child = Bun.spawn([installed, "ci", "quality", "--repo", consumer, "--workers", "2", "--json"], {
			cwd: consumer,
			env,
			stdout: "pipe",
			stderr: "pipe",
		});
		const [exit, output, diagnostics] = await Promise.all([
			child.exited,
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
		]);
		const summary = JSON.parse(output) as {
			planned: number;
			executed: number;
			passed: number;
			failed: number;
			blocked: number;
		};
		if (exit !== (summary.failed === 0 && summary.blocked === 0 ? 0 : 1)) {
			throw new Error(`Packaged quality exit ${exit} disagrees with summary: ${diagnostics || output}`);
		}
		return summary;
	}
	const green = await qualitySummary();
	if (
		green.planned < 4 ||
		green.executed !== green.planned ||
		green.passed !== green.planned ||
		green.failed ||
		green.blocked
	) {
		throw new Error(`Packaged quality did not execute every required action: ${JSON.stringify(green)}`);
	}
	// A real failing consumer command must produce a failed action and a failing exit.
	await writeFile(
		join(consumer, "package.json"),
		JSON.stringify({ ...manifest, scripts: { ...manifest.scripts, test: 'bun -e "process.exit(17)"' } }),
	);
	const red = await qualitySummary();
	if (red.failed !== 1 || red.executed !== red.planned || red.passed !== red.planned - 1 || red.blocked) {
		throw new Error(`Packaged quality concealed a failing consumer: ${JSON.stringify(red)}`);
	}
	process.stdout.write("standalone quality: required actions executed; a failing action remained fatal\n");
} finally {
	await rm(standalone, { recursive: true, force: true, maxRetries: 12, retryDelay: 250 });
}

// One per-target digest record includes both backwards-compatible raw binary and complete bundle.
await writeReleaseChecksums(dist, [asset, bundle], `${asset}${RECORD_SUFFIX}`);
process.stdout.write(`verified dist/${asset} and dist/${bundle} with recorded digests\n`);

import { existsSync } from "node:fs";
import { chmod, cp, mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { releaseAssetName, resolveHostTarget } from "./release-targets.ts";

/** Name the staged wrapper takes on `PATH`. It dispatches; it is not the runtime. */
export const WRAPPER_NAME = "df";

/** Name the compiled runtime takes beside the wrapper, which is what `df-wrapper.sh` looks for. */
export const BINARY_NAME = "df-bin";

/**
 * Resources the compiled binary resolves beside itself.
 *
 * `apps/cli/src/cli.ts` loads platform prebuilds from `dirname(process.execPath)`, and
 * `harness/src/ci/installer.ts` and `templates.ts` look for `assets/` next to the executable. A
 * staged install that omits either tree yields a `df` that loads and lists providers and then fails
 * at the first operation needing a bundled resource, so both travel with the binary.
 */
const RESOURCE_DIRS = ["assets", "native"] as const;
interface StageOptions {
	/** Repository root holding `packages/harness/dist/` and `.dev/scripts/` (a bare `dist/` is also accepted). */
	root: string;
	/** Destination prefix; the staged runtime lands in `<prefix>/bin`. */
	prefix: string;
}
interface StageResult {
	/** Installed prefix. */
	prefix: string;
	/** Directory added to `PATH`. */
	bin: string;
	/** Paths written, relative to the prefix, in install order. */
	installed: string[];
}

/**
 * Stages a complete, self-contained `df` runtime into `<prefix>/bin`.
 *
 * the `final-architecture-dry-and-deletion` skill gives every concern one final owner, and `.dev/scripts/df-wrapper.sh` is that
 * owner for the `PATH` contract. This is the only supported way to put it on `PATH`: it stages the
 * wrapper, the compiled binary, and the resource trees together, because a partial copy is a
 * runtime that fails later rather than one that fails now.
 *
 * @param options Stage destinations.
 * @returns What was written and where.
 * @throws Error when the harness has not been built, since that is the failure this exists to prevent.
 */
export async function stage({ root, prefix }: StageOptions): Promise<StageResult> {
	const harnessDist = join(root, "packages", "harness", "dist");
	const dist = existsSync(harnessDist) ? harnessDist : join(root, "dist");
	// The build names its output after the release target (df-<platform>-<arch>); a bare
	// df/df.exe beside it is accepted for fixtures and manual builds.
	const bare = join(dist, process.platform === "win32" ? "df.exe" : "df");
	const candidates = [bare];
	try {
		candidates.push(join(dist, releaseAssetName(resolveHostTarget(process.platform, process.arch).name)));
	} catch {
		// An unpublished host can still stage a manually built bare df.
	}
	const binary = candidates.find((candidate) => existsSync(candidate)) ?? bare;
	if (!existsSync(binary)) {
		throw new Error(
			`No compiled df at ${binary}. Run \`bun run build\` first, or use \`bun run install:df\` which builds before staging.`,
		);
	}

	const bin = join(prefix, "bin");
	await mkdir(bin, { recursive: true });

	// The wrappers look for the binary beside them: df-bin on POSIX, df-bin.exe on Windows,
	// where the wrapper itself is df.cmd. Staging the binary as `df` and then copying the
	// shell wrapper over it (the old Windows path) destroyed the runtime it had just staged.
	const binaryName = process.platform === "win32" ? `${BINARY_NAME}.exe` : BINARY_NAME;
	const wrapperName = process.platform === "win32" ? `${WRAPPER_NAME}.cmd` : WRAPPER_NAME;
	const wrapperSource = process.platform === "win32" ? "df-wrapper.cmd" : "df-wrapper.sh";
	await cp(binary, join(bin, binaryName));
	await cp(join(root, ".dev/scripts", wrapperSource), join(bin, wrapperName));
	if (process.platform !== "win32") {
		await chmod(join(bin, binaryName), 0o755);
		await chmod(join(bin, wrapperName), 0o755);
	}

	const installed = [binaryName, wrapperName];
	for (const directory of RESOURCE_DIRS) {
		const source = join(dist, directory);
		if (!existsSync(source)) continue;
		await cp(source, join(bin, directory), { recursive: true });
		installed.push(directory);
	}

	return { prefix, bin, installed };
}

if (import.meta.main) {
	const prefixArgument = process.argv.indexOf("--prefix");
	const prefix =
		prefixArgument === -1 ? join(process.env.HOME ?? process.cwd(), ".agents") : process.argv[prefixArgument + 1]!;

	// This script lives at .dev/scripts/packages/harness/scripts, five directories below
	// the repository root; neither the build nor the staged dist is relative to the cwd.
	const repositoryRoot = resolve(import.meta.dir, "../../../../..");
	const dist = join(repositoryRoot, "packages", "harness", "dist");
	const built =
		existsSync(join(dist, process.platform === "win32" ? "df.exe" : "df")) ||
		existsSync(join(dist, releaseAssetName(resolveHostTarget(process.platform, process.arch).name)));
	if (!built) {
		const build = Bun.spawnSync(
			[process.execPath, join(repositoryRoot, ".dev/scripts/packages/harness/scripts/build.ts")],
			{ cwd: repositoryRoot, stdout: "inherit", stderr: "inherit" },
		);
		if (build.exitCode !== 0) throw new Error(`df build failed with exit ${build.exitCode}`);
	}

	const result = await stage({ root: repositoryRoot, prefix });
	console.log(`Installed df into ${result.bin}`);
	for (const entry of result.installed) console.log(`  ${entry}`);
	console.log(`\nAdd it to PATH:\n  export PATH="${result.bin}:$PATH"`);
}

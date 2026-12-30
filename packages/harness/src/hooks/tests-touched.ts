import type { Hook, HookContext, HookResult } from "./types.ts";

/**
 * Hook that verifies test files were changed when source files were changed.
 */
export const testsTouched: Hook = {
	id: "tests-touched",
	events: ["pre-commit", "pr-open"],
	run: async (ctx: HookContext): Promise<HookResult> => {
		const sourceFiles = getSourceFiles(ctx.changedFiles);
		const testFiles = getTestFiles(ctx.changedFiles);

		if (sourceFiles.length > 0 && testFiles.length === 0) {
			const limited = sourceFiles.slice(0, 10);
			const message = `source changed without a test change: ${limited.join(", ")}`;
			return { id: "tests-touched", status: "fail", message };
		}

		return { id: "tests-touched", status: "pass" };
	},
};

function getSourceFiles(changedFiles: string[]): string[] {
	const sourceDirs = ["packages/harness/src/"];
	const sourceExts = [".ts"];
	return changedFiles.filter((path) => {
		const isSourceDir = sourceDirs.some((dir) => path.startsWith(dir));
		const isSourceExt = sourceExts.some((ext) => path.endsWith(ext));
		return isSourceDir && isSourceExt;
	});
}

function getTestFiles(changedFiles: string[]): string[] {
	// Canonical tests mirror the source tree under .dev/tests; a file directly under
	// .dev/tests/ mirrors nothing and cannot satisfy the gate.
	const testDirs = [".dev/tests/packages/", ".dev/tests/apps/", ".dev/tests/.agents/", ".dev/tests/scripts/"];
	return changedFiles.filter((path) => {
		return testDirs.some((dir) => path.startsWith(dir));
	});
}

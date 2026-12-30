import { readFileSync, writeFileSync } from "node:fs";
import { lstat, readFile, realpath, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import { type CommitIdentity, commitChunk } from "./commitChunk.ts";
import { createWorktree } from "./createWorktree.ts";
import { runGit } from "./git.ts";
import { hasConflicts, pushWithLease, resolveDefaultBranch } from "./gitWorkspace.ts";
import { type DetectedVerificationResult, runDetectedVerification } from "./runVerify.ts";
import { updateBranch } from "./updateBranch.ts";

/** Each resolution is an explicitly observed conflicted path, never an arbitrary model-selected file. */
export type ConflictResolver = (input: { file: string; content: string; baseBranch: string }) => Promise<string>;

/** A resolved Git merge with deterministic verification and immutable commit evidence. */
export interface ConflictRepairEvidence {
	status: "repaired";
	conflictedFiles: string[];
	commitSha: string;
	verification: Awaited<ReturnType<typeof runDetectedVerification>>;
}

/**
 * Completes an ALREADY IN PROGRESS deterministic merge on an isolated worktree.
 * It does not select branches, start a second merge or publish remote changes.
 * The caller must journal the outer git.branch.update effect and separately
 * perform a lease-guarded, readback-verified push.
 *
 * Model-produced text is never trusted as a success signal. The result requires
 * an unmerged-index check, actual verification commands, and a Git merge commit.
 */
export async function repairObservedMergeConflicts(options: {
	worktree: string;
	baseBranch: string;
	conflictedFiles: readonly string[];
	resolveConflict: ConflictResolver;
	identity: CommitIdentity;
	/** Durable external-effect identity added to observed Git commit message. */
	effectId: string;
}): Promise<ConflictRepairEvidence> {
	const worktree = resolve(options.worktree);
	const mergeHead = runGit(worktree, ["rev-parse", "MERGE_HEAD"]).trim();
	if (!/^[a-f0-9]{40}$/iu.test(mergeHead)) throw new Error("Conflict repair requires an active Git merge");
	const before = runGit(worktree, ["rev-parse", "HEAD"]).trim();
	const observed = runGit(worktree, ["diff", "--name-only", "--diff-filter=U", "-z"])
		.split("\0")
		.filter(Boolean)
		.sort();
	const expected = [...options.conflictedFiles].sort();
	if (!observed.length || JSON.stringify(observed) !== JSON.stringify(expected))
		throw new Error("Conflicted path manifest differs from the actual Git index");

	for (const file of observed) {
		const path = resolve(worktree, file);
		const rel = relative(worktree, path);
		if (!rel || rel.startsWith("..") || isAbsolute(rel))
			throw new Error(`Conflict path escapes isolated worktree: ${file}`);
		const real = relative(worktree, await realpath(path));
		if (!real || real.startsWith("..") || isAbsolute(real))
			throw new Error(`Conflict resolution would escape isolated worktree: ${file}`);
		const kind = await lstat(path);
		if (!kind.isFile() || kind.isSymbolicLink())
			throw new Error(`Conflict resolution supports regular files only: ${file}`);
		const content = await readFile(path, "utf8");
		const resolved = await options.resolveConflict({
			file,
			content,
			baseBranch: options.baseBranch,
		});
		if (typeof resolved !== "string" || resolved.length === 0)
			throw new Error(`Resolver returned no content for ${file}`);
		if (/^(?:<{7}|={7}|>{7})(?:$|\s)/mu.test(resolved))
			throw new Error(`Unresolved conflict markers remain in ${file}`);
		await writeFile(path, resolved, "utf8");
		runGit(worktree, ["add", "--", file]);
	}
	if (runGit(worktree, ["ls-files", "-u", "-z"]).length)
		throw new Error("Cannot complete conflict repair: unmerged Git index entries remain");

	const verification = await runDetectedVerification({
		repoDir: worktree,
		changedFiles: observed,
	});
	if (
		!verification.length ||
		verification.some(
			(entry) =>
				!entry.action.supported ||
				!entry.action.command ||
				!entry.result ||
				entry.result.timedOut ||
				entry.result.exitCode !== 0,
		)
	)
		throw new Error("Conflict repair has no successful comprehensive deterministic verification");

	const env = {
		GIT_AUTHOR_NAME: options.identity.name,
		GIT_AUTHOR_EMAIL: options.identity.email,
		GIT_COMMITTER_NAME: options.identity.name,
		GIT_COMMITTER_EMAIL: options.identity.email,
	};
	if (!/^[a-f0-9]{64}$/iu.test(options.effectId)) throw new Error("Conflict repair requires effect identity");
	runGit(
		worktree,
		["commit", "-m", `fix(conflict): resolve ${options.baseBranch}\n\nDarkFactory-Effect: ${options.effectId}`],
		{ env },
	);
	const commitSha = runGit(worktree, ["rev-parse", "HEAD"]).trim();
	const parents = runGit(worktree, ["rev-list", "--parents", "-n", "1", commitSha]).split(" ");
	if (
		!/^[a-f0-9]{40}$/iu.test(commitSha) ||
		parents.length !== 3 ||
		!parents.includes(before) ||
		!parents.includes(mergeHead)
	)
		throw new Error("Conflict repair did not produce an observed two-parent merge commit");
	if (runGit(worktree, ["status", "--porcelain"]).trim())
		throw new Error("Conflict repair left uncommitted workspace changes");
	return { status: "repaired", conflictedFiles: observed, commitSha, verification };
}

// --- Finish-branch conflict repair (dev): repairBranchConflicts ---

/** Options for repairing branch conflicts. */
export interface ConflictRepairOptions {
	/** Root directory of the repository. */
	repoDir: string;
	/** Branch that is conflicting with the base branch. */
	branch: string;
	/** Optional explicit default branch; resolved dynamically via repo.dfconfig if omitted. */
	defaultBranch?: string;
	/** Optional directory for worktrees. */
	worktreesDir?: string;
	/** Git commit author/committer identity. */
	identity?: CommitIdentity;
	/**
	 * Callback to invoke model conflict resolution on a conflicted file.
	 * Receives the file path and content containing git conflict markers.
	 * Must return the resolved file content without conflict markers.
	 */
	resolveConflict?: (params: { file: string; content: string }) => Promise<string> | string;
	/** Verification timeout in milliseconds. */
	verifyTimeoutMs?: number;
}

/** Result of a branch conflict repair operation. */
export type ConflictRepairResult =
	| {
			status: "clean";
			defaultBranch: string;
			updated: true;
	  }
	| {
			status: "repaired";
			defaultBranch: string;
			conflictedFiles: string[];
			commitSha: string | null;
			pushed: boolean;
			verification: DetectedVerificationResult[];
	  }
	| {
			status: "failed";
			defaultBranch: string;
			conflictedFiles?: string[];
			error: string;
	  };

const DEFAULT_BOT_IDENTITY: CommitIdentity = {
	name: "darkfactory-pipeline[bot]",
	email: "69584331+darkfactory-pipeline[bot]@users.noreply.github.com",
};

/**
 * Resolves repository base branch dynamically and performs deterministic update
 * or model-guided conflict repair.
 *
 * 1. Resolves canonical default branch from repo.dfconfig.
 * 2. Attempts deterministic git merge first.
 * 3. Invokes model conflict resolution only when real conflicts require judgement.
 * 4. Reruns detected verification on the repaired worktree.
 * 5. Commits and pushes deterministically, then prepares graph re-entry.
 *
 * @param options - Conflict repair options.
 * @returns {@link ConflictRepairResult}.
 */
export async function repairBranchConflicts(options: ConflictRepairOptions): Promise<ConflictRepairResult> {
	const repoDir = resolve(options.repoDir);
	const worktreesDir = options.worktreesDir ? resolve(options.worktreesDir) : join(repoDir, ".worktrees");
	const identity = options.identity ?? DEFAULT_BOT_IDENTITY;

	// 1. Resolve the canonical base dynamically and fail closed if repository identity is unavailable.
	const defaultBranch = options.defaultBranch ?? (await resolveDefaultBranch(repoDir));

	// 2. Obtain or create worktree for the branch
	const { worktreePath } = createWorktree({
		repo: repoDir,
		branch: options.branch,
		base: defaultBranch,
		workRoot: worktreesDir,
	});
	let expectedRemoteSha: string;
	try {
		expectedRemoteSha = runGit(worktreePath, ["rev-parse", `refs/remotes/origin/${options.branch}`]);
	} catch (error) {
		return {
			status: "failed",
			defaultBranch,
			error: `Conflict repair requires an existing observed remote branch ${options.branch}: ${(error as Error).message}`,
		};
	}

	// 3. Attempt deterministic git update first
	let conflictedFiles: string[] = [];
	try {
		const updateResult = await updateBranch({
			worktree: worktreePath,
			base: defaultBranch,
			identity,
		});

		if (updateResult.status === "clean") {
			return {
				status: "clean",
				defaultBranch,
				updated: true,
			};
		}

		conflictedFiles = updateResult.conflictedFiles;
	} catch (error) {
		return {
			status: "failed",
			defaultBranch,
			error: `Deterministic update failed before merge: ${(error as Error).message}`,
		};
	}

	// 4. If conflicts exist, invoke model conflict resolution only if resolver provided
	if (!options.resolveConflict) {
		// Abort in-progress merge
		try {
			runGit(worktreePath, ["merge", "--abort"]);
		} catch {
			// Ignore
		}
		return {
			status: "failed",
			defaultBranch,
			conflictedFiles,
			error: `Conflicts detected in ${conflictedFiles.join(", ")}, but no conflict resolver was provided.`,
		};
	}

	// Resolve each conflicted file
	for (const file of conflictedFiles) {
		const filePath = join(worktreePath, file);
		let content: string;
		try {
			content = readFileSync(filePath, "utf8");
		} catch (readErr) {
			try {
				runGit(worktreePath, ["merge", "--abort"]);
			} catch {
				// Ignore
			}
			return {
				status: "failed",
				defaultBranch,
				conflictedFiles,
				error: `Could not read conflicted file ${file}: ${(readErr as Error).message}`,
			};
		}

		try {
			const resolvedContent = await options.resolveConflict({ file, content });
			writeFileSync(filePath, resolvedContent, "utf8");
			runGit(worktreePath, ["add", "--", file]);
		} catch (resolveErr) {
			try {
				runGit(worktreePath, ["merge", "--abort"]);
			} catch {
				// Ignore
			}
			return {
				status: "failed",
				defaultBranch,
				conflictedFiles,
				error: `Model conflict resolution failed on ${file}: ${(resolveErr as Error).message}`,
			};
		}
	}

	// 5. Verify that all conflict markers are removed from content and index
	let markersRemain = false;
	for (const file of conflictedFiles) {
		const text = readFileSync(join(worktreePath, file), "utf8");
		if (/^(?:<{7}|={7}|>{7})(?:$|\s)/mu.test(text)) {
			markersRemain = true;
			break;
		}
	}
	if (markersRemain || hasConflicts(worktreePath)) {
		try {
			runGit(worktreePath, ["merge", "--abort"]);
		} catch {
			// Ignore
		}
		return {
			status: "failed",
			defaultBranch,
			conflictedFiles,
			error: "Unresolved conflict markers remain after repair attempt.",
		};
	}

	// 6. Rerun detected verification after repair
	const verification = await runDetectedVerification({
		repoDir: worktreePath,
		changedFiles: conflictedFiles,
		timeoutMs: options.verifyTimeoutMs,
	});

	const failedActions = verification.filter(
		(v) => !v.action.supported || !v.action.command || !v.result || v.result.exitCode !== 0 || v.result.timedOut,
	);
	if (failedActions.length > 0) {
		try {
			runGit(worktreePath, ["merge", "--abort"]);
		} catch {
			// Ignore
		}
		const errors = failedActions
			.map(
				(f) =>
					`${f.action.command ?? f.action.kind}: exit ${f.result?.exitCode}${f.result?.timedOut ? " (timed out)" : ""}`,
			)
			.join("; ");
		return {
			status: "failed",
			defaultBranch,
			conflictedFiles,
			error: `Verification failed after conflict repair: ${errors}`,
		};
	}

	// 7. Commit and push deterministically. Either observed effect failing makes the repair nonterminal.
	let commitSha: string | null;
	try {
		commitSha = await commitChunk({
			worktree: worktreePath,
			message: `fix(conflict): resolve merge conflicts with ${defaultBranch}`,
			identity,
		});
	} catch (error) {
		return {
			status: "failed",
			defaultBranch,
			conflictedFiles,
			error: `Failed to commit repaired conflicts: ${error instanceof Error ? error.message : String(error)}`,
		};
	}
	if (!commitSha) {
		return {
			status: "failed",
			defaultBranch,
			conflictedFiles,
			error: "Conflict repair produced no commit evidence.",
		};
	}

	try {
		const pushedSha = pushWithLease(worktreePath, "origin", options.branch, expectedRemoteSha);
		if (pushedSha !== commitSha) {
			return {
				status: "failed",
				defaultBranch,
				conflictedFiles,
				error: `Pushed SHA ${pushedSha} does not match repaired commit ${commitSha}.`,
			};
		}
	} catch (error) {
		return {
			status: "failed",
			defaultBranch,
			conflictedFiles,
			error: `Failed to push repaired branch: ${error instanceof Error ? error.message : String(error)}`,
		};
	}

	return {
		status: "repaired",
		defaultBranch,
		conflictedFiles,
		commitSha,
		pushed: true,
		verification,
	};
}

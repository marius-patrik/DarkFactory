import {
	declaredChecksFromEnvironment,
	isQualityActionKind,
	qualityActionsForKind,
	requiredChecksForDetectedQuality,
} from "../../../packages/capability/src/actions.ts";
import { runCiDoctor } from "../../../packages/github/src/ci/doctor.ts";
import { installWorkflows, updateWorkflows } from "../../../packages/github/src/ci/installer.ts";
import { type NativeConfigStatus, reconcileNativeConfigs } from "../../../packages/github/src/ci/native-config.ts";
import {
	applyBranchProtection,
	computeRequiredChecks,
	verifyBranchProtection,
} from "../../../packages/github/src/ci/protection.ts";
import {
	applyScreenshotLabelOverrides,
	listScreenshotCaptures,
	openCanonicalScreenshotPullRequest,
	parseScreenshotViewports,
	publishScreenshotComment,
	type ScreenshotViewports,
} from "../../../packages/github/src/ci/screenshots.ts";
import {
	getCheckStatus,
	getRunLogs,
	getWorkflowRuns,
	rerunWorkflowRun,
} from "../../../packages/github/src/ci/status.ts";
import { GitHubClient } from "../../../packages/github/src/client.ts";
import { GitHubRepository } from "../../../packages/github/src/repository.ts";
import { assertQualityCoverage, resolveDetectedQuality } from "../../../packages/harness/src/ci/detected.ts";
import { executeQualityPlan } from "../../../packages/harness/src/ci/quality-runner.ts";

interface CiCliContext {
	repo?: GitHubRepository;
	log?: (msg: string) => void;
	error?: (msg: string) => void;
}

function getOption(args: string[], name: string): string | undefined {
	const index = args.indexOf(name);
	return index >= 0 ? args[index + 1] : undefined;
}

function hasFlag(args: string[], ...names: string[]): boolean {
	return names.some((name) => args.includes(name));
}

function nativeConfigDriftMessage(drift: readonly NativeConfigStatus[]): string {
	return "Native tool config drift: " + drift.map((item) => `${item.file} (${item.state})`).join(", ");
}

/** Resolved screenshot viewports from --viewports JSON, else $DF_SCREENSHOT_VIEWPORTS, else defaults. */
function screenshotViewportsOption(args: string[]): ScreenshotViewports {
	const raw = getOption(args, "--viewports") ?? process.env.DF_SCREENSHOT_VIEWPORTS;
	if (!raw) return parseScreenshotViewports(undefined);
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw) as unknown;
	} catch {
		throw new Error("--viewports / DF_SCREENSHOT_VIEWPORTS must be JSON");
	}
	return parseScreenshotViewports(parsed);
}

function resolveRepoClient(_repoPath: string, explicitRepo?: GitHubRepository): GitHubRepository | undefined {
	if (explicitRepo) return explicitRepo;
	const token = process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN;
	if (!token) return undefined;

	const repoSlug = process.env.GITHUB_REPOSITORY ?? process.env.DF_REPO;
	if (!repoSlug?.includes("/")) return undefined;

	const [owner, repo] = repoSlug.split("/");
	const client = new GitHubClient({ token });
	return new GitHubRepository(client, owner!, repo!);
}

export async function runCiCli(args: string[], context: CiCliContext = {}): Promise<number> {
	const log = context.log ?? console.log;
	const error = context.error ?? console.error;

	const subcommand = args[0];
	const repoPath = getOption(args, "--repo") ?? process.cwd();
	const isJson = hasFlag(args, "--json");

	switch (subcommand) {
		case "native-config": {
			const statuses = await reconcileNativeConfigs(repoPath, hasFlag(args, "--write"));
			log(JSON.stringify(statuses, null, 2));
			const drift = statuses.filter((item) => item.state !== "in_sync");
			if (drift.length > 0)
				error("Native tool config drift: " + drift.map((item) => item.file + " (" + item.state + ")").join(", "));
			return drift.length > 0 ? 1 : 0;
		}

		case "matrix": {
			const state = await resolveDetectedQuality(repoPath, getOption(args, "--capabilities-root"));
			log(
				JSON.stringify(
					{
						packages: state.evidence.packages,
						domains: state.evidence.domains,
						ecosystems: state.evidence.ecosystems,
						systemPackages: [...new Set(state.matrix.flatMap((entry) => entry.systemPackages?.split(" ") ?? []))].join(
							" ",
						),
						matrix: state.matrix,
						gaps: state.resolution.gaps,
						notApplicable: state.resolution.notApplicable,
					},
					null,
					2,
				),
			);
			try {
				assertQualityCoverage(state);
				const drift = (await reconcileNativeConfigs(repoPath)).filter((item) => item.state !== "in_sync");
				if (drift.length > 0) {
					error(nativeConfigDriftMessage(drift));
					return 1;
				}
				return 0;
			} catch (cause) {
				error(cause instanceof Error ? cause.message : String(cause));
				return 1;
			}
		}

		case "quality": {
			const kindArg = getOption(args, "--kind");
			if (kindArg !== undefined && !isQualityActionKind(kindArg)) {
				error(`--kind must be one of test, typecheck, lint, format_check (got ${JSON.stringify(kindArg)})`);
				return 2;
			}
			try {
				const drift = (await reconcileNativeConfigs(repoPath)).filter((item) => item.state !== "in_sync");
				if (drift.length > 0) throw new Error(nativeConfigDriftMessage(drift));
				const capabilitiesRoot = getOption(args, "--capabilities-root");
				const state = await resolveDetectedQuality(repoPath, capabilitiesRoot);
				assertQualityCoverage(state);
				// A named bridge job runs exactly one kind and fails closed when that kind has
				// no executable rows, so its exact check name can never go green vacuously.
				const matrix = kindArg === undefined ? state.matrix : qualityActionsForKind(state.matrix, kindArg);
				const workerArg = getOption(args, "--workers");
				const workers = workerArg === undefined ? undefined : Number(workerArg);
				const summary = await executeQualityPlan(repoPath, matrix, {
					...(workers === undefined ? {} : { workers }),
					log: isJson ? undefined : log,
				});
				if (isJson) log(JSON.stringify(summary, null, 2));
				else
					log(
						`Quality: ${summary.passed}/${summary.planned} passed; ${summary.failed} failed; ${summary.blocked} blocked; ${summary.executed} executed`,
					);
				return summary.failed === 0 && summary.blocked === 0 && summary.executed === summary.planned ? 0 : 1;
			} catch (cause) {
				const message = cause instanceof Error ? cause.message : String(cause);
				if (isJson) log(JSON.stringify({ error: message, executions: [] }, null, 2));
				error(message);
				return 1;
			}
		}

		case "install": {
			const dryRun = hasFlag(args, "--dry-run");
			const force = hasFlag(args, "--force");
			const report = await installWorkflows(repoPath, { dryRun, force });

			if (isJson) {
				log(JSON.stringify(report, null, 2));
				return 0;
			}

			if (report.dryRun) log("[dry-run] No files written.");
			if (report.installed.length > 0) {
				log(`Installed ${report.installed.length} workflow(s): ${report.installed.join(", ")}`);
			}
			if (report.skippedModified.length > 0) {
				log(
					`Skipped ${report.skippedModified.length} user-modified workflow(s) (use --force to overwrite): ${report.skippedModified.join(", ")}`,
				);
			}
			if (report.skippedUnmanaged.length > 0) {
				log(
					`Skipped ${report.skippedUnmanaged.length} unmanaged workflow(s) (use --force to overwrite): ${report.skippedUnmanaged.join(", ")}`,
				);
			}
			return 0;
		}

		case "update": {
			const dryRun = hasFlag(args, "--dry-run");
			const force = hasFlag(args, "--force");
			const report = await updateWorkflows(repoPath, { dryRun, force });

			if (isJson) {
				log(JSON.stringify(report, null, 2));
				return 0;
			}

			if (report.dryRun) log("[dry-run] No files written.");
			if (report.updated.length > 0) {
				log(`Updated ${report.updated.length} workflow(s): ${report.updated.join(", ")}`);
			}
			if (report.upToDate.length > 0) {
				log(`${report.upToDate.length} workflow(s) already up-to-date: ${report.upToDate.join(", ")}`);
			}
			if (report.skippedModified.length > 0) {
				log(
					`Skipped ${report.skippedModified.length} user-modified workflow(s) (use --force to overwrite): ${report.skippedModified.join(", ")}`,
				);
			}
			if (report.skippedUnmanaged.length > 0) {
				log(`Skipped ${report.skippedUnmanaged.length} unmanaged workflow(s): ${report.skippedUnmanaged.join(", ")}`);
			}
			return 0;
		}

		case "status": {
			const repo = resolveRepoClient(repoPath, context.repo);
			if (!repo) {
				error("Error: GitHub repository client not configured (set GH_TOKEN and GITHUB_REPOSITORY).");
				return 1;
			}

			const detected = await resolveDetectedQuality(repoPath);
			try {
				assertQualityCoverage(detected);
			} catch (cause) {
				error(cause instanceof Error ? cause.message : String(cause));
				return 1;
			}
			const checks = requiredChecksForDetectedQuality(
				detected.resolution,
				declaredChecksFromEnvironment(detected.evidence.repoDf.environment),
			);
			const prNumber = getOption(args, "--pr");
			let ref = getOption(args, "--ref");

			if (prNumber) {
				try {
					const pr = Number(prNumber);
					if (!Number.isSafeInteger(pr) || pr <= 0) {
						error("--pr must be a positive integer.");
						return 2;
					}
					ref = await repo.getPullRequestHeadSha(pr);
				} catch (cause) {
					error(`Error: ${cause instanceof Error ? cause.message : String(cause)}`);
					return 1;
				}
			}

			if (!ref) {
				ref = "HEAD";
			}

			const status = await getCheckStatus(repo, ref, checks);

			if (isJson) {
				log(JSON.stringify(status, null, 2));
				return status.state === "green" ? 0 : 1;
			}

			log(`Ref: ${ref}`);
			log(`State: ${status.state.toUpperCase()}`);
			log("Checks:");
			for (const c of status.checks) {
				const symbol = c.conclusion === "success" ? "✓" : c.conclusion === "failure" ? "✗" : "⟳";
				const req = c.required ? "[required]" : "[optional]";
				log(
					`  ${symbol} ${c.name.padEnd(25)} ${req.padEnd(12)} status=${c.status} conclusion=${c.conclusion ?? "none"}`,
				);
			}

			return status.state === "green" ? 0 : 1;
		}

		case "runs": {
			const repo = resolveRepoClient(repoPath, context.repo);
			if (!repo) {
				error("Error: GitHub repository client not configured (set GH_TOKEN and GITHUB_REPOSITORY).");
				return 1;
			}

			const workflow = getOption(args, "--workflow");
			const limitStr = getOption(args, "--limit");
			const limit = limitStr ? Number(limitStr) : 20;
			if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
				error("--limit must be an integer between 1 and 100.");
				return 2;
			}

			const runs = await getWorkflowRuns(repo, { workflow, limit });

			if (isJson) {
				log(JSON.stringify(runs, null, 2));
				return 0;
			}

			log(`ID\tWORKFLOW\tBRANCH\tSTATUS\tCONCLUSION\tACTOR`);
			for (const r of runs) {
				log(`${r.id}\t${r.name}\t${r.head_branch}\t${r.status}\t${r.conclusion ?? "in_progress"}\t${r.actor}`);
			}
			return 0;
		}

		case "logs": {
			const runIdStr = args[1];
			if (!runIdStr || runIdStr.startsWith("-")) {
				error("Usage: df ci logs <run-id> [--failed] [--job <id>]");
				return 1;
			}
			const runId = Number(runIdStr);
			if (!Number.isSafeInteger(runId) || runId <= 0) {
				error("Run ID must be a positive integer.");
				return 2;
			}

			const repo = resolveRepoClient(repoPath, context.repo);
			if (!repo) {
				error("Error: GitHub repository client not configured (set GH_TOKEN and GITHUB_REPOSITORY).");
				return 1;
			}

			const failedOnly = hasFlag(args, "--failed", "--failed-only");
			const jobIdStr = getOption(args, "--job");
			const jobId = jobIdStr ? Number(jobIdStr) : undefined;

			const report = await getRunLogs(repo, runId, { failedOnly, jobId });

			if (isJson) {
				log(JSON.stringify(report, null, 2));
				return 0;
			}

			for (const job of report.jobs) {
				log(`=== Job: ${job.name} (id: ${job.id}, status: ${job.status}, conclusion: ${job.conclusion}) ===`);
				log(job.excerpt);
				log("");
			}
			return 0;
		}

		case "rerun": {
			const runIdStr = args[1];
			if (!runIdStr || runIdStr.startsWith("-")) {
				error("Usage: df ci rerun <run-id> [--failed]");
				return 1;
			}
			const runId = Number(runIdStr);
			if (!Number.isSafeInteger(runId) || runId <= 0) {
				error("Run ID must be a positive integer.");
				return 2;
			}

			const repo = resolveRepoClient(repoPath, context.repo);
			if (!repo) {
				error("Error: GitHub repository client not configured (set GH_TOKEN and GITHUB_REPOSITORY).");
				return 1;
			}

			const failedOnly = hasFlag(args, "--failed", "--failed-only");
			await rerunWorkflowRun(repo, runId, { failedOnly });

			log(`Workflow run ${runId} rerun triggered${failedOnly ? " (failed jobs only)" : ""}.`);
			return 0;
		}

		case "protect": {
			const repo = resolveRepoClient(repoPath, context.repo);
			if (!repo) {
				error("Error: GitHub repository client not configured (set GH_TOKEN and GITHUB_REPOSITORY).");
				return 1;
			}

			const detected = await resolveDetectedQuality(repoPath);
			try {
				assertQualityCoverage(detected);
			} catch (cause) {
				error(cause instanceof Error ? cause.message : String(cause));
				return 1;
			}
			const checks = requiredChecksForDetectedQuality(
				detected.resolution,
				declaredChecksFromEnvironment(detected.evidence.repoDf.environment),
			);
			const branch = getOption(args, "--branch") ?? detected.evidence.repoDf.identity?.default_branch ?? "main";
			const dryRun = hasFlag(args, "--dry-run");
			const verify = hasFlag(args, "--verify");
			const required = computeRequiredChecks(checks);

			if (verify) {
				const verification = await verifyBranchProtection(repo, required, branch);
				if (isJson) {
					log(JSON.stringify(verification, null, 2));
					return verification.valid ? 0 : 1;
				}

				if (verification.valid) {
					log(`✓ Branch protection matches all ${required.length} required checks.`);
					return 0;
				}

				error(`✗ Branch protection mismatch!`);
				if (verification.missing.length > 0) {
					error(`  Missing required checks: ${verification.missing.join(", ")}`);
				}
				if (verification.extra.length > 0) {
					error(`  Unexpected extra checks: ${verification.extra.join(", ")}`);
				}
				if (!verification.strict) {
					error(`  Strict branch policy is disabled`);
				}
				return 1;
			}

			const result = await applyBranchProtection(repo, required, { branch, dryRun });
			if (isJson) {
				log(JSON.stringify(result, null, 2));
				return 0;
			}

			if (result.dryRun) {
				log(`[dry-run] Would apply required status checks: ${result.contexts.join(", ")}`);
			} else {
				log(`Applied ${result.contexts.length} required checks to ${branch} (source: ${result.source})`);
			}
			return 0;
		}

		case "screenshots": {
			const action = args[1];
			const dir = getOption(args, "--dir") ?? process.env.DF_SCREENSHOTS_DIR ?? "df-screenshots";
			const canonicalDir = getOption(args, "--canonical-dir") ?? ".dev/screenshots";
			const headSha = getOption(args, "--head") ?? process.env.DF_SCREENSHOT_HEAD_SHA ?? process.env.GITHUB_SHA ?? "";
			try {
				if (action === "viewports") {
					// Resolve declared viewports plus this PR's label overrides before capture,
					// and hand the result to every later step (capture command, publish) through
					// $GITHUB_ENV, so all of them agree on the exact dimensions for this PR.
					let viewports = screenshotViewportsOption(args);
					const pr = Number(getOption(args, "--pr") ?? process.env.DF_SCREENSHOT_PR_NUMBER);
					if (Number.isSafeInteger(pr) && pr > 0) {
						const repo = resolveRepoClient(repoPath, context.repo);
						if (!repo) error("No GitHub client configured; PR label viewport overrides not read.");
						if (repo) {
							const issue = await repo.getIssue(pr);
							const labels = issue.labels.map((label) => (typeof label === "string" ? label : label.name));
							viewports = applyScreenshotLabelOverrides(viewports, labels);
						}
					}
					const json = JSON.stringify(viewports);
					if (process.env.GITHUB_ENV) {
						const { appendFile } = await import("node:fs/promises");
						await appendFile(process.env.GITHUB_ENV, `DF_SCREENSHOT_VIEWPORTS=${json}\n`);
					}
					log(json);
					return 0;
				}
				if (action === "publish") {
					const repo = resolveRepoClient(repoPath, context.repo);
					if (!repo) {
						error("Error: GitHub repository client not configured (set GH_TOKEN and GITHUB_REPOSITORY).");
						return 1;
					}
					const pr = Number(getOption(args, "--pr") ?? process.env.DF_SCREENSHOT_PR_NUMBER);
					if (!Number.isSafeInteger(pr) || pr <= 0) {
						error("--pr must be a positive integer.");
						return 2;
					}
					const captures = await listScreenshotCaptures(dir, screenshotViewportsOption(args));
					const result = await publishScreenshotComment(repo, pr, {
						headSha,
						captures,
						artifactUrl: getOption(args, "--artifact-url") || undefined,
						runUrl: getOption(args, "--run-url") || undefined,
						canonicalDir,
					});
					log(
						`Screenshots: ${captures.length} captured for ${headSha.slice(0, 9)}; comment ${result.action}` +
							(result.commentId ? ` (${result.commentId})` : "") +
							"; PR head untouched.",
					);
					return 0;
				}
				if (action === "canonical") {
					const repo = resolveRepoClient(repoPath, context.repo);
					if (!repo) {
						error("Error: GitHub repository client not configured (set GH_TOKEN and GITHUB_REPOSITORY).");
						return 1;
					}
					const issue = Number(getOption(args, "--issue"));
					const base = getOption(args, "--base");
					if (!base) {
						error("--base must name the default branch canonical screenshots land on.");
						return 2;
					}
					const result = await openCanonicalScreenshotPullRequest({
						repoRoot: repoPath,
						dir,
						canonicalDir,
						base,
						issue,
						headSha,
						eventName: process.env.GITHUB_EVENT_NAME ?? "",
						viewports: screenshotViewportsOption(args),
						store: repo,
					});
					log(
						result.changed.length === 0
							? "Canonical screenshots already match the captures; nothing to replace."
							: `Canonical screenshots: ${result.changed.length} replaced on ${result.branch}, pull request #${result.pullRequest}.`,
					);
					return 0;
				}
				error(
					"Usage: df ci screenshots viewports|publish|canonical [--dir <path>] [--canonical-dir <path>] [--viewports <json>]",
				);
				return 2;
			} catch (cause) {
				error(cause instanceof Error ? cause.message : String(cause));
				return 1;
			}
		}

		case "doctor": {
			const isOffline = hasFlag(args, "--offline");
			const repo = isOffline ? undefined : resolveRepoClient(repoPath, context.repo);
			const report = await runCiDoctor(repoPath, repo);

			if (isJson) {
				log(JSON.stringify(report, null, 2));
				return report.ok ? 0 : 1;
			}

			log("CI Doctor Report:");
			const detected = report.checks.repository;
			log(`  Repository: [${detected.status.toUpperCase()}] ${detected.message}`);
			const wf = report.checks.workflows;
			log(`  Workflows:  [${wf.status.toUpperCase()}] ${wf.message}`);
			const pr = report.checks.protection;
			log(`  Protection: [${pr.status.toUpperCase()}] ${pr.message}`);

			return report.ok ? 0 : 1;
		}
		default:
			if (subcommand && subcommand !== "help" && subcommand !== "--help" && subcommand !== "-h") {
				error(`Unknown df ci command: ${subcommand}`);
				return 2;
			}
			log(`df ci commands:
  df ci native-config [--repo <path>] [--write]\n  df ci matrix  [--repo <path>] [--capabilities-root <path>]
  df ci quality [--repo <path>] [--capabilities-root <path>] [--kind test|typecheck|lint|format_check] [--workers 1..32] [--json]
  df ci install [--repo <path>] [--dry-run] [--force]
  df ci update  [--repo <path>] [--dry-run] [--force]
  df ci status  [--repo <path>] [--pr <n> | --ref <r>] [--json]
  df ci runs    [--repo <path>] [--workflow <w>] [--limit <n>] [--json]
  df ci logs <run-id> [--failed] [--job <id>] [--repo <path>]
  df ci rerun <run-id> [--failed] [--repo <path>]
  df ci protect [--repo <path>] [--branch <branch>] [--dry-run] [--verify]
  df ci screenshots viewports [--pr <n>] [--viewports <json>]
  df ci screenshots publish --pr <n> --head <sha> [--dir <path>] [--artifact-url <url>] [--run-url <url>] [--viewports <json>]
  df ci screenshots canonical --base <branch> --issue <n> --head <sha> [--dir <path>] [--canonical-dir <path>] [--viewports <json>]
  df ci doctor  [--repo <path>] [--offline] [--json]`);
			return 0;
	}
}

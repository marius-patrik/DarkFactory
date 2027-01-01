import type { GitHubClient } from "../client.ts";
import type { GitHubRepository } from "../repository";

/**
 * An incident is resolved only by an observed successful workflow run.
 * Cancellation, neutral and skipped outcomes are not recovery. Timeout and
 * runner startup failure are operational failures requiring incident reporting.
 */
export function failureActionForConclusion(conclusion: string | null | undefined): "report" | "resolve" | "ignore" {
	if (conclusion === "failure" || conclusion === "timed_out" || conclusion === "startup_failure") return "report";
	if (conclusion === "success") return "resolve";
	return "ignore";
}

export const FAILURE_LABEL = "pipeline-failure";

/** Stable GitHub Actions workflow ID scopes each incident, independent of display name. */
export const failureMarker = (workflowId: number): string => `<!-- pipeline-failure-workflow-id: ${workflowId} -->`;
interface ReportFailureOptions {
	/** Repository the issue is opened in. */
	repo: GitHubRepository;
	/** Workflow that failed. */
	workflow: string;
	/** Link to the failing run. */
	runUrl: string;
	/** Identifier of the failing run. */
	runId: string;
	/** Verified GitHub Actions workflow ID. */
	workflowId: number;
	/** Notice sink for duplicates closed and other progress. */
	log?: (message: string) => void;
}

/** What one report or resolve did. */
interface FailureOutcome {
	/** The issue now tracking this workflow, or `null` when one could not be filed. */
	number: number | null;
	/** Duplicates closed because two runs raced to file. */
	duplicatesClosed: number[];
}

/**
 * How many times a run whose jobs never got a runner is rerun before it becomes an incident.
 *
 * A hosted job GitHub cannot acquire is cancelled with no steps run (Release run 52546303226:
 * `build darwin-arm64` on `macos-15` waited out the acquisition window under a macOS arm64
 * capacity notice, `publish` was skipped, and the whole release failed without any code
 * executing). Rerunning the failed jobs is the only retry GitHub offers, and it is safe exactly
 * when nothing ran: no step executed, so no side effect can repeat and no real failure can be
 * masked. The cap keeps a persistent capacity outage an incident instead of a rerun loop.
 */
export const MAX_RUNNER_ACQUISITION_RERUNS = 2;

/** A completed Actions run as reported by GitHub's authenticated REST API. */
export interface ObservedWorkflowRun {
	id: number;
	workflow_id: number;
	run_number: number;
	run_attempt?: number;
	name: string;
	html_url: string;
	status: string;
	conclusion: string | null;
	event: string;
	head_branch: string | null;
	repository: { full_name: string } | null;
	head_repository: { full_name: string } | null;
}

export interface IncidentInvocation {
	/** The effective original GitHub event and ref of a direct or reusable observer. */
	eventName: string;
	ref: string;
	/** Immutable ID from github.event.workflow_run.id, not user-provided workflow_call inputs. */
	triggerRunId: string;
}

/** Only a genuine completed-workflow event from the default-branch observer is eligible. */
export function incidentInvocationAllowed(invocation: IncidentInvocation, defaultBranch: string): boolean {
	return (
		invocation.eventName === "workflow_run" &&
		invocation.ref === `refs/heads/${defaultBranch}` &&
		/^[1-9]\d*$/u.test(invocation.triggerRunId)
	);
}

/** PR-origin and merge-queue runs must never affect repository-wide incidents. */
export function incidentRunEventAllowed(eventName: string): boolean {
	return ["push", "schedule", "workflow_dispatch", "repository_dispatch", "issues"].includes(eventName);
}

export interface ObservedCompletion extends Omit<ReportFailureOptions, "workflowId"> {
	conclusion: string | null | undefined;
	invocation: IncidentInvocation;
	/** Optional independent read client; default is the caller's Actions-capable GITHUB_TOKEN. */
	reader?: Pick<GitHubClient, "rest">;
}

interface RepositoryMetadata {
	full_name: string;
	default_branch: string;
}

/** All claims are checked against the authenticated Actions API before incident mutation. */
export async function verifyWorkflowCompletion(options: ObservedCompletion): Promise<ObservedWorkflowRun> {
	const { repo, runId, runUrl, workflow, conclusion, invocation } = options;
	if (!/^[1-9]\d*$/u.test(runId) || !Number.isSafeInteger(Number(runId)))
		throw new Error("Incident observation requires a positive numeric run ID");
	if (!workflow || !runUrl || !conclusion)
		throw new Error("Incident observation requires complete run name, URL and conclusion");
	if (invocation.triggerRunId !== runId)
		throw new Error("Observed run ID does not match the original GitHub workflow_run event");

	const reader = options.reader ?? repo.client;
	const path = `/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.repo)}`;
	const repository = await reader.rest<RepositoryMetadata>("GET", path);
	const slug = repo.slug.toLowerCase();
	if (repository.full_name?.toLowerCase() !== slug || !repository.default_branch)
		throw new Error("Incident repository could not be verified against GitHub");
	if (!incidentInvocationAllowed(invocation, repository.default_branch))
		throw new Error("Incident observer was not invoked from a completed-workflow default-branch event");

	const run = await reader.rest<ObservedWorkflowRun>("GET", `${path}/actions/runs/${runId}`);
	if (
		String(run.id) !== runId ||
		!Number.isSafeInteger(run.workflow_id) ||
		run.workflow_id <= 0 ||
		!Number.isSafeInteger(run.run_number) ||
		run.run_number <= 0 ||
		run.name !== workflow ||
		run.html_url !== runUrl ||
		run.status !== "completed" ||
		run.conclusion !== conclusion ||
		run.head_branch !== repository.default_branch ||
		run.repository?.full_name?.toLowerCase() !== slug ||
		run.head_repository?.full_name?.toLowerCase() !== slug ||
		!incidentRunEventAllowed(run.event)
	)
		throw new Error("Observed workflow metadata disagrees with the completed default-branch GitHub Actions run");
	return run;
}

/**
 * Authoritative incident state: the most recent eligible, completed and actionable run
 * of the same workflow. This prevents old events and manual replays from reopening
 * incidents after recovery or closing them after a newer failure.
 *
 * The observer job is serialized per workflow (cancel-in-progress=false); GitHub
 * may replace older pending jobs, so every invocation reconciles this newest result.
 */
export async function latestActionableWorkflowRun(
	repo: GitHubRepository,
	reader: Pick<GitHubClient, "rest">,
	observed: ObservedWorkflowRun,
): Promise<ObservedWorkflowRun | null> {
	const path = `/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.repo)}`;
	const repository = await reader.rest<RepositoryMetadata>("GET", path);
	if (repository.full_name?.toLowerCase() !== repo.slug.toLowerCase() || !repository.default_branch)
		throw new Error("Cannot determine authenticated default-branch incident state");
	const query = new URLSearchParams({ branch: repository.default_branch, status: "completed", per_page: "100" });
	// A completed run can be visible by ID before the Actions list catches up.
	// A single stale read would lose the incident permanently when no later workflow
	// completes: the observer itself is not in the workflow_run trigger list.
	// Retry the *read* with bounded backoff; never mutate on stale evidence.
	let lastReadHadCandidate = false;
	for (let attempt = 0; attempt < 5; attempt++) {
		// GitHub returns at most 100 runs per page; cancelled/PR-origin runs can
		// hide the last actionable default-branch result on a later page.
		// Entries are newest first; stop at the first page with eligible runs.
		let latest: ObservedWorkflowRun | null = null;
		for (let pageNumber = 1; pageNumber <= 10; pageNumber++) {
			const page = await reader.rest<{ workflow_runs: ObservedWorkflowRun[] }>(
				"GET",
				`${path}/actions/workflows/${observed.workflow_id}/runs?${query}&page=${pageNumber}`,
			);
			if (!Array.isArray(page.workflow_runs)) throw new Error("Actions response omitted workflow runs");
			const slug = repo.slug.toLowerCase();
			const candidates = page.workflow_runs.filter(
				(run) =>
					run.workflow_id === observed.workflow_id &&
					Number.isSafeInteger(run.id) &&
					Number.isSafeInteger(run.run_number) &&
					run.run_number > 0 &&
					run.status === "completed" &&
					run.head_branch === repository.default_branch &&
					run.repository?.full_name?.toLowerCase() === slug &&
					run.head_repository?.full_name?.toLowerCase() === slug &&
					incidentRunEventAllowed(run.event) &&
					failureActionForConclusion(run.conclusion) !== "ignore",
			);
			candidates.sort((left, right) => right.run_number - left.run_number || right.id - left.id);
			latest = candidates[0] ?? null;
			if (latest || page.workflow_runs.length < 100) break;
		}

		const observedActionable = failureActionForConclusion(observed.conclusion) !== "ignore";
		lastReadHadCandidate = latest !== null;
		// A known completed run newer than the listing must not be superseded by
		// older state. Non-actionable runs are intentionally ignored.
		const stale = observedActionable && (!latest || observed.run_number > latest.run_number);
		if (!stale) return latest;
		if (attempt < 4) await Bun.sleep(250 * 2 ** attempt);
	}
	throw new Error(
		lastReadHadCandidate
			? "Actions workflow list is stale relative to the observed completed run after retries"
			: "Actions workflow list omitted an authenticated completed actionable run after retries",
	);
}

/** One job of a completed run, as reported by the Actions jobs API. */
export interface ObservedWorkflowJob {
	id: number;
	name: string;
	status: string;
	conclusion: string | null;
	runner_name?: string | null;
	steps?: unknown[];
}

/**
 * Whether a failed run failed only because GitHub never gave some job a runner.
 *
 * Every job must have succeeded, been skipped downstream of the unacquired job, or been
 * cancelled before running a single step, and each cancelled job must carry GitHub's own
 * runner-acquisition annotation. Any job that actually ran and failed makes this false, so a
 * rerun can never paper over a code, test, or publish failure.
 */
export function isRunnerAcquisitionFailure(
	jobs: readonly ObservedWorkflowJob[],
	annotationsByJob: ReadonlyMap<number, readonly { message?: string }[]>,
): boolean {
	const cancelled = jobs.filter((job) => job.conclusion === "cancelled");
	if (cancelled.length === 0) return false;
	if (!jobs.every((job) => ["success", "skipped", "cancelled"].includes(job.conclusion ?? ""))) return false;
	return cancelled.every(
		(job) =>
			(job.steps ?? []).length === 0 &&
			!job.runner_name &&
			(annotationsByJob.get(job.id) ?? []).some((annotation) =>
				(annotation.message ?? "").includes("was not acquired by Runner"),
			),
	);
}

/**
 * Rerun the failed jobs of a run that only failed runner acquisition, within the attempt cap.
 *
 * Returns false — leaving the caller to file the incident — when the run is not purely an
 * acquisition failure, the cap is exhausted, or the evidence cannot be read. Never throws:
 * an unreadable jobs list must not lose the incident.
 */
export async function rerunRunnerAcquisitionFailure(
	repo: GitHubRepository,
	actor: Pick<GitHubClient, "rest">,
	run: ObservedWorkflowRun,
	log: (message: string) => void = () => {},
): Promise<boolean> {
	if (run.conclusion !== "failure") return false;
	const attempt = run.run_attempt ?? 1;
	if (!Number.isSafeInteger(attempt) || attempt < 1 || attempt > MAX_RUNNER_ACQUISITION_RERUNS) return false;
	const path = `/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.repo)}`;
	try {
		const listed = await actor.rest<{ total_count: number; jobs: ObservedWorkflowJob[] }>(
			"GET",
			`${path}/actions/runs/${run.id}/jobs?per_page=100`,
		);
		if (!Array.isArray(listed.jobs) || listed.total_count !== listed.jobs.length) return false;
		const annotationsByJob = new Map<number, { message?: string }[]>();
		for (const job of listed.jobs.filter((entry) => entry.conclusion === "cancelled")) {
			annotationsByJob.set(
				job.id,
				await actor.rest<{ message?: string }[]>("GET", `${path}/check-runs/${job.id}/annotations`),
			);
		}
		if (!isRunnerAcquisitionFailure(listed.jobs, annotationsByJob)) return false;
		await actor.rest("POST", `${path}/actions/runs/${run.id}/rerun-failed-jobs`);
		log(
			`Rerunning failed jobs of ${run.name} run ${run.id} (attempt ${attempt}): ` +
				"every non-success job was cancelled before acquiring a runner, so nothing executed.",
		);
		return true;
	} catch (error) {
		log(`Could not rerun ${run.name} run ${run.id} after runner-acquisition failure: ${(error as Error).message}`);
		return false;
	}
}

/**
 * Apply the newest authoritative completed result, not whichever event arrived
 * last. This also recovers when GitHub replaces an older pending observer job.
 */
export async function observeWorkflowCompletion(
	options: ObservedCompletion,
): Promise<"report" | "resolve" | "ignore" | "rerun"> {
	const observed = await verifyWorkflowCompletion(options);
	const latest = await latestActionableWorkflowRun(options.repo, options.reader ?? options.repo.client, observed);
	if (!latest) return "ignore";
	const action = failureActionForConclusion(latest.conclusion);
	if (action === "resolve") {
		await resolveFailure(options.repo, latest.workflow_id, latest.name, String(latest.id), options.log);
		return action;
	}
	// A run whose jobs never acquired a runner executed nothing; rerunning its failed jobs is
	// recovery, not an incident. Only when the rerun is refused or exhausted does it report.
	if (await rerunRunnerAcquisitionFailure(options.repo, options.reader ?? options.repo.client, latest, options.log))
		return "rerun";
	const outcome = await reportFailure({
		...options,
		workflow: latest.name,
		runUrl: latest.html_url,
		runId: String(latest.id),
		workflowId: latest.workflow_id,
	});
	if (outcome.number === null) throw new Error(`could not file a failure issue for ${latest.name}`);
	return action;
}

/** Builds the body of a failure issue, carrying the marker that identifies its workflow. */
export function failureBody(workflow: string, runUrl: string, runId: string, workflowId: number): string {
	return (
		`${failureMarker(workflowId)}\n\n` +
		`The **${workflow}** workflow failed.\n\n` +
		`- Run: ${runUrl}\n` +
		`- Run id: \`${runId}\`\n\n` +
		"This issue was opened by the pipeline itself and closes automatically when " +
		`**${workflow}** next succeeds on the default branch.`
	);
}

/**
 * Finds the open failure issue for a workflow, if one exists.
 *
 * The immutable workflow ID in the body is authoritative even if the issue is retitled.
 */
export async function findOpenFailure(repo: GitHubRepository, workflowId: number): Promise<number | null> {
	const marker = failureMarker(workflowId);
	const issues = await repo.listIssues({ state: "open", labels: [FAILURE_LABEL] });
	const match = issues.find((issue) => !("pull_request" in issue) && (issue.body ?? "").includes(marker));
	return match ? Number(match.number) : null;
}

/**
 * Keep the globally lowest issue number, regardless of which concurrent reporter
 * created the issue. Both observers must select the same survivor, never each other.
 */
export async function closeDuplicateFailures(
	repo: GitHubRepository,
	workflowId: number,
	keep: number,
	log: (message: string) => void = () => {},
): Promise<number[]> {
	const marker = failureMarker(workflowId);
	const matches = (await repo.listIssues({ state: "open", labels: [FAILURE_LABEL] }))
		.filter((issue) => !("pull_request" in issue) && (issue.body ?? "").includes(marker))
		.map((issue) => Number(issue.number))
		.filter((number) => Number.isSafeInteger(number))
		.sort((a, b) => a - b);
	const survivor = matches[0] ?? keep;
	const closed: number[] = [];
	for (const number of matches) {
		if (number === survivor) continue;
		const marker = `<!-- pipeline-failure-duplicate-of: ${survivor} -->`;
		const comments = await repo.listComments(number);
		if (!comments.some((comment) => (comment.body ?? "").includes(marker)))
			await repo.createComment(
				number,
				`Duplicate of #${survivor}; both runs filed before either saw the other.\n${marker}`,
			);
		await repo.closeIssue(number);
		log(`Closed duplicate #${number} of #${survivor}.`);
		closed.push(number);
	}
	return closed;
}

/** Opens or updates the issue for a failing workflow, then reconciles any duplicate. */
export async function reportFailure(options: ReportFailureOptions): Promise<FailureOutcome> {
	const { repo, workflow, runUrl, runId, workflowId, log = () => {} } = options;

	const existing = await findOpenFailure(repo, workflowId);
	if (existing !== null) {
		const duplicatesClosed = await closeDuplicateFailures(repo, workflowId, existing, log);
		const survivor = (await findOpenFailure(repo, workflowId)) ?? existing;
		const marker = `<!-- pipeline-failure-run: ${runId} -->`;
		const issue = await repo.getIssue(survivor);
		const initialRun = `- Run id: \`${runId}\``;
		if ((issue.body ?? "").includes(initialRun)) return { number: survivor, duplicatesClosed };
		const comments = await repo.listComments(survivor);
		if (comments.some((comment) => (comment.body ?? "").includes(marker)))
			return { number: survivor, duplicatesClosed };
		await repo.createComment(survivor, `Failed again: ${runUrl}\n${marker}`);
		log(`Commented on #${survivor} for ${workflow}.`);
		return { number: survivor, duplicatesClosed };
	}

	const issue = await repo.createIssue({
		title: `Pipeline failure: ${workflow}`,
		body: failureBody(workflow, runUrl, runId, workflowId),
		labels: [FAILURE_LABEL],
	});
	const number = Number(issue.number);
	log(`Opened #${number} for ${workflow}.`);
	// Another run may have filed between the check above and this create.
	const duplicatesClosed = await closeDuplicateFailures(repo, workflowId, number, log);
	return { number: (await findOpenFailure(repo, workflowId)) ?? number, duplicatesClosed };
}

/** Closes the failure issue for a workflow that has succeeded again. */
export async function resolveFailure(
	repo: GitHubRepository,
	workflowId: number,
	workflow: string,
	runId: string,
	log: (message: string) => void = () => {},
): Promise<number | null> {
	const marker = failureMarker(workflowId);
	const matches = (await repo.listIssues({ state: "open", labels: [FAILURE_LABEL] }))
		.filter((issue) => !("pull_request" in issue) && (issue.body ?? "").includes(marker))
		.map((issue) => Number(issue.number))
		.sort((a, b) => a - b);
	for (const number of matches) {
		const recoveryMarker = `<!-- pipeline-failure-recovery-run: ${runId} -->`;
		const comments = await repo.listComments(number);
		if (!comments.some((comment) => (comment.body ?? "").includes(recoveryMarker)))
			await repo.createComment(number, `**${workflow}** succeeded again; closing.\n${recoveryMarker}`);
		await repo.closeIssue(number);
		log(`Closed #${number}: ${workflow} is green again.`);
	}
	return matches[0] ?? null;
}

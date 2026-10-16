import { readFileSync } from "node:fs";
import { describe, expect, test } from "bun:test";
import {
	closeDuplicateFailures,
	failureActionForConclusion,
	FAILURE_LABEL,
	failureBody,
	failureMarker,
	findOpenFailure,
	incidentInvocationAllowed,
	incidentRunEventAllowed,
	type ObservedWorkflowRun,
	observeWorkflowCompletion,
	verifyWorkflowCompletion,
	reportFailure,
	resolveFailure,
} from "../../../packages/github/src/ci/report-failure";
import type { GitHubRepository } from "../../../packages/github/src/repository";

interface FakeIssue {
	number: number;
	body?: string;
	pull_request?: { url: string };
}

/** Minimal repository stand-in recording issue writes and authenticated Actions reads. */
function fakeRepo(
	issues: FakeIssue[] = [],
	overrides: Partial<ObservedWorkflowRun> = {},
	listedRuns?: ObservedWorkflowRun[],
) {
	const created: { title: string; body?: string; labels?: string[] }[] = [];
	const comments: { issue: number; body: string }[] = [];
	const closed: number[] = [];
	const apiReads: string[] = [];
	const run: ObservedWorkflowRun = {
		id: 1,
		workflow_id: 42,
		run_number: 1,
		name: "CI",
		html_url: "https://run/1",
		status: "completed",
		conclusion: "failure",
		event: "push",
		head_branch: "main",
		repository: { full_name: "owner/repo" },
		head_repository: { full_name: "owner/repo" },
		...overrides,
	};
	const repo = {
		owner: "owner",
		repo: "repo",
		slug: "owner/repo",
		client: {
			async rest(_method: string, path: string) {
				apiReads.push(path);
				if (path === "/repos/owner/repo") return { full_name: "owner/repo", default_branch: "main" };
				if (path === "/repos/owner/repo/actions/runs/1") return run;
				if (path.startsWith("/repos/owner/repo/actions/workflows/42/runs?"))
					return { workflow_runs: path.includes("page=1") ? (listedRuns ?? [run]) : [] };
				throw new Error(`Unexpected GitHub API path: ${path}`);
			},
		},

		async getIssue(number: number) {
			return issues.find((issue) => issue.number === number);
		},
		async listComments(number: number) {
			return comments.filter((comment) => comment.issue === number);
		},
		async listIssues() {
			return issues.filter((issue) => !closed.includes(issue.number)).map((issue) => ({ ...issue }));
		},
		async createIssue(input: { title: string; body?: string; labels?: string[] }) {
			created.push(input);
			const number = 100 + created.length;
			issues.push({ number, body: input.body });
			return { number, body: input.body };
		},
		async createComment(issue: number, body: string) {
			comments.push({ issue, body });
			return {};
		},
		async closeIssue(issue: number) {
			closed.push(issue);
			return {};
		},
	} as unknown as GitHubRepository;
	return { repo, created, comments, closed, issues, apiReads, run };
}

const options = { workflow: "CI", workflowId: 42, runUrl: "https://run/1", runId: "1" };

describe("failure issue body", () => {
	test("carries the marker that identifies its workflow", () => {
		const body = failureBody("CI", "https://run/1", "1", 42);
		expect(body).toContain(failureMarker(42));
		expect(body).toContain("https://run/1");
	});
	test("different workflows get different markers", () => {
		expect(failureMarker(42)).not.toBe(failureMarker(99));
	});
});

describe("finding an open failure", () => {
	test("finds by marker rather than by title", async () => {
		const { repo } = fakeRepo([{ number: 7, body: "retitled by a human\n\n" + failureMarker(42) }]);
		expect(await findOpenFailure(repo, 42)).toBe(7);
	});
	test("excludes pull requests from incident issue lookup and mutation", async () => {
		const state = fakeRepo([
			{
				number: 7,
				body: failureMarker(42),
				pull_request: { url: "https://api.github.com/repos/owner/repo/pulls/7" },
			},
			{ number: 8, body: failureMarker(42) },
		]);
		expect(await findOpenFailure(state.repo, 42)).toBe(8);
		expect(await closeDuplicateFailures(state.repo, 42, 8)).toEqual([]);
		expect(await resolveFailure(state.repo, 42, "CI", "1")).toBe(8);
		expect(state.closed).toEqual([8]);
		const onlyPr = fakeRepo([
			{
				number: 7,
				body: failureMarker(42),
				pull_request: { url: "https://api.github.com/repos/owner/repo/pulls/7" },
			},
		]);
		expect((await reportFailure({ ...options, repo: onlyPr.repo })).number).toBe(101);
		expect(onlyPr.closed).toEqual([]);
	});

	test("ignores an issue for a different workflow", async () => {
		const { repo } = fakeRepo([{ number: 7, body: failureMarker(99) }]);
		expect(await findOpenFailure(repo, 42)).toBeNull();
	});
});

describe("reporting a failure", () => {
	test("opens a labelled issue when none is open", async () => {
		const { repo, created } = fakeRepo();
		const result = await reportFailure({ ...options, repo });
		expect(created[0]?.title).toBe("Pipeline failure: CI");
		expect(created[0]?.labels).toEqual([FAILURE_LABEL]);
		expect(result.number).toBe(101);
	});

	test("comments on the open issue instead of filing a second one", async () => {
		const { repo, created, comments } = fakeRepo([{ number: 7, body: failureMarker(42) }]);
		const result = await reportFailure({ ...options, repo });
		expect(created).toEqual([]);
		expect(comments[0]?.body).toContain("Failed again: https://run/1");
		expect(comments[0]?.body).toContain("<!-- pipeline-failure-run: 1 -->");
		expect(result.number).toBe(7);
	});

	test("closes a duplicate left by a race, keeping the lower number", async () => {
		// Two runs both saw nothing open and both filed; the higher number is the duplicate.
		const { repo, closed, comments } = fakeRepo([
			{ number: 4, body: failureMarker(42) },
			{ number: 9, body: failureMarker(42) },
		]);
		const closedBySweep = await closeDuplicateFailures(repo, 42, 4);
		expect(closedBySweep).toEqual([9]);
		expect(closed).toEqual([9]);
		expect(comments[0]?.body).toContain("Duplicate of #4");
	});

	test("never closes the issue it is keeping", async () => {
		const { repo, closed } = fakeRepo([{ number: 4, body: failureMarker(42) }]);
		await closeDuplicateFailures(repo, 42, 4);
		expect(closed).toEqual([]);
	});

	test("leaves another workflow's issue alone while de-duplicating", async () => {
		const { repo, closed } = fakeRepo([{ number: 9, body: failureMarker(99) }]);
		expect(await closeDuplicateFailures(repo, 42, 4)).toEqual([]);
		expect(closed).toEqual([]);
	});
});

describe("resolving a failure", () => {
	test("closes the issue and says why", async () => {
		const { repo, closed, comments } = fakeRepo([{ number: 7, body: failureMarker(42) }]);
		expect(await resolveFailure(repo, 42, "CI", "1")).toBe(7);
		expect(closed).toEqual([7]);
		expect(comments[0]?.body).toContain("succeeded again");
	});
	test("retry after a failed close does not duplicate a recovery comment", async () => {
		const state = fakeRepo([{ number: 7, body: failureMarker(42) }]);
		const closeIssue = state.repo.closeIssue.bind(state.repo);
		let failOnce = true;
		const flaky = new Proxy(state.repo, {
			get(target, property, receiver) {
				if (property === "closeIssue")
					return async (number: number) => {
						if (failOnce) {
							failOnce = false;
							throw new Error("transient GitHub close error");
						}
						return closeIssue(number);
					};
				return Reflect.get(target, property, receiver);
			},
		});
		await expect(resolveFailure(flaky, 42, "CI", "1")).rejects.toThrow("transient");
		expect(await resolveFailure(flaky, 42, "CI", "1")).toBe(7);
		expect(state.closed).toEqual([7]);
		expect(state.comments).toHaveLength(1);
		expect(state.comments[0]?.body).toContain("pipeline-failure-recovery-run: 1");
	});

	test("successful recovery closes every matching duplicate incident", async () => {
		const state = fakeRepo([
			{ number: 4, body: failureMarker(42) },
			{ number: 9, body: failureMarker(42) },
			{ number: 12, body: failureMarker(99) },
		]);
		expect(await resolveFailure(state.repo, 42, "CI", "1")).toBe(4);
		expect(state.closed).toEqual([4, 9]);
		expect(state.comments).toHaveLength(2);
	});

	test("does nothing when no issue is open", async () => {
		const { repo, closed } = fakeRepo();
		expect(await resolveFailure(repo, 42, "CI", "1")).toBeNull();
		expect(closed).toEqual([]);
	});
});

describe("operational failure observer scope", () => {
	test("only default-branch workflow_run events may create repository-wide failure issues", () => {
		const workflow = Bun.YAML.parse(
			readFileSync(new URL("../../../.github/workflows/report-failure.yml", import.meta.url), "utf8"),
		) as { jobs: { report: { if: string } } };
		const guard = workflow.jobs.report.if;
		expect(guard).toContain("github.event_name != 'workflow_run'");
		expect(guard).toContain("github.event.workflow_run.event != 'pull_request'");
		expect(guard).toContain("github.event.workflow_run.head_branch == github.event.repository.default_branch");
	});
});

describe("workflow conclusion classification", () => {
	test("only a confirmed success resolves a real incident", () => {
		const outcomes = new Map<string, ReturnType<typeof failureActionForConclusion>>([
			["failure", "report"],
			["success", "resolve"],
			["cancelled", "ignore"],
			["skipped", "ignore"],
			["neutral", "ignore"],
			["timed_out", "ignore"],
			["action_required", "ignore"],
			["stale", "ignore"],
			["", "ignore"],
		]);
		for (const [conclusion, action] of outcomes) expect(failureActionForConclusion(conclusion)).toBe(action);
		expect(failureActionForConclusion(null)).toBe("ignore");
		expect(failureActionForConclusion(undefined)).toBe("ignore");
	});

	test("reusable callers can explicitly supply the observed event fields", () => {
		const workflow = Bun.YAML.parse(
			readFileSync(new URL("../../../.github/workflows/report-failure.yml", import.meta.url), "utf8"),
		) as {
			on: { workflow_call: { inputs: Record<string, unknown> } };
			jobs: { report: { steps: { env?: Record<string, string> }[] } };
		};
		for (const key of ["workflow-name", "conclusion", "run-url", "run-id"])
			expect(workflow.on.workflow_call.inputs).toHaveProperty(key);
		const observed = workflow.jobs.report.steps.at(-1)?.env;
		expect(observed?.WORKFLOW_NAME).toContain("inputs.workflow-name || github.event.workflow_run.name");
		expect(observed?.CONCLUSION).toContain("inputs.conclusion || github.event.workflow_run.conclusion");
		expect(observed?.RUN_URL).toContain("inputs.run-url || github.event.workflow_run.html_url");
		expect(observed?.RUN_ID).toContain("inputs.run-id || github.event.workflow_run.id");
	});
});

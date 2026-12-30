import { z } from "zod";
import type { GitHubClient } from "./client.ts";
import { sealSecret } from "./secrets.ts";
import {
	type AuthorAssociation,
	commentSchema,
	type GitHubComment,
	type GitHubIssue,
	type GitHubPullRequest,
	type GitHubReview,
	type GitHubVariable,
	issueSchema,
	pullRequestSchema,
	reviewSchema,
	variableSchema,
} from "./types.ts";

const AUTHORIZED = new Set<string>(["OWNER", "MEMBER", "COLLABORATOR"]);
/**
 * Checks whether a GitHub association value is one of the authorized types (OWNER, MEMBER, COLLABORATOR).
 *
 * `AuthorAssociation` now includes `undefined`, because the payload schema degrades an
 * unrecognised association rather than rejecting the payload. A degraded value is not a member of the
 * set, so an association this function has never heard of is denied — the direction that matters.
 */
export function isAuthorizedAssociation(value: AuthorAssociation): boolean {
	return AUTHORIZED.has(value as string);
}
/** Tests whether a login string ends with "[bot]", identifying a GitHub bot account. */
export function isBotLogin(login: string): boolean {
	return /\[bot\]$/i.test(login);
}

/** Options for creating a new GitHub issue. */
interface CreateIssueInput {
	title: string;
	body?: string;
	labels?: string[];
	assignees?: string[];
}
/** Options for updating an existing GitHub issue. */
interface UpdateIssueInput {
	title?: string;
	body?: string;
	state?: "open" | "closed";
	state_reason?: "completed" | "not_planned" | "reopened";
}
/** Options for creating a new GitHub pull request. */
interface CreatePullRequestInput {
	title: string;
	head: string;
	base: string;
	body?: string;
	draft?: boolean;
}
/** Options for updating an existing GitHub pull request. */
/** The `closingIssuesReferences` selection this class asks for. */
interface ClosingIssueReferences {
	readonly repository: {
		readonly pullRequest: {
			readonly closingIssuesReferences: {
				readonly nodes: { readonly number: number }[];
				readonly pageInfo: { readonly hasNextPage: boolean; readonly endCursor: string | null };
			};
		};
	};
}

interface UpdatePullRequestInput {
	title?: string;
	body?: string;
	state?: "open" | "closed";
	base?: string;
	draft?: boolean;
}
interface CreateCheckRunInput {
	name: string;
	head_sha: string;
	status: "queued" | "in_progress" | "completed";
	conclusion?: "success" | "failure" | "neutral" | "cancelled" | "timed_out" | "action_required";
	output: { title: string; summary: string; text?: string };
	completed_at?: string;
}

/** Provides access to GitHub repository operations such as issues, pull requests, comments, and secrets. */
export class GitHubRepository {
	readonly #client: GitHubClient;
	readonly #owner: string;
	readonly #repo: string;
	constructor(client: GitHubClient, owner: string, repo: string) {
		this.#client = client;
		this.#owner = owner;
		this.#repo = repo;
	}
	get slug(): string {
		return `${this.#owner}/${this.#repo}`;
	}
	get owner(): string {
		return this.#owner;
	}
	get repo(): string {
		return this.#repo;
	}
	get client(): GitHubClient {
		return this.#client;
	}
	#path(suffix = ""): string {
		return `/repos/${encodeURIComponent(this.#owner)}/${encodeURIComponent(this.#repo)}${suffix}`;
	}

	/** Retrieves one immutable pull-request head SHA, without scanning all PRs or trusting a mutable branch ref. */
	async getPullRequestHeadSha(number: number): Promise<string> {
		if (!Number.isSafeInteger(number) || number <= 0) throw new Error("Pull request number must be a positive integer");
		const data = await this.#client.rest<{ head?: { sha?: string } }>("GET", this.#path(`/pulls/${number}`));
		const sha = data.head?.sha;
		if (!sha || !/^[a-f0-9]{40}$/iu.test(sha)) throw new Error(`Pull request #${number} has no valid head SHA`);
		return sha;
	}

	async getIssue(number: number): Promise<GitHubIssue> {
		return parse(issueSchema, await this.#client.rest("GET", this.#path(`/issues/${number}`)), "issue");
	}
	async createIssue(input: CreateIssueInput): Promise<GitHubIssue> {
		return parse(issueSchema, await this.#client.rest("POST", this.#path("/issues"), input), "issue");
	}
	async updateIssue(number: number, input: UpdateIssueInput): Promise<GitHubIssue> {
		return parse(issueSchema, await this.#client.rest("PATCH", this.#path(`/issues/${number}`), input), "issue");
	}
	closeIssue(number: number, reason: "completed" | "not_planned" = "completed"): Promise<GitHubIssue> {
		return this.updateIssue(number, { state: "closed", state_reason: reason });
	}
	addLabels(number: number, labels: string[]): Promise<unknown> {
		return this.#client.rest("POST", this.#path(`/issues/${number}/labels`), { labels });
	}
	removeLabel(number: number, label: string): Promise<unknown> {
		return this.#client.rest("DELETE", this.#path(`/issues/${number}/labels/${encodeURIComponent(label)}`));
	}
	async listComments(number: number): Promise<GitHubComment[]> {
		return parseArray(
			commentSchema,
			await this.#client.collectRest(this.#path(`/issues/${number}/comments?per_page=100`)),
			"comment",
		);
	}
	async createComment(number: number, body: string): Promise<GitHubComment> {
		return parse(
			commentSchema,
			await this.#client.rest("POST", this.#path(`/issues/${number}/comments`), { body }),
			"comment",
		);
	}
	async editComment(commentId: number, body: string): Promise<GitHubComment> {
		return parse(
			commentSchema,
			await this.#client.rest("PATCH", this.#path(`/issues/comments/${commentId}`), { body }),
			"comment",
		);
	}
	addSubIssue(parentNumber: number, childIssueId: number): Promise<unknown> {
		return this.#client.rest("POST", this.#path(`/issues/${parentNumber}/sub_issues`), { sub_issue_id: childIssueId });
	}

	async createPullRequest(input: CreatePullRequestInput): Promise<GitHubPullRequest> {
		return parse(pullRequestSchema, await this.#client.rest("POST", this.#path("/pulls"), input), "pull request");
	}
	async updatePullRequest(number: number, input: UpdatePullRequestInput): Promise<GitHubPullRequest> {
		const { draft, ...rest } = input;
		const pr = parse(
			pullRequestSchema,
			await this.#client.rest("PATCH", this.#path(`/pulls/${number}`), rest),
			"pull request",
		);
		if (draft === false && pr.draft) await this.markReady(pr.node_id);
		return pr;
	}
	async listPullRequests(
		options: { head?: string; base?: string; state?: "open" | "closed" | "all" } = {},
	): Promise<GitHubPullRequest[]> {
		const q = new URLSearchParams({ per_page: "100" });
		if (options.head) q.set("head", options.head.includes(":") ? options.head : `${this.#owner}:${options.head}`);
		if (options.base) q.set("base", options.base);
		if (options.state) q.set("state", options.state);
		return parseArray(pullRequestSchema, await this.#client.collectRest(this.#path(`/pulls?${q}`)), "pull request");
	}
	/**
	 * Lists issues, optionally filtered by open/closed state and labels.
	 *
	 * @param options State and label filters; both are omitted when unset.
	 * @returns Matching issues, following pagination.
	 */
	async listIssues(options: { state?: "open" | "closed" | "all"; labels?: string[] } = {}): Promise<GitHubIssue[]> {
		const q = new URLSearchParams({ per_page: "100" });
		if (options.state) q.set("state", options.state);
		for (const label of options.labels ?? []) q.append("labels", label);
		return parseArray(issueSchema, await this.#client.collectRest(this.#path(`/issues?${q}`)), "issue");
	}
	async listReviews(number: number): Promise<GitHubReview[]> {
		return parseArray(
			reviewSchema,
			await this.#client.collectRest(this.#path(`/pulls/${number}/reviews?per_page=100`)),
			"review",
		);
	}
	async hasApprovedReview(number: number): Promise<boolean> {
		return (await this.listReviews(number)).some(
			(review) => review.state === "APPROVED" && isAuthorizedAssociation(review.author_association),
		);
	}
	async createReview(
		number: number,
		body: string,
		event: "APPROVE" | "REQUEST_CHANGES" | "COMMENT",
	): Promise<GitHubReview> {
		return parse(
			reviewSchema,
			await this.#client.rest("POST", this.#path(`/pulls/${number}/reviews`), { body, event }),
			"review",
		);
	}
	async getPullRequestDiff(
		number: number,
		maxBytes = 60_000,
	): Promise<{ text: string; truncated: boolean; bytes: number }> {
		const text = await this.#client.rest<string>(
			"GET",
			this.#path(`/pulls/${number}`),
			undefined,
			"application/vnd.github.v3.diff",
		);
		const encoded = new TextEncoder().encode(text);
		if (encoded.length <= maxBytes) return { text, truncated: false, bytes: encoded.length };
		return { text: new TextDecoder().decode(encoded.slice(0, maxBytes)), truncated: true, bytes: encoded.length };
	}
	mergePullRequest(
		number: number,
		options: { commitTitle?: string; commitMessage?: string; method?: "merge" | "squash" | "rebase" } = {},
	): Promise<{ merged: boolean; message: string; sha?: string }> {
		return this.#client.rest("PUT", this.#path(`/pulls/${number}/merge`), {
			commit_title: options.commitTitle,
			commit_message: options.commitMessage,
			merge_method: options.method ?? "merge",
		});
	}
	async markReady(pullRequestId: string): Promise<void> {
		await this.#client.graphql(
			"mutation($id:ID!){markPullRequestReadyForReview(input:{pullRequestId:$id}){pullRequest{number}} rateLimit{cost remaining resetAt}}",
			{ id: pullRequestId },
		);
	}
	async enableAutoMerge(pullRequestId: string, method: "MERGE" | "SQUASH" | "REBASE" = "MERGE"): Promise<void> {
		await this.#client.graphql(
			"mutation($id:ID!,$method:PullRequestMergeMethod!){enablePullRequestAutoMerge(input:{pullRequestId:$id,mergeMethod:$method}){pullRequest{number}} rateLimit{cost remaining resetAt}}",
			{ id: pullRequestId, method },
		);
	}
	async checkStates(ref: string, failClosed = false): Promise<Map<string, "success" | "pending" | "failure">> {
		const runs = await this.#client.rest<{
			check_runs?: Array<{ name: string; status: string; conclusion: string | null }>;
		}>("GET", this.#path(`/commits/${encodeURIComponent(ref)}/check-runs?per_page=100`));
		const statuses = await this.#client.rest<{ statuses?: Array<{ context: string; state: string }> }>(
			"GET",
			this.#path(`/commits/${encodeURIComponent(ref)}/status`),
		);
		const values = new Map<string, "success" | "pending" | "failure">();
		for (const run of runs.check_runs ?? [])
			values.set(
				run.name,
				run.status !== "completed"
					? "pending"
					: run.conclusion === "success" ||
							(!failClosed && (run.conclusion === "neutral" || run.conclusion === "skipped"))
						? "success"
						: "failure",
			);
		for (const status of statuses.statuses ?? [])
			if (!values.has(status.context))
				values.set(
					status.context,
					status.state === "success" ? "success" : status.state === "pending" ? "pending" : "failure",
				);
		return values;
	}
	async requiredCheckStatus(
		ref: string,
		required: string[],
	): Promise<{ state: "success" | "pending" | "failure"; missing: string[]; failing: string[] }> {
		// Fail closed: neutral/skipped required checks are not green, even though
		// lane protection treats them as non-blocking.
		const values = await this.checkStates(ref, true);
		const missing = required.filter((name) => !values.has(name));
		const failing = required.filter((name) => values.get(name) === "failure");
		const pending = required.some((name) => values.get(name) === "pending");
		return { state: failing.length ? "failure" : missing.length || pending ? "pending" : "success", missing, failing };
	}
	async linkedClosingIssues(number: number): Promise<number[]> {
		const query =
			"query($owner:String!,$repo:String!,$number:Int!,$cursor:String){repository(owner:$owner,name:$repo){pullRequest(number:$number){closingIssuesReferences(first:100,after:$cursor){nodes{number} pageInfo{hasNextPage endCursor}}}} rateLimit{cost remaining resetAt}}";
		const nodes = await this.#client.collectGraphQL<{ number: number }>(
			query,
			{ owner: this.#owner, repo: this.#repo, number },
			// The shape is the query's own: `closingIssuesReferences(first:100,after:$cursor){nodes{number}
			// pageInfo{hasNextPage endCursor}}`. Un-exporting the input interfaces below made this
			// visible to the linter, and it was an `any` standing in for a shape the query states.
			(data) => (data as ClosingIssueReferences).repository.pullRequest.closingIssuesReferences,
		);
		return [...new Set(nodes.map((node) => node.number))].sort((a, b) => a - b);
	}

	/**
	 * Only issues linked by GitHub's authoritative closingIssuesReferences in
	 * this exact repository are eligible for production post-merge closure.
	 * A same-number issue in another repository is never an authorization.
	 */
	async scopedLinkedClosingIssues(number: number): Promise<number[]> {
		if (!Number.isSafeInteger(number) || number <= 0) throw new Error("Invalid scoped PR identity");
		const query =
			"query($owner:String!,$repo:String!,$number:Int!,$cursor:String){repository(owner:$owner,name:$repo){pullRequest(number:$number){closingIssuesReferences(first:100,after:$cursor){nodes{number repository{nameWithOwner}} pageInfo{hasNextPage endCursor}}}} rateLimit{cost remaining resetAt}}";
		type Linked = { number: number; repository?: { nameWithOwner?: string } | null };
		type Payload = {
			repository?: {
				pullRequest?: {
					closingIssuesReferences?: {
						nodes: Linked[];
						pageInfo: { hasNextPage: boolean; endCursor: string | null };
					};
				};
			};
		};
		const nodes = await this.#client.collectGraphQL<Linked>(
			query,
			{ owner: this.#owner, repo: this.#repo, number },
			(data) => {
				const value = (data as Payload).repository?.pullRequest?.closingIssuesReferences;
				if (!value) throw new Error("GitHub omitted scoped closing-issue references");
				return value;
			},
			101,
		);
		if (nodes.length > 100) throw new Error("Too many linked issues for safe reconciliation");
		return [
			...new Set(
				nodes
					.filter(
						(issue) =>
							Number.isSafeInteger(issue.number) &&
							issue.number > 0 &&
							issue.repository?.nameWithOwner?.toLowerCase() === this.slug.toLowerCase(),
					)
					.map((issue) => issue.number),
			),
		].sort((a, b) => a - b);
	}

	async getDefaultBranchHeadSha(): Promise<string> {
		const repoInfo = await this.#client.rest<{ default_branch?: string }>("GET", this.#path(""));
		const defaultBranch = repoInfo.default_branch;
		if (!defaultBranch) throw new Error("Repository metadata did not declare a default branch");
		const refInfo = await this.#client.rest<{ object?: { sha?: string } }>(
			"GET",
			this.#path(`/git/ref/heads/${encodeURIComponent(defaultBranch)}`),
		);
		const sha = refInfo.object?.sha;
		if (!sha) throw new Error(`Could not resolve default branch HEAD for ${defaultBranch}`);
		return sha;
	}
	async createCheckRun(input: CreateCheckRunInput): Promise<unknown> {
		return this.#client.rest("POST", this.#path("/check-runs"), input);
	}

	async setRepositorySecret(name: string, plaintext: string): Promise<void> {
		const key = await this.#publicKey(this.#path("/actions/secrets/public-key"));
		const encrypted_value = await sealSecret(key.key, plaintext);
		await this.#client.rest("PUT", this.#path(`/actions/secrets/${encodeURIComponent(name)}`), {
			encrypted_value,
			key_id: key.key_id,
		});
	}
	async setEnvironmentSecret(environment: string, name: string, plaintext: string): Promise<void> {
		const base = this.#path(`/environments/${encodeURIComponent(environment)}/secrets`);
		const key = await this.#publicKey(`${base}/public-key`);
		const encrypted_value = await sealSecret(key.key, plaintext);
		await this.#client.rest("PUT", `${base}/${encodeURIComponent(name)}`, { encrypted_value, key_id: key.key_id });
	}
	async #publicKey(path: string): Promise<{ key_id: string; key: string }> {
		return z.object({ key_id: z.string(), key: z.string() }).parse(await this.#client.rest("GET", path));
	}

	async listVariables(): Promise<GitHubVariable[]> {
		const variables: GitHubVariable[] = [];
		// A repository can hold more than one page of variables, and a sweep that silently read
		// only the first hundred would leave the rest recorded as blocked forever.
		for (let page = 1; ; page++) {
			const data = await this.#client.rest<{ variables?: unknown[] }>(
				"GET",
				this.#path(`/actions/variables?per_page=100&page=${page}`),
			);
			const batch = parseArray(variableSchema, data.variables ?? [], "variable");
			variables.push(...batch);
			if (batch.length < 100) return variables;
		}
	}
	async getVariable(name: string): Promise<GitHubVariable> {
		return parse(
			variableSchema,
			await this.#client.rest("GET", this.#path(`/actions/variables/${encodeURIComponent(name)}`)),
			"variable",
		);
	}
	async createVariable(name: string, value: string): Promise<void> {
		await this.#client.rest("POST", this.#path("/actions/variables"), { name, value });
	}
	async updateVariable(name: string, value: string): Promise<void> {
		await this.#client.rest("PATCH", this.#path(`/actions/variables/${encodeURIComponent(name)}`), { name, value });
	}
	async deleteVariable(name: string): Promise<void> {
		await this.#client.rest("DELETE", this.#path(`/actions/variables/${encodeURIComponent(name)}`));
	}
	/**
	 * Sends a `repository_dispatch` event, which is how the pipeline asks a workflow to act.
	 *
	 * @param eventType Event name the workflow subscribes to.
	 * @param payload Value delivered as `client_payload` to the workflow.
	 */
	async dispatchRepositoryEvent(eventType: string, payload: Record<string, unknown>): Promise<void> {
		await this.#client.rest("POST", this.#path("/dispatches"), { event_type: eventType, client_payload: payload });
	}
}

function parse<T>(schema: z.ZodType<T>, value: unknown, noun: string): T {
	const result = schema.safeParse(value);
	if (!result.success)
		throw new Error(`invalid GitHub ${noun} response: ${result.error.issues[0]?.message ?? "schema mismatch"}`);
	return result.data;
}
function parseArray<T>(schema: z.ZodType<T>, value: unknown, noun: string): T[] {
	if (!Array.isArray(value)) throw new Error(`invalid GitHub ${noun} response: expected array`);
	return value.map((item) => parse(schema, item, noun));
}

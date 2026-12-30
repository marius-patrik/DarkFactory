import { createHash } from "node:crypto";
import { contextFingerprint } from "./review-loop.ts";
import { join } from "node:path";
import type { GitHubRepository } from "../../../github/src/repository.ts";
import { createGovernedGitHubMergeBoundary } from "../../../github/src/governed-merge-boundary.ts";
import type { ConflictResolver } from "../workspace/conflict-repair.ts";
import type { RunGraphOptions } from "./executor.ts";
import type { DispatchRuntime, DispatchRuntimeInput } from "./dispatch.ts";
import { FileProductionEffectJournal, runObservedProductionEffect } from "./durable-effects.ts";
import {
	createGitHubProductionEffects,
	createRepositoryProductionEffects,
	productionWorkspaceOperations,
	type GitHubMergeBoundary,
} from "./production-composition.ts";
import { createProductionGraphHandlers, type ProductionGraphHandlerOptions } from "./production-handlers.ts";
import type { RunState, PlanAction } from "./types.ts";
import { readdir, readFile } from "node:fs/promises";
import type { PlanningContextPacket } from "../../../protocol/src/planning.ts";
import type { Candidate } from "../failover.ts";
import type { QuotaEngine } from "../limits/quota-engine.ts";
import { runGit } from "../workspace/git.ts";
import { resolveDefaultBranch } from "../workspace/gitWorkspace.ts";
import { FileProductionEffectJournal as FinishFileProductionEffectJournal } from "./effect-journal.ts";
import type { NodeHandlers } from "./executor.ts";
import { createProductionGraphEffects } from "./production-composition.ts";
import {
	createProductionActionHandler,
	createProductionHandlers,
	type ProductionModelEffects,
} from "./production-handlers.ts";
import type { GraphEvent, WorkflowGraph } from "./types.ts";

type ExternalAction = Exclude<PlanAction, { type: "run" } | { type: "none" }>;

/** Dependencies are supplied by the CLI/operator; no credentials or model routing live here. */
export interface ProductionRuntimeFactoryOptions {
	repoDir: string;
	repository: GitHubRepository;
	/** Optional override for testing; production defaults to the governed GitHub API adapter. */
	mergeBoundary?: GitHubMergeBoundary;
	model: ProductionGraphHandlerOptions["model"];
	loadPlanningContext: ProductionGraphHandlerOptions["loadPlanningContext"];
	automation?: ProductionGraphHandlerOptions["automation"];
	workRoot?: string;
	resolveConflict?: ConflictResolver;
	/** DF-10 must provide a GitHub-backed, renewable and fenced lease for multi-runner execution. */
	distributedLease?: RunGraphOptions["distributedLease"];
	/** Explicitly permit one-host-only operation while GitHub transport is not connected. */
	localOnly?: boolean;
}

/** Stable comment identity also differentiates repeated reminders by ingress delivery. */
function actionIdentity(state: RunState, action: ExternalAction): string {
	const eventId = (state as RunState & { active_event_id?: string }).active_event_id;
	if (!eventId) throw new Error("Production gate/comment action has no stable ingress identity");
	return createHash("sha256")
		.update(JSON.stringify([state.run_id, eventId, action.node, action.type, action]))
		.digest("hex");
}

function actionMessage(action: ExternalAction): string {
	if (action.type === "gate") {
		return `Gate \`${action.node}\` awaits authorized approval. Reply \`/df approve\` or \`/df reject\`.`;
	}
	return action.type === "comment" ? action.message : `Hint: ${action.message}`;
}

/**
 * Compose one subject-scoped graph runtime from real workspace/GitHub adapters.
 *
 * This is a factory for the existing executor, not another stage scheduler.
 * CI and model routing enter exclusively through explicit dependencies.
 */
export function createProductionRuntimeFactory(options: ProductionRuntimeFactoryOptions) {
	const repository = createRepositoryProductionEffects({
		repoDir: options.repoDir,
		...(options.workRoot ? { workRoot: options.workRoot } : {}),
		...(options.resolveConflict ? { resolveConflict: options.resolveConflict } : {}),
	});
	return async ({ subject, runDir, graph }: DispatchRuntimeInput): Promise<DispatchRuntime> => {
		if (options.distributedLease) {
			throw new Error(
				"Distributed production execution is blocked: PostgreSQL lease ownership alone cannot fence in-flight GitHub mutations, and a shared durable run/effect journal is not installed",
			);
		}
		if (!options.localOnly)
			throw new Error(
				"Production Request execution requires verified distributed mutation fencing or explicit localOnly mode",
			);
		const github = createGitHubProductionEffects(options.repository, {
			requiredChecks: graph.checks.filter((check) => check.required).map((check) => check.name),
			mergeBoundary: options.mergeBoundary ?? createGovernedGitHubMergeBoundary(options.repository),
		});
		const effects = new FileProductionEffectJournal(join(runDir, "effects"));
		const handlers = createProductionGraphHandlers({
			model: options.model,
			repository,
			github,
			workspace: productionWorkspaceOperations,
			loadPlanningContext: options.loadPlanningContext,
			...(options.automation ? { automation: options.automation } : {}),
		});
		const target = Number(subject);
		const issueNumber = Number.isSafeInteger(target) && target > 0 ? target : undefined;
		const performAction = async (action: ExternalAction, state: RunState, assertOwned: () => Promise<void>) => {
			if (!issueNumber) {
				throw new Error("Production graph action requires an attributable positive GitHub subject");
			}
			const id = actionIdentity(state, action);
			const mutation = github.createComment({
				issueNumber,
				body: actionMessage(action),
			});
			await runObservedProductionEffect(effects, id, "github.comment", {
				observe: async () => {
					await assertOwned();
					return mutation.observe(id);
				},
				execute: async () => {
					await assertOwned();
					return mutation.execute(id);
				},
			});
		};
		const reconcileAction = async (action: ExternalAction, state: RunState, assertOwned: () => Promise<void>) => {
			if (!issueNumber) throw new Error("Cannot reconcile action without GitHub subject");
			const id = actionIdentity(state, action);
			const mutation = github.createComment({ issueNumber, body: actionMessage(action) });
			// An interruption MAY have succeeded remotely, so replay only
			// observed evidence. It cannot publish another copy.
			await runObservedProductionEffect(effects, id, "github.comment", {
				observe: async () => {
					await assertOwned();
					return mutation.observe(id);
				},
				execute: async () => {
					throw new Error("Interrupted action has no observed external evidence");
				},
			});
		};
		return {
			handlers,
			effects,
			...(options.distributedLease ? { distributedLease: options.distributedLease } : {}),
			onAction: performAction,
			reconcileAction,
			recoverableAutomations: ["request-intake", "pr-merge", "board-sync", "quota-resume"],
			verifyPlanningContext: async (state: RunState) => {
				const captured = state.outputs.planning_context;
				if (!captured || typeof captured !== "object") return false;
				const current = await options.loadPlanningContext({
					runDir,
					runId: state.run_id,
					outputs: state.outputs,
					iteration: state.iterations?.["request-intake"] ?? 1,
				});
				const base = await repository.observeBase();
				return contextFingerprint(captured) === contextFingerprint({ ...current, base });
			},
			verifyChecks: async (headSha: string) => {
				const required = graph.checks.filter((item) => item.required).map((item) => item.name);
				if (required.length === 0) throw new Error("Graph has no explicit required external checks");
				const observed = await options.repository.requiredCheckStatus(headSha, required);
				return observed.state === "success" && !observed.missing.length && !observed.failing.length
					? ("required_green" as const)
					: observed.state === "failure"
						? ("failed" as const)
						: ("pending" as const);
			},
		};
	};
}

// --- Finish-branch runtime composition (dev) ---
// Preserved as createFinishProductionRuntimeFactory; the branch factory
// above keeps createProductionRuntimeFactory.

/** Input used to build a subject-scoped dispatch runtime. */
export interface FinishFinishDispatchRuntimeInput {
	subject: string;
	runDir: string;
	graph: WorkflowGraph;
}
/** Handlers and action hook for one dispatch runtime. */
export interface FinishDispatchRuntime {
	handlers: NodeHandlers;
	onAction?: (
		action: Exclude<import("./types.ts").PlanAction, { type: "run" } | { type: "none" }>,
		state: RunState,
	) => Promise<void> | void;
}

function requestAcceptanceCriteria(body: string): string[] {
	return body
		.split(/\r?\n/u)
		.map((line) => line.match(/^\s*-\s*\[[ xX]\]\s+(.+?)\s*$/u)?.[1]?.trim())
		.filter((value): value is string => !!value);
}

function sectionIssueRefs(body: string, headingPattern: RegExp): number[] {
	const lines = body.split(/\r?\n/u);
	let active = false;
	const refs = new Set<number>();
	for (const line of lines) {
		const heading = line.match(/^#{1,6}\s+(.+)$/u)?.[1]?.trim() ?? "";
		if (heading) {
			active = headingPattern.test(heading);
			continue;
		}
		if (!active) continue;
		for (const match of line.matchAll(/#(\d+)/gu)) refs.add(Number(match[1]));
	}
	return [...refs].filter((number) => Number.isSafeInteger(number) && number > 0);
}

async function loadRequestPlanningContext(
	repository: GitHubRepository,
	repoDir: string,
	issueNumber: number,
): Promise<Omit<PlanningContextPacket, "base">> {
	const path = "/repos/" + repository.owner + "/" + repository.repo + "/issues/" + issueNumber;
	const raw = await repository.client.rest<Record<string, unknown>>("GET", path);
	const body = typeof raw.body === "string" ? raw.body : "";
	const version =
		typeof raw.updated_at === "string" ? raw.updated_at : typeof raw.node_id === "string" ? raw.node_id : undefined;
	if (!version) throw new Error("Request #" + issueNumber + " is missing a durable version identity");

	const dependencyNumbers = sectionIssueRefs(body, /dependenc|sequenc/iu).filter((number) => number !== issueNumber);
	const parentNumbers = sectionIssueRefs(body, /parent|epic|relationship/iu).filter((number) => number !== issueNumber);
	const dependencies = await Promise.all(
		dependencyNumbers.map(async (number) => {
			const issue = await repository.getIssue(number);
			return { id: "#" + number, state: issue.state ?? "open" };
		}),
	);

	let recovery: string[] = [];
	try {
		runGit(repoDir, ["fetch", "origin", "--prune"]);
		recovery = runGit(repoDir, ["for-each-ref", "--format=%(refname:short)", "refs/remotes/origin/recovery"])
			.split(/\r?\n/u)
			.map((value) => value.replace(/^origin\//u, "").trim())
			.filter(Boolean)
			.sort();
	} catch {
		// Recovery refs are optional context; mutating git effects still fail closed independently.
	}

	const parent = parentNumbers[0];
	return {
		request: {
			issue: issueNumber,
			body,
			version,
			acceptanceCriteria: requestAcceptanceCriteria(body),
			...(parent ? { parent } : {}),
		},
		relationships: {
			parents: parentNumbers,
			dependencies: dependencyNumbers,
		},
		dependencies,
		approvedDecisions: [],
		shippedInterfaces: [
			"@darkfactory/protocol",
			"@darkfactory/core",
			"@darkfactory/capability",
			"@darkfactory/github",
			"@darkfactory/keychain",
			"@darkfactory/auth",
			"@darkfactory/docs",
			"@darkfactory/cli",
			"@darkfactory/web",
		],
		recovery,
	};
}

async function observeBoardWorkflow(
	repository: GitHubRepository,
	defaultBranch: string,
	effectId: string,
): Promise<{ value: { workflowRunId: number }; evidence: string }> {
	const workflow = "project-automation.yml";
	const runsPath =
		"/repos/" +
		repository.owner +
		"/" +
		repository.repo +
		"/actions/workflows/" +
		workflow +
		"/runs?event=workflow_dispatch&per_page=100";
	const findRun = async () => {
		const result = await repository.client.rest<{
			workflow_runs?: Array<{ id?: number; display_title?: string; name?: string }>;
		}>("GET", runsPath);
		return (result.workflow_runs ?? []).find(
			(run) => typeof run.id === "number" && String(run.display_title ?? run.name ?? "").includes(effectId),
		);
	};
	const existing = await findRun();
	if (existing?.id) return { value: { workflowRunId: existing.id }, evidence: "workflow-run:" + existing.id };

	await repository.client.rest(
		"POST",
		"/repos/" + repository.owner + "/" + repository.repo + "/actions/workflows/" + workflow + "/dispatches",
		{ ref: defaultBranch, inputs: { effect_id: effectId } },
	);
	for (let attempt = 0; attempt < 20; attempt++) {
		await Bun.sleep(500);
		const observed = await findRun();
		if (observed?.id) return { value: { workflowRunId: observed.id }, evidence: "workflow-run:" + observed.id };
	}
	throw new Error("Board sync workflow dispatch " + effectId + " was not observed");
}

export interface FinishProductionRuntimeFactoryOptions {
	repoDir: string;
	runsRoot: string;
	repository: GitHubRepository;
	quota: QuotaEngine;
	model: ProductionModelEffects;
}

/**
 * Build subject-scoped production graph runtimes around final core graph semantics.
 *
 * This module is composition only: graph planning/execution/effect semantics stay in @darkfactory/core.
 */
export function createFinishProductionRuntimeFactory(options: FinishProductionRuntimeFactoryOptions) {
	const buildRuntime = async (
		input: Pick<FinishFinishDispatchRuntimeInput, "subject" | "runDir" | "graph">,
	): Promise<FinishDispatchRuntime> => {
		const effects = createProductionGraphEffects({
			repoDir: options.repoDir,
			repository: options.repository,
			journal: new FinishFileProductionEffectJournal(join(input.runDir, "effects")),
			loadPlanningContext: async () => {
				const issueNumber = Number(input.subject);
				if (!Number.isSafeInteger(issueNumber) || issueNumber <= 0) {
					throw new Error("Planning context requires an issue subject, got " + input.subject);
				}
				return loadRequestPlanningContext(options.repository, options.repoDir, issueNumber);
			},
			boardSync: async (effectId) => {
				const defaultBranch = await resolveDefaultBranch(options.repoDir);
				return observeBoardWorkflow(options.repository, defaultBranch, effectId);
			},
			quotaResume: async (effectId) => {
				const eligibleRunIds: string[] = [];
				const resumedRunIds: string[] = [];
				let entries: import("node:fs").Dirent[] = [];
				try {
					entries = await readdir(options.runsRoot, { withFileTypes: true });
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
				}
				for (const entry of entries) {
					if (!entry.isDirectory() || entry.name === input.subject) continue;
					const runDir = join(options.runsRoot, entry.name);
					let state: RunState;
					try {
						state = JSON.parse(await readFile(join(runDir, "state.df"), "utf8")) as RunState;
					} catch {
						continue;
					}
					if (!state.quota_blocked) continue;
					const rawCandidate = state.outputs?.quota_candidate;
					if (!rawCandidate || typeof rawCandidate !== "object") continue;
					const candidate = rawCandidate as Partial<Candidate>;
					if (
						typeof candidate.provider !== "string" ||
						typeof candidate.account !== "string" ||
						typeof candidate.model !== "string"
					)
						continue;
					const status = await options.quota.status(candidate as Candidate);
					if (["waiting", "exhausted", "unavailable"].includes(status.state)) continue;
					eligibleRunIds.push(state.run_id);
					const runtime = await buildRuntime({ subject: entry.name, runDir, graph: input.graph });
					const resumeEvent: GraphEvent = {
						type: "comment",
						actor: { login: "darkfactory-quota-sweep", association: "OWNER", is_bot: false },
						body: "/df resume",
						event_id: "quota-resume:" + effectId + ":" + state.run_id,
					};
					const resumed = await runGraph(input.graph, runDir, runtime.handlers, resumeEvent, {
						...(runtime.onAction ? { onAction: runtime.onAction } : {}),
					});
					if (!resumed.quota_blocked) resumedRunIds.push(state.run_id);
				}
				return {
					value: { eligibleRunIds, resumedRunIds },
					evidence: "quota-resume:" + effectId + ":" + resumedRunIds.slice().sort().join(","),
				};
			},
		});
		const handlers = createProductionHandlers({ effects, model: options.model });
		return {
			handlers,
			onAction: createProductionActionHandler({
				journal: effects.journal,
				github: effects.github,
				targetNumber: Number(input.subject) > 0 ? Number(input.subject) : undefined,
			}),
		};
	};

	return buildRuntime;
}

import { join } from "node:path";
import type {
	CapabilityActionDefinition,
	CapabilityActionKind,
	CapabilityDefinition,
	CapabilityPackageContext,
} from "./abi.ts";
import { discoverCapabilities, resolveCapabilities } from "./loader.ts";

/**
 * Per-ecosystem command/versions override declared in the canonical repository contract.
 * `system_packages` is meaningful on the `setup` override: apt packages the governed runner must
 * install before any quality action of that ecosystem runs (ffmpeg, Tauri's glib/gtk/webkit
 * development libraries, ...). Detection cannot see them, so the repository declares them once
 * here and every governed workflow derives its provisioning step from the matrix.
 */
type ActionOverride = {
	command?: string;
	enabled?: boolean;
	versions?: readonly string[];
	system_packages?: readonly string[];
};

/** Canonical exception declaring that one action has no implementation for one ecosystem. */
interface NotApplicableDeclaration {
	reason: string;
}

/** Structural repository evidence consumed by capability action resolution. */
interface RepositoryActionEvidence {
	root: string;
	domains: readonly string[];
	packages: readonly CapabilityPackageContext[];
	repoDf: {
		environment?: {
			testing?: Readonly<Record<string, ActionOverride>>;
			typecheck?: Readonly<Record<string, ActionOverride>>;
			linting?: Readonly<Record<string, ActionOverride>>;
			formatting?: Readonly<Record<string, ActionOverride>>;
			docs_check?: Readonly<Record<string, ActionOverride>>;
			docs_extract?: Readonly<Record<string, ActionOverride>>;
			setup?: Readonly<Record<string, ActionOverride>>;
			release?: Readonly<Record<string, ActionOverride>>;
			/**
			 * Action kinds the repository explicitly exempts per ecosystem, with a reason. This is the
			 * only escape from a required gap: the `ci-readiness` skill permits a not-applicable exception solely
			 * from the canonical repository contract, and forbids inferring it from a missing tool.
			 */
			not_applicable?: Readonly<
				Partial<Record<CapabilityActionKind, Readonly<Record<string, NotApplicableDeclaration>>>>
			>;
			/**
			 * Named required checks declared by the repository, keyed by the exact GitHub check
			 * name the bridge workflow reports. The fleet generator derives one flattened bridge
			 * job per entry; see `declaredChecksFromEnvironment`.
			 */
			checks?: Readonly<Record<string, unknown>>;
		};
	};
}

/** One deterministic action selected for one detected package. */
export interface ResolvedRepositoryAction {
	kind: CapabilityActionKind;
	packageId: string;
	cwd: string;
	supported: boolean;
	description: string;
	command?: string;
	metadata?: Readonly<Record<string, unknown>>;
	source: "repo.dfconfig" | "capability" | "unsupported";
	capabilityId?: string;
	reason?: string;
	/** Set only when the canonical contract exempted this action for the package's ecosystem. */
	notApplicable?: NotApplicableDeclaration & { ecosystem: string };
}

/** All deterministic actions for one detected package. */
interface ResolvedPackageActions {
	package: CapabilityPackageContext;
	actions: Readonly<Record<CapabilityActionKind, ResolvedRepositoryAction>>;
}

/** One normalized resolution consumed by doctor, CI, verification, protection and docs. */
export interface ResolvedRepositoryActions {
	packages: readonly ResolvedPackageActions[];
	gaps: readonly ResolvedRepositoryAction[];
	/** Actions the canonical contract exempted, reported beside the gaps so a green matrix cannot hide one. */
	notApplicable: readonly ResolvedRepositoryAction[];
}

const ACTION_KINDS: readonly CapabilityActionKind[] = [
	"test",
	"lint",
	"typecheck",
	"format_check",
	"docs_check",
	"docs_extract",
	"setup",
	"release",
];

/** The required quality actions, in the order the executable matrix emits them. */
const REQUIRED_QUALITY_ACTIONS = ["test", "typecheck", "lint", "format_check"] as const;

/** Literal action kind carried by one executable matrix row. */
type QualityActionKind = (typeof REQUIRED_QUALITY_ACTIONS)[number];

function overrideGroup(
	evidence: RepositoryActionEvidence,
	kind: CapabilityActionKind,
): Readonly<Record<string, ActionOverride>> | undefined {
	const environment = evidence.repoDf.environment;
	if (!environment) return undefined;
	switch (kind) {
		case "test":
			return environment.testing;
		case "lint":
			return environment.linting;
		case "format_check":
			return environment.formatting;
		case "typecheck":
			return environment.typecheck;
		case "docs_check":
			return environment.docs_check;
		case "docs_extract":
			return environment.docs_extract;
		case "setup":
			return environment.setup;
		case "release":
			return environment.release;
	}
}

/**
 * Fails closed on a malformed not-applicable contract before any matrix is constructed, so an
 * exemption can never be a silent coverage hole: an unknown action kind, an ecosystem no detected
 * package belongs to, or a missing reason are all configuration errors rather than exemptions.
 */
function assertNotApplicableDeclarations(evidence: RepositoryActionEvidence): void {
	const declarations = evidence.repoDf.environment?.not_applicable;
	if (declarations === undefined) return;
	const detected = new Set(evidence.packages.map((pkg) => pkg.ecosystem));
	for (const [kind, group] of Object.entries(declarations)) {
		// `$comment` is this contract's established documentation key and appears in every other
		// environment block, so it is prose rather than a declaration.
		if (kind.startsWith("$")) continue;
		if (!ACTION_KINDS.includes(kind as CapabilityActionKind))
			throw new Error(`not_applicable declares unknown action kind ${kind}`);
		if (!group || typeof group !== "object" || Array.isArray(group))
			throw new Error(`not_applicable.${kind} must map ecosystems to a reason`);
		for (const [ecosystem, declaration] of Object.entries(group)) {
			if (!detected.has(ecosystem))
				throw new Error(`not_applicable.${kind} names ecosystem ${ecosystem}, which no detected package belongs to`);
			const reason = (declaration as Partial<NotApplicableDeclaration> | null)?.reason;
			if (typeof reason !== "string" || !reason.trim())
				throw new Error(`not_applicable.${kind}.${ecosystem} must state a reason`);
		}
	}
}

function notApplicableException(
	evidence: RepositoryActionEvidence,
	pkg: CapabilityPackageContext,
	kind: CapabilityActionKind,
): (NotApplicableDeclaration & { ecosystem: string }) | undefined {
	const declaration = evidence.repoDf.environment?.not_applicable?.[kind]?.[pkg.ecosystem];
	return declaration ? { ...declaration, ecosystem: pkg.ecosystem } : undefined;
}

const SYSTEM_PACKAGE_NAME = /^[a-z0-9][a-z0-9+.-]*$/;

/**
 * Validates declared system packages fail-closed: a name that is not a plain apt package name is a
 * configuration error, never shell text interpolated into a governed workflow.
 */
function declaredSystemPackages(override: ActionOverride | undefined, ecosystem: string): readonly string[] {
	const declared = override?.system_packages;
	if (declared === undefined) return [];
	if (!Array.isArray(declared))
		throw new Error(`setup.${ecosystem}.system_packages must be a list of apt package names`);
	const packages: string[] = [];
	for (const entry of declared) {
		if (typeof entry !== "string" || !SYSTEM_PACKAGE_NAME.test(entry))
			throw new Error(`setup.${ecosystem}.system_packages names invalid apt package ${JSON.stringify(entry)}`);
		if (!packages.includes(entry)) packages.push(entry);
	}
	return packages;
}

function explicitOverride(
	evidence: RepositoryActionEvidence,
	pkg: CapabilityPackageContext,
	kind: CapabilityActionKind,
): ActionOverride | undefined {
	const group = overrideGroup(evidence, kind);
	return group?.[pkg.packageManager] ?? group?.[pkg.ecosystem];
}

function applies(action: CapabilityActionDefinition, pkg: CapabilityPackageContext): boolean {
	if (action.ecosystems && !action.ecosystems.includes(pkg.ecosystem)) return false;
	if (action.packageManagers && !action.packageManagers.includes(pkg.packageManager)) return false;
	if (action.domains && !action.domains.some((domain) => pkg.domains.includes(domain))) return false;
	if (action.requiredScripts && !action.requiredScripts.every((script) => pkg.scripts.includes(script))) return false;
	return true;
}

function contributionResult(
	action: CapabilityActionDefinition,
	pkg: CapabilityPackageContext,
): Pick<ResolvedRepositoryAction, "command" | "metadata"> | undefined {
	const command = typeof action.command === "function" ? action.command(pkg) : action.command;
	const metadata = typeof action.metadata === "function" ? action.metadata(pkg) : action.metadata;
	if (!command && !metadata) return undefined;
	return {
		...(command ? { command } : {}),
		...(metadata ? { metadata } : {}),
	};
}

function resolveOne(
	evidence: RepositoryActionEvidence,
	definitions: readonly CapabilityDefinition[],
	pkg: CapabilityPackageContext,
	kind: CapabilityActionKind,
): ResolvedRepositoryAction {
	const exception = notApplicableException(evidence, pkg, kind);
	if (exception) {
		return {
			kind,
			packageId: pkg.id,
			cwd: pkg.path,
			supported: false,
			description: `${kind} has no implementation for ${pkg.ecosystem}`,
			source: "repo.dfconfig",
			notApplicable: exception,
			reason: `not applicable: ${exception.reason}`,
		};
	}
	const override = explicitOverride(evidence, pkg, kind);
	// System packages ride on the setup action's metadata so the quality matrix can provision every
	// job of this ecosystem, whether the setup command itself is declared or capability-detected.
	const systemPackages = kind === "setup" ? declaredSystemPackages(override, pkg.ecosystem) : [];
	const provisioning: Record<string, unknown> = systemPackages.length > 0 ? { system_packages: systemPackages } : {};
	if (override) {
		if (override.enabled === false) {
			return {
				kind,
				packageId: pkg.id,
				cwd: pkg.path,
				supported: false,
				description: `${kind} disabled by repo block`,
				source: "repo.dfconfig",
				reason: "disabled",
			};
		}
		if (typeof override.command === "string" && override.command.trim()) {
			return {
				kind,
				packageId: pkg.id,
				cwd: pkg.path,
				supported: true,
				description: `${kind} declared in repo block`,
				command: override.command,
				source: "repo.dfconfig",
				metadata: { ...(override.versions ? { versions: override.versions } : {}), ...provisioning },
			};
		}
	}

	const matches: {
		capability: CapabilityDefinition;
		action: CapabilityActionDefinition;
		result: Pick<ResolvedRepositoryAction, "command" | "metadata">;
	}[] = [];
	for (const capability of [...definitions].sort((a, b) => a.id.localeCompare(b.id))) {
		for (const action of capability.actions ?? []) {
			if (action.kind !== kind || !applies(action, pkg)) continue;
			const result = contributionResult(action, pkg);
			if (result) matches.push({ capability, action, result });
		}
	}
	if (matches.length > 1) {
		const ids = matches.map((match) => match.capability.id).join(", ");
		return {
			kind,
			packageId: pkg.id,
			cwd: pkg.path,
			supported: false,
			description: `Ambiguous ${kind} action`,
			source: "unsupported",
			reason: `multiple capability contributions apply: ${ids}`,
		};
	}
	const match = matches[0];
	if (match) {
		const metadata = {
			...(match.result.metadata ?? {}),
			...(override?.versions ? { versions: override.versions } : {}),
			...provisioning,
		};
		return {
			kind,
			packageId: pkg.id,
			cwd: pkg.path,
			supported: true,
			description: match.action.description,
			source: "capability",
			capabilityId: match.capability.id,
			...(match.result.command ? { command: match.result.command } : {}),
			...(Object.keys(metadata).length > 0 ? { metadata } : {}),
		};
	}
	return {
		kind,
		packageId: pkg.id,
		cwd: pkg.path,
		supported: false,
		description: `No applicable ${kind} action`,
		source: "unsupported",
		reason: "missing action",
		...(Object.keys(provisioning).length > 0 ? { metadata: provisioning } : {}),
	};
}

/** Resolves deterministic actions exclusively from explicit repo-block overrides and applicable capability contributions. */
export function resolveRepositoryActions(
	evidence: RepositoryActionEvidence,
	definitions: readonly CapabilityDefinition[],
): ResolvedRepositoryActions {
	assertNotApplicableDeclarations(evidence);
	const packages = evidence.packages.map((pkg) => {
		const actions = Object.fromEntries(
			ACTION_KINDS.map((kind) => [kind, resolveOne(evidence, definitions, pkg, kind)]),
		) as Record<CapabilityActionKind, ResolvedRepositoryAction>;
		return { package: pkg, actions };
	});
	const every = packages.flatMap(({ actions }) => ACTION_KINDS.map((kind) => actions[kind]));
	// A workspace member with no action of its own is covered when the workspace root package of
	// the same ecosystem runs that action: a monorepo root test/typecheck command executes over
	// its members, so demanding a per-member script would invent 29 duplicate jobs for one suite.
	const coveredByWorkspaceRoot = (entry: (typeof packages)[number], kind: CapabilityActionKind): boolean =>
		entry.package.packageManagerRoot !== entry.package.path &&
		packages.some(
			(candidate) =>
				candidate.package.path === entry.package.packageManagerRoot &&
				candidate.package.ecosystem === entry.package.ecosystem &&
				candidate.actions[kind].supported &&
				typeof candidate.actions[kind].command === "string" &&
				candidate.actions[kind].command.trim().length > 0,
		);
	const gaps = packages.flatMap((entry) =>
		REQUIRED_QUALITY_ACTIONS.map((kind) => entry.actions[kind]).filter(
			(action) =>
				!action.notApplicable &&
				(!action.supported || typeof action.command !== "string" || !action.command.trim()) &&
				!coveredByWorkspaceRoot(entry, action.kind),
		),
	);
	return { packages, gaps, notApplicable: every.filter((action) => action.notApplicable) };
}

/** Returns executable quality actions for only packages touched by repository-relative paths. */
export function actionsForTouchedFiles(
	resolution: ResolvedRepositoryActions,
	changedFiles: readonly string[],
	kinds: readonly CapabilityActionKind[] = ["test", "lint", "format_check"],
): ResolvedRepositoryAction[] {
	const touched = (packagePath: string) =>
		packagePath === "."
			? changedFiles.length > 0
			: changedFiles.some((file) => file === packagePath || file.startsWith(`${packagePath}/`));
	const result: ResolvedRepositoryAction[] = [];
	for (const entry of resolution.packages) {
		if (!touched(entry.package.path)) continue;
		for (const kind of kinds) result.push(entry.actions[kind]);
	}
	return result;
}

/** One executable CI quality matrix entry. */
interface QualityMatrixEntry {
	id: string;
	packageId: string;
	kind: QualityActionKind;
	command: string;
	cwd: string;
	ecosystem: string;
	packageManager: string;
	version?: string;
	setupCommand?: string;
	setupCwd?: string;
	/** Space-joined apt packages declared in `environment.setup.<ecosystem>.system_packages`. */
	systemPackages?: string;
}

/** Deterministic executable matrix consumed by CI and required-check synchronization. */
export function qualityMatrix(resolution: ResolvedRepositoryActions): readonly QualityMatrixEntry[] {
	const result: QualityMatrixEntry[] = [];
	for (const { package: pkg, actions } of resolution.packages) {
		const setup = actions.setup;
		const declaredPackages = setup.metadata?.system_packages;
		const systemPackages = Array.isArray(declaredPackages)
			? declaredPackages.filter((value): value is string => typeof value === "string" && value.length > 0)
			: [];
		for (const kind of REQUIRED_QUALITY_ACTIONS) {
			const action = actions[kind];
			if (!action?.supported || !action.command) continue;
			const rawVersions = action.metadata?.versions;
			const versions = Array.isArray(rawVersions)
				? rawVersions.filter((value): value is string => typeof value === "string" && value.length > 0)
				: [];
			const values = versions.length > 0 ? versions : [undefined];
			for (const version of values) {
				result.push({
					id: `${pkg.id}:${kind}${version ? `@${version}` : ""}`,
					packageId: pkg.id,
					kind,
					command: action.command,
					cwd: action.cwd,
					ecosystem: pkg.ecosystem,
					packageManager: pkg.packageManager,
					...(version ? { version } : {}),
					...(setup.supported && setup.command ? { setupCommand: setup.command } : {}),
					...(setup.supported && setup.command ? { setupCwd: pkg.packageManagerRoot } : {}),
					...(systemPackages.length > 0 ? { systemPackages: systemPackages.join(" ") } : {}),
				});
			}
		}
	}
	return result;
}

/** Loads applicable capability definitions and resolves the canonical repository action result. */
export async function resolveDetectedRepositoryActions(
	evidence: RepositoryActionEvidence,
	capabilitiesRoot = join(evidence.root, ".agents", "plugins"),
): Promise<ResolvedRepositoryActions> {
	const definitions = await discoverCapabilities(capabilitiesRoot);
	const applicable = resolveCapabilities(definitions, evidence.domains).capabilities;
	return resolveRepositoryActions(evidence, applicable);
}

/** Stable aggregate GitHub status-check contract for detector-driven quality execution. */
export const QUALITY_REQUIRED_CHECK = "quality" as const;

/** Governance check that remains independent from language/package quality detection. */
export const REQUEST_BINDING_REQUIRED_CHECK = "verify-bound-issue" as const;

/** Quality action kinds `df ci quality --kind` and the named bridge jobs select by. */
export const QUALITY_ACTION_KINDS = REQUIRED_QUALITY_ACTIONS;

/** Whether a string names one executable quality action kind. */
export function isQualityActionKind(value: string): value is QualityActionKind {
	return (REQUIRED_QUALITY_ACTIONS as readonly string[]).includes(value);
}

/**
 * The executable matrix rows of one kind, failing closed when there are none: a named check
 * (Typecheck, Lint, Format, or a declared check claiming the test kind) must never report
 * green for a kind no detected package actually executes.
 */
export function qualityActionsForKind(
	matrix: readonly QualityMatrixEntry[],
	kind: QualityActionKind,
): readonly QualityMatrixEntry[] {
	const selected = matrix.filter((entry) => entry.kind === kind);
	if (selected.length === 0)
		throw new Error(`No executable ${kind} quality actions detected; refusing a vacuous green ${kind} check`);
	return selected;
}

/** Exact GitHub check names the flattened bridge jobs report for the derived quality kinds. */
export const NAMED_KIND_CHECKS: Readonly<Record<Exclude<QualityActionKind, "test">, string>> = {
	typecheck: "Typecheck",
	lint: "Lint",
	format_check: "Format",
};

/** Check name reported for the test kind when no declared check claims it. */
export const TEST_REQUIRED_CHECK = "Test" as const;

/** Bridge workflow file every named/declared check job is flattened into. */
export const BRIDGE_WORKFLOW = "darkfactory.yml" as const;

/** Deterministic bridge job id for one exact check name. */
export function checkJobId(name: string): string {
	return name
		.toLowerCase()
		.replace(/[^a-z0-9]+/gu, "-")
		.replace(/^-+|-+$/gu, "");
}

/** One repository-declared named check, as read from `repo.environment.checks`. */
export interface DeclaredCheck {
	/** Exact GitHub check name; the declaration key. */
	name: string;
	/**
	 * `command` runs the declared command; `up_to_date` is the base-ancestor/checkbox gate;
	 * `screenshots` captures UI surfaces and publishes them as an artifact plus one PR comment,
	 * never committing to the PR head, so it is evidence and never a required check.
	 */
	type: "command" | "up_to_date" | "screenshots";
	/**
	 * Quality kinds this job also executes via `df ci quality --kind`. Only `test` may be
	 * claimed: typecheck/lint/format_check already have dedicated named bridge jobs, while
	 * the test kind is reported under the repository's own declared name (e.g. Verify).
	 */
	qualityKinds: readonly QualityActionKind[];
}

const RESERVED_CHECK_NAMES: ReadonlySet<string> = new Set([...Object.values(NAMED_KIND_CHECKS), TEST_REQUIRED_CHECK]);

/**
 * Parse the canonical `repo.environment.checks` declaration: an object keyed by exact check
 * name. This reader validates the fields required-check derivation depends on (name, type,
 * claimed quality kinds) and fails closed on a malformed declaration; the fleet generator
 * validates the full provisioning declaration when it emits the bridge jobs.
 */
export function declaredChecksFromEnvironment(
	environment: RepositoryActionEvidence["repoDf"]["environment"],
): readonly DeclaredCheck[] {
	const declared = environment?.checks;
	if (declared === undefined) return [];
	if (!declared || typeof declared !== "object" || Array.isArray(declared))
		throw new Error("repo.environment.checks must be an object keyed by exact check name");
	const checks: DeclaredCheck[] = [];
	const claimed = new Map<QualityActionKind, string>();
	for (const [name, value] of Object.entries(declared)) {
		if (name.startsWith("$")) continue;
		if (!name.trim() || name !== name.trim() || /[\r\n]/u.test(name))
			throw new Error(`repo.environment.checks declares an invalid check name ${JSON.stringify(name)}`);
		if (RESERVED_CHECK_NAMES.has(name))
			throw new Error(
				`repo.environment.checks must not redeclare ${name}; that check is derived from the quality matrix`,
			);
		if (!value || typeof value !== "object" || Array.isArray(value))
			throw new Error(`repo.environment.checks[${JSON.stringify(name)}] must be an object`);
		const entry = value as Record<string, unknown>;
		const type = entry.type ?? "command";
		if (type !== "command" && type !== "up_to_date" && type !== "screenshots")
			throw new Error(
				`repo.environment.checks[${JSON.stringify(name)}].type must be "command", "up_to_date" or "screenshots"`,
			);
		const rawKinds = entry.quality_kinds ?? [];
		if (!Array.isArray(rawKinds))
			throw new Error(`repo.environment.checks[${JSON.stringify(name)}].quality_kinds must be a list`);
		const qualityKinds: QualityActionKind[] = [];
		for (const kind of rawKinds) {
			if (kind !== "test")
				throw new Error(
					`repo.environment.checks[${JSON.stringify(name)}].quality_kinds may only claim "test"; ` +
						"typecheck, lint and format_check have dedicated named jobs",
				);
			if (qualityKinds.includes(kind)) continue;
			const prior = claimed.get(kind);
			if (prior) throw new Error(`repo.environment.checks: ${prior} and ${name} both claim the ${kind} quality kind`);
			claimed.set(kind, name);
			qualityKinds.push(kind);
		}
		if (type === "up_to_date" && qualityKinds.length > 0)
			throw new Error(`repo.environment.checks[${JSON.stringify(name)}] is up_to_date and cannot claim quality kinds`);
		if (type === "screenshots" && qualityKinds.length > 0)
			throw new Error(`repo.environment.checks[${JSON.stringify(name)}] is screenshots and cannot claim quality kinds`);
		if (type !== "screenshots" && entry.viewports !== undefined)
			throw new Error(`repo.environment.checks[${JSON.stringify(name)}].viewports belongs to a screenshots check`);
		checks.push({ name, type, qualityKinds });
	}
	return checks;
}

/**
 * Required GitHub checks for one detected repository: exactly the names the flattened bridge
 * jobs report — Typecheck, Lint and Format from the quality matrix, every declared check
 * under its declared name except `screenshots` (non-required evidence; requiring it would let
 * a capture failure block landing and tempt a commit back to the PR head), and Test when no
 * declared check claims the test kind. The former
 * aggregate `quality` / `verify-bound-issue` names are not reported by the bridge (the
 * bound-issue gate reports nested under the governed caller), so they are not listed here.
 */
export function requiredChecksForDetectedQuality(
	_resolution: ResolvedRepositoryActions,
	declaredChecks: readonly DeclaredCheck[] = [],
): readonly { name: string; required: true; workflow: string; job: string }[] {
	const kindJobIds: Readonly<Record<Exclude<QualityActionKind, "test">, string>> = {
		typecheck: "typecheck",
		lint: "lint",
		format_check: "format",
	};
	const checks: { name: string; required: true; workflow: string; job: string }[] = (
		Object.entries(NAMED_KIND_CHECKS) as [Exclude<QualityActionKind, "test">, string][]
	).map(([kind, name]) => ({ name, required: true, workflow: BRIDGE_WORKFLOW, job: kindJobIds[kind] }));
	for (const declared of declaredChecks) {
		if (declared.type === "screenshots") continue;
		checks.push({ name: declared.name, required: true, workflow: BRIDGE_WORKFLOW, job: checkJobId(declared.name) });
	}
	if (!declaredChecks.some((declared) => declared.qualityKinds.includes("test")))
		checks.push({ name: TEST_REQUIRED_CHECK, required: true, workflow: BRIDGE_WORKFLOW, job: "test" });
	return checks;
}

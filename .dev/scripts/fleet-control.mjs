import { createHash } from "node:crypto";
// The configuration and its reusable workflow live on each repository's default branch.
// "darkfactory" is recognized only to retire previously installed control branches.
export const LEGACY_CONTROL_BRANCH = "darkfactory";
export const CONTROL_WORKFLOW = ".github/workflows/darkfactory-control.yml";
export const DEFAULT_BRIDGE = ".github/workflows/darkfactory.yml";
export const CONTROL_CONFIG = "repo.dfconfig";
export const CONTROL_MARKER = "# df-control-managed: 1";
export const BRIDGE_MARKER = "# df-control-bridge: 1";

export function verifyRelease({ tag, sha, digest }) {
	if (!/^v[0-9][A-Za-z0-9.+-]*$/.test(tag) || !/^[a-f0-9]{40}$/.test(sha) || !/^[a-f0-9]{64}$/.test(digest))
		throw new Error("Invalid pinned release metadata");
}

export function renderControlConfig(
	slug,
	sourceBranch,
	release,
	upstream = "marius-patrik/DarkFactory",
	baseConfig = null,
) {
	verifyRelease(release);
	const [owner, repo, extra] = slug.split("/");
	if (!owner || !repo || extra) throw new Error("Invalid repository slug");
	let doc;
	try {
		doc = baseConfig ? JSON.parse(baseConfig) : { repo: {}, docs: {}, providers: {} };
	} catch {
		throw new Error("Repository configuration is invalid JSON; refusing destructive replacement");
	}
	if (
		!doc ||
		typeof doc !== "object" ||
		Array.isArray(doc) ||
		!doc.repo ||
		typeof doc.repo !== "object" ||
		Array.isArray(doc.repo)
	)
		throw new Error("Repository configuration is not a valid combined document");
	const existingIdentity = doc.repo.identity && typeof doc.repo.identity === "object" ? doc.repo.identity : {};
	const self = slug.toLowerCase() === upstream.toLowerCase();
	return (
		JSON.stringify(
			{
				...doc,
				repo: {
					...doc.repo,
					identity: {
						...existingIdentity,
						owner,
						repo,
						display_name: existingIdentity.display_name || repo,
						project_title: repo,
						default_branch: sourceBranch,
						development_branch: existingIdentity.development_branch || sourceBranch,
					},
					upstream: self ? { repo: null, ref: null } : { repo: upstream, ref: release.sha },
					board: { global: "Global", boards: ["Global", repo] },
				},
			},
			null,
			2,
		) + "\n"
	);
}

export function renderControlWorkflow(slug, release, upstream = "marius-patrik/DarkFactory") {
	verifyRelease(release);
	const lines = [
		CONTROL_MARKER,
		"name: DarkFactory Control",
		"on:",
		"  workflow_call:",
		"permissions:",
		"  contents: write",
		"  issues: write",
		"  pull-requests: write",
		"  actions: write",
		"  repository-projects: write",
		"jobs:",

		"  agent:",
		"    if: vars.AGENT_ENABLED == 'true' && (github.event_name == 'issues' || github.event_name == 'issue_comment' || github.event_name == 'pull_request_review_comment')",
		"    uses: @@UPSTREAM@@/.github/workflows/agent.yml@@AT@@",
		"    with:",
		'      pipeline-ref: "@@SHA@@"',
		"      pipeline-repo: @@UPSTREAM@@",
		"      agent-enabled: @@AGENT_ENABLED@@",
		"    secrets: inherit",
		"  issue-binding:",
		"    if: github.event_name == 'pull_request'",
		"    uses: @@UPSTREAM@@/.github/workflows/verify-pr-issue.yml@@AT@@",
		"    with:",
		'      pipeline-ref: "@@SHA@@"',
		"      pipeline-repo: @@UPSTREAM@@",
		"    secrets: inherit",
		"  approvals:",
		"    if: vars.DF_APPROVAL_AUTOMATION_ENABLED != 'false' && (github.event_name == 'pull_request_review' || (github.event_name == 'issue_comment' && github.event.issue.pull_request != null))",
		"    uses: @@UPSTREAM@@/.github/workflows/pr-approval-automerge.yml@@AT@@",
		"    with:",
		'      pipeline-ref: "@@SHA@@"',
		"      pipeline-repo: @@UPSTREAM@@",
		"    secrets: inherit",
	];
	return (
		lines
			.join("\n")
			.replaceAll("@@UPSTREAM@@", upstream)
			.replaceAll("@@TAG@@", release.tag)
			.replaceAll("@@DIGEST@@", release.digest)
			.replaceAll("@@SHA@@", release.sha)
			.replaceAll("@@AT@@", "@" + release.sha)
			.replaceAll("@@AGENT_ENABLED@@", "$" + "{{ vars.AGENT_ENABLED }}") + "\n"
	);
}

// Named required checks. Branch protection names exact check contexts, and a reusable
// workflow reports "<caller> / <called>", so the jobs protection can name are flattened
// into the bridge workflow itself: Typecheck, Lint and Format derive from the quality
// matrix kinds, and every repository-declared check in `repo.environment.checks` becomes
// one bridge job under its exact declared name. The declaration is canonical in
// repo.dfconfig; this generator only derives jobs from it and fails closed on anything
// it cannot derive exactly.
export const NAMED_KIND_JOBS = [
	{ id: "typecheck", name: "Typecheck", kind: "typecheck" },
	{ id: "lint", name: "Lint", kind: "lint" },
	{ id: "format", name: "Format", kind: "format_check" },
];
const RESERVED_CHECK_NAMES = new Set([...NAMED_KIND_JOBS.map((job) => job.name), "Test"]);
const CHECK_EVENTS = ["push", "pull_request", "workflow_dispatch", "schedule"];
const CHECK_TOOLS = ["bun", "node", "python", "rust", "go", "deno", "typst", "lean", "latex"];
const CHECK_BROWSERS = ["chromium", "firefox", "webkit"];
const CHECK_PERMISSION_SCOPES = [
	"contents",
	"issues",
	"pull-requests",
	"actions",
	"checks",
	"statuses",
	"packages",
	"id-token",
];
const SYSTEM_PACKAGE_NAME = /^[a-z0-9][a-z0-9+.-]*$/;

export function checkJobId(name) {
	return name
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "");
}

function checkObject(value, label) {
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(label + " must be an object");
	return value;
}

function checkFields(value, allowed, label) {
	for (const field of Object.keys(value)) {
		if (field.startsWith("$")) continue;
		if (!allowed.includes(field)) throw new Error(label + " has unknown field " + JSON.stringify(field));
	}
}

function checkStringList(value, label, allowed = null) {
	if (value === undefined) return [];
	if (!Array.isArray(value)) throw new Error(label + " must be a list");
	const result = [];
	for (const entry of value) {
		if (typeof entry !== "string" || !entry.trim() || /[\r\n]/.test(entry))
			throw new Error(label + " entries must be non-empty single-line strings");
		if (allowed && !allowed.includes(entry))
			throw new Error(label + " names unsupported value " + JSON.stringify(entry));
		if (!result.includes(entry)) result.push(entry);
	}
	return result;
}

function checkStringMap(value, label, keyPattern) {
	if (value === undefined) return {};
	const map = checkObject(value, label);
	const result = {};
	for (const [key, entry] of Object.entries(map)) {
		if (!keyPattern.test(key)) throw new Error(label + " names invalid key " + JSON.stringify(key));
		if (typeof entry !== "string" || /[\r\n]/.test(entry))
			throw new Error(label + "." + key + " must be a single-line string");
		result[key] = entry;
	}
	return result;
}

function parseProvisioning(value, label) {
	if (value === undefined) value = {};
	const declared = checkObject(value, label);
	checkFields(
		declared,
		[
			"tools",
			"system_packages",
			"browsers",
			"services",
			"setup_command",
			"env",
			"timeout_minutes",
			"runs_on",
			"working_directory",
		],
		label,
	);
	const systemPackages = checkStringList(declared.system_packages, label + ".system_packages");
	for (const entry of systemPackages) {
		if (!SYSTEM_PACKAGE_NAME.test(entry))
			throw new Error(label + ".system_packages names invalid apt package " + JSON.stringify(entry));
	}
	const services = {};
	if (declared.services !== undefined) {
		for (const [name, raw] of Object.entries(checkObject(declared.services, label + ".services"))) {
			const serviceLabel = label + ".services." + name;
			if (!/^[a-z][a-z0-9-]*$/.test(name)) throw new Error(serviceLabel + " is not a valid service name");
			const service = checkObject(raw, serviceLabel);
			checkFields(service, ["image", "env", "ports", "options"], serviceLabel);
			if (typeof service.image !== "string" || !service.image.trim() || /\s/.test(service.image))
				throw new Error(serviceLabel + ".image must be a container image reference");
			const ports = [];
			if (service.ports !== undefined) {
				if (!Array.isArray(service.ports)) throw new Error(serviceLabel + ".ports must be a list");
				for (const port of service.ports) {
					const text = String(port);
					if (!/^\d{1,5}(:\d{1,5})?$/.test(text)) throw new Error(serviceLabel + ".ports names invalid port " + text);
					ports.push(text);
				}
			}
			if (service.options !== undefined && (typeof service.options !== "string" || /[\r\n]/.test(service.options)))
				throw new Error(serviceLabel + ".options must be a single-line string");
			services[name] = {
				image: service.image,
				env: checkStringMap(service.env, serviceLabel + ".env", /^[A-Za-z_][A-Za-z0-9_]*$/),
				ports,
				options: service.options,
			};
		}
	}
	if (
		declared.setup_command !== undefined &&
		(typeof declared.setup_command !== "string" || !declared.setup_command.trim())
	)
		throw new Error(label + ".setup_command must be a non-empty string");
	if (
		declared.timeout_minutes !== undefined &&
		(!Number.isInteger(declared.timeout_minutes) || declared.timeout_minutes < 1 || declared.timeout_minutes > 360)
	)
		throw new Error(label + ".timeout_minutes must be an integer between 1 and 360");
	let runsOn = "ubuntu-latest";
	if (declared.runs_on !== undefined) {
		const labels = Array.isArray(declared.runs_on) ? declared.runs_on : [declared.runs_on];
		if (labels.length === 0 || labels.some((entry) => typeof entry !== "string" || !/^[A-Za-z0-9._-]+$/.test(entry)))
			throw new Error(label + ".runs_on must be a runner label or list of runner labels");
		runsOn = labels.length === 1 ? labels[0] : labels;
	}
	if (declared.working_directory !== undefined) {
		const directory = declared.working_directory;
		if (
			typeof directory !== "string" ||
			!directory ||
			directory.startsWith("/") ||
			directory.includes("\\") ||
			directory.split("/").some((segment) => segment === "" || segment === "." || segment === "..")
		)
			throw new Error(label + ".working_directory must be a relative repository path");
	}
	return {
		tools: checkStringList(declared.tools, label + ".tools", CHECK_TOOLS),
		systemPackages,
		browsers: checkStringList(declared.browsers, label + ".browsers", CHECK_BROWSERS),
		services,
		setupCommand: declared.setup_command,
		env: checkStringMap(declared.env, label + ".env", /^[A-Za-z_][A-Za-z0-9_]*$/),
		timeoutMinutes: declared.timeout_minutes,
		runsOn,
		workingDirectory: declared.working_directory,
	};
}

// Mirror of parseScreenshotViewports in packages/github/src/ci/screenshots.ts:
// this generator is standalone and cannot import the TypeScript runtime, so
// the declaration rules are validated here and re-validated by `df ci
// screenshots` at run time. DarkFactory defaults: desktop 1600x1000 plus
// mobile 390x844; the declaration overrides either, adds named viewports,
// disables mobile with false, or overrides/disables per surface.
export const DEFAULT_SCREENSHOT_VIEWPORTS = {
	default: { width: 1600, height: 1000 },
	mobile: { width: 390, height: 844 },
};

function parseScreenshotViewport(value, label) {
	checkObject(value, label);
	checkFields(value, ["width", "height"], label);
	for (const field of ["width", "height"]) {
		if (!Number.isSafeInteger(value[field]) || value[field] < 1 || value[field] > 10000)
			throw new Error(label + "." + field + " must be an integer between 1 and 10000");
	}
	return { width: value.width, height: value.height };
}

export function parseScreenshotViewports(raw, label) {
	const resolved = JSON.parse(JSON.stringify(DEFAULT_SCREENSHOT_VIEWPORTS));
	if (raw === undefined) return resolved;
	checkObject(raw, label);
	for (const [name, value] of Object.entries(raw)) {
		if (name === "surfaces") continue;
		if (!/^[a-z][a-z0-9-]*$/.test(name)) throw new Error(label + "." + name + " is not a valid viewport name");
		if (value === false) {
			if (name === "default") throw new Error(label + ".default cannot be disabled");
			resolved[name] = false;
		} else resolved[name] = parseScreenshotViewport(value, label + "." + name);
	}
	if (raw.surfaces !== undefined) {
		checkObject(raw.surfaces, label + ".surfaces");
		const surfaces = {};
		for (const [surface, overrides] of Object.entries(raw.surfaces)) {
			if (!/^[a-z0-9][a-z0-9-]*$/.test(surface))
				throw new Error(label + ".surfaces." + surface + " is not a valid surface id");
			checkObject(overrides, label + ".surfaces." + surface);
			surfaces[surface] = {};
			for (const [name, value] of Object.entries(overrides)) {
				if (!/^[a-z][a-z0-9-]*$/.test(name))
					throw new Error(label + ".surfaces." + surface + "." + name + " is not a valid viewport name");
				if (value === false) {
					if (name === "default") throw new Error(label + ".surfaces." + surface + ".default cannot be disabled");
					surfaces[surface][name] = false;
				} else surfaces[surface][name] = parseScreenshotViewport(value, label + ".surfaces." + surface + "." + name);
			}
		}
		resolved.surfaces = surfaces;
	}
	return resolved;
}

/**
 * Normalize the canonical `repo.environment.checks` declaration (the raw object keyed by
 * exact check name, or undefined) into the checks the bridge generator derives jobs from.
 * Every field the template cannot derive exactly is a configuration error, never a
 * silently dropped need.
 */
export function parseDeclaredChecks(declared) {
	if (declared === undefined || declared === null) return [];
	checkObject(declared, "repo.environment.checks");
	const checks = [];
	const ids = new Set([...NAMED_KIND_JOBS.map((job) => job.id), "test", "governed"]);
	let testClaimedBy = null;
	for (const [name, raw] of Object.entries(declared)) {
		if (name.startsWith("$")) continue;
		const label = "repo.environment.checks[" + JSON.stringify(name) + "]";
		if (!name.trim() || name !== name.trim() || /[\r\n]/.test(name))
			throw new Error("repo.environment.checks declares an invalid check name " + JSON.stringify(name));
		if (RESERVED_CHECK_NAMES.has(name))
			throw new Error(label + " redeclares a check derived from the quality matrix; remove it");
		const id = checkJobId(name);
		if (!id || ids.has(id)) throw new Error(label + " does not derive a unique bridge job id");
		ids.add(id);
		const entry = checkObject(raw, label);
		checkFields(
			entry,
			[
				"type",
				"command",
				"quality_kinds",
				"required_checkboxes",
				"events",
				"provisioning",
				"permissions",
				"canonical_dir",
				"canonical_issue",
				"viewports",
			],
			label,
		);
		const type = entry.type ?? "command";
		if (type !== "command" && type !== "up_to_date" && type !== "screenshots")
			throw new Error(label + '.type must be "command", "up_to_date" or "screenshots"');
		const qualityKinds = checkStringList(entry.quality_kinds, label + ".quality_kinds");
		for (const kind of qualityKinds) {
			if (kind !== "test")
				throw new Error(
					label + '.quality_kinds may only claim "test"; typecheck, lint and format_check have dedicated named jobs',
				);
			if (testClaimedBy)
				throw new Error(
					"repo.environment.checks: " + testClaimedBy + " and " + name + " both claim the test quality kind",
				);
			testClaimedBy = name;
		}
		const events =
			entry.events === undefined
				? type === "up_to_date"
					? ["pull_request"]
					: ["push", "pull_request", "workflow_dispatch"]
				: checkStringList(entry.events, label + ".events", CHECK_EVENTS);
		if (events.length === 0) throw new Error(label + ".events must name at least one event");
		const permissions = checkStringMap(entry.permissions, label + ".permissions", /^[a-z-]+$/);
		for (const [scope, level] of Object.entries(permissions)) {
			if (!CHECK_PERMISSION_SCOPES.includes(scope) || !["read", "write", "none"].includes(level))
				throw new Error(label + ".permissions." + scope + " must be a known scope at read, write or none");
		}
		if (type === "screenshots") {
			// Screenshots are DarkFactory-default evidence, not a repository workflow: the
			// declaration names only the capture command and its provisioning. Events and
			// permissions are derived least-privilege (PR job: contents read + comment write,
			// never a commit to the PR head; canonical job: landing/dispatch only), so a
			// declaration cannot widen them back into the head-resetting commit-back.
			if (entry.events !== undefined || entry.permissions !== undefined || entry.required_checkboxes !== undefined)
				throw new Error(
					label + " is screenshots: events, permissions and required_checkboxes are derived, not declared",
				);
			if (qualityKinds.length > 0) throw new Error(label + " is screenshots and cannot claim quality kinds");
			if (typeof entry.command !== "string" || !entry.command.trim())
				throw new Error(
					label + ".command must name the capture command writing <surface>.png into $DF_SCREENSHOTS_DIR",
				);
			const canonicalDir = entry.canonical_dir ?? ".dev/screenshots";
			if (
				typeof canonicalDir !== "string" ||
				!canonicalDir ||
				canonicalDir.startsWith("/") ||
				canonicalDir.includes("\\") ||
				canonicalDir.split("/").some((segment) => segment === "" || segment === "." || segment === "..") ||
				canonicalDir.split("/")[0] === ".git"
			)
				throw new Error(label + ".canonical_dir must be a relative repository path");
			if (
				entry.canonical_issue !== undefined &&
				(!Number.isSafeInteger(entry.canonical_issue) || entry.canonical_issue <= 0)
			)
				throw new Error(label + ".canonical_issue must be a positive issue number");
			const viewports = parseScreenshotViewports(entry.viewports, label + ".viewports");
			const provisioning = parseProvisioning(entry.provisioning, label + ".provisioning");
			if (
				provisioning.browsers.length > 0 &&
				!provisioning.tools.includes("bun") &&
				!provisioning.tools.includes("node")
			)
				throw new Error(label + ".provisioning.browsers needs a bun or node tool to install Playwright browsers");
			if (entry.canonical_issue !== undefined) {
				if (ids.has(id + "-canonical")) throw new Error(label + " does not derive a unique canonical job id");
				ids.add(id + "-canonical");
			}
			checks.push({
				name,
				id,
				type,
				command: entry.command,
				qualityKinds,
				events: ["pull_request"],
				permissions: { contents: "read", "pull-requests": "write" },
				requiredCheckboxes: [],
				provisioning,
				canonicalDir,
				canonicalIssue: entry.canonical_issue,
				viewports,
			});
			continue;
		}
		if (entry.canonical_dir !== undefined || entry.canonical_issue !== undefined || entry.viewports !== undefined)
			throw new Error(label + ".canonical_dir, .canonical_issue and .viewports belong to a screenshots check");
		if (type === "up_to_date") {
			if (entry.command !== undefined || entry.provisioning !== undefined || qualityKinds.length > 0)
				throw new Error(
					label + " is up_to_date: it derives from the compare API and takes no command, provisioning or quality kinds",
				);
			if (events.length !== 1 || events[0] !== "pull_request")
				throw new Error(label + '.events must be exactly ["pull_request"]; up-to-date is a pull request gate');
			checks.push({
				name,
				id,
				type,
				qualityKinds,
				events,
				permissions,
				requiredCheckboxes: checkStringList(entry.required_checkboxes, label + ".required_checkboxes"),
				provisioning: parseProvisioning(undefined, label + ".provisioning"),
			});
			continue;
		}
		if (entry.required_checkboxes !== undefined)
			throw new Error(label + ".required_checkboxes belongs to an up_to_date check");
		if (entry.command !== undefined && (typeof entry.command !== "string" || !entry.command.trim()))
			throw new Error(label + ".command must be a non-empty string");
		if (entry.command === undefined && qualityKinds.length === 0)
			throw new Error(label + " declares neither a command nor a claimed quality kind; the job would prove nothing");
		const provisioning = parseProvisioning(entry.provisioning, label + ".provisioning");
		if (
			provisioning.browsers.length > 0 &&
			qualityKinds.length === 0 &&
			!provisioning.tools.includes("bun") &&
			!provisioning.tools.includes("node")
		)
			throw new Error(label + ".provisioning.browsers needs a bun or node tool to install Playwright browsers");
		checks.push({
			name,
			id,
			type,
			command: entry.command,
			qualityKinds,
			events,
			permissions,
			requiredCheckboxes: [],
			provisioning,
		});
	}
	return checks;
}

/** Declared checks read from a parsed combined configuration document. */
export function declaredChecksFromConfig(document) {
	return parseDeclaredChecks(document?.repo?.environment?.checks);
}

const yamlScalar = (value) => JSON.stringify(String(value));

function installDfSteps(release, upstream) {
	return [
		"      - uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262 # v4.4.0",
		"      - name: Install SHA256-verified released df",
		"        env:",
		"          DF_TAG: " + yamlScalar(release.tag),
		"          DF_SHA256: " + yamlScalar(release.digest),
		"        run: |",
		"          set -euo pipefail",
		'          curl --fail --location --silent --show-error --retry 3 "https://github.com/' +
			upstream +
			'/releases/download/$DF_TAG/df-linux-x64.tar.gz" --output "$RUNNER_TEMP/df.tar.gz"',
		'          echo "$DF_SHA256  $RUNNER_TEMP/df.tar.gz" | sha256sum --check -',
		'          mkdir -p "$RUNNER_TEMP/darkfactory"',
		'          tar -xzf "$RUNNER_TEMP/df.tar.gz" -C "$RUNNER_TEMP/darkfactory"',
		// Fresh checkouts may have no package.json until the declared native files are
		// materialized, so materialization precedes detection and every declared command.
		"      - name: Materialize native config from repo.dfconfig",
		"        run: |",
		'          "$RUNNER_TEMP/darkfactory/df-linux-x64" ci native-config --write --repo "$GITHUB_WORKSPACE"',
	];
}

function detectSteps() {
	return [
		"      - name: Detect required quality actions",
		"        id: detect",
		"        run: |",
		"          set -euo pipefail",
		'          "$RUNNER_TEMP/darkfactory/df-linux-x64" ci matrix --repo "$GITHUB_WORKSPACE" > "$RUNNER_TEMP/df-quality.json"',
		'          echo "ecosystems=$(jq -c .ecosystems "$RUNNER_TEMP/df-quality.json")" >> "$GITHUB_OUTPUT"',
		'          echo "system-packages=$(jq -r .systemPackages "$RUNNER_TEMP/df-quality.json")" >> "$GITHUB_OUTPUT"',
	];
}

function ecosystemSteps() {
	const detected = (ecosystem) => "contains(fromJSON(steps.detect.outputs.ecosystems), '" + ecosystem + "')";
	return [
		"      - name: Set up Bun",
		"        uses: oven-sh/setup-bun@v2",
		"      - name: Set up Node.js",
		"        if: " + detected("node"),
		"        uses: actions/setup-node@v4",
		"        with:",
		'          node-version: "24"',
		"      - name: Enable Node package-manager shims",
		"        run: corepack enable",
		"      - name: Set up Python",
		"        if: " + detected("python"),
		"        uses: actions/setup-python@v5",
		"        with:",
		'          python-version: "3.13"',
		"      - name: Install Python package managers and quality tooling",
		"        if: " + detected("python"),
		"        run: python -m pip install pytest black ruff mypy flake8 isort uv poetry pipenv",
		"      - name: Set up Rust",
		"        if: " + detected("rust"),
		"        uses: dtolnay/rust-toolchain@stable",
		"        with:",
		"          components: rustfmt, clippy",
		"      - name: Set up Go",
		"        if: " + detected("go"),
		"        uses: actions/setup-go@v5",
		"        with:",
		"          go-version: stable",
		"      - name: Set up Deno",
		"        if: " + detected("deno"),
		"        uses: denoland/setup-deno@v2.0.5",
		"        with:",
		"          deno-version: v2.x",
		"      - name: Set up Typst",
		"        if: " + detected("typst"),
		"        uses: typst-community/setup-typst@v5",
		"      - name: Set up Lean",
		"        if: " + detected("lean"),
		"        uses: leanprover/lean-action@v1",
		"        with:",
		"          build: false",
		"          test: false",
		"      - name: Install TeX Live",
		"        if: " + detected("latex"),
		"        run: sudo apt-get update && sudo apt-get install -y --no-install-recommends texlive-latex-recommended texlive-latex-extra texlive-fonts-recommended latexmk",
		"      - name: Install declared system packages",
		"        if: steps.detect.outputs.system-packages != ''",
		"        env:",
		"          DF_SYSTEM_PACKAGES: ${{ steps.detect.outputs.system-packages }}",
		"        run: |",
		"          sudo apt-get update",
		"          sudo apt-get install -y --no-install-recommends $DF_SYSTEM_PACKAGES",
	];
}

function toolSteps(tools) {
	const steps = [];
	for (const tool of tools) {
		if (tool === "bun") steps.push("      - name: Set up Bun", "        uses: oven-sh/setup-bun@v2");
		else if (tool === "node")
			steps.push(
				"      - name: Set up Node.js",
				"        uses: actions/setup-node@v4",
				"        with:",
				'          node-version: "24"',
				"      - name: Enable Node package-manager shims",
				"        run: corepack enable",
			);
		else if (tool === "python")
			steps.push(
				"      - name: Set up Python",
				"        uses: actions/setup-python@v5",
				"        with:",
				'          python-version: "3.13"',
			);
		else if (tool === "rust")
			steps.push(
				"      - name: Set up Rust",
				"        uses: dtolnay/rust-toolchain@stable",
				"        with:",
				"          components: rustfmt, clippy",
			);
		else if (tool === "go")
			steps.push(
				"      - name: Set up Go",
				"        uses: actions/setup-go@v5",
				"        with:",
				"          go-version: stable",
			);
		else if (tool === "deno")
			steps.push(
				"      - name: Set up Deno",
				"        uses: denoland/setup-deno@v2.0.5",
				"        with:",
				"          deno-version: v2.x",
			);
		else if (tool === "typst") steps.push("      - name: Set up Typst", "        uses: typst-community/setup-typst@v5");
		else if (tool === "lean")
			steps.push(
				"      - name: Set up Lean",
				"        uses: leanprover/lean-action@v1",
				"        with:",
				"          build: false",
				"          test: false",
			);
		else if (tool === "latex")
			steps.push(
				"      - name: Install TeX Live",
				"        run: sudo apt-get update && sudo apt-get install -y --no-install-recommends texlive-latex-recommended texlive-latex-extra texlive-fonts-recommended latexmk",
			);
	}
	return steps;
}

function provisioningSteps(provisioning) {
	const steps = toolSteps(provisioning.tools);
	if (provisioning.systemPackages.length > 0) {
		steps.push(
			"      - name: Install declared check system packages",
			"        run: |",
			"          sudo apt-get update",
			"          sudo apt-get install -y --no-install-recommends " + provisioning.systemPackages.join(" "),
		);
	}
	// Dependency setup precedes browser installation: Playwright itself is a
	// repository dependency the setup command installs.
	if (provisioning.setupCommand) {
		steps.push("      - name: Declared check setup", "        run: " + yamlScalar(provisioning.setupCommand));
	}
	if (provisioning.browsers.length > 0) {
		const runner = provisioning.tools.includes("bun") ? "bunx" : "npx";
		steps.push(
			"      - name: Install declared Playwright browsers",
			"        run: " + runner + " playwright install --with-deps " + provisioning.browsers.join(" "),
		);
	}
	return steps;
}

function jobHeader(id, name, events, provisioning, permissions, extraEnv = {}) {
	const eventGate = events.map((event) => "github.event_name == '" + event + "'").join(" || ");
	const lines = [
		"  " + id + ":",
		"    name: " + yamlScalar(name),
		// A pull_request `edited` run exists so the up-to-date checkbox gate re-evaluates;
		// it must not rerun the heavy checks, and drafts report at ready_for_review instead.
		"    if: ${{ (" +
			eventGate +
			") && github.event.action != 'edited' && (github.event_name != 'pull_request' || !github.event.pull_request.draft) }}",
		"    runs-on: " +
			(Array.isArray(provisioning.runsOn) ? "[" + provisioning.runsOn.join(", ") + "]" : provisioning.runsOn),
	];
	if (provisioning.timeoutMinutes) lines.push("    timeout-minutes: " + provisioning.timeoutMinutes);
	const scopes = Object.keys(permissions).length > 0 ? permissions : { contents: "read" };
	lines.push("    permissions:");
	for (const [scope, level] of Object.entries(scopes)) lines.push("      " + scope + ": " + level);
	const services = Object.entries(provisioning.services);
	if (services.length > 0) {
		lines.push("    services:");
		for (const [serviceName, service] of services) {
			lines.push("      " + serviceName + ":", "        image: " + yamlScalar(service.image));
			if (Object.keys(service.env).length > 0) {
				lines.push("        env:");
				for (const [key, value] of Object.entries(service.env))
					lines.push("          " + key + ": " + yamlScalar(value));
			}
			if (service.ports.length > 0) {
				lines.push("        ports:");
				for (const port of service.ports) lines.push("          - " + yamlScalar(port));
			}
			if (service.options) lines.push("        options: " + yamlScalar(service.options));
		}
	}
	const env = { ...provisioning.env, ...extraEnv };
	if (Object.keys(env).length > 0) {
		lines.push("    env:");
		for (const [key, value] of Object.entries(env)) lines.push("      " + key + ": " + yamlScalar(value));
	}
	if (provisioning.workingDirectory) {
		lines.push(
			"    defaults:",
			"      run:",
			"        working-directory: " + yamlScalar(provisioning.workingDirectory),
		);
	}
	lines.push("    steps:");
	return lines;
}

function qualityJobLines(id, name, kind, release, upstream) {
	const provisioning = parseProvisioning(undefined, "named check provisioning");
	return [
		...jobHeader(id, name, ["push", "pull_request", "workflow_dispatch"], provisioning, {}),
		...installDfSteps(release, upstream),
		...detectSteps(),
		...ecosystemSteps(),
		"      - name: Execute " + kind + " quality actions",
		"        run: |",
		"          set -euo pipefail",
		'          "$RUNNER_TEMP/darkfactory/df-linux-x64" ci quality --repo "$GITHUB_WORKSPACE" --kind ' +
			kind +
			" --workers 4",
	];
}

function screenshotJobLines(check, release, upstream, sourceBranch) {
	const captureEnv = {
		DF_SCREENSHOTS_DIR: "df-screenshots",
		DF_SCREENSHOT_VIEWPORTS: JSON.stringify(check.viewports),
		DF_SCREENSHOT_HEAD_SHA: "${{ github.event.pull_request.head.sha || github.sha }}",
		DF_SCREENSHOT_BASE_SHA: "${{ github.event.pull_request.base.sha || github.event.before }}",
		DF_SCREENSHOT_PR_NUMBER: "${{ github.event.pull_request.number }}",
	};
	const captureSteps = [
		...installDfSteps(release, upstream),
		...provisioningSteps(check.provisioning),
		// Resolve this PR's label overrides (screenshots:mobile=430x932,
		// screenshots:shell@mobile=off) into $GITHUB_ENV before capture, so the
		// capture command and the publish/canonical validation that follow all
		// use the same effective dimensions. On landing/dispatch there is no PR
		// and the declared viewports stand. This writes no commit anywhere.
		"      - name: Resolve screenshot viewports",
		"        env:",
		"          GH_TOKEN: ${{ github.token }}",
		"        run: " +
			yamlScalar(
				'"$RUNNER_TEMP/darkfactory/df-linux-x64" ci screenshots viewports --repo "$GITHUB_WORKSPACE" --pr "${{ github.event.pull_request.number }}"',
			),
		"      - name: Capture UI screenshots",
		"        run: " + yamlScalar(check.command),
		"      - name: Upload screenshots artifact",
		"        id: screenshots-artifact",
		"        if: always() && hashFiles('df-screenshots/*.png') != ''",
		"        uses: actions/upload-artifact@v4",
		"        with:",
		"          name: ui-screenshots-${{ github.event.pull_request.number || github.sha }}",
		"          path: df-screenshots/",
		"          if-no-files-found: ignore",
	];
	// PR evidence only: artifact + one upserted comment, contents read, no commit to the
	// PR head, so exact-head checks keep the head they already proved.
	const lines = [
		...jobHeader(check.id, check.name, ["pull_request"], check.provisioning, check.permissions, captureEnv),
		...captureSteps,
		"      - name: Publish screenshots comment",
		"        if: always()",
		"        env:",
		"          GH_TOKEN: ${{ github.token }}",
		"        run: |",
		'          "$RUNNER_TEMP/darkfactory/df-linux-x64" ci screenshots publish --repo "$GITHUB_WORKSPACE" --dir df-screenshots' +
			" --canonical-dir " +
			yamlScalar(check.canonicalDir) +
			' --pr "${{ github.event.pull_request.number }}" --head "${{ github.event.pull_request.head.sha }}"' +
			' --artifact-url "${{ steps.screenshots-artifact.outputs.artifact-url }}"' +
			' --run-url "${{ github.server_url }}/${{ github.repository }}/actions/runs/${{ github.run_id }}"',
	];
	if (check.canonicalIssue !== undefined) {
		// Canonical replacement only on default-branch landing (push) or explicit dispatch,
		// through a dedicated branch and pull request the df command opens; the protected
		// default branch and every PR head stay untouched by screenshots.
		lines.push(
			...jobHeader(
				check.id + "-canonical",
				check.name + " canonical",
				["push", "workflow_dispatch"],
				check.provisioning,
				{ contents: "write", "pull-requests": "write" },
				captureEnv,
			),
			...captureSteps,
			"      - name: Replace canonical screenshots via pull request",
			"        env:",
			"          GH_TOKEN: ${{ github.token }}",
			"        run: |",
			'          "$RUNNER_TEMP/darkfactory/df-linux-x64" ci screenshots canonical --repo "$GITHUB_WORKSPACE" --dir df-screenshots' +
				" --canonical-dir " +
				yamlScalar(check.canonicalDir) +
				" --base " +
				yamlScalar(sourceBranch) +
				" --issue " +
				check.canonicalIssue +
				' --head "${{ github.sha }}"',
		);
	}
	return lines;
}

function declaredJobLines(check, release, upstream, sourceBranch = "main") {
	if (check.type === "screenshots") return screenshotJobLines(check, release, upstream, sourceBranch);
	if (check.type === "up_to_date") {
		const lines = [
			"  " + check.id + ":",
			"    name: " + yamlScalar(check.name),
			"    if: ${{ github.event_name == 'pull_request' && !github.event.pull_request.draft }}",
			"    runs-on: ubuntu-latest",
			"    timeout-minutes: 5",
			"    permissions:",
			...(Object.keys(check.permissions).length > 0
				? Object.entries(check.permissions).map(([scope, level]) => "      " + scope + ": " + level)
				: ["      contents: read"]),
			"    steps:",
		];
		if (check.requiredCheckboxes.length > 0) {
			lines.push(
				"      - name: Ready means the declared checkboxes are checked",
				"        env:",
				"          PR_BODY: ${{ github.event.pull_request.body }}",
				"        run: |",
				"          ok=1",
			);
			for (const label of check.requiredCheckboxes) {
				const pattern = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replaceAll("'", "'\\''");
				lines.push(
					"          grep -qiE '^- \\[x\\] " +
						pattern +
						'\' <<<"$PR_BODY" || { echo "::error::Ready PR without checked checkbox: ' +
						label.replaceAll('"', '\\"') +
						'"; ok=0; }',
				);
			}
			lines.push('          [ "$ok" = 1 ]');
		}
		lines.push(
			"      - name: Head contains base tip",
			"        env:",
			"          GH_TOKEN: ${{ github.token }}",
			"          BASE: ${{ github.event.pull_request.base.ref }}",
			"          HEAD_SHA: ${{ github.event.pull_request.head.sha }}",
			"        run: |",
			'          status=$(gh api "repos/${{ github.repository }}/compare/$BASE...$HEAD_SHA" --jq .status)',
			'          echo "compare $BASE...$HEAD_SHA: $status"',
			'          case "$status" in',
			'            ahead|identical) echo "Up to date with $BASE." ;;',
			'            *) echo "::error::Branch is behind $BASE ($status). Update the branch so its head contains the base tip."; exit 1 ;;',
			"          esac",
		);
		return lines;
	}
	const lines = [
		...jobHeader(check.id, check.name, check.events, check.provisioning, check.permissions),
		...installDfSteps(release, upstream),
	];
	if (check.qualityKinds.length > 0) lines.push(...detectSteps(), ...ecosystemSteps());
	lines.push(...provisioningSteps(check.provisioning));
	for (const kind of check.qualityKinds) {
		lines.push(
			"      - name: Execute " + kind + " quality actions",
			"        run: |",
			"          set -euo pipefail",
			'          "$RUNNER_TEMP/darkfactory/df-linux-x64" ci quality --repo "$GITHUB_WORKSPACE" --kind ' +
				kind +
				" --workers 4",
		);
	}
	if (check.command) lines.push("      - name: Declared check command", "        run: " + yamlScalar(check.command));
	return lines;
}

/**
 * The bridge workflow GitHub reads from the repository. With a pinned release it carries
 * the flattened named jobs branch protection can require (Typecheck, Lint, Format, Test
 * unless a declared check claims the test kind, and every `repo.environment.checks`
 * declaration under its exact name) beside the governed caller for agent, issue-binding
 * and approval automation. Without a release it renders the previous governed-only form,
 * which the installer still recognizes as its own when replacing it.
 */
export function renderDefaultBridge(slug, sourceBranch = "main", options = null) {
	if (!/^[A-Za-z0-9._/-]+$/.test(slug) || !/^[A-Za-z0-9._/-]+$/.test(sourceBranch))
		throw new Error("Invalid bridge target");
	if (!options?.release) return renderGovernedOnlyBridge(slug, sourceBranch);
	const release = options.release;
	verifyRelease(release);
	const upstream = options.upstream ?? "marius-patrik/DarkFactory";
	if (!/^[A-Za-z0-9._/-]+$/.test(upstream)) throw new Error("Invalid upstream slug");
	const checks = parseDeclaredChecks(options.checks);
	const lines = [
		BRIDGE_MARKER,
		"# GitHub requires issues, workflow_dispatch and schedules on the default branch.",
		"# Named check jobs are flattened here so branch protection can require their exact",
		"# names; configuration and the governed caller reside on the default branch.",
		"name: DarkFactory Runtime",
		"on:",
		"  push:",
		"    branches: [" + sourceBranch + "]",
		"  pull_request:",
		"    types: [opened, edited, synchronize, reopened, ready_for_review]",
		"  issues:",
		"    types: [opened, labeled, unlabeled, closed, reopened]",
		"  issue_comment:",
		"    types: [created]",
		"  pull_request_review_comment:",
		"    types: [created]",
		"  pull_request_review:",
		"    types: [submitted]",
		"  workflow_dispatch:",
		"  schedule:",
		'    - cron: "43 5 * * *"',
		"permissions:",
		"  contents: write",
		"  issues: write",
		"  pull-requests: write",
		"  actions: write",
		"  repository-projects: write",
		"jobs:",
	];
	for (const job of NAMED_KIND_JOBS) lines.push(...qualityJobLines(job.id, job.name, job.kind, release, upstream));
	if (!checks.some((check) => check.qualityKinds.includes("test")))
		lines.push(...qualityJobLines("test", "Test", "test", release, upstream));
	for (const check of checks) lines.push(...declaredJobLines(check, release, upstream, sourceBranch));
	lines.push("  governed:", "    uses: ./.github/workflows/darkfactory-control.yml", "    secrets: inherit");
	return lines.join("\n") + "\n";
}

function renderGovernedOnlyBridge(slug, sourceBranch = "main") {
	if (!/^[A-Za-z0-9._/-]+$/.test(slug) || !/^[A-Za-z0-9._/-]+$/.test(sourceBranch))
		throw new Error("Invalid bridge target");
	return (
		[
			BRIDGE_MARKER,
			"# GitHub requires issues, workflow_dispatch and schedules on the default branch.",
			"# Configuration and executable workflows reside on this repository's default branch.",
			"name: DarkFactory Runtime",
			"on:",
			"  push:",
			"    branches: [@@BRANCH@@]",
			"  pull_request:",
			"    types: [opened, edited, synchronize, reopened, ready_for_review]",
			"  issues:",
			"    types: [opened, labeled, unlabeled, closed, reopened]",
			"  issue_comment:",
			"    types: [created]",
			"  pull_request_review_comment:",
			"    types: [created]",
			"  pull_request_review:",
			"    types: [submitted]",
			"  workflow_dispatch:",
			"  schedule:",
			'    - cron: "43 5 * * *"',
			"permissions:",
			"  contents: write",
			"  issues: write",
			"  pull-requests: write",
			"  actions: write",
			"  repository-projects: write",
			"jobs:",
			"  governed:",
			"    uses: ./.github/workflows/darkfactory-control.yml",
			"    secrets: inherit",
		]
			.join("\n")
			.replaceAll("@@REPO@@", slug)
			.replaceAll("@@BRANCH@@", sourceBranch) + "\n"
	);
}

// Exact legacy bridge renderer for checking ownership during one-time migration.
export function renderLegacyDefaultBridge(slug, sourceBranch = "main") {
	return renderDefaultBridge(slug, sourceBranch)
		.replace(
			"# Configuration and executable workflows reside on this repository's default branch.",
			"# Every executable job and managed config lives on the darkfactory branch.",
		)
		.replace(
			"uses: ./.github/workflows/darkfactory-control.yml",
			"uses: " + slug + "/.github/workflows/darkfactory-control.yml@darkfactory",
		);
}

export function inspectManaged(source, next, marker) {
	if (source === null) return { kind: "create", content: next };
	if (source === next) return { kind: "current" };
	if (!source.startsWith(marker + "\n")) return { kind: "conflict", reason: "Unmanaged file; refusing overwrite" };
	return { kind: "review", reason: "Managed content differs; verify original canonical release first" };
}

export const CONTROL_RECEIPT = ".agents/installation.json";
export const LEGACY_CONTROL_RECEIPT = ".darkfactory/installation.json";
export const SUBMODULE_CONTROL_RECEIPT = ".github/darkfactory-installation.json";
export const CONTROL_FILES = [CONTROL_CONFIG, CONTROL_WORKFLOW, CONTROL_RECEIPT].sort();
const esc = (path) => path.split("/").map(encodeURIComponent).join("/");

export function digestOf(source) {
	return createHash("sha256").update(source).digest("hex");
}

export function renderControlReceipt(slug, sourceBranch, release, fileHashes) {
	return (
		JSON.stringify({ managedBy: "DarkFactory", schema: 2, slug, sourceBranch, release, fileHashes }, null, 2) + "\n"
	);
}

export function controlFiles(slug, sourceBranch, release, upstream, baseConfig = null, receiptPath = CONTROL_RECEIPT) {
	if (![CONTROL_RECEIPT, SUBMODULE_CONTROL_RECEIPT].includes(receiptPath))
		throw new Error("Unknown installation receipt location");
	const config = renderControlConfig(slug, sourceBranch, release, upstream, baseConfig);
	const workflow = renderControlWorkflow(slug, release, upstream);
	return {
		[CONTROL_CONFIG]: config,
		[CONTROL_WORKFLOW]: workflow,
		[receiptPath]: renderControlReceipt(slug, sourceBranch, release, {
			[CONTROL_CONFIG]: digestOf(config),
			[CONTROL_WORKFLOW]: digestOf(workflow),
		}),
	};
}

// A schema-2 receipt proves the owner and bytes; a marker alone never proves ownership.
export function verifyControlReceipt(receiptText, configText, workflowText, slug, sourceBranch) {
	let receipt;
	try {
		receipt = JSON.parse(receiptText);
	} catch {
		throw new Error("Invalid DarkFactory installation receipt");
	}
	if (
		receipt.managedBy !== "DarkFactory" ||
		receipt.schema !== 2 ||
		receipt.slug !== slug ||
		receipt.sourceBranch !== sourceBranch
	) {
		throw new Error("DarkFactory installation receipt ownership or source branch mismatch");
	}
	verifyRelease(receipt.release);
	for (const [path, content] of [
		[CONTROL_CONFIG, configText],
		[CONTROL_WORKFLOW, workflowText],
	]) {
		if (typeof content !== "string" || digestOf(content) !== receipt.fileHashes?.[path]) {
			throw new Error("DarkFactory installation contains modified or missing " + path);
		}
	}
	return receipt;
}

/**
 * Read an optional previous isolated installation without modifying its branch.
 * It is eligible for retirement only if every byte belongs to the sealed
 * three-file control tree. Any unexpected file or modified receipt fails closed.
 */
export async function readLegacyControl({ slug, sourceBranch, token, api }) {
	const endpoint = "/repos/" + slug;
	const ref = await api("GET", endpoint + "/git/ref/heads/" + LEGACY_CONTROL_BRANCH, token, undefined, true);
	if (!ref) return null;
	const head = await api("GET", endpoint + "/git/commits/" + ref.object.sha, token);
	const snapshot = await api("GET", endpoint + "/git/trees/" + head.tree.sha + "?recursive=1", token);
	if (snapshot.truncated || !Array.isArray(snapshot.tree)) throw new Error("Cannot inspect legacy branch: " + slug);
	const paths = snapshot.tree
		.filter((entry) => entry.type === "blob")
		.map((entry) => entry.path)
		.sort();
	if (
		JSON.stringify(paths) !== JSON.stringify(CONTROL_FILES) ||
		snapshot.tree.some((entry) => entry.type !== "tree" && entry.type !== "blob")
	) {
		throw new Error("Legacy control branch contains unowned paths: " + slug);
	}
	const files = {};
	for (const path of CONTROL_FILES) {
		const response = await api("GET", endpoint + "/contents/" + esc(path) + "?ref=" + LEGACY_CONTROL_BRANCH, token);
		if (response?.type !== "file" || response.encoding !== "base64") {
			throw new Error("Legacy control file is not regular: " + path);
		}
		files[path] = Buffer.from(response.content, "base64").toString("utf8");
	}
	verifyControlReceipt(files[CONTROL_RECEIPT], files[CONTROL_CONFIG], files[CONTROL_WORKFLOW], slug, sourceBranch);
	return { sha: ref.object.sha, files };
}

/** Never delete before a validated, lossless default-branch installation is visible. */
export async function retireLegacyControl({
	slug,
	sourceBranch,
	upstream,
	token,
	api,
	mainFiles,
	legacy,
	receiptPath = CONTROL_RECEIPT,
}) {
	if (!legacy) return "absent";
	const receipt = verifyControlReceipt(
		mainFiles[receiptPath],
		mainFiles[CONTROL_CONFIG],
		mainFiles[CONTROL_WORKFLOW],
		slug,
		sourceBranch,
	);
	const expected = controlFiles(
		slug,
		sourceBranch,
		receipt.release,
		upstream,
		legacy.files[CONTROL_CONFIG],
		receiptPath,
	);
	// The bridge is installer-owned in either its flattened named-check form (derived
	// from the receipt release and the declared checks in the installed config) or the
	// previous governed-only form; anything else is not proven ours.
	let bridgeOwned = renderDefaultBridge(slug, sourceBranch) === mainFiles[DEFAULT_BRIDGE];
	if (!bridgeOwned) {
		try {
			const installed = JSON.parse(mainFiles[CONTROL_CONFIG]);
			bridgeOwned =
				renderDefaultBridge(slug, sourceBranch, {
					release: receipt.release,
					upstream,
					checks: installed?.repo?.environment?.checks,
				}) === mainFiles[DEFAULT_BRIDGE];
		} catch {
			bridgeOwned = false;
		}
	}
	if (
		expected[CONTROL_CONFIG] !== mainFiles[CONTROL_CONFIG] ||
		expected[CONTROL_WORKFLOW] !== mainFiles[CONTROL_WORKFLOW] ||
		!bridgeOwned
	)
		return "retained: configuration differs";
	const endpoint = "/repos/" + slug;
	const owner = slug.split("/")[0];
	const prs = await api(
		"GET",
		endpoint + "/pulls?state=open&head=" + encodeURIComponent(owner + ":" + LEGACY_CONTROL_BRANCH) + "&per_page=100",
		token,
	);
	if (!Array.isArray(prs) || prs.length > 0) return "retained: open review";
	const latest = await api("GET", endpoint + "/git/ref/heads/" + LEGACY_CONTROL_BRANCH, token, undefined, true);
	if (latest?.object?.sha !== legacy.sha) return "retained: branch changed";
	await api("DELETE", endpoint + "/git/refs/heads/" + LEGACY_CONTROL_BRANCH, token);
	return "retired";
}

/**
 * Retire only historical DarkFactory release branches whose exact head belongs
 * to a closed/merged, narrowly scoped install PR. Never touch user work,
 * arbitrary darkfactory/* refs or branches with unreviewed changes.
 */
export async function retireLegacyReleaseBranches({ slug, token, api }) {
	const endpoint = "/repos/" + slug;
	const refs = await api("GET", endpoint + "/git/matching-refs/heads/darkfactory/", token);
	if (!Array.isArray(refs)) throw new Error("Cannot enumerate legacy release branches for " + slug);
	const results = [];
	for (const ref of refs) {
		const name = String(ref.ref || "").replace(/^refs\/heads\//, "");
		if (!/^darkfactory\/release-v[0-9][A-Za-z0-9.+-]*$/.test(name)) continue;
		const owner = slug.split("/")[0];
		const prs = await api(
			"GET",
			endpoint + "/pulls?state=all&head=" + encodeURIComponent(owner + ":" + name) + "&per_page=100",
			token,
		);
		if (!Array.isArray(prs) || prs.length === 0) {
			results.push({ branch: name, disposition: "retained: no verified pull request" });
			continue;
		}
		const pr = prs.find((value) => value.head?.sha === ref.object?.sha);
		if (!pr || pr.state !== "closed") {
			results.push({ branch: name, disposition: "retained: unreviewed or still open" });
			continue;
		}
		const files = await api("GET", endpoint + "/pulls/" + pr.number + "/files?per_page=100", token);
		const owned = new Set([DEFAULT_BRIDGE, CONTROL_CONFIG]);
		// Early installers also edited existing consumer CI. Those changes belong
		// to the repository, but a fully merged installation PR proves its exact
		// head was reviewed and integrated (including squash/merge workflows).
		// Closed-but-unmerged reviews receive no such exception.
		const mergedReleaseInstall =
			Boolean(pr.merged_at) &&
			pr.head?.ref === name &&
			pr.base?.repo?.full_name?.toLowerCase() === slug.toLowerCase() &&
			/^chore\(df\): install released DarkFactory v[0-9]/.test(pr.title ?? "");
		if (
			!Array.isArray(files) ||
			files.length === 0 ||
			(!mergedReleaseInstall && (files.length > owned.size || files.some((entry) => !owned.has(entry.filename))))
		) {
			results.push({ branch: name, disposition: "retained: unowned changes" });
			continue;
		}
		const check = await api("GET", endpoint + "/git/ref/heads/" + name, token, undefined, true);
		if (check?.object?.sha !== ref.object.sha) {
			results.push({ branch: name, disposition: "retained: branch moved" });
			continue;
		}
		await api("DELETE", endpoint + "/git/refs/heads/" + name, token);
		results.push({ branch: name, disposition: "retired" });
	}
	return results;
}

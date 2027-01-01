import assert from "node:assert/strict";
import { test } from "node:test";
import {
	BRIDGE_MARKER,
	CONTROL_CONFIG,
	CONTROL_RECEIPT,
	CONTROL_WORKFLOW,
	controlFiles,
	DEFAULT_BRIDGE,
	digestOf,
	inspectManaged,
	parseDeclaredChecks,
	readLegacyControl,
	renderControlConfig,
	renderControlWorkflow,
	renderDefaultBridge,
	renderLegacyDefaultBridge,
	retireLegacyControl,
	retireLegacyReleaseBranches,
	verifyControlReceipt,
	verifyRelease,
} from "../../scripts/fleet-control.mjs";

const release = { tag: "v0.290.0", sha: "a".repeat(40), digest: "b".repeat(64) };
const slug = "marius-patrik/OASIS";

test("the event bridge only calls the same-commit local workflow on main", () => {
	const bridge = renderDefaultBridge(slug);
	assert.ok(bridge.startsWith(BRIDGE_MARKER));
	assert.match(bridge, /uses: \.\/\.github\/workflows\/darkfactory-control\.yml/);
	assert.doesNotMatch(bridge, /@darkfactory|ref: darkfactory|\.darkfactory-managed/);
	assert.match(bridge, / {2}issues:/);
	assert.match(bridge, / {2}pull_request:/);
	assert.match(bridge, / {2}schedule:/);
	assert.match(bridge, / {2}workflow_dispatch:/);
	assert.doesNotMatch(bridge, /curl |ci matrix|ci quality/);
	const legacy = renderLegacyDefaultBridge(slug);
	assert.match(legacy, /@darkfactory/);
	assert.notEqual(legacy, bridge);
});

test("control workflow carries only governed automation; quality jobs are flattened into the bridge", () => {
	const rendered = renderControlWorkflow(slug, release);
	// A reusable workflow reports "<caller> / <called>", which branch protection cannot
	// name exactly, so no quality job lives behind the governed caller any more.
	assert.doesNotMatch(rendered, /released-df-quality|ci quality|ci matrix/);
	assert.match(rendered, /agent\.yml@a{40}/);
	assert.match(rendered, /verify-pr-issue\.yml@a{40}/);
	assert.match(rendered, /pr-approval-automerge\.yml@a{40}/);
	assert.doesNotMatch(rendered, /ref: darkfactory|\.darkfactory-managed/);

	const workflow = Bun.YAML.parse(rendered);
	const bridge = Bun.YAML.parse(renderDefaultBridge(slug));
	assert.ok(Object.hasOwn(workflow.on, "workflow_call"));
	assert.deepEqual(Object.keys(workflow.jobs).sort(), ["agent", "approvals", "issue-binding"]);
	assert.equal(bridge.jobs.governed.uses, "./.github/workflows/darkfactory-control.yml");
	// Disabled automation gates the control jobs themselves, so no reusable workflow is called
	// and no runner is queued while the switch is off.
	assert.match(workflow.jobs.agent.if, /vars\.AGENT_ENABLED == 'true'/);
	assert.match(workflow.jobs.approvals.if, /vars\.DF_APPROVAL_AUTOMATION_ENABLED != 'false'/);
	assert.match(workflow.jobs.approvals.if, /github\.event\.issue\.pull_request != null/);
});

test("generated manifest keeps caller's other domains and scopes the boards", () => {
	const full = {
		repo: {
			identity: { owner: "marius-patrik", repo: "OASIS", agent_slug: "agent-1" },
			protection: { lanes: [{ branch: "main" }] },
			app: { app_id: 1234 },
		},
		docs: { home: ".agents/PRD.md" },
		providers: { default: "example" },
	};
	const config = JSON.parse(
		renderControlConfig(slug, "main", release, "marius-patrik/DarkFactory", JSON.stringify(full)),
	);
	assert.equal(config.repo.identity.agent_slug, "agent-1");
	assert.deepEqual(config.repo.board, { global: "Global", boards: ["Global", "OASIS"] });
	assert.equal(config.repo.upstream.ref, release.sha);
	assert.deepEqual(config.repo.protection, full.repo.protection);
	assert.deepEqual(config.docs, full.docs);
	assert.deepEqual(config.providers, full.providers);
});

test("receipt validates owner, SHA-256 bytes and canonical source branch", () => {
	const files = controlFiles(slug, "main", release, "marius-patrik/DarkFactory");
	const receipt = JSON.parse(files[CONTROL_RECEIPT]);
	assert.equal(receipt.schema, 2);
	assert.equal(receipt.fileHashes[CONTROL_CONFIG], digestOf(files[CONTROL_CONFIG]));
	assert.equal(receipt.fileHashes[CONTROL_WORKFLOW], digestOf(files[CONTROL_WORKFLOW]));
	assert.equal(
		verifyControlReceipt(files[CONTROL_RECEIPT], files[CONTROL_CONFIG], files[CONTROL_WORKFLOW], slug, "main").slug,
		slug,
	);
	assert.throws(
		() =>
			verifyControlReceipt(files[CONTROL_RECEIPT], files[CONTROL_CONFIG] + "\n", files[CONTROL_WORKFLOW], slug, "main"),
		/modified or missing/,
	);
	assert.throws(
		() =>
			verifyControlReceipt(
				files[CONTROL_RECEIPT],
				files[CONTROL_CONFIG],
				files[CONTROL_WORKFLOW],
				"other/name",
				"main",
			),
		/mismatch/,
	);
});

function legacyFixture(extraPath = null, changedReceipt = false) {
	const files = controlFiles(slug, "main", release, "marius-patrik/DarkFactory");
	if (changedReceipt) files[CONTROL_CONFIG] += "# tampered\n";
	const requests = [];
	async function api(method, path, _token, body, optional) {
		requests.push({ method, path, body, optional });
		if (method === "GET" && path.endsWith("/git/ref/heads/darkfactory")) return { object: { sha: "c".repeat(40) } };
		if (method === "GET" && path.includes("/git/commits/")) return { tree: { sha: "d".repeat(40) } };
		if (method === "GET" && path.includes("/git/trees/"))
			return {
				truncated: false,
				tree: Object.keys(files)
					.concat(extraPath ? [extraPath] : [])
					.map((key) => ({ path: key, type: "blob" })),
			};
		if (method === "GET" && path.includes("/contents/")) {
			const filename = path.split("/contents/")[1].split("?")[0];
			return { type: "file", encoding: "base64", content: Buffer.from(files[filename]).toString("base64") };
		}
		if (method === "GET" && path.includes("/pulls?state=open")) return [];
		if (method === "DELETE" && path.endsWith("/git/refs/heads/darkfactory")) return null;
		throw new Error("Unexpected request: " + method + " " + path);
	}
	return { files, api, requests };
}

test("old control branch is read without modifying refs, and extra files refuse migration", async () => {
	const fixture = legacyFixture();
	const state = await readLegacyControl({ slug, sourceBranch: "main", token: "test", api: fixture.api });
	assert.equal(state.files[CONTROL_CONFIG], fixture.files[CONTROL_CONFIG]);
	assert.equal(fixture.requests.filter((call) => call.method !== "GET").length, 0);
	const extra = legacyFixture(".agents/PRD.md");
	await assert.rejects(
		readLegacyControl({ slug, sourceBranch: "main", token: "test", api: extra.api }),
		/unowned paths/,
	);
	const tampered = legacyFixture(null, true);
	await assert.rejects(
		readLegacyControl({ slug, sourceBranch: "main", token: "test", api: tampered.api }),
		/modified or missing/,
	);
});

test("delete old control only after matching sealed main, with no reviews and unchanged ref", async () => {
	const fixture = legacyFixture();
	const legacy = await readLegacyControl({ slug, sourceBranch: "main", token: "test", api: fixture.api });
	const same = {
		...controlFiles(slug, "main", release, "marius-patrik/DarkFactory", fixture.files[CONTROL_CONFIG]),
		[DEFAULT_BRIDGE]: renderDefaultBridge(slug),
	};
	const result = await retireLegacyControl({
		slug,
		sourceBranch: "main",
		upstream: "marius-patrik/DarkFactory",
		token: "test",
		api: fixture.api,
		mainFiles: same,
		legacy,
	});
	assert.equal(result, "retired");
	assert.equal(fixture.requests.filter((call) => call.method === "DELETE").length, 1);
	const other = legacyFixture();
	const old = await readLegacyControl({ slug, sourceBranch: "main", token: "test", api: other.api });
	const retained = await retireLegacyControl({
		slug,
		sourceBranch: "main",
		upstream: "marius-patrik/DarkFactory",
		token: "test",
		api: other.api,
		mainFiles: { ...same, [DEFAULT_BRIDGE]: "edited" },
		legacy: old,
	});
	assert.match(retained, /retained/);
	assert.equal(other.requests.filter((call) => call.method === "DELETE").length, 0);
});

test("user customization, alternate upstream or invalid release is never silently overwritten", () => {
	const old = renderDefaultBridge(slug);
	assert.equal(inspectManaged(null, old, BRIDGE_MARKER).kind, "create");
	assert.equal(inspectManaged(old + "# custom\n", old, BRIDGE_MARKER).kind, "review");
	assert.equal(inspectManaged("name: User custom\n", old, BRIDGE_MARKER).kind, "conflict");
	assert.throws(() => verifyRelease({ ...release, sha: "main" }), /Invalid pinned release/);
	assert.throws(() => renderControlConfig("bad", "main", release), /Invalid repository slug/);
});

test("legacy release cleanup refuses unowned and open refs and deletes only verified closed machine changes", async () => {
	const calls = [];
	const good = { ref: "refs/heads/darkfactory/release-v0.288.1", object: { sha: "1".repeat(40) } };
	const open = { ref: "refs/heads/darkfactory/release-v0.288.0", object: { sha: "2".repeat(40) } };
	const unknown = { ref: "refs/heads/darkfactory/experiment", object: { sha: "3".repeat(40) } };
	async function api(method, path) {
		calls.push([method, path]);
		if (path.endsWith("/matching-refs/heads/darkfactory/")) return [good, open, unknown];
		if (path.includes("/pulls?state=all&head=") && path.includes("v0.288.1")) {
			return [{ number: 21, state: "closed", head: { sha: good.object.sha } }];
		}
		if (path.includes("/pulls?state=all&head=") && path.includes("v0.288.0")) {
			return [{ number: 18, state: "open", head: { sha: open.object.sha } }];
		}
		if (path.endsWith("/pulls/21/files?per_page=100")) return [{ filename: "repo.dfconfig" }];
		if (path.endsWith("/git/ref/heads/darkfactory/release-v0.288.1")) return { object: { sha: good.object.sha } };
		if (method === "DELETE" && path.endsWith("darkfactory/release-v0.288.1")) return null;
		throw Error("unexpected " + method + " " + path);
	}
	const result = await retireLegacyReleaseBranches({ slug, token: "token", api });
	assert.deepEqual(
		result.map((x) => x.disposition),
		["retired", "retained: unreviewed or still open"],
	);
	assert.equal(calls.filter(([method]) => method === "DELETE").length, 1);
	assert.ok(!calls.some(([, path]) => path.endsWith("/experiment")));
});

test("a fully merged historical install branch is removable even when its merged PR changed old CI", async () => {
	const branch = "darkfactory/release-v0.3.3";
	const sha = "c".repeat(40);
	const calls = [];
	async function api(method, path) {
		calls.push({ method, path });
		if (path.endsWith("/matching-refs/heads/darkfactory/")) return [{ ref: "refs/heads/" + branch, object: { sha } }];
		if (path.includes("/pulls?state=all&head="))
			return [
				{
					number: 2,
					state: "closed",
					merged_at: "2026-10-11T12:00:00Z",
					head: { sha, ref: branch },
					base: { repo: { full_name: slug } },
					title: "chore(df): install released DarkFactory v0.3.3",
				},
			];
		if (path.endsWith("/pulls/2/files?per_page=100"))
			return [
				{ filename: ".github/workflows/ci.yml" },
				{ filename: ".github/workflows/darkfactory.yml" },
				{ filename: "repo.dfconfig" },
			];
		if (method === "GET" && path.endsWith("/git/ref/heads/" + branch)) return { object: { sha } };
		if (method === "DELETE" && path.endsWith("/git/refs/heads/" + branch)) return null;
		throw Error("Unexpected API " + method + " " + path);
	}
	const result = await retireLegacyReleaseBranches({ slug, token: "test", api });
	assert.deepEqual(
		result.map((x) => x.disposition),
		["retired"],
	);
	assert.equal(calls.filter((x) => x.method === "DELETE").length, 1);
});

test("legacy installer ref with extra CI changes must remain if its PR did not merge", async () => {
	const branch = "darkfactory/release-v0.3.3";
	const sha = "d".repeat(40);
	const calls = [];
	async function api(method, path) {
		calls.push({ method, path });
		if (path.endsWith("/matching-refs/heads/darkfactory/")) return [{ ref: "refs/heads/" + branch, object: { sha } }];
		if (path.includes("/pulls?state=all&head="))
			return [
				{
					number: 2,
					state: "closed",
					merged_at: null,
					head: { sha, ref: branch },
					base: { repo: { full_name: slug } },
					title: "chore(df): install released DarkFactory v0.3.3",
				},
			];
		if (path.endsWith("/pulls/2/files?per_page=100"))
			return [{ filename: ".github/workflows/ci.yml" }, { filename: "repo.dfconfig" }];
		throw Error("Unexpected mutation " + method + " " + path);
	}
	const result = await retireLegacyReleaseBranches({ slug, token: "test", api });
	assert.deepEqual(
		result.map((x) => x.disposition),
		["retained: unowned changes"],
	);
	assert.equal(calls.filter((x) => x.method === "DELETE").length, 0);
});

const declaredChecks = {
	Verify: {
		command: "bun .dev/scripts/verify.ts --shard=tests",
		quality_kinds: ["test"],
		provisioning: {
			tools: ["bun"],
			system_packages: ["ffmpeg"],
			browsers: ["chromium"],
			services: {
				postgres: {
					image: "postgres:16",
					env: { POSTGRES_PASSWORD: "ci" },
					ports: ["5432:5432"],
					options: "--health-cmd pg_isready",
				},
			},
			setup_command: "bun install --frozen-lockfile",
			env: { CI: "true" },
			timeout_minutes: 60,
			runs_on: "ubuntu-24.04",
		},
	},
	"Dead code": {
		command: "bun run dead-code",
		provisioning: { tools: ["bun"], setup_command: "bun install --frozen-lockfile" },
	},
	"Up to date with base": {
		type: "up_to_date",
		required_checkboxes: ["Contract complete", "Code review complete"],
	},
};

test("bridge flattens named kind jobs and declared checks under their exact names", () => {
	const bridge = renderDefaultBridge("marius-patrik/DockFlow", "dev", { release, checks: declaredChecks });
	const parsed = Bun.YAML.parse(bridge);
	assert.deepEqual(
		Object.values(parsed.jobs)
			.map((job) => job.name)
			.filter(Boolean)
			.sort(),
		["Dead code", "Format", "Lint", "Typecheck", "Up to date with base", "Verify"],
	);
	assert.equal(parsed.jobs.governed.uses, "./.github/workflows/darkfactory-control.yml");
	assert.ok(parsed.on.pull_request.types.includes("edited"));
	// Each kind job materializes native config before detection and runs only its kind.
	for (const [id, kind] of [
		["typecheck", "typecheck"],
		["lint", "lint"],
		["format", "format_check"],
		["verify", "test"],
	]) {
		const steps = parsed.jobs[id].steps.map((step) => step.run ?? "").join("\n");
		assert.ok(steps.indexOf("ci native-config --write") < steps.indexOf("ci matrix --repo"), id);
		assert.ok(steps.indexOf("ci matrix --repo") < steps.indexOf("ci quality --repo"), id);
		assert.match(steps, new RegExp("ci quality .* --kind " + kind + " "));
		assert.match(parsed.jobs[id].if, /github\.event\.action != 'edited'/);
	}
	// Verify claims the test kind, so no separate Test job is reported.
	assert.equal(parsed.jobs.test, undefined);
	// Declared provisioning derives services, packages, browsers, setup and env.
	assert.equal(parsed.jobs.verify.services.postgres.image, "postgres:16");
	assert.deepEqual(parsed.jobs.verify.services.postgres.ports, ["5432:5432"]);
	assert.equal(parsed.jobs.verify.env.CI, "true");
	assert.equal(parsed.jobs.verify["timeout-minutes"], 60);
	assert.equal(parsed.jobs.verify["runs-on"], "ubuntu-24.04");
	const verifySteps = parsed.jobs.verify.steps.map((step) => step.run ?? "").join("\n");
	assert.match(verifySteps, /apt-get install -y --no-install-recommends ffmpeg/);
	assert.match(verifySteps, /playwright install --with-deps chromium/);
	assert.match(verifySteps, /bun install --frozen-lockfile/);
	assert.match(verifySteps, /verify\.ts --shard=tests/);
	// Dead code materializes before its command (no package.json in a fresh checkout).
	const deadSteps = parsed.jobs["dead-code"].steps.map((step) => step.run ?? "").join("\n");
	assert.ok(deadSteps.indexOf("ci native-config --write") < deadSteps.indexOf("bun run dead-code"));
	// Up to date is the compare-API ancestor gate plus the declared checkbox gate, and
	// it alone re-evaluates on a pull_request body edit.
	const upToDate = parsed.jobs["up-to-date-with-base"];
	assert.match(upToDate.if, /github\.event_name == 'pull_request'/);
	assert.doesNotMatch(upToDate.if, /edited/);
	const upSteps = upToDate.steps.map((step) => step.run ?? "").join("\n");
	assert.match(upSteps, /Contract complete/);
	assert.match(upSteps, /Code review complete/);
	assert.match(upSteps, /compare\/\$BASE\.\.\.\$HEAD_SHA/);
	assert.match(upSteps, /ahead\|identical/);
});

test("bridge reports Test when no declared check claims the test kind", () => {
	const parsed = Bun.YAML.parse(renderDefaultBridge(slug, "main", { release }));
	assert.deepEqual(
		Object.values(parsed.jobs)
			.map((job) => job.name)
			.filter(Boolean)
			.sort(),
		["Format", "Lint", "Test", "Typecheck"],
	);
});

test("declared checks fail closed on anything the template cannot derive exactly", () => {
	assert.throws(() => parseDeclaredChecks({ Typecheck: { command: "x" } }), /redeclares/);
	assert.throws(() => parseDeclaredChecks({ Verify: { quality_kinds: ["lint"] } }), /may only claim "test"/);
	assert.throws(
		() => parseDeclaredChecks({ Verify: { quality_kinds: ["test"] }, Smoke: { quality_kinds: ["test"] } }),
		/both claim/,
	);
	assert.throws(() => parseDeclaredChecks({ Verify: {} }), /neither a command nor/);
	assert.throws(() => parseDeclaredChecks({ Verify: { command: "x", bogus: true } }), /unknown field/);
	assert.throws(
		() => parseDeclaredChecks({ Verify: { command: "x", provisioning: { system_packages: ["ffmpeg; rm"] } } }),
		/invalid apt package/,
	);
	assert.throws(
		() => parseDeclaredChecks({ "Up to date with base": { type: "up_to_date", command: "x" } }),
		/takes no command/,
	);
	assert.throws(
		() => parseDeclaredChecks({ Verify: { command: "x", provisioning: { browsers: ["safari"] } } }),
		/unsupported value/,
	);
});

test("screenshots check derives artifact/comment PR evidence and landing-only canonical replacement", () => {
	const bridge = renderDefaultBridge("marius-patrik/DockFlow", "dev", {
		release,
		checks: {
			"UI screenshots": {
				type: "screenshots",
				command: "bun .dev/scripts/pr-screenshots.ts --out df-screenshots",
				canonical_issue: 1012,
				provisioning: { tools: ["bun"], browsers: ["chromium"], timeout_minutes: 25 },
			},
		},
	});
	const parsed = Bun.YAML.parse(bridge);
	const pr = parsed.jobs["ui-screenshots"];
	assert.equal(pr.name, "UI screenshots");
	assert.match(pr.if, /github\.event_name == 'pull_request'/);
	assert.deepEqual(pr.permissions, { contents: "read", "pull-requests": "write" });
	assert.equal(pr.env.DF_SCREENSHOTS_DIR, "df-screenshots");
	// Mobile dimensions are a DarkFactory default alongside desktop.
	assert.deepEqual(JSON.parse(pr.env.DF_SCREENSHOT_VIEWPORTS), {
		default: { width: 1600, height: 1000 },
		mobile: { width: 390, height: 844 },
	});
	const prSteps = pr.steps.map((step) => step.run ?? step.uses ?? "").join("\n");
	assert.match(prSteps, /actions\/upload-artifact@v4/);
	assert.match(prSteps, /ci screenshots viewports/);
	assert.match(prSteps, /ci screenshots publish/);
	assert.doesNotMatch(prSteps, /git (commit|push)|screenshots canonical/);
	const canonical = parsed.jobs["ui-screenshots-canonical"];
	assert.equal(canonical.name, "UI screenshots canonical");
	assert.match(canonical.if, /github\.event_name == 'push'/);
	assert.match(canonical.if, /github\.event_name == 'workflow_dispatch'/);
	assert.doesNotMatch(canonical.if, /github\.event_name == 'pull_request'/);
	assert.deepEqual(canonical.permissions, { contents: "write", "pull-requests": "write" });
	const canonicalSteps = canonical.steps.map((step) => step.run ?? "").join("\n");
	assert.match(
		canonicalSteps,
		/ci screenshots canonical .*--canonical-dir "\.dev\/screenshots" --base "dev" --issue 1012/,
	);
	// Without a bound canonical issue there is no canonical job, only PR evidence.
	const publishOnly = Bun.YAML.parse(
		renderDefaultBridge(slug, "main", {
			release,
			checks: { Shots: { type: "screenshots", command: "capture" } },
		}),
	);
	assert.ok(publishOnly.jobs.shots);
	assert.equal(publishOnly.jobs["shots-canonical"], undefined);
	assert.throws(
		() =>
			parseDeclaredChecks({
				Shots: { type: "screenshots", command: "capture", permissions: { contents: "write" } },
			}),
		/derived, not declared/,
	);
	assert.throws(() => parseDeclaredChecks({ Shots: { type: "screenshots" } }), /capture command/);
	assert.throws(
		() => parseDeclaredChecks({ Shots: { type: "screenshots", command: "x", canonical_dir: "../x" } }),
		/relative repository path/,
	);
});

test("screenshots viewports: declared override, per-surface override, mobile off, invalid rejected", () => {
	const bridge = renderDefaultBridge(slug, "dev", {
		release,
		checks: {
			"UI screenshots": {
				type: "screenshots",
				command: "capture",
				viewports: {
					default: { width: 1440, height: 900 },
					mobile: { width: 430, height: 932 },
					surfaces: { shell: { mobile: { width: 360, height: 800 } }, settings: { mobile: false } },
				},
			},
		},
	});
	const pr = Bun.YAML.parse(bridge).jobs["ui-screenshots"];
	assert.deepEqual(JSON.parse(pr.env.DF_SCREENSHOT_VIEWPORTS), {
		default: { width: 1440, height: 900 },
		mobile: { width: 430, height: 932 },
		surfaces: { shell: { mobile: { width: 360, height: 800 } }, settings: { mobile: false } },
	});
	const off = parseDeclaredChecks({ Shots: { type: "screenshots", command: "x", viewports: { mobile: false } } });
	assert.equal(off[0].viewports.mobile, false);
	assert.throws(
		() => parseDeclaredChecks({ Shots: { type: "screenshots", command: "x", viewports: { default: false } } }),
		/cannot be disabled/,
	);
	assert.throws(
		() =>
			parseDeclaredChecks({
				Shots: { type: "screenshots", command: "x", viewports: { mobile: { width: 390.5, height: 844 } } },
			}),
		/between 1 and 10000/,
	);
	assert.throws(
		() => parseDeclaredChecks({ Verify: { command: "x", viewports: { mobile: false } } }),
		/belong to a screenshots check/,
	);
});

import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
	parseManagedHeader,
	renderWorkflowTemplate,
	verifyWorkflowHash,
} from "../../../../../../packages/github/src/ci/templates.ts";

describe("Workflow templates & managed headers", () => {
	it("renders detector-driven CI with pinned runtime and stable aggregate quality", () => {
		const rendered = renderWorkflowTemplate("ci.yml", {
			pipeline_repo: "marius-patrik/DarkFactory",
			pipeline_ref: "abc1234def5678",
			default_branch: "trunk",
		});

		expect(rendered).toContain("# managed-by: darkfactory ci.yml@");
		expect(rendered).toContain('repository: "marius-patrik/DarkFactory"');
		expect(rendered).toContain('ref: "abc1234def5678"');
		expect(rendered).toContain('branches: ["trunk"]');
		expect(rendered).toContain("Resolve complete detected quality plan");
		expect(rendered).toContain("Execute quality actions in one runner");
		expect(rendered).toContain("needs: [docs-check, nix-agent]");
		expect(rendered).not.toContain("fromJSON(needs.detect.outputs.matrix)");
		expect(rendered).toContain("Build native documentation");
		expect(rendered).toContain("name: quality");
		expect(rendered).not.toContain("uses: marius-patrik/DarkFactory/.github/workflows/ci.yml");

		const parsed = parseManagedHeader(rendered);
		expect(parsed?.template).toBe("ci.yml");
		expect(parsed?.hash.length).toBe(64);
		expect(verifyWorkflowHash(rendered)).toMatchObject({ status: "valid", hashMatches: true });
	});

	it("generated bound-issue workflow reaches the check rather than restating it", () => {
		// This used to assert the rendered file carried the regular expression itself, which is what
		// let the Python heredoc in the shipped template drift from `bound-issue.ts` unnoticed: two
		// copies of one rule, and a test pinning that there were two. The template now runs the
		// runtime's check, so the claim that a nonterminal binding is accepted belongs there.
		const rendered = renderWorkflowTemplate("verify-bound-issue.yml");
		expect(rendered).toContain("bound-issue.ts");
		expect(rendered).not.toContain("python3");
		expect(rendered).not.toContain("advance|advances");
	});

	it("detects user-edited file with hash mismatch", () => {
		const rendered = renderWorkflowTemplate("verify-bound-issue.yml", {
			pipeline_repo: "marius-patrik/DarkFactory",
			pipeline_ref: "darkfactory",
		});
		const verification = verifyWorkflowHash(`${rendered}\n# user added comment\n`);
		expect(verification.status).toBe("modified");
		expect(verification.hashMatches).toBe(false);
	});

	it("identifies unmanaged workflow without managed header", () => {
		const unmanaged = "name: Custom Workflow\non: push\njobs:\n  build:\n    runs-on: ubuntu-latest\n";
		expect(parseManagedHeader(unmanaged)).toBeNull();
		expect(verifyWorkflowHash(unmanaged).status).toBe("unmanaged");
	});
});

describe("canonical CI provisioning (wave three)", () => {
	const root = join(import.meta.dir, "..", "..", "..", "..", "..", "..");

	it("caches the Bun install in the rendered CI and bound-issue workflows", () => {
		// The template is the definition consumers install; this
		// repository's own ci.yml is its rendered copy, so both carry
		// the cache or the two drift apart again.
		for (const rendered of [renderWorkflowTemplate("ci.yml"), renderWorkflowTemplate("verify-bound-issue.yml")]) {
			expect(rendered).toContain("actions/cache@v4");
			expect(rendered).toContain("~/.bun/install/cache");
			expect(rendered.indexOf("actions/cache@v4")).toBeLessThan(rendered.indexOf("bun install --frozen-lockfile"));
			expect(rendered).not.toContain("runs-on: ubuntu-latest");
		}
		const own = readFileSync(join(root, ".github/workflows/ci.yml"), "utf8");
		expect(own).toContain("actions/cache@v4");
		expect(own).not.toContain("runs-on: ubuntu-latest");
	});

	it("required status checks declared in repo.dfconfig exist as job names", () => {
		// repo.dfconfig protection is the status definition; every
		// required check it names must be a job some workflow or
		// template reports, or protection can never go green.
		const config = JSON.parse(readFileSync(join(root, "repo.dfconfig"), "utf8")) as {
			repo: { protection: { lanes: { required_checks: string[] }[] } };
		};
		const required = config.repo.protection.lanes.flatMap((lane) => lane.required_checks);
		const sources = [
			renderWorkflowTemplate("ci.yml"),
			renderWorkflowTemplate("verify-bound-issue.yml"),
			readFileSync(join(root, ".github/workflows/candidate-release.yml"), "utf8"),
		].join("\n");
		for (const check of required) {
			expect(sources).toContain(`name: ${check}`);
		}
	});
});

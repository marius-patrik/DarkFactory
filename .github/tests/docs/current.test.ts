import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DocsContentGraph } from "../../../packages/docs/src/content.ts";
import { assertCurrentDocumentation, currentDocumentationFindings } from "../../../packages/docs/src/current.ts";

function graph(): DocsContentGraph {
	return {
		version: 1,
		site: { name: "DarkFactory" },
		home: "home",
		pages: [
			{ id: "home", kind: "home", title: "DarkFactory", source: ".agents/PRD.md", markdown: "# DarkFactory\n" },
			{
				id: "rule-001",
				kind: "rule",
				title: "Rule 1 — Test",
				source: ".agents/plugins/df-rules/skills/001-test/SKILL.md",
				markdown:
					"---\nid: DF-RULE-001\ntitle: Test\nstatus: normative\napplies_to: [agents]\nactivation: always\nowners: [docs]\n---\n# Rule 1 — Test\n\n## Requirement\n\nTest.\n\n## Rationale\n\nTest.\n\n## Enforcement\n\nTest.\n\n## Exceptions\n\nNone.\n\n## Change control\n\nTest.\n",
			},
			{
				id: "notes-adr-0001",
				kind: "adr",
				title: "ADR-0001 — Test",
				source: ".agents/ADRs.md",
				markdown:
					"# ADR-0001 — Test\n\n**Status**: Accepted\n\n**Related rules**: `DF-RULE-001`\n\n## Decision\n\nTest.\n\n## Consequences\n\nTest.\n",
			},
		],
		workflows: [],
	};
}

function withRepo(run: (repoRoot: string) => void): void {
	const repoRoot = mkdtempSync(join(tmpdir(), "darkfactory-docs-current-"));
	try {
		run(repoRoot);
	} finally {
		rmSync(repoRoot, { recursive: true, force: true });
	}
}

function writeCurrentAliases(repoRoot: string): void {
	mkdirSync(join(repoRoot, ".agents"), { recursive: true });
	// The root README is the canonical product document itself, so the fixture lays down a real file
	// there rather than a projection.
	writeFileSync(join(repoRoot, ".agents/PRD.md"), "# product\n");
	// The ADRs are authored once and symlinked at the root, so the fixture lays down the document
	// and then the alias, exactly as the repository does.
	writeFileSync(join(repoRoot, ".agents", "ADRs.md"), "# Architecture decision records\n");
}

describe("current documentation truth", () => {
	test("accepts real notes directory and a single canonical ADR source", () => {
		withRepo((root) => {
			writeCanonical(root);
			expect(currentDocumentationFindings(root, graph())).toEqual([]);
			expect(() => assertCurrentDocumentation(root, graph())).not.toThrow();
		});
	});

	test("fails when a retired documentation surface returns", () => {
		withRepo((repoRoot) => {
			const content = graph();
			writeCurrentAliases(repoRoot);
			mkdirSync(join(repoRoot, "harness"), { recursive: true });
			writeFileSync(join(repoRoot, "harness", "README.md"), "# retired\n");
			expect(currentDocumentationFindings(repoRoot, content)).toContainEqual({
				path: "harness/README.md",
				message: "retired documentation surface must not exist",
			});
		});
	});

	test("retires the old root Claude and documentation paths", () => {
		withRepo((repoRoot) => {
			const content = graph();
			writeCurrentAliases(repoRoot);
			for (const path of [
				"AGENTS.md",
				"CLAUDE.md",
				"PLAN.md",
				"PRD.md",
				"docs.df",
				join(".agents", "docs.df"),
				join("docs", "home.md"),
				"tsconfig.docs.json",
				".claude",
				join(".agents", "README.md"),
				join(".agents", "CLAUDE.md"),
				join(".agents", "notes"),
				join(".agents", "adr"),
			]) {
				const absolute = join(repoRoot, path);
				mkdirSync(join(absolute, ".."), { recursive: true });
				writeFileSync(absolute, "retired\n");
			}
			const findings = currentDocumentationFindings(repoRoot, content);
			for (const path of [
				"AGENTS.md",
				"CLAUDE.md",
				"PLAN.md",
				"PRD.md",
				"docs.df",
				".agents/docs.df",
				"docs/home.md",
				"tsconfig.docs.json",
				".claude",
				".agents/README.md",
				".agents/CLAUDE.md",
				".agents/notes",
				".agents/adr",
			]) {
				expect(findings).toContainEqual({ path, message: "retired documentation surface must not exist" });
			}
		});
	});

	test("continues to reject retired agent and documentation paths", () => {
		withRepo((root) => {
			writeCanonical(root);
			const paths = [
				"AGENTS.md",
				"CLAUDE.md",
				"PLAN.md",
				"PRD.md",
				"docs.df",
				".darkfactory/docs.df",
				".agents/docs.df",
				"tsconfig.docs.json",
				".agents/README.md",
				".agents/CLAUDE.md",
				".darkfactory/notes",
				".darkfactory/adr",
				".agents/adr",
				"harness/README.md",

			];
			for (const path of paths) {
				const absolute = join(root, path);
				mkdirSync(join(absolute, ".."), { recursive: true });
				writeFileSync(absolute, "retired\n");
			}
			const findings = currentDocumentationFindings(root, graph());
			for (const path of paths) {
				expect(findings).toContainEqual({ path, message: "retired documentation surface must not exist" });
			}
		});
	});
});

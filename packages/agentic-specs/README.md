# Agentic Specs — portable Codex plugin

Two independent skills:

- **agentic-plan** produces executable engineering plans with one Dependencies table, one TODO checklist, explicit decisions and verified outcomes.
- **product-prd** produces lean product requirements with evidence, user journeys, priorities and observable acceptance; no duplicate engineering TODOs.

This plugin is instruction-only. It requires no MCP server, credentials or code installation and does not change DarkFactory execution governance or Wrkbench application code.

## Locations

- Repository-local skills: `.agents/skills/agentic-plan` and `.agents/skills/product-prd`.
- In DarkFactory, `.agents` is a real directory; the files are committed at `.agents/skills`.
- Plugin manifest: `packages/agentic-specs/plugin.json`.
- Repo plugin marketplace: `.agents/plugins/marketplace.json` (committed at `.agents/plugins/marketplace.json`).

## Use

Invoke `$agentic-plan` for an engineering plan and `$product-prd` for a PRD in supported Codex hosts. The plugin can also be discovered through the repository marketplace.

## Maintenance

The plugin copies of both skills and templates must match the repository-local copies. Run `bun packages/agentic-specs/scripts/verify.ts` at repository root before release.

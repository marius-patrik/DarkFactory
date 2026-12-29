# DarkFactory ??? Agent and Contributor Instructions

Canonical product requirements: [PRD.md](PRD.md).
Accepted architecture and ADR decisions: [ADRs.md](ADRs.md).
Executable configuration: [repo.dfconfig](../repo.dfconfig).

Preserve functionality, trust boundaries, approvals, release-on-main automation, source-free
packaging and durable execution guarantees through every migration. Do not mistake directory
relocation for the separately planned DSH-native runtime convergence. Validate Bun tests,
TypeScript, lint, formatting, documentation, installation and Nix before integration.
Keep runnable applications under `apps/`, libraries and capabilities under `packages/`,
agent plugins and rules under `.agents/plugins/`, and development scripts and repository
tests under `.dev/`. The installation receipt lives at `.agents/installation.json`.

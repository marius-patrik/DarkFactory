# DarkFactory

Self-hosting autonomous software delivery built around a declarable workflow graph, versioned capabilities and GitHub as the durable control plane.

The product requirements document is [`.agents/PRD.md`](.agents/PRD.md). Architecture decisions live in [`.agents/ADRs.md`](.agents/ADRs.md), and agent capabilities and rules live under [`.agents/plugins/`](.agents/plugins/).

## Layout

- `apps/` â€” runnable applications (`cli`, `web`)
- `packages/` â€” libraries and capabilities (`core`, `harness`, `capability`, `docs`, `auth`, `github`, `keychain`, `plugins`, `protocol`)
- `.agents/` â€” PRD, ADRs, installation receipt and versioned agent plugins
- `.dev/` â€” development scripts and repository tests

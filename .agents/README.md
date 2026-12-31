# DarkFactory

Self-hosting autonomous software delivery built around a declarable workflow graph, versioned capabilities and GitHub as the durable control plane.

The product requirements document is [`.agents/PRD.md`](PRD.md). Architecture decisions live in [`.agents/ADRs.md`](ADRs.md), and agent capabilities and rules live under [`.agents/plugins/`](plugins).

Installing DarkFactory in a consumer repository: [install guide](docs/guides/install.md). Consumer repositories link to that guide; they do not keep their own copy.

## Layout

- `apps/` — runnable applications (`cli`, `web`)
- `packages/` — libraries and capabilities (`core`, `harness`, `capability`, `docs`, `auth`, `github`, `keychain`, `plugins`, `protocol`)
- `.agents/` — PRD, ADRs, installation receipt and versioned agent plugins
- `.dev/` — development scripts and repository tests

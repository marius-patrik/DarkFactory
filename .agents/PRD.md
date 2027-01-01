# DarkFactory

**Status: NORMATIVE PRODUCT CONTRACT — NOT A CLAIM THAT EVERY FEATURE IS SHIPPED.**

The first complete production release target is **`v1.0.0`**; earlier `v0.*` releases are not proof of complete production acceptance. The single living finish/master Request and release plan is [#2070](https://github.com/marius-patrik/DarkFactory/issues/2070). Its linked, non-overlapping child issues own precise implementation and acceptance work. The project is production-complete only when its exact-head reviewed release, real operator surfaces and approved consumer fleet pass the release gate; earlier published version tags are not evidence of that final acceptance. Source history and closed predecessor PRs are provenance, not competing active specifications.

The product requirements document is [`.agents/PRD.md`](.agents/PRD.md). Architecture decisions live in [`.agents/ADRs.md`](.agents/ADRs.md), and agent capabilities and rules live under [`.agents/plugins/`](.agents/plugins/).

## Layout

1. `README.md` is a symlink to `.agents/PRD.md`, which defines product requirements and architecture. `CONTRIBUTING.md` is a symlink to `.agents/AGENTS.md`, the consolidated agent and contributor rules.
2. Current active Request/Planning records define approved feature-specific behavior and executable delivery scope.
3. Accepted ADRs in `ADRs.md`, authored once at `.agents/ADRs.md` with the guides in `docs/guides/`, record durable decisions and rationale.
4. The combined `repo.dfconfig` document (or accepted root `config.dfconfig` or `.dfconfig` alias) and the workflow graph are executable declarations.
5. `.agents/plugins/df-rules/skills/` define mandatory contribution/governance behavior, one skill per rule.
6. Generated docs/web views are projections, not independent sources of truth.

A material deviation from this document requires owner approval and an accepted ADR.

## 2. Product vision

DarkFactory turns a repository into a governed autonomous software factory.

A human supplies intent and approvals. DarkFactory performs planning, implementation, deterministic verification, review/fix iteration, alignment, Git/GitHub mutation, CI coordination, merge/reconciliation, release and audit through one production engine.

The system must be:

- **self-hosting** — df is used to finish and evolve DarkFactory itself;
- **governed** — explicit approval gates bind human intent;
- **resumable** — interruption, quota exhaustion and conflicts do not lose completed effects;
- **truthful** — completion/mutation claims come from observed state, not agent prose;
- **extensible** — new project-specific behavior can be added as capabilities rather than rebuilding core;
- **multi-domain** — one repository may contain code, papers, mathematics and other supported package types;
- **GitHub-native** — GitHub remains the durable issue/PR/check/project/event/authorization control plane;
- **source-free in production** — released df installs and runs without a DarkFactory source checkout.

## 3. Actors

| Actor | Responsibility |
|---|---|
| Maintainer/operator | Supplies intent, approves Planning/scope amendments/final merge as required, operates df through CLI/TUI/web. |
| DarkFactory engine | Executes graph/runtime mechanisms, routing, persistence, capability loading and deterministic effects. |
| Capability | Implements agentic/product behavior such as planning, review, git, docs, CI, recovery or domain-specific work. |
| DarkFactory GitHub App | Automation identity and privileged GitHub execution identity. |
| Authenticated web user | Human identity used by DarkFactory Web for user-attributed GitHub access/actions. |
| Consumer repository | Supplies project-specific declarations/data while consuming released df and the shared web application. |

## 4. Workspace and package architecture

DarkFactory is a root Bun workspace.

The final first-party package boundaries are:

- `@darkfactory/protocol` — browser/runtime-safe schemas, serialized state/event contracts and shared types;
- `@darkfactory/core` — reusable execution, configuration and repository mechanisms that are not themselves agent orchestration;
- `@darkfactory/capability` — capability ABI, discovery/loader/resolution and deterministic adapter/build tooling;
- `@darkfactory/github` — typed GitHub REST/GraphQL substrate with explicit browser/server-safe entrypoints;
- `@darkfactory/keychain` — machine/runtime credential custody and authentication;
- `@darkfactory/auth` — human/browser GitHub App authentication and sessions;
- `@darkfactory/docs` — headless documentation compiler/content graph;
- `@darkfactory/plugins` — plugin discovery, validation, loading and host integration;
- `@darkfactory/harness` — the production agent runtime, graph orchestration, planning/review lifecycle, routing and durable execution;
- `@darkfactory/cli` — `df` command, command composition and interactive TUI ownership;
- `@darkfactory/web` — the sole first-party web application/renderer.

Package dependencies must remain acyclic. Browser-safe entrypoints cannot import machine-secret/private-key/runtime-only implementations.

## 5. Capability architecture

Core owns mechanisms. Agentic/product behavior belongs in versioned capabilities under `.agents/plugins/`.

The first-party plugins that exist today are:

- code;
- docs;
- paper;
- math;
- hooks;
- release;
- df-operations;
- df-rules.

Capability-owned deterministic actions live separately in the `@darkfactory/capability` package,
which is what a quality matrix row resolves to. This list is the current set, not a target; an earlier
version of this section named fourteen capabilities, nine of which do not exist.

A capability may contribute:

- setup and ecosystem/package-specific deterministic actions;
- tools and commands;
- graph-node behavior;
- deterministic actions;
- verification/quality actions;
- hooks/rules;
- documentation;
- web surfaces/metadata;
- release outputs;
- audit records;
- credential requirements.

Capabilities do not own raw credential storage.

One canonical TypeScript capability definition is the implementation source. Build tooling deterministically produces supported integration forms, including:

- native DarkFactory/Pi integration;
- Pi ExtensionAPI tools/commands;
- standalone MCP server form;
- supported Claude/Codex/agent skills/plugins/manifests.

There must not be independent handwritten implementations of the same capability for each runtime surface, agent integration, or consumer.

Official capabilities use the same loader/ABI as third-party capabilities. The normal df distribution includes the official capability set so standard installation remains batteries-included.

The capability ABI is versioned independently from product SemVer.

## 6. Domains, ecosystems and project detection

DarkFactory retains separate concepts:

- **ecosystem** — toolchain/package format, such as Bun/Node, Python, Rust, Typst, LaTeX or Lean;
- **package** — one buildable unit in a repository/workspace;
- **domain** — the semantic kind of work, initially including `code`, `paper` and `math`;
- **capability** — behavior DarkFactory can perform.

Repositories may be polyglot and multi-domain simultaneously.

Detection discovers repository/package/domain evidence. Capability resolution then selects applicable capability-contributed actions such as test, lint, format, docs, setup and release behavior.

The final system must not rely on one ever-growing repository-specific language/command table when behavior can be provided by a capability.

## 7. Configuration and persisted state

### 7.1 Combined repository/runtime configuration

The combined configuration rules are:

- root `repo.dfconfig` is canonical, with root `config.dfconfig` and root `.dfconfig` accepted as aliases for the same logical document;
- the JSON document owns `repo`, `docs`, and `providers` blocks, and every consumer selects its declared block;
- `repo` owns repository identity and policy, `providers` owns runtime/provider settings, and `docs` owns documentation settings;
- when root candidates exist they are selected, otherwise candidates under `DF_CONFIG_DIR` (default `.darkfactory`) are selected;
- two aliases in the selected scope, or candidates in both root and the configured folder, fail closed as ambiguous;
- separate candidate files are never silently merged;

### 7.2 Documentation configuration and output

The `docs` block in the combined configuration is the only DarkFactory documentation configuration contract.

Generated documentation sites and JSON content graphs are CI outputs and must not be committed. The rules themselves are skills and are checked by the skill validator, which enforces the front matter every host needs.

### 7.3 State

DarkFactory-owned state, result, review and audit artifacts use established structured formats such as JSON or Markdown with explicit schemas where needed. The schema for each persisted artifact must be explicit and machine-verifiable.

### 7.4 Native tool configuration projections

When a tool requires a native configuration file — Python, documentation, Node, GitHub Actions, or anything else — a repository can opt into a **single authored configuration** under `repo.dfconfig`, and the native files are projections of it:

- `repo.environment.native_pyproject` is a JSON object of TOML tables. For example, `{ "build-system": { "requires": ["setuptools>=69"], "build-backend": "setuptools.build_meta" }, "project": { "name": "example", "dynamic": ["version"] }, "tool": { "setuptools_scm": {} } }` renders native `pyproject.toml`. TOML table nesting, primitive scalars, lists and inline objects are supported. Unknown tool metadata is preserved declaratively.
- Exactly one of `docs.native_properdocs` or `docs.native_mkdocs` is the authored native documentation tool projection. Both accept declarative theme, plugin, hook and Markdown-extension settings. `site_name` and `site_description` derive exclusively from `docs.site.name` and `docs.site.description`; manually duplicating them is rejected. They respectively generate `properdocs.yml` or `mkdocs.yml` as strict JSON-subset YAML, with no duplicated ownership.
- `repo.environment.native_files` is the generic projection: a map from repository-relative POSIX path to `{ "format": "json" | "yaml" | "toml" | "text", "content": … }`, covering `package.json`, `tsconfig.json`, `Cargo.toml`, `bunfig.toml`, `.gitignore` and any other declared native file through the same mechanism, not per-tool special cases. Only declared paths are owned. Rendering is deterministic, preserves authored key order, and is exact content only in every format — the generator never adds seal/header comment lines: `json` is exact two-space `JSON.stringify` plus a trailing newline with no header and no invented field (`package.json` stays a plain `package.json`); `yaml` is the strict JSON subset of YAML, so `"on"` keys and `${{ … }}` strings are never scalar-coerced; `toml` is TOML tables with root-level scalars allowed; `text` is the authored string byte-exact, and `comment_prefix`/`comment_suffix` are accepted for declaration compatibility but emit nothing. Paths fail closed on traversal, absolute or backslash paths, `.git` targets, the configuration document itself, case-fold duplicates, and duplicate ownership with the `native_pyproject`/documentation projections; symlinked targets and symlinked parent directories are refused, and missing parent directories are created on write. Any declaration may carry `"mode": "100644" | "100755"` for generated hooks and other executables: the mode is applied on write and drift-checked where the platform supports it, and a file that lost its executable bit is `outdated` even when its bytes are exact.
- Declarations are minimal and DRY, never verbatim copies of what can be shared, defaulted or derived. `repo.environment.native_file_templates` names shared declarations (a template may chain a parent `template` and list mandatory `required_vars`); a file declaration naming a `template` deep-merges its own `content` over the template (JSON Merge Patch: objects merge, arrays/scalars replace, `null` deletes, template key order preserved). `repo.environment.native_file_vars` declares shared string defaults; `${name}` substitution applies in template/merged content and derive templates, with precedence template defaults < inherited environment vars < group vars < file vars, reserved automatic `${dir}`/`${parent}`/`${path}`, `$${name}` as the literal escape, and undeclared `${name}` left literal so shell and GitHub Actions syntax needs no escaping. `repo.environment.native_file_groups` applies one declaration to many files (`{ "paths": "plugins/*/tsconfig.json", "template": "plugin-tsconfig" }`, each `*` matching one existing directory, optional exact `exclude` paths); a `native_files` entry for the same path merges over the group. A declaration may carry `derive`: each dotted content path with an empty `{}`/`[]` placeholder is replaced by entries derived from the tree beside the file — `files` (recursive, `extensions`/`exclude` filters, index-collapsed `${module}`/`${subpath}`/`${file}` variables, for package `exports`) or `dirs` (immediate subdirectories, for workspace lists and tsconfig `paths`/`references`) with `key`/`value` variable templates. Unknown fields/templates/variables, unused group/file variables, stale groups/excludes, empty derivations, duplicate derived keys and symlinked derivation sources fail closed; a plain `format`/`content`/`mode` declaration renders exactly as before with no substitution.
- Configuration documents are discovered, not only at the root: every nested `*.dfconfig` file (for example `packages/lib/package.dfconfig`) is a scope document whose native declarations are relative to its directory and inherit templates, shared variables and documentation site metadata from ancestor scopes, nearer scopes shadowing farther ones; a file declared in several scopes merges layer by layer, nearest last, so a per-package document states only what differs from the shared defaults. Every `*.dfconfig` document, root or nested, accepts JSON or YAML syntax interchangeably (JSON is a YAML subset; one YAML 1.2 parser reads both, duplicate keys and multiple documents fail closed), and mixed-syntax inheritance works in both directions. Nested documents may declare only `repo.environment` native fields and the documentation projections; `materialize_only`, `native_file_inventory` and `dfconfig_discovery_exclude` (globs excluding fixture documents from discovery, stale exclusions rejected) are root-document declarations. `.git`/`node_modules` are never entered and symlinked documents or directories are refused.
- `repo.environment.native_file_inventory` makes ownership complete instead of declared-only: `{ "include": [glob, …], "exceptions": { "path": "why it stays hand-authored" } }`. Include globs support `**`, `*`, `?` and `{a,b}` alternation. Every tracked file matching an include pattern (enumerated with `git ls-files`, falling back to a filesystem walk outside a checkout) must be declared in `native_files`, owned by a legacy projection, or named as an exception with a reason; anything else is `undeclared` drift. A declared file missing from disk is `missing` drift, and a stale or reasonless exception is a configuration error.
- Declared native files are materialized projections, not repository content: `repo.dfconfig` is canonical, the generator materializes them locally and in CI (the control workflow runs `df ci native-config --write` after installing `df`, before matrix detection and again in each fresh quality job), and generated files are gitignored. With the opt-in `repo.environment.materialize_only: true`, any declared native file tracked in git is a blocking `tracked` violation — remove it from the repo and gitignore it; only minimal bootstrap files GitHub must read from the repository (bridge/control workflows and other GitHub-native committed files) stay committed, undeclared. `df ci native-config` checks for exact rendered content and reports `in_sync`, `missing`, `outdated`, `modified`, `unmanaged`, `undeclared` or `tracked` per file. `df ci native-config --write` and the workflow installer/update write missing files and stale materialized files all-or-nothing: in a checkout an untracked differing declared file is `outdated` and overwritten exact, while a tracked differing file is source (`unmanaged`) and never overwritten; outside a checkout a differing file is refused unless it is an untouched previously sealed output, which is `outdated` and rewritten with the legacy seal lines removed (a hand-edited sealed body stays `modified`). Symlinks are never overwritten, including by `--force`. When projections or an inventory are declared, `df ci matrix` and `df ci quality` fail on native-config drift remaining after materialization.
- The projection is deterministic and exact: no generated file carries a seal, header, or any line the declaration did not author. It does not execute custom configuration code, infer undocumented tool options, provision docs hooks/themes, or replace language-specific build and strict-docs tests. Those files and dependencies must exist and remain covered by executable CI actions.

Without a native projection declaration, native tool files remain entirely consumer-owned and the installer does not touch them. Converting an existing native file requires a reviewed semantic-equivalence check before adopting generated ownership; there is no implicit migration.

## 8. Governed Request lifecycle

The final Request lifecycle is:

1. capture verbatim Request/context and relationships;
2. generate one unified Planning artifact;
3. independently review Planning;
4. automatically fix/re-review Planning until clean;
5. one explicit owner Planning Approval;
6. implement;
7. deterministic verification;
8. implementation review/fix loop until clean;
9. scope-amendment approval only when implementation/review identifies material work outside approved Planning;
10. final alignment against approved Planning plus approved amendments;
11. external/static checks;
12. final review/merge authorization;
13. merge and deterministic reconciliation.

The lifecycle has one reviewed Planning artifact and one Planning Approval gate.

Planning/review/fix state is durable and resumable. Planning becomes stale when material Request, dependency, recovery or base context changes; stale approval is never silently reused.

A model stopping naturally is valid completion. Code-node truth derives from engine-observed workspace/diff/scope/verification/commit evidence. Judgement prose may be structurally extracted through ordinary routed model calls.

Model claims such as “pushed”, “merged”, “committed” or “resolved” are not accepted as mutation proof without corresponding observed effects.

## 9. Runtime, routing and resilience

- Pipeline stages pass explicit semantic task kind where known.
- Undeclared inference separates task subject from required capability; engineering work about images/video must not be misrouted to media-generation tools.
- Routing respects sensitivity, data-collection policy, provider/account availability, capability requirements and capability tiers.
- Capability tiers prefer the lowest sufficient tier and escalate deterministically according to the shipped routing contract.
- Quota/provider failover is durable and does not repeat already-completed deterministic effects.
- Execution is serializable per durable run identity: concurrent ingress for the same run cannot lose state, run the same node concurrently, or overwrite a newer transition.
- External effects are serializable per deterministic effect identity. Concurrent callers of the same effect cannot both enter the mutation; crash recovery reconciles external evidence before retrying.
- Transport retries are method/effect aware. A mutation is never blindly replayed after an ambiguous transport/server outcome; the engine reconciles external state or uses an operation with equivalent conditional/idempotent semantics first.
- Authoritative state uses crash-consistent transactions appropriate to its scope. A rename-only single-file update is not described as durable across power loss unless file and directory durability are actually established; logically multi-file state commits through one generation/transaction boundary.
- Every agent-backed logical stage has one bounded wall-clock budget across model failover and tool work.
- Planning decomposes work into the smallest practical independently verifiable chunks with explicit dependencies, scope/file ownership and minimum capability/tier metadata sufficient to decide safe parallelism.
- Independent chunks may execute concurrently only through the same persisted graph runtime in isolated engine worktrees backed by the one deterministic git substrate. Verified chunk commits integrate in dependency order; sibling failure, interruption and conflict repair remain resumable without repeating completed effects.
- Quota admission is atomic with respect to concurrent model calls: declared/learned capacity is reserved before dispatch and settled/released from observed usage so parallel chunks cannot all consume the same remaining slot.
- Turn limits and elapsed-time limits are independent safety bounds.
- Timeout, quota exhaustion, authentication failure, model failure and user cancellation are distinct outcomes.
- The runtime remains containerizable/non-root for CI execution.

## 10. Git, GitHub and governance

Production GitHub interaction uses `@darkfactory/github`; production shell/subprocess `gh` mutation is not allowed.

Deterministic workspace/git mechanisms own status/diff/log/fetch/branch/update/rebase/merge/cherry-pick/conflict continuation/abort and lease-safe pushes. A push contract identifies both the expected old remote SHA and the new local SHA, verifies the resulting remote ref, and refuses stale remote state. Models may assist conflict resolution but do not own deterministic git state.

GitHub webhook/workflow events are triggers, not authoritative lifecycle snapshots. Status, labels,
project fields, bindings and cleanup decisions are reconciled from current GitHub/runtime state so
delayed or out-of-order events are idempotent and cannot roll newer state backward.

Capabilities provide higher-level behaviors such as:

- GitHub Request/PR/project operations;
- hooks/rule enforcement;
- Epic/Request relationships;
- stacked PR topology;
- recovery intake/reconciliation.

Static CI checks remain external to the runtime graph where appropriate; graph check-reference nodes observe them rather than duplicating them.

The repository default branch is always discovered from repository state/config, never hard-coded to `main`.

## 11. Keychain and machine credentials

`@darkfactory/keychain` is the sole machine/runtime credential owner.

Credential/account/vault updates are transactionally serialized. Multi-file vault representations cannot expose a mixed generation after interruption. Replicated/synchronized secret state converges deterministically regardless of merge direction, represents deletion explicitly so removed secrets cannot be resurrected by stale replicas, and does not resolve equal-version conflicts by caller-local preference.

It covers:

- OS-native secure storage;
- encrypted fallback where supported;
- environment/import sources;
- provider API keys;
- provider OAuth/device/login flows;
- access/refresh token refresh and rotation;
- multiple accounts/credential slots;
- borrowed external-CLI credentials without mutating the source CLI;
- GitHub App private key/JWT/installation-token handling;
- CLI-side GitHub user credentials;
- scopes/audience/expiry metadata;
- redaction;
- secret scanning;
- import/export;
- diagnostics.

Other packages/capabilities request scoped credential handles. They do not directly inspect secret environment variables, credential files or OS keychains.

Secret values are never committed, written to issues/PRs, included in generated docs/static Pages assets or emitted in logs.

## 12. Human web authentication

`@darkfactory/auth` is separate from keychain and owns DarkFactory Web human authentication.

It uses the existing DarkFactory GitHub App.

The normal browser flow provides:

- GitHub App user authorization;
- PKCE and state/CSRF protection;
- minimal confidential token exchange/refresh broker;
- expiring access-token/session management;
- refresh;
- logout/revocation;
- session restoration.

The broker is authentication infrastructure only. It has no DarkFactory project database, Request/pipeline state, model credentials or execution API.

Authorization derives from GitHub user permissions plus the App installation/permissions. DarkFactory does not maintain a second RBAC database.

Human-attributed GitHub actions retain user identity. Privileged automation remains the GitHub App/df identity.

Browser artifacts cannot contain/import the GitHub App private key, confidential broker credentials or keychain implementation.

## 13. Documentation

`@darkfactory/docs` is the final documentation engine.

It compiles one typed content graph from:

- canonical Markdown documents under `.agents/`;
- ADRs and rules;
- actual TypeScript/TSDoc API extraction;
- capability-contributed documentation;
- repository/graph/workflow metadata;
- supported API extractors for other ecosystems.

TypeDoc may be used internally as the TypeScript/TSDoc extractor.

Documentation builds are deterministic, strict and zero-warning for required API surfaces.

`.agents/PRD.md` **is** the canonical product-documentation homepage; root `README.md` is a symlink to it, and root `CONTRIBUTING.md` is a symlink to `.agents/AGENTS.md`. The binding rules are skills in `.agents/plugins/df-rules/skills/`, one per rule, and the architecture decisions live in `.agents/ADRs.md`. CI fails when a rule is missing a required front-matter field, when a skill's `name` does not match its directory, or when an accepted ADR lacks a required section.

## 14. DarkFactory Web

`@darkfactory/web` is the only first-party web UI.

It is a prebuilt React/TypeScript application released once per DarkFactory version and reused unchanged by consumer repositories.

Preferred design stack:

- React;
- TypeScript;
- shadcn/ui;
- lucide-animated;
- Motion;
- Dagre;
- Wouter;
- Dockview where a docking/workspace layout is materially useful.

A consumer does not rebuild the frontend. Its Pages artifact combines the released web bundle with repository-specific compiled content/data.

The application remains dynamic on GitHub Pages by reading live GitHub REST/GraphQL state through browser-safe GitHub/auth interfaces.

The target web surface includes, as shipped capabilities become available:

- repository overview;
- Requests and Planning;
- Epics/dependencies;
- recovery;
- PRs/stacks;
- checks/runs;
- graph execution;
- providers/accounts/quota status where safe;
- releases;
- capabilities;
- project configuration;
- audit;
- documentation.

DarkFactory Web becomes the primary day-to-day operator interface. Direct use of github.com UI is optional for normal DarkFactory operation except where GitHub itself requires a consent/review surface.

The web application is not a second state database or privileged mutation engine.

## 15. CLI and TUI

The supported command is `df` from `@darkfactory/cli`.

One command registry composes core/capability commands and drives:

- CLI dispatch/help;
- wrapper/system-`df` coexistence;
- interactive TUI;
- web/operator command metadata where applicable.

Bare interactive `df` enters the TUI when appropriate. Headless commands remain scriptable.

The CLI/TUI/web surfaces consume the same protocol/state/provider/capability models.

## 16. Installation, release and versioning

The initial production `v1.0.0` release is published from the current canonical repository, `marius-patrik/DarkFactory`. Any future organization transfer requires its own reviewed identity and installer migration contract; it is not a prerequisite for this release.

The production versioning contract is lockstep SemVer across shipped first-party packages and artifacts, with a separately versioned capability ABI. The migration from existing ZeroVer `v0.*` tags to the first stable `v1.0.0`, release gating and source-free candidate verification are tracked in #2708, #2709 and #2707. **No public `v1.0.0` tag, automatic push-triggered promotion or installed `1.0.0` version claim is permitted before those gates pass.**

The final release contains, as required:

- Node-compatible npm execution path;
- supported native artifacts where CI can build **and execute** them;
- source commit/version provenance;
- checksums;
- official capabilities;
- capability adapter artifacts/MCP/plugin/skill forms;
- graph/schema/runtime data;
- prebuilt DarkFactory Web bundle.

Initial installation must not require Python, a source checkout or a pre-existing df installation.

Before a release-affecting delivery PR merges, an unpublished source-free candidate built from its exact head/tree must pass the applicable DarkFactory and fleet acceptance contract. Final publication occurs from canonical after merge without behavioral source changes; the published artifacts must reproduce the proven candidate behavior/assets aside from canonical source-provenance metadata.

The standard installation includes official capabilities while allowing third-party capabilities through the same loader.

## 17. Consumer/fleet model

The managed fleet is discovered from GitHub App installations by stable repository identity.
It includes all active, eligible consumer repositories and the producer; retired
`*-old` and Agent OS repositories are explicitly excluded. Repositories outside
the App installation are reported instead of silently skipped.

Consumers receive released df and managed project-specific setup. They do not receive copied DarkFactory source trees and do not rebuild the shared React application.

Capabilities should handle project/repository-specific setup wherever possible, including quality actions, docs, hooks, release and workflow configuration.

All consumers, like DarkFactory itself, keep **one canonical configuration and their managed
GitHub Actions workflows on the repository default branch**. A permanent `darkfactory`
control branch is not part of installation. The small event workflow carries the flattened named check jobs branch protection
requires (`Typecheck`, `Lint`, `Format`, `Test` unless a `repo.environment.checks`
declaration claims the test kind, plus every declared check under its exact name;
`df ci quality --kind` fails closed on an empty kind) and calls the
same-commit local reusable workflow for governed automation; released engine artifacts and upstream
governance workflows remain independently pinned to immutable release SHAs.

Install/update proposes an atomic, reviewable PR with `repo.dfconfig`,
`.github/workflows/darkfactory-control.yml` and `.github/workflows/darkfactory.yml`,
plus a sealed installation receipt. Its path is `.darkfactory/installation.json`
unless `.darkfactory` is owned by a submodule or symlink, in which case it
lives at `.github/darkfactory-installation.json`. The receipt fingerprints
the config and reusable control workflow. Consumer-owned CI, settings and
custom configuration are preserved.
Unexpected changes or conflicting configuration stop automated installation
and require explicit review. The obsolete control branch is deleted only
after a sealed equivalent installation exists on the default branch; review
branches remain temporary and follow normal merge protection.

Install/update is idempotent and drift-aware.

## 18. Security requirements

- No credential/token/private key in source, logs, issues, PRs, docs or Pages assets.
- Browser packages have enforced import boundaries from machine-secret code.
- Third-party capabilities receive only declared/scoped credential access.
- GitHub user authorization is not treated as GitHub App installation authority.
- History rewriting uses lease-safe expected-old-SHA semantics; blind force push is forbidden.
- Recovery never pushes secret-bearing local material.
- Authentication and authorization failures fail closed.

## 19. Final acceptance

DarkFactory is final only when the exact pre-merge candidate has passed the declared acceptance/fleet contract and the final canonical publication can reproduce it without behavioral source changes, and:

- df is the only normal production orchestration/mutation engine;
- production orchestration and mutation are owned by the final TypeScript df system;
- package/capability architecture is shipped;
- official capabilities and representative generated adapters are proven;
- keychain/auth security boundaries are proven;
- real TypeScript API docs are published;
- the rules are skills under `.agents/plugins/df-rules/skills/`, each declaring its own `name` and `description`; root `README.md` is a symlink to the canonical product document at `.agents/PRD.md`, and root `CONTRIBUTING.md` is a symlink to `.agents/AGENTS.md`;
- shared web UI is deployed across the fleet without consumer frontend rebuild;
- the source-free pre-merge candidate installs/updates cleanly, and the canonical publication reproduces that behavior;
- all eligible consumers pass governance, detection, capability, docs/web, release-candidate and drift checks before the integration merge;
- machine-readable audit results are internally consistent and derived from observed evidence;
- installed fleet acceptance is green across the supported consumer set before merge;
- the declarable-graph product contract passes against the installed exact-head candidate and is re-smoked against the canonical publication.

# DarkFactory agent and contributor rules

Consolidated from the former `.agents/rules/` rule files (001-019, as deleted from the tree); the same rules also live in skill form under `.agents/plugins/df-rules/skills/`, one skill per rule. Root `CONTRIBUTING.md` is a symlink to this file (`.agents/AGENTS.md`); root `README.md` is a symlink to `.agents/PRD.md`. Reader-oriented guides live in `docs/guides/`.

## Rules

- Tests prove invariants
- Inline documentation and generated documentation
- English language consistency
- CI readiness and verification
- Branch and pull request workflow
- Automated formatting and linting
- Request binding, branch cleanup and board status
- Pull request review approval and governed merge
- Capability-driven agent runtime and resilience
- Security and secrets
- Final architecture, DRY, and deletion
- Concurrency, atomicity, and idempotency
- Orchestrated integration and worker isolation

## Tests prove invariants

### Requirement

Every behavior or contract change MUST be covered at the owning package/capability boundary by tests
that prove observable invariants, state transitions, failure behavior or integration contracts.

Tests MUST survive valid refactors. They must not normally assert exact implementation filenames,
source-code substrings, function/class names, workflow step labels, copied command text, or the
presence/absence of an internal file merely because the current implementation happens to use it.

Static architecture/governance tests are appropriate only for real static contracts. They MUST inspect
semantic structure where practical: parsed manifests/configuration/YAML, schemas, dependency/import
graphs, package exports, generated artifacts or public interfaces rather than brittle source grep.

Concurrency-sensitive behavior MUST be tested concurrently. Idempotency/crash-safety claims MUST
exercise duplicate invocation and the relevant crash window, not only call the same function twice
after a successful journal write. Atomicity claims MUST test interruption/failure between transaction
steps.

Each final first-party package/capability MUST own or be explicitly covered by one canonical detected
test action. Coverage that happens only because a legacy aggregate/harness test imports the package is
not sufficient. Duplicate/shadowed test definitions and copied test blocks are forbidden.

Applicable test actions come from the canonical repository/package detection plus
capability-resolution contract. All applicable suites MUST pass before a head is considered green.

### Rationale

Invariant-based tests preserve correctness while allowing aggressive refactoring and deletion. Tests
that freeze source text or repository shape make cleanup harder without proving product behavior.
Concurrency, idempotency and atomicity only become credible when the failure/race windows themselves
are exercised.

### Enforcement

The detected quality contract executes package/capability-owned tests, and a detected package with no
applicable required test contract is reported as a gap rather than a pass. Architecture tests consume
parsed semantic inputs or resolved dependency graphs where possible.

The duplicate/shadowed test detection this rule requires is not implemented. Nothing in the suite
rejects a shadowed, duplicated or copied test definition, so the prohibition above rests on review
rather than on a failing check.

### Exceptions

Exact-byte or exact-path assertions are allowed when the bytes/path are themselves a public protocol,
packaged artifact, security boundary, generated projection, or externally required interface. The
test must state that invariant rather than treating an implementation detail as policy.

Documentation-only changes and deterministic generated-file updates need no new behavioral test when
they change no behavior.

### Change control

The canonical detection/capability contract owns test-command selection. Package/capability tests own
behavioral truth; CI remains the authoritative execution environment.

---
name: inline-docs-and-generated-documentation
description: Use when adding or changing a public TypeScript or Rust API, or producing documentation: document public symbols inline, generate docs from canonical source and architecture records through the docs block, keep root `README.md` a symlink to `.agents/PRD.md` and root `CONTRIBUTING.md` a symlink to `.agents/AGENTS.md`, and leave generated sites and JSON content graphs as CI-only output.
title: Inline documentation and generated documentation
status: normative
applies_to: [agents, automation, contributors]
activation: always
owners: [docs, ci]
license: MIT
---

## Inline documentation and generated documentation

### Requirement

Public source APIs MUST be documented inline.

- **TypeScript**: TSDoc on every exported public symbol in first-party packages and capabilities.
- **Rust**: `///` documentation on public items, including error/panic behavior where applicable.

Documentation MUST be generated from canonical source and architecture records. DarkFactory's documentation engine is `@darkfactory/docs`; TypeDoc may be used internally for TypeScript extraction. The `docs` block of the combined DarkFactory configuration is the only documentation configuration contract. Generated sites and JSON content graphs are CI outputs and MUST NOT be committed.

`.agents/PRD.md` is the product-documentation homepage; root `README.md` is a symlink to it and root `CONTRIBUTING.md` is a symlink to `.agents/AGENTS.md`. `.agents/plugins/df-rules/skills/**` is the canonical governance skill set, one skill per governed concern, and `.agents/ADRs.md` is the canonical current long-term note set. These discovery surfaces are never a second declaration of the same content.

The final web rendering layer is `@darkfactory/web`; docs must not maintain a second frontend or theme runtime.

### Rationale

One content graph can publish product docs, rules and notes without turning generated projections into competing authorities. Canonical records stay in their owning directories while generated indexes and supported discovery aliases make them accessible.

### Enforcement

Docs/API/projection checks consume the canonical capability-aware detection contract and first-party docs compiler. Required API surfaces build with zero required documentation warnings; every rule skill must satisfy the shared skill validator, and the root `.agents/PRD.md` alias must target the canonical product document, and generated site/JSON output must remain ignored and CI-only.

### Exceptions

Generated or intentionally private/internal symbols may be excluded only by the canonical docs/export policy.

### Change control

Presentation belongs to the shared web package; source extraction/content ownership belongs to the docs package/capabilities.

## English language consistency

### Requirement

All code, identifiers, comments, docstrings, commit messages, issues, and documentation MUST be
written in English.

### Rationale

A single written language keeps every artifact reviewable by the same audience and keeps generated
sites, logs, and issue threads internally consistent.

### Enforcement

The `hooks` capability registers three checks - `tests-touched`, `conventional-commit` and
`branch-name` - and none of them inspects language. No CI step does either, so the machine-checkable
half of this rule is currently unenforced. Human and agent review is the only enforcement that exists.

### Exceptions

Quoted verbatim user input and content whose meaning depends on another language (for example
localization fixtures).

### Change control

Machine-checkable enforcement is owned by hooks/CI; prose-language consistency remains a review invariant.

## CI readiness and verification

### Requirement

The canonical/default branch MUST remain green on its required checks. A red canonical branch is a
stop-the-line event for repository-wide delivery until restored.

A failing topic/recovery branch blocks that branch's merge and any dependent work, but does not
globally halt unrelated isolated branches whose own required checks are green.

CI MUST derive one normalized quality contract from detected packages plus applicable capabilities
and fail closed when that contract has an unresolved required gap, ambiguity or unsupported action.
Warnings are not an acceptable substitute for required test, typecheck, lint, format or documentation
coverage.

Type safety is a first-class required quality action for TypeScript packages. Every detected
first-party package/capability MUST be accounted for exactly once by an owning package action or an
explicit workspace-level action whose coverage can be proven. Incidental execution through a legacy
aggregate package does not count.

The aggregate required quality check is green only when every applicable required action for the
current head completed successfully. A required action that is missing, stale, cancelled, skipped or
neutral is not treated as proven success unless canonical configuration explicitly marks that action
not applicable before matrix construction.

CI validation MUST be read-only with respect to the delivery branch. Formatting and other
deterministic fixes happen in the governed mutation path before commit; CI reports drift rather than
pushing corrective commits.

Required checks are synchronized with branch protection and evaluated for the exact current head. A
branch may not merge while any required check or required invariant is red, missing, stale or
unevaluated.

### Rationale

A single green status is meaningful only when its underlying coverage is complete. Failing closed on
quality gaps prevents a package from escaping .dev/tests/typechecking simply because it forgot to declare a
script. Read-only CI also preserves exact-head evidence and avoids races with deterministic
orchestration.

### Enforcement

Generated/detected CI, package/capability action resolution, df check reconciliation and branch
protection enforce the required-check set. CI validates that every detected package has complete
required quality coverage before executing the matrix and rejects unresolved gaps.

### Exceptions

A quality action may be explicitly disabled/not-applicable only in the canonical repository/package
contract with a reason appropriate to that package. Absence of a script or tool is not by itself an
exception.

### Change control

Required-check ownership follows the canonical detected package/capability quality contract and
repository protection settings; no session may invent, silently drop or weaken required coverage.

## Branch and pull request workflow

### Requirement

All product changes MUST reach the protected canonical branch through a reviewed delivery branch and GitHub pull request. Direct mutation of canonical is prohibited. A bootstrap/emergency exception may change who authors the delivery branch when df itself is unavailable, but it never bypasses the PR, checks, review or merge gate.

- Branch names are lowercase, descriptive and do not depend on issue numbers.
- The repository's actual canonical/default branch is resolved dynamically; `main` is never assumed. In this repository that branch is `dev`, which is both the default and the integration branch; there is no `main` branch, and governance, workflows and `repo.dfconfig` must name `dev`, not `main`.
- Automation-authored PRs use the canonical DarkFactory GitHub App/bot identity so the human maintainer can independently review them.
- PRs remain draft while implementation/review is active and become merge-ready only through the governed gate.
- Required checks and current-base requirements must pass before merge.
- Branch protection remains enabled with the final detected/generated check contract.
- Rewrites/pushes use deterministic git owners and lease-safe expected-old-SHA semantics; blind force push is forbidden.

### Rationale

Topic branches preserve review traceability while dynamic base resolution and lease safety prevent
automation from overwriting repository history.

### Enforcement

The final git/GitHub/hook capabilities and repository protection settings enforce this contract.

### Exceptions

When the governed df delivery path itself is unavailable or is the component under repair, an
owner-authorized bootstrap/completion Request may permit a coordinator to author directly on one
dedicated PR branch. This never permits direct canonical mutation, skipping required checks/review,
or self-merging. The exception ends as soon as the governed path can represent and execute the work.

### Change control

Concrete workflow/script owners may change while production ownership converges; this rule names
behavior, not implementation file paths.

## Automated formatting and linting

### Requirement

Formatting is deterministic automation, not a review topic.

The canonical detection + capability-resolution contract determines the formatter/linter for each detected package/ecosystem. First-party TypeScript workspace packages use the canonical Biome configuration; other ecosystems use their declared/detected capability actions.

Formatting/linting commands MUST be derived from the same normalized package/capability result used by local verification and CI. Do not maintain a second workflow-specific command map.

The mutation path applies deterministic formatting before creating a commit. CI validates the resulting tree but MUST NOT asynchronously create/push formatter commits that advance an active delivery branch after the orchestrator has integrated or proven a head.

Lints are blocking where supported. Generated artifacts are excluded only by explicit canonical policy.

### Rationale

One detected quality contract keeps local mutation, graph verification and CI from disagreeing about what “formatted” or “lint clean” means. Applying formatting before commit also prevents background automation from racing lease-safe integration or invalidating exact-head evidence.

### Enforcement

Local verification, the hooks capability and generated CI consume the same action model.

### Exceptions

Unsupported/missing quality actions are diagnosed explicitly; they are not silently treated as passing.

### Change control

Formatter/tool changes are reviewed capability/package configuration changes.

## Request binding, branch cleanup and board status

### Requirement

Every delivery PR MUST explicitly bind every **active** Request it satisfies.

A PR may satisfy one Request or multiple Requests when the shared-Planning/multi-Request model proves
that every active bound Request has valid Planning/gate coverage. Epic membership or stack topology
never implies completion by itself.

When the owner deliberately consolidates tightly coupled work into one current Request, the
consolidated Request MUST first preserve the current required behavior and relevant verbatim owner
direction. Earlier duplicate Requests are then closed as historical traceability and do not need to
remain separately bound by the delivery PR.

Failures already associated with a delivery PR/Request MUST be recorded as check/run evidence and on
that bound work rather than creating a new implementation Request. A standalone unbound/default-branch
operational failure may use one deduplicated incident record when durable follow-up is required.

Merged delivery branches are cleaned up when safe. A branch with unique unrepresented recovery/stack
work is not deleted merely because another PR merged.

Request/PR/project status uses one canonical reconciliation model. The declared board
vocabulary (declared once in `repo.labels.statuses` in `repo.dfconfig`, in column order) is:

- `Backlog` — staged, not yet approved to be worked on
- `Todo` — approved and ready to be worked on (this spelling; the live label is `Todo`)
- `In Progress` — actively being worked on, no bound PR yet
- `In Review` — a ready bound PR is awaiting review/merge
- `Draft` — human-decision gated; not dispatchable until the maintainer decision/action lands
- `Done` — terminal evidence recorded

`Blocked`, `Superseded`, `Dropped` and the legacy `ToDo` spelling remain on the boards after
`Done` only until #2783 makes the projection, status labels and reconciliation honour a
declared vocabulary. Until then they are retained legacy columns, not part of the canonical
vocabulary, and no new work is placed in them: removing them earlier would orphan the items
sitting in them and canonical-seven enforcement would delete `In Review`/`Draft`/`Todo`.

A Request reaches Done only from its own terminal evidence or explicit valid shared-Planning/
multi-Request completion.

Webhook/event payloads are triggers, not authoritative lifecycle snapshots. Before mutating status,
labels, project fields, PR bindings or branch cleanup, reconciliation MUST derive the desired state
from current GitHub/runtime evidence. Delayed or out-of-order events must be idempotent and must not
roll a newer status backward.

### Rationale

Explicit current bindings preserve why a PR exists without forcing superseded duplicate issues to
remain active. Failure evidence stays attached to the work that owns it instead of fragmenting the
tracker. Treating events as triggers prevents concurrent label/project events from overwriting newer
repository truth with stale webhook state.

### Enforcement

The Request/Epic/stack/GitHub capabilities reconcile PR bindings, project status, failure evidence
and branch cleanup.

### Exceptions

None.

### Change control

Relationship semantics belong to the first-class Request/Epic/stack model, not ad-hoc PR text
parsing.

## Pull request review approval and governed merge

### Requirement

Pull requests require the final repository protection/review contract before merge.

Native GitHub review approval and the canonical authorized DarkFactory approval command grammar are both valid only when the current actor is authorized. Free-text that merely resembles approval cannot advance a gate.

Merge readiness requires:

- current-base/stack validity;
- required checks green;
- implementation review/fix clean;
- final Planning alignment;
- any required scope-amendment approval;
- official final review/merge authorization.

After merge, df deterministically reconciles bound Requests/PRs/project state and safe branch cleanup.

### Rationale

Review state and merge authority must be based on GitHub/df evidence, not model prose or workflow-specific shortcuts.

### Enforcement

GitHub/graph/Request capabilities and branch protection own this behavior.

### Exceptions

None.

### Change control

The final command registry and GitHub App identity may evolve without changing these authorization invariants.

## Capability-driven agent runtime and resilience

### Requirement

DarkFactory runs agentic work through the TypeScript df runtime, not a final Python harness registry.

- Core owns execution, routing primitives and persistence/resume; `@darkfactory/capability` owns capability discovery/loading/resolution.
- Agentic/product behaviors are versioned capabilities.
- One canonical capability implementation may generate native Pi, MCP and supported agent skill/plugin adapters.
- Pipeline stages pass explicit task kind where known; undeclared inference separates subject from required capability.
- Provider/account/model selection respects sensitivity, data-collection policy, capability requirements, quotas and capability tiers.
- Exhaustion/failure moves through the configured eligible failover chain without repeating deterministic effects.
- Every logical agent stage has one bounded elapsed-time budget across model failover and tools.
- Natural model stop is accepted; mutation truth comes from observed effects.
- Quota/provider interruption checkpoints durable state and resumes without duplicating completed effects.
- CI agent execution remains containerizable/non-root.

### Rationale

The runtime should be resilient and harness-portable without duplicating product behavior for each external agent implementation.

### Enforcement

Core/router/runtime tests plus capability adapter tests and live df-only acceptance.

### Exceptions

Previous internal runtime implementations are not compatibility targets. External compatibility exists only when the PRD explicitly promises it; otherwise old orchestration is deleted when its final owner is live.

### Change control

Provider/model/account data lives in final configuration/keychain/catalog owners; this rule defines runtime behavior only.

## Security and secrets

### Requirement

No credential, access token, refresh token, cookie, client secret or private key may be committed, logged, written to issues/PRs, included in generated docs or embedded in static web assets.

`@darkfactory/keychain` is the sole machine/runtime credential-custody owner. Other packages/capabilities declare credential requirements and receive scoped access; they do not read raw credential files, secret environment variables or OS keychains directly.

`@darkfactory/auth` separately owns human/browser GitHub App authentication and sessions. Browser bundles cannot import keychain/private-key/server-confidential code.

The web auth broker may hold only credentials required for confidential user-token exchange/refresh and is not a DarkFactory state/execution backend.

GitHub user authority and GitHub App installation authority remain distinct.

Secret-bearing recovery material remains preserved locally and blocked from publication rather than leaked or discarded.

### Rationale

Centralized custody and explicit browser/machine trust boundaries minimize secret lifetime and prevent capability/plugin code from silently widening access.

### Enforcement

Keychain and auth import-boundary, redaction and credential-flow tests exist and enforce the custody
and browser-trust boundaries above.

Two checks this rule names do not exist. No secret scan runs over repository, generated or published
content, and no browser artifact audit inspects built web output for embedded credentials.

### Exceptions

None.

### Change control

Credential names/values are never copied into rule text. Provider-specific flows belong to keychain/provider capability contracts.

## Final architecture, DRY, and deletion

### Requirement

The repository targets the current final architecture directly.

- Every concern has one final owner and one source of truth. Duplicate implementations, registries,
  state stores, config contracts, command maps and generated/manual copies are forbidden.
- Reuse or move working code when it already implements the required behavior, but delete its old
  owner once the final owner is live. Final packages MUST NOT forward implementation to a
  deletion-bound/legacy tree.
- Internal backward-compatibility, migration, parity, shadow, canary, fallback and alias layers are
  forbidden unless an **external supported contract explicitly required by `.agents/PRD.md`** needs them.
  Previous internal architecture is never a compatibility target and is not preserved "just in case".
- Delete unreachable/dead code, stale configuration, unused assets, obsolete tests, superseded docs,
  abandoned feature flags and transitional adapters instead of documenting or testing their presence.
- Abstract repeated mechanisms and invariants once at the lowest stable owner. Do not create
  speculative abstractions for one caller or hide unrelated behavior behind a generic helper merely
  to reduce line count.
- Public exports are intentional product/extension contracts. Keep internal helpers private; tests do
  not justify widening an API.
- Package/capability dependencies remain explicit and acyclic. Historical implementation belongs in
  Git/issues, not live source.

### Rationale

A small current-only architecture is easier to reason about, test and change. Compatibility code for
unsupported internal history multiplies states and slows final delivery without protecting a user
contract.

### Enforcement

`.dev/tests/packages/harness/test/ci/repository-governance.test.ts` verifies that the first-party package dependency graph
read from package manifests is closed and acyclic, and the documentation currentness check rejects
retired documentation paths and broken discovery aliases.

Neither is reachability analysis. No tool in this repository walks the source import graph, so
unreachable first-party code and source-level dependency cycles are not detected, and the duplicate
and deletion-bound ownership this rule prohibits is caught by review rather than by a check.

### Exceptions

Only an external compatibility promise explicitly present in the PRD/accepted ADRs may survive. It
must have a named owner and invariant tests; internal migration convenience is not an exception.

### Change control

Changing a final owner or adding an external compatibility promise is an architecture change and
requires the normal PRD/ADR process.

## Concurrency, atomicity, and idempotency

### Requirement

Authoritative state and external effects MUST remain correct under duplicate delivery, concurrent
execution, interruption and ambiguous transport failure.

- Serialize authoritative transitions at the identity they mutate (run, effect, account, branch,
  worktree, quota reservation, release, etc.). Check-then-act without an atomic claim/lease/CAS is not
  sufficient.
- A deterministic external effect ID may produce at most one logical mutation. Concurrent duplicates
  cannot both enter the mutation; crash recovery reconciles observed external state before retrying.
- Remote writes use expected-old-version/SHA or equivalent conditional semantics and fail closed on
  stale state.
- Mutation retries are method/effect aware. After an ambiguous write outcome, reconcile first; never
  blindly replay a non-idempotent POST/write because a transport or 5xx response failed.
- Authoritative file/state updates are crash-consistent. Multi-file logical state uses one
  generation/transaction boundary; lock recovery cannot delete a replacement owner's lock.
- Replicated state converges deterministically regardless of merge direction and represents deletion
  explicitly until it is safe to compact.
- Quota/capacity is reserved atomically before concurrent work is dispatched and settled from observed
  usage.
- Webhook/events are triggers, not authoritative snapshots; reconciliation derives desired state from
  current evidence so stale/out-of-order events cannot roll state backward.
- Concurrency, idempotency and atomicity claims are tested at the actual race/crash windows with
  simultaneous actors and fault injection.

### Rationale

Sequential happy-path tests do not prove exactly-once or crash-safe behavior. DarkFactory coordinates
remote repositories and concurrent agents, so its correctness boundary is the transaction/effect
protocol rather than a single function call.

### Enforcement

Runtime/effect-journal, git/GitHub, storage, auth/keychain, quota and release tests exercise duplicate
concurrent invocation, stale leases, ambiguous writes and injected interruption at durable boundaries.

### Exceptions

Advisory telemetry/cache data may use weaker durability only when it cannot authorize work, affect
mutation truth, consume quota authority or change reconciliation decisions, and that weaker contract
is explicit.

### Change control

New authoritative stores/effects must define identity, serialization, durable boundaries,
reconciliation and retry semantics before implementation.

## Orchestrated integration and worker isolation

### Requirement

Parallel implementation has one integration authority per delivery branch.

- The orchestrator alone advances the authoritative remote delivery branch and owns integration.
- Parallel workers use isolated local worktrees/branches with explicit prerequisites and disjoint
  subsystem/path ownership. They do not create competing remote delivery branches/PRs or mutate the
  integration branch.
- Shared integration surfaces (root manifests/lockfiles, package export maps, workflow/config,
  PRD/PLAN/rules/docs and generated projections) stay orchestrator-owned unless one non-overlapping
  edit is explicitly delegated.
- Workers return a coherent commit SHA, changed-file set, targeted verification and assumptions.
  The orchestrator integrates those commits in dependency order, resolves shared files semantically
  and re-runs affected gates.
- A dependent lane starts only after the interface it consumes is integrated and verified on the
  authoritative branch. Do not parallelize across unsettled shared interfaces.
- Keep coherent Conventional Commit boundaries. One delivery PR does not justify one opaque commit.
- CI is read-only on delivery branches; background automation does not race the orchestrator by
  pushing formatter/fix commits.
- Each implementation gate records exact-head evidence before downstream work treats it as satisfied.

### Rationale

Parallelism is useful only when ownership and integration are deterministic. A single remote writer
plus isolated workers prevents lost updates, shared-file races and evidence attached to obsolete
heads.

### Enforcement

Worktree/branch ownership, lease-safe git mutation, commit/evidence handoff, exact-head CI and final
alignment enforce the integration model.

### Exceptions

A human may explicitly transfer integration authority, but there is still only one active integration
owner for a delivery branch at a time.

### Change control

The concrete worker implementation may change; single integration authority, isolation and
exact-head evidence are invariants.

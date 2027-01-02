# DarkFactory as a DockFlow plugin

Request: issue #2812 (verbatim record there). DockFlow side:
marius-patrik/DockFlow#1983.

## Shape

- Work stays in this repo. DockFlow consumes it as a git submodule
  in its plugins directory, under the name darkfactory. That path
  lives in the DockFlow repository, not this one.
- The one canonical contract is the OpenAPI document in DockFlow's
  SDK package, which likewise lives in the DockFlow repository.
  The clap CLI (`crates/darkfactory-cli`), the axum adapter
  (`crates/darkfactory-server`), DockFlow tRPC-OpenAPI
  procedures, and the DockFlow client panel derive from that one
  operation set. A hand-maintained parallel list is a second
  definition and the design is wrong.
- `crates/darkfactory-core` holds the operation registry plus the
  `HarnessPort` and `KeychainPort` traits.

## Extraction

Harness (`packages/harness`: board, ci, graph, hooks, identities,
install, limits, models, pipeline, providers, release, router,
secrets, settings, workspace) and keychain (`packages/keychain`:
credentials, oauth, os-keychain, vault, import, github-app) are
already separate packages. Extraction means putting them behind
the ports so the host supplies implementations: DockFlow's agent
plugin for the harness, DockFlow's keychain plugin for the
keychain. Secret values never cross the keychain port; only
handles and sign/verify operations do. Secret-to-server is
refused; local challenge signing only.

## Parity rule

An operation is ported only when the same input produces the same
output from the TypeScript implementation and the Rust one,
compared in CI. Until then the Rust surface returns a named
`not_ported` refusal (CLI exit 2, HTTP 501) naming the current
TypeScript owner. No silent stub success.

## Losses / not yet

- Every operation in the first slice is `not_ported`; this slice is
  the contract, ports, CLI, and adapter skeleton only.
- Harness and keychain implementations behind the ports, the
  DockFlow side, and Patrik's architecture decisions (submodule
  shape, harness scope, axum daemon meaning, OpenAPI shape, shared
  home) are not done and not prejudged here.

## Feature inventory

Every leaf command path the current TypeScript `df` CLI dispatches
maps to exactly one operation in the registry in
`crates/darkfactory-core`, or to a named loss below. That is
73 commands with operations and 8 named losses;
`df doctor identities` is the explicit spelling of bare
`df doctor` and shares its operation, and `--help`, `-h`, and
`--version` are aliases of `help` and `version`. Parent names
(`account`, `ci`, `graph`, `plugin`, `secrets`, `workspace`,
`operator`, `ci screenshots`) dispatch only to their subcommands
and are not leaf commands. Every operation is `not_ported` until
parity is proven per operation; an inventory entry is not a port.

The registry test derives the dispatched command list from the
TypeScript dispatch sources (`apps/cli/src/cli.ts`,
`apps/cli/src/ci.ts`, `apps/cli/src/operator.ts`,
`packages/harness/src/pipeline/main.ts`,
`packages/harness/src/secrets/cli.ts`,
`packages/harness/src/workspace/cli.ts`, and
`packages/plugins/src/cli.ts`) and fails if a command exists
without exactly one operation or named loss, or if an operation
names a command that no longer exists. One limit is named rather
than hidden: capability-contributed commands are registered at
runtime through `apps/cli/src/registry.ts`, which the current
`df` entry point does not wire in, so no capability command is
part of today's dispatched surface; if that wiring lands, the
derivation must learn to enumerate it.

Operations with no current CLI command, kept from the first
slice: `health`, `operations.list`, `ci.run`, `board.sync`, `pipeline.run`, `release.cut`, `config.materialize`, `keychain.sign`, `keychain.verify`.

| `df` command | Operation / loss | Current TS owner / reason |
|---|---|---|
| `df chat` | `chat` | `packages/harness/src/harness` |
| `df tui` | `tui` | `apps/cli/src/operator.ts` |
| `df version` | `version` | `packages/harness/src/install` |
| `df install` | `install` | `packages/harness/src/install` |
| `df update` | `update` | `packages/harness/src/install` |
| `df providers` | `providers` | `packages/harness/src/providers` |
| `df models` | `models` | `packages/harness/src/models` |
| `df accounts` | `accounts` | `packages/keychain` |
| `df limits` | `limits` | `packages/harness/src/limits` |
| `df limits clear` | `limits.clear` | `packages/harness/src/limits` |
| `df quota` | `quota` | `packages/harness/src/limits` |
| `df resume` | `resume` | `packages/harness/src/limits` |
| `df report-failure` | `report-failure` | `packages/github/src/ci` |
| `df submodules` | `submodules` | `packages/harness/src/workspace` |
| `df license` | `license` | `packages/github/src/ci` |
| `df route` | `route` | `packages/harness/src/router` |
| `df account set` | `account.set` | `packages/keychain` |
| `df account import` | `account.import` | `packages/keychain/src/import` |
| `df account borrow` | `account.borrow` | `packages/keychain` |
| `df account export` | `account.export` | `packages/keychain` |
| `df account load` | `account.load` | `packages/keychain` |
| `df login` | `login` | `packages/keychain/src/login.ts` |
| `df logout` | `logout` | `packages/keychain` |
| `df ask` | `ask` | `packages/harness/src/harness` |
| `df run` | `run` | `packages/harness/src/harness` |
| `df doctor` | `doctor` | `packages/harness/src/identities` |
| `df graph validate` | `graph.validate` | `packages/harness/src/graph` |
| `df graph plan` | `graph.plan` | `packages/harness/src/graph` |
| `df graph dispatch` | `graph.dispatch` | `packages/harness/src/graph` |
| `df plugin list` | `plugin.list` | `packages/plugins` |
| `df plugin describe` | `plugin.describe` | `packages/plugins` |
| `df plugin validate` | `plugin.validate` | `packages/plugins` |
| `df ci native-config` | `ci.native-config` | `apps/cli/src/ci.ts` |
| `df ci matrix` | `ci.matrix` | `packages/harness/src/ci` |
| `df ci quality` | `ci.quality` | `apps/cli/src/ci.ts` |
| `df ci install` | `ci.install` | `apps/cli/src/ci.ts` |
| `df ci update` | `ci.update` | `apps/cli/src/ci.ts` |
| `df ci status` | `ci.status` | `apps/cli/src/ci.ts` |
| `df ci runs` | `ci.runs` | `apps/cli/src/ci.ts` |
| `df ci logs` | `ci.logs` | `apps/cli/src/ci.ts` |
| `df ci rerun` | `ci.rerun` | `apps/cli/src/ci.ts` |
| `df ci protect` | `ci.protect` | `apps/cli/src/ci.ts` |
| `df ci screenshots publish` | `ci.screenshots.publish` | `apps/cli/src/ci.ts` |
| `df ci screenshots canonical` | `ci.screenshots.canonical` | `apps/cli/src/ci.ts` |
| `df ci doctor` | `ci.doctor` | `apps/cli/src/ci.ts` |
| `df secrets init` | `secrets.init` | `packages/harness/src/secrets` |
| `df secrets import-key` | `secrets.import-key` | `packages/harness/src/secrets` |
| `df secrets export-key` | `secrets.export-key` | `packages/harness/src/secrets` |
| `df secrets set` | `secrets.set` | `packages/harness/src/secrets` |
| `df secrets get` | `secrets.get` | `packages/harness/src/secrets` |
| `df secrets list` | `secrets.list` | `packages/harness/src/secrets` |
| `df secrets rm` | `secrets.rm` | `packages/harness/src/secrets` |
| `df secrets sync` | `secrets.sync` | `packages/harness/src/secrets` |
| `df secrets push` | `secrets.push` | `packages/harness/src/secrets` |
| `df secrets doctor` | `secrets.doctor` | `packages/harness/src/secrets` |
| `df workspace status` | `workspace.status` | `packages/harness/src/workspace` |
| `df workspace diff` | `workspace.diff` | `packages/harness/src/workspace` |
| `df workspace log` | `workspace.log` | `packages/harness/src/workspace` |
| `df workspace fetch` | `workspace.fetch` | `packages/harness/src/workspace` |
| `df workspace continue` | `workspace.continue` | `packages/harness/src/workspace` |
| `df workspace abort` | `workspace.abort` | `packages/harness/src/workspace` |
| `df operator list` | `operator.list` | `apps/cli/src/operator.ts` |
| `df operator inspect` | `operator.inspect` | `apps/cli/src/operator.ts` |
| `df operator checks` | `operator.checks` | `apps/cli/src/operator.ts` |
| `df dispatch` | `dispatch` | `packages/harness/src/pipeline` |
| `df interpret` | `interpret` | `packages/harness/src/pipeline` |
| `df plan` | `plan` | `packages/harness/src/pipeline` |
| `df implement` | `implement` | `packages/harness/src/pipeline` |
| `df self-review` | `self-review` | `packages/harness/src/pipeline` |
| `df self-review-fix` | `self-review-fix` | `packages/harness/src/pipeline` |
| `df plan-alignment` | `plan-alignment` | `packages/harness/src/pipeline` |
| `df respond` | `respond` | `packages/harness/src/pipeline` |
| `df token-refresh` | `token-refresh` | `packages/harness/src/pipeline` |
| `df help` | loss | clap derives help (aliases --help and -h, at every level); not an operation |
| `df operator help` | loss | clap derives help; not an operation |
| `df __packaging-smoke` | loss | internal packaging smoke for the released binary; not a user operation, stays a TS/binary check |
| `df operator approve` | loss | already refused in TS: operator lifecycle mutations are blocked, read-only surface |
| `df operator cancel` | loss | already refused in TS: operator lifecycle mutations are blocked, read-only surface |
| `df operator retry` | loss | already refused in TS: operator lifecycle mutations are blocked, read-only surface |
| `df operator restart` | loss | already refused in TS: operator lifecycle mutations are blocked, read-only surface |
| `df operator recover` | loss | already refused in TS: operator lifecycle mutations are blocked, read-only surface |

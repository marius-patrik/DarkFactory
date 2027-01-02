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
- Full feature inventory mapping every current `df` command to one
  operation (or a named loss) is the next contract row on #2812.

//! DarkFactory core ports for the DockFlow plugin port.
//!
//! The one canonical contract is the OpenAPI document in DockFlow's
//! SDK package. Operation ids here mirror that document exactly;
//! the clap CLI, the axum adapter, DockFlow tRPC-OpenAPI procedures,
//! and the client panel all derive from the same operation set.
//! No hand-maintained parallel command or route list may exist.
//!
//! Harness and keychain are extracted behind ports so the host
//! (DockFlow) supplies implementations: its agent harness and its
//! keychain plugin. Secret values never cross the keychain port;
//! only handles/references and sign/verify-style operations do.

use serde::Serialize;

/// One DarkFactory operation, as named in the OpenAPI document.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct Operation {
    pub id: &'static str,
    pub summary: &'static str,
    /// Owning current TypeScript package until parity is proven.
    pub ts_owner: &'static str,
    /// The current `df` command path this operation inventories
    /// (for example `account set`), or `None` for an operation with
    /// no current CLI command. The id of a CLI operation is its
    /// command path with spaces replaced by dots.
    pub df_command: Option<&'static str>,
}

/// A current `df` command path that is deliberately not an
/// operation, with the reason. Named, never silently dropped.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct CommandLoss {
    pub command: &'static str,
    pub reason: &'static str,
}

/// Canonical operation set: the complete feature inventory of the
/// current `df` CLI surface (every leaf command path dispatched by
/// the TypeScript CLI maps to exactly one operation here, or to a
/// named entry in [`COMMAND_LOSSES`]), plus the operations that
/// have no current CLI command. The inventory test below derives
/// the command list from the TypeScript dispatch sources, so a new
/// `df` command without an operation or a named loss fails CI.
pub const OPERATIONS: &[Operation] = &[
    Operation {
        id: "chat",
        summary: "Interactive chat session (also bare df)",
        ts_owner: "packages/harness/src/harness",
        df_command: Some("chat"),
    },
    Operation {
        id: "tui",
        summary: "Interactive operator dashboard",
        ts_owner: "apps/cli/src/operator.ts",
        df_command: Some("tui"),
    },
    Operation {
        id: "version",
        summary: "Installed release version (alias --version)",
        ts_owner: "packages/harness/src/install",
        df_command: Some("version"),
    },
    Operation {
        id: "install",
        summary: "Install latest verified stable release",
        ts_owner: "packages/harness/src/install",
        df_command: Some("install"),
    },
    Operation {
        id: "update",
        summary: "Update managed release",
        ts_owner: "packages/harness/src/install",
        df_command: Some("update"),
    },
    Operation {
        id: "providers",
        summary: "List providers",
        ts_owner: "packages/harness/src/providers",
        df_command: Some("providers"),
    },
    Operation {
        id: "models",
        summary: "List models",
        ts_owner: "packages/harness/src/models",
        df_command: Some("models"),
    },
    Operation {
        id: "accounts",
        summary: "List credential accounts (metadata only)",
        ts_owner: "packages/keychain",
        df_command: Some("accounts"),
    },
    Operation {
        id: "limits",
        summary: "List active limits",
        ts_owner: "packages/harness/src/limits",
        df_command: Some("limits"),
    },
    Operation {
        id: "limits.clear",
        summary: "Clear limit entries by selector",
        ts_owner: "packages/harness/src/limits",
        df_command: Some("limits clear"),
    },
    Operation {
        id: "quota",
        summary: "Provider/account/model quota report",
        ts_owner: "packages/harness/src/limits",
        df_command: Some("quota"),
    },
    Operation {
        id: "resume",
        summary: "Resume quota-blocked runs",
        ts_owner: "packages/harness/src/limits",
        df_command: Some("resume"),
    },
    Operation {
        id: "report-failure",
        summary: "File or close the failure issue for a run",
        ts_owner: "packages/github/src/ci",
        df_command: Some("report-failure"),
    },
    Operation {
        id: "submodules",
        summary: "Pin and advance super-repository submodules",
        ts_owner: "packages/harness/src/workspace",
        df_command: Some("submodules"),
    },
    Operation {
        id: "license",
        summary: "Materialise LICENSE from manifest declaration",
        ts_owner: "packages/github/src/ci",
        df_command: Some("license"),
    },
    Operation {
        id: "route",
        summary: "Resolve routing for a prompt",
        ts_owner: "packages/harness/src/router",
        df_command: Some("route"),
    },
    Operation {
        id: "account.set",
        summary: "Set an account credential slot (value via stdin or vault)",
        ts_owner: "packages/keychain",
        df_command: Some("account set"),
    },
    Operation {
        id: "account.import",
        summary: "Import an account from another CLI",
        ts_owner: "packages/keychain/src/import",
        df_command: Some("account import"),
    },
    Operation {
        id: "account.borrow",
        summary: "Borrow an account credential from its source CLI",
        ts_owner: "packages/keychain",
        df_command: Some("account borrow"),
    },
    Operation {
        id: "account.export",
        summary: "Export an encrypted account envelope",
        ts_owner: "packages/keychain",
        df_command: Some("account export"),
    },
    Operation {
        id: "account.load",
        summary: "Load an encrypted account envelope from env",
        ts_owner: "packages/keychain",
        df_command: Some("account load"),
    },
    Operation {
        id: "login",
        summary: "Log in to a provider account",
        ts_owner: "packages/keychain/src/login.ts",
        df_command: Some("login"),
    },
    Operation {
        id: "logout",
        summary: "Delete a provider account",
        ts_owner: "packages/keychain",
        df_command: Some("logout"),
    },
    Operation {
        id: "ask",
        summary: "Ask one question via routed model",
        ts_owner: "packages/harness/src/harness",
        df_command: Some("ask"),
    },
    Operation {
        id: "run",
        summary: "Run one prompt headlessly",
        ts_owner: "packages/harness/src/harness",
        df_command: Some("run"),
    },
    Operation {
        id: "doctor",
        summary: "Doctor checks (identities; bare or explicit)",
        ts_owner: "packages/harness/src/identities",
        df_command: Some("doctor"),
    },
    Operation {
        id: "graph.validate",
        summary: "Validate a workflow graph",
        ts_owner: "packages/harness/src/graph",
        df_command: Some("graph validate"),
    },
    Operation {
        id: "graph.plan",
        summary: "Plan graph actions for an event/state",
        ts_owner: "packages/harness/src/graph",
        df_command: Some("graph plan"),
    },
    Operation {
        id: "graph.dispatch",
        summary: "Dispatch a graph event",
        ts_owner: "packages/harness/src/graph",
        df_command: Some("graph dispatch"),
    },
    Operation {
        id: "plugin.list",
        summary: "List agent plugins",
        ts_owner: "packages/plugins",
        df_command: Some("plugin list"),
    },
    Operation {
        id: "plugin.describe",
        summary: "Describe one agent plugin",
        ts_owner: "packages/plugins",
        df_command: Some("plugin describe"),
    },
    Operation {
        id: "plugin.validate",
        summary: "Validate agent plugins",
        ts_owner: "packages/plugins",
        df_command: Some("plugin validate"),
    },
    Operation {
        id: "ci.native-config",
        summary: "Materialize native config projections",
        ts_owner: "apps/cli/src/ci.ts",
        df_command: Some("ci native-config"),
    },
    Operation {
        id: "ci.matrix",
        summary: "Resolve CI matrix for a repo",
        ts_owner: "packages/harness/src/ci",
        df_command: Some("ci matrix"),
    },
    Operation {
        id: "ci.quality",
        summary: "Run CI quality actions",
        ts_owner: "apps/cli/src/ci.ts",
        df_command: Some("ci quality"),
    },
    Operation {
        id: "ci.install",
        summary: "Install CI into a repo",
        ts_owner: "apps/cli/src/ci.ts",
        df_command: Some("ci install"),
    },
    Operation {
        id: "ci.update",
        summary: "Update CI in a repo",
        ts_owner: "apps/cli/src/ci.ts",
        df_command: Some("ci update"),
    },
    Operation {
        id: "ci.status",
        summary: "CI status for a PR or ref",
        ts_owner: "apps/cli/src/ci.ts",
        df_command: Some("ci status"),
    },
    Operation {
        id: "ci.runs",
        summary: "List CI runs",
        ts_owner: "apps/cli/src/ci.ts",
        df_command: Some("ci runs"),
    },
    Operation {
        id: "ci.logs",
        summary: "Show CI run logs",
        ts_owner: "apps/cli/src/ci.ts",
        df_command: Some("ci logs"),
    },
    Operation {
        id: "ci.rerun",
        summary: "Rerun a CI run",
        ts_owner: "apps/cli/src/ci.ts",
        df_command: Some("ci rerun"),
    },
    Operation {
        id: "ci.protect",
        summary: "Apply required status checks",
        ts_owner: "apps/cli/src/ci.ts",
        df_command: Some("ci protect"),
    },
    Operation {
        id: "ci.screenshots.publish",
        summary: "Publish PR screenshot comment (head untouched)",
        ts_owner: "apps/cli/src/ci.ts",
        df_command: Some("ci screenshots publish"),
    },
    Operation {
        id: "ci.screenshots.canonical",
        summary: "Open canonical-screenshots PR",
        ts_owner: "apps/cli/src/ci.ts",
        df_command: Some("ci screenshots canonical"),
    },
    Operation {
        id: "ci.doctor",
        summary: "CI installation doctor",
        ts_owner: "apps/cli/src/ci.ts",
        df_command: Some("ci doctor"),
    },
    Operation {
        id: "secrets.init",
        summary: "Initialise the secrets vault",
        ts_owner: "packages/harness/src/secrets",
        df_command: Some("secrets init"),
    },
    Operation {
        id: "secrets.import-key",
        summary: "Import the vault key",
        ts_owner: "packages/harness/src/secrets",
        df_command: Some("secrets import-key"),
    },
    Operation {
        id: "secrets.export-key",
        summary: "Export the vault key",
        ts_owner: "packages/harness/src/secrets",
        df_command: Some("secrets export-key"),
    },
    Operation {
        id: "secrets.set",
        summary: "Set a vault secret",
        ts_owner: "packages/harness/src/secrets",
        df_command: Some("secrets set"),
    },
    Operation {
        id: "secrets.get",
        summary: "Get a vault secret (reveal is explicit)",
        ts_owner: "packages/harness/src/secrets",
        df_command: Some("secrets get"),
    },
    Operation {
        id: "secrets.list",
        summary: "List vault secret names",
        ts_owner: "packages/harness/src/secrets",
        df_command: Some("secrets list"),
    },
    Operation {
        id: "secrets.rm",
        summary: "Remove a vault secret",
        ts_owner: "packages/harness/src/secrets",
        df_command: Some("secrets rm"),
    },
    Operation {
        id: "secrets.sync",
        summary: "Sync vault secrets",
        ts_owner: "packages/harness/src/secrets",
        df_command: Some("secrets sync"),
    },
    Operation {
        id: "secrets.push",
        summary: "Push secrets to a GitHub repo",
        ts_owner: "packages/harness/src/secrets",
        df_command: Some("secrets push"),
    },
    Operation {
        id: "secrets.doctor",
        summary: "Secrets vault doctor",
        ts_owner: "packages/harness/src/secrets",
        df_command: Some("secrets doctor"),
    },
    Operation {
        id: "workspace.status",
        summary: "Workspace git status",
        ts_owner: "packages/harness/src/workspace",
        df_command: Some("workspace status"),
    },
    Operation {
        id: "workspace.diff",
        summary: "Workspace git diff",
        ts_owner: "packages/harness/src/workspace",
        df_command: Some("workspace diff"),
    },
    Operation {
        id: "workspace.log",
        summary: "Workspace git log",
        ts_owner: "packages/harness/src/workspace",
        df_command: Some("workspace log"),
    },
    Operation {
        id: "workspace.fetch",
        summary: "Fetch workspace upstream",
        ts_owner: "packages/harness/src/workspace",
        df_command: Some("workspace fetch"),
    },
    Operation {
        id: "workspace.continue",
        summary: "Continue a workspace operation",
        ts_owner: "packages/harness/src/workspace",
        df_command: Some("workspace continue"),
    },
    Operation {
        id: "workspace.abort",
        summary: "Abort a workspace operation",
        ts_owner: "packages/harness/src/workspace",
        df_command: Some("workspace abort"),
    },
    Operation {
        id: "operator.list",
        summary: "List operator requests (also bare df operator)",
        ts_owner: "apps/cli/src/operator.ts",
        df_command: Some("operator list"),
    },
    Operation {
        id: "operator.inspect",
        summary: "Inspect one operator request",
        ts_owner: "apps/cli/src/operator.ts",
        df_command: Some("operator inspect"),
    },
    Operation {
        id: "operator.checks",
        summary: "Checks for one operator request",
        ts_owner: "apps/cli/src/operator.ts",
        df_command: Some("operator checks"),
    },
    Operation {
        id: "dispatch",
        summary: "Runner: dispatch a pipeline event",
        ts_owner: "packages/harness/src/pipeline",
        df_command: Some("dispatch"),
    },
    Operation {
        id: "interpret",
        summary: "Runner: interpret a request",
        ts_owner: "packages/harness/src/pipeline",
        df_command: Some("interpret"),
    },
    Operation {
        id: "plan",
        summary: "Runner: plan a request",
        ts_owner: "packages/harness/src/pipeline",
        df_command: Some("plan"),
    },
    Operation {
        id: "implement",
        summary: "Runner: implement a plan",
        ts_owner: "packages/harness/src/pipeline",
        df_command: Some("implement"),
    },
    Operation {
        id: "self-review",
        summary: "Runner: self-review iteration",
        ts_owner: "packages/harness/src/pipeline",
        df_command: Some("self-review"),
    },
    Operation {
        id: "self-review-fix",
        summary: "Runner: fix self-review findings",
        ts_owner: "packages/harness/src/pipeline",
        df_command: Some("self-review-fix"),
    },
    Operation {
        id: "plan-alignment",
        summary: "Runner: check plan alignment",
        ts_owner: "packages/harness/src/pipeline",
        df_command: Some("plan-alignment"),
    },
    Operation {
        id: "respond",
        summary: "Runner: respond to a comment",
        ts_owner: "packages/harness/src/pipeline",
        df_command: Some("respond"),
    },
    Operation {
        id: "token-refresh",
        summary: "Runner: refresh account tokens",
        ts_owner: "packages/harness/src/pipeline",
        df_command: Some("token-refresh"),
    },
    Operation {
        id: "health",
        summary: "Service health",
        ts_owner: "packages/harness",
        df_command: None,
    },
    Operation {
        id: "operations.list",
        summary: "List operations",
        ts_owner: "packages/protocol",
        df_command: None,
    },
    Operation {
        id: "ci.run",
        summary: "Run one CI action",
        ts_owner: "packages/harness/src/ci",
        df_command: None,
    },
    Operation {
        id: "board.sync",
        summary: "Sync project board state",
        ts_owner: "packages/harness/src/board",
        df_command: None,
    },
    Operation {
        id: "pipeline.run",
        summary: "Run a pipeline",
        ts_owner: "packages/harness/src/pipeline",
        df_command: None,
    },
    Operation {
        id: "release.cut",
        summary: "Cut a release",
        ts_owner: "packages/harness/src/release",
        df_command: None,
    },
    Operation {
        id: "config.materialize",
        summary: "Materialize dfconfig projections",
        ts_owner: "packages/protocol",
        df_command: None,
    },
    Operation {
        id: "keychain.sign",
        summary: "Sign a challenge with a keychain handle",
        ts_owner: "packages/keychain",
        df_command: None,
    },
    Operation {
        id: "keychain.verify",
        summary: "Verify a signature for a keychain handle",
        ts_owner: "packages/keychain",
        df_command: None,
    },
];

/// Current `df` command paths that are not operations, with reasons.
pub const COMMAND_LOSSES: &[CommandLoss] = &[
    CommandLoss {
        command: "help",
        reason: "clap derives help (aliases --help and -h, at every level); not an operation",
    },
    CommandLoss {
        command: "operator help",
        reason: "clap derives help; not an operation",
    },
    CommandLoss {
        command: "__packaging-smoke",
        reason: "internal packaging smoke for the released binary; not a user operation, stays a TS/binary check",
    },
    CommandLoss {
        command: "operator approve",
        reason: "already refused in TS: operator lifecycle mutations are blocked, read-only surface",
    },
    CommandLoss {
        command: "operator cancel",
        reason: "already refused in TS: operator lifecycle mutations are blocked, read-only surface",
    },
    CommandLoss {
        command: "operator retry",
        reason: "already refused in TS: operator lifecycle mutations are blocked, read-only surface",
    },
    CommandLoss {
        command: "operator restart",
        reason: "already refused in TS: operator lifecycle mutations are blocked, read-only surface",
    },
    CommandLoss {
        command: "operator recover",
        reason: "already refused in TS: operator lifecycle mutations are blocked, read-only surface",
    },
];

pub fn operation(id: &str) -> Option<&'static Operation> {
    OPERATIONS.iter().find(|op| op.id == id)
}

/// Error returned for an operation that is not ported yet.
/// A named refusal, never a silent stub success.
#[derive(Debug, Clone, Serialize)]
pub struct NotPorted {
    pub operation: String,
    pub ts_owner: String,
    pub error: &'static str,
}

impl NotPorted {
    pub fn new(op: &Operation) -> Self {
        Self {
            operation: op.id.to_string(),
            ts_owner: op.ts_owner.to_string(),
            error: "not_ported",
        }
    }
}

/// Host-supplied agent harness. DockFlow implements this with its
/// agent plugin; standalone DarkFactory implements it locally.
pub trait HarnessPort: Send + Sync {
    fn name(&self) -> &str;
}

/// Host-supplied keychain. DockFlow implements this with its
/// keychain plugin. Secret values never cross this port.
pub trait KeychainPort: Send + Sync {
    fn name(&self) -> &str;
    /// Sign `challenge` with the key behind `handle`.
    /// Returns the signature only; the secret never leaves the host.
    fn sign(&self, handle: &str, challenge: &[u8]) -> Result<Vec<u8>, NotPorted>;
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeSet;

    // The command inventory is derived from the TypeScript dispatch
    // sources themselves, never from a hand-maintained copy: adding
    // a `df` command in TS without an operation (or a named loss)
    // here fails this test, and an operation naming a command that
    // no longer exists fails it too.
    const CLI_TS: &str = include_str!("../../../apps/cli/src/cli.ts");
    const CI_TS: &str = include_str!("../../../apps/cli/src/ci.ts");
    const OPERATOR_TS: &str = include_str!("../../../apps/cli/src/operator.ts");
    const PIPELINE_MAIN_TS: &str = include_str!("../../../packages/harness/src/pipeline/main.ts");
    const SECRETS_CLI_TS: &str = include_str!("../../../packages/harness/src/secrets/cli.ts");
    const WORKSPACE_CLI_TS: &str = include_str!("../../../packages/harness/src/workspace/cli.ts");
    const PLUGIN_CLI_TS: &str = include_str!("../../../packages/plugins/src/cli.ts");

    fn slice_between<'a>(src: &'a str, start: &str, end: &str) -> &'a str {
        let from = src
            .find(start)
            .unwrap_or_else(|| panic!("marker {start:?}"));
        let rest = &src[from..];
        let to = rest.find(end).unwrap_or_else(|| panic!("marker {end:?}"));
        &rest[..to]
    }

    /// String literals immediately following each `marker` occurrence,
    /// e.g. `case "matrix"` with marker `case `.
    fn literals_after(src: &str, marker: &str) -> Vec<String> {
        let mut out = Vec::new();
        let mut rest = src;
        while let Some(at) = rest.find(marker) {
            rest = &rest[at + marker.len()..];
            if let Some(quoted) = rest.strip_prefix('"') {
                if let Some(end) = quoted.find('"') {
                    out.push(quoted[..end].to_string());
                    rest = &quoted[end..];
                }
            }
        }
        out
    }

    /// Every string literal in a slice (for declared arrays).
    fn all_literals(src: &str) -> Vec<String> {
        let mut out = Vec::new();
        let mut rest = src;
        while let Some(at) = rest.find('"') {
            rest = &rest[at + 1..];
            if let Some(end) = rest.find('"') {
                out.push(rest[..end].to_string());
                rest = &rest[end + 1..];
            } else {
                break;
            }
        }
        out
    }

    fn prefixed(parent: &str, subs: Vec<String>) -> Vec<String> {
        subs.into_iter()
            .map(|sub| format!("{parent} {sub}"))
            .collect()
    }

    /// Every leaf `df` command path the TS CLI dispatches.
    fn dispatched_commands() -> BTreeSet<String> {
        let mut commands = BTreeSet::new();
        let main = slice_between(
            CLI_TS,
            "export async function main",
            "export function exitCodeFor",
        );
        // Pre-switch dispatch: args[0] === "..." (operator, tui,
        // --version, version, install, update, graph) plus the
        // help alias list. Parents (operator, graph) are expanded
        // from their own dispatch below; --version/--help/-h are
        // aliases of version/help, not separate commands.
        for name in literals_after(main, "args[0] === ") {
            if !matches!(name.as_str(), "operator" | "graph" | "--version") {
                commands.insert(name);
            }
        }
        commands.insert("help".to_string());
        // Main switch. Parents with subcommands are expanded below.
        let switch = slice_between(main, "switch (command)", "default:");
        for name in literals_after(switch, "case ") {
            if !matches!(
                name.as_str(),
                "account" | "ci" | "plugin" | "secrets" | "workspace" | "help" | "--help" | "-h"
            ) {
                commands.insert(name);
            }
        }
        // Subcommand dispatch, each from its owning source.
        commands.extend(prefixed("account", literals_after(main, "args[1] === ")));
        let graph = slice_between(
            CLI_TS,
            "async function graphCommand",
            "async function doctorCommand",
        );
        let mut graph_subs = literals_after(graph, "subcommand === ");
        graph_subs.extend(literals_after(graph, "subcommand !== "));
        commands.extend(prefixed("graph", graph_subs));
        let limits = slice_between(
            CLI_TS,
            "async function limitsCommand",
            "async function chatCommand",
        );
        commands.extend(prefixed("limits", literals_after(limits, "args[0] === ")));
        let doctor = slice_between(
            CLI_TS,
            "async function doctorCommand",
            "async function secretsCli",
        );
        commands.extend(prefixed("doctor", literals_after(doctor, "check === ")));
        let runner = slice_between(
            PIPELINE_MAIN_TS,
            "export const RUNNER_COMMANDS = [",
            "] as const",
        );
        commands.extend(all_literals(runner));
        let mut ci_subs = literals_after(CI_TS, "case ");
        ci_subs.retain(|name| name != "screenshots");
        commands.extend(prefixed("ci", ci_subs));
        commands.extend(prefixed(
            "ci screenshots",
            literals_after(CI_TS, "action === "),
        ));
        let mut operator_subs = literals_after(OPERATOR_TS, "parsed.command === ");
        operator_subs.extend(literals_after(OPERATOR_TS, "parsed.command !== "));
        let refused = slice_between(OPERATOR_TS, "if ([", "].includes(parsed.command))");
        operator_subs.extend(all_literals(refused));
        commands.extend(prefixed("operator", operator_subs));
        commands.extend(prefixed("secrets", literals_after(SECRETS_CLI_TS, "case ")));
        commands.extend(prefixed(
            "workspace",
            literals_after(WORKSPACE_CLI_TS, ".command("),
        ));
        commands.extend(prefixed("plugin", literals_after(PLUGIN_CLI_TS, "case ")));
        commands
    }

    #[test]
    fn operation_ids_are_unique() {
        let mut ids: Vec<&str> = OPERATIONS.iter().map(|op| op.id).collect();
        ids.sort_unstable();
        ids.dedup();
        assert_eq!(ids.len(), OPERATIONS.len());
    }

    #[test]
    fn every_df_command_has_exactly_one_operation_or_named_loss() {
        let dispatched = dispatched_commands();
        assert!(!dispatched.is_empty());
        // `df doctor identities` is the explicit spelling of the
        // bare `df doctor` command; one operation covers both.
        let aliases: BTreeSet<&str> = ["doctor identities"].into_iter().collect();
        for command in &dispatched {
            if aliases.contains(command.as_str()) {
                continue;
            }
            let ops = OPERATIONS
                .iter()
                .filter(|op| op.df_command == Some(command.as_str()))
                .count();
            let losses = COMMAND_LOSSES
                .iter()
                .filter(|loss| loss.command == command.as_str())
                .count();
            assert_eq!(
                ops + losses,
                1,
                "df command {command:?} must map to exactly one operation or named loss, found {ops} operations and {losses} losses"
            );
        }
        // Reverse: no operation or loss may name a command the TS
        // CLI no longer dispatches, and CLI operation ids are the
        // command path with spaces replaced by dots.
        for op in OPERATIONS {
            if let Some(command) = op.df_command {
                assert!(
                    dispatched.contains(command),
                    "operation {} names df command {command:?} which the TS CLI does not dispatch",
                    op.id
                );
                assert_eq!(op.id, command.replace(' ', "."));
            }
        }
        for loss in COMMAND_LOSSES {
            assert!(
                dispatched.contains(loss.command),
                "loss {:?} is not a dispatched df command",
                loss.command
            );
            assert!(!loss.reason.is_empty());
        }
        let mapped = OPERATIONS
            .iter()
            .filter(|op| op.df_command.is_some())
            .count()
            + COMMAND_LOSSES.len()
            + aliases.len();
        assert_eq!(mapped, dispatched.len());
    }
}

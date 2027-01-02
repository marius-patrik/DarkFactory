//! DarkFactory core ports for the DockFlow plugin port.
//!
//! The one canonical contract is the OpenAPI document in DockFlow
//! `packages/sdk`. Operation ids here mirror that document exactly;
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
}

/// Canonical operation set for the first port slice. Every current
/// `df` capability must land here as exactly one operation, or be
/// named as a loss in `docs/plugin-port.md`.
pub const OPERATIONS: &[Operation] = &[
    Operation {
        id: "health",
        summary: "Service health",
        ts_owner: "packages/harness",
    },
    Operation {
        id: "operations.list",
        summary: "List operations",
        ts_owner: "packages/protocol",
    },
    Operation {
        id: "ci.matrix",
        summary: "Resolve CI matrix for a repo",
        ts_owner: "packages/harness/src/ci",
    },
    Operation {
        id: "ci.run",
        summary: "Run one CI action",
        ts_owner: "packages/harness/src/ci",
    },
    Operation {
        id: "board.sync",
        summary: "Sync project board state",
        ts_owner: "packages/harness/src/board",
    },
    Operation {
        id: "pipeline.run",
        summary: "Run a pipeline",
        ts_owner: "packages/harness/src/pipeline",
    },
    Operation {
        id: "release.cut",
        summary: "Cut a release",
        ts_owner: "packages/harness/src/release",
    },
    Operation {
        id: "config.materialize",
        summary: "Materialize dfconfig projections",
        ts_owner: "packages/protocol",
    },
    Operation {
        id: "keychain.sign",
        summary: "Sign a challenge with a keychain handle",
        ts_owner: "packages/keychain",
    },
    Operation {
        id: "keychain.verify",
        summary: "Verify a signature for a keychain handle",
        ts_owner: "packages/keychain",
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

    #[test]
    fn operation_ids_are_unique() {
        let mut ids: Vec<&str> = OPERATIONS.iter().map(|op| op.id).collect();
        ids.sort_unstable();
        ids.dedup();
        assert_eq!(ids.len(), OPERATIONS.len());
    }
}

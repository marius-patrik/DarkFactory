//! `df` clap CLI. Its command surface derives from the canonical
//! operation set in `darkfactory-core`, which mirrors the OpenAPI
//! document in DockFlow `packages/sdk`.

use clap::{Parser, Subcommand};
use darkfactory_core::{operation, NotPorted, OPERATIONS};

#[derive(Parser)]
#[command(name = "df", version, about = "DarkFactory")]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// List every operation in the canonical contract.
    Operations,
    /// Call one operation by id. Unported operations refuse by name.
    Call {
        /// Operation id, e.g. `ci.matrix`.
        operation: String,
    },
}

fn main() {
    let cli = Cli::parse();
    match cli.command {
        Command::Operations => {
            for op in OPERATIONS {
                println!("{}\t{}\t{}", op.id, op.summary, op.ts_owner);
            }
        }
        Command::Call { operation: id } => match operation(&id) {
            Some(op) => {
                let refusal = NotPorted::new(op);
                eprintln!("{}", serde_json::to_string(&refusal).unwrap());
                std::process::exit(2);
            }
            None => {
                eprintln!("unknown operation: {id}");
                std::process::exit(2);
            }
        },
    }
}

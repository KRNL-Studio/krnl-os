//! One AI, and one Inbox, for all of a person's spaces (docs/spaces.md). A space here is a workspace as one
//! person has it. This control plane says who is asking and passes the call to the space's own core, which
//! decides. It never widens anything, and never stores or logs what passes through.
mod app;
mod consent;
mod core;
mod mcp;
mod moving;
mod oauth;
mod places;
mod settle;
mod widen;

use super::*;
use crate::gateway::{ConnectionGuard, Target};
use crate::provisioning::sleep::InUse;
use krnl_api::hosted::provisioning::{StatedAi, Statement};
use krnl_api::mcp_rules as rules;
use krnl_mcp::{CallError, Space, SpaceKind};
use krnl_store::rusqlite::{params, TransactionBehavior};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};

pub(crate) use app::{handle as handle_app, is_path as is_app_path};
pub(crate) use consent::{review, reviewed};
pub(crate) use core::Cores;
pub(crate) use mcp::{at_workspace, serve};
pub(crate) use places::keep_counts;
#[cfg(test)]
pub(crate) use settle::settle as settle_now;
pub(crate) use settle::start;

fn digest(secret: &str) -> [u8; 32] {
    Sha256::digest(secret.as_bytes()).into()
}

/// What a person's AIs are cut off by, next to the people themselves (gateway.rs `track_people`).
fn line_of(connection: &str) -> String {
    format!("ai:{connection}")
}

/// Why a space did not answer. Each is that space's alone.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Shut {
    /// They are not in it now, or it is no more.
    Gone,
    /// The person turned this AI off there.
    Off,
    /// The connection itself has ended.
    Ended,
    Suspended,
    Asleep,
    /// It is waking, and nothing was sent.
    Waking,
    /// Its core is older than this.
    Update,
    /// No answer. True: it had been asked, so a change may have been made.
    Slow(bool),
}

impl Shut {
    /// What the app calls it (hub/shared/spaces.ts).
    fn key(self) -> &'static str {
        match self {
            Shut::Gone | Shut::Ended => "gone",
            Shut::Off => "off",
            Shut::Suspended => "suspended",
            Shut::Asleep | Shut::Waking => "asleep",
            Shut::Update => "update",
            Shut::Slow(_) => "slow",
        }
    }

    /// What the AI is told of the space called `name`.
    fn told(self, name: &str) -> CallError {
        let name = name.replace(['"', '\n', '\r'], " ");
        krnl_mcp::says(match self {
            Shut::Gone => format!("This person is not in \"{name}\" now. Nothing has run."),
            Shut::Off => krnl_mcp::switched_off(&name) + " Nothing has run.",
            Shut::Ended => "This connection has ended. The person can connect it again in KRNL OS.".to_owned(),
            Shut::Suspended => format!("{} Nothing has run.", paused(&name)),
            Shut::Asleep | Shut::Waking => {
                format!("\"{name}\" was asleep and is waking. Nothing has run. Try again in a few seconds.")
            }
            Shut::Update => format!("\"{name}\" needs an update before an AI can come in this way. Nothing has run."),
            Shut::Slow(false) => format!("\"{name}\" is not answering. Nothing has run. Try again in a moment."),
            Shut::Slow(true) => format!(
                "\"{name}\" did not answer in time. If this was a change, it may have been made. Look before you send it again."
            ),
        })
    }
}

fn paused(name: &str) -> String {
    format!("\"{name}\" is paused because its plan has ended. Its owner can start it again in KRNL Cloud.")
}

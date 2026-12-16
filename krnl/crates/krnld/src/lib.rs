//! krnld, the helper on each machine (KOB-184). It runs agents and shells in real terminals,
//! keeps every byte they print, and serves them live over the terminal protocol to any number of
//! viewers, on this machine through a Unix socket and from other machines through SSH.
//! It replaces `hub/public/agent/atlas-runner.mjs`.

#![deny(clippy::large_futures)]

pub mod agents;
pub mod client;
#[cfg(unix)]
pub mod core_socket;
pub mod daemon;
#[cfg(unix)]
pub mod homes;
#[cfg(unix)]
pub mod install;
#[cfg(unix)]
pub mod known_hosts;
mod output;
pub mod paths;
pub mod protocol;
#[cfg(unix)]
pub mod public_tunnel;
#[cfg(unix)]
pub mod runner;
mod screen;
#[cfg(unix)]
pub mod service;
mod session;
#[cfg(unix)]
pub mod ssh;
#[cfg(unix)]
pub mod update;

pub use session::{Command, Tap};

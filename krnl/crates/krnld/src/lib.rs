//! krnld, the helper on each machine (KOB-184). It runs agents and shells in real terminals,
//! keeps every byte they print, and serves them live over the terminal protocol to any number of
//! viewers, on this machine through a Unix socket and from other machines through SSH.
//! It replaces `hub/public/agent/atlas-runner.mjs`.

pub mod agents;
pub mod client;
pub mod daemon;
mod output;
pub mod paths;
pub mod protocol;
mod screen;
mod session;

pub use session::Command;

//! The daemon suites that can share a test process.
//! Launch mutates process-wide environment variables. Service and SSH use the real
//! service manager. The agent suite re-runs its own executable as a fake Claude.
#![cfg(unix)]

#[path = "../common/mod.rs"]
mod common;

mod live;
mod runner;
mod serve_runner;
mod terminals;
mod update;

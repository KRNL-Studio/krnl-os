//! Thread-local clock used only around the synchronous file-sweep job in H4.

use std::cell::Cell;

use krnl_core::AppResult;
use serde_json::{Value, json};

use super::Job;
use super::file_sweep::JOBS;
use crate::{App, rpc::ActionCtx};

thread_local! {
    static FIXTURE_TIME: Cell<Option<f64>> = const { Cell::new(None) };
}

pub(in crate::functions) fn now_ms() -> f64 {
    FIXTURE_TIME.get().unwrap_or_else(super::now_ms)
}

pub(crate) fn sweep(app: &App, now: u64) -> AppResult<Value> {
    let (_, Job::Action(sweep)) = JOBS[0] else { unreachable!("file sweep must be an action") };
    FIXTURE_TIME.with(|time| {
        struct Restore<'a>(&'a Cell<Option<f64>>, Option<f64>);
        impl Drop for Restore<'_> {
            fn drop(&mut self) {
                self.0.set(self.1);
            }
        }
        let _restore = Restore(time, time.replace(Some(now as f64)));
        sweep(&ActionCtx::new(app, None), json!(null))
    })
}

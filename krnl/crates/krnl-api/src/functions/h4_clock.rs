//! Thread-local clock used only around the synchronous file-sweep job in H4.

use std::cell::Cell;

use anyhow::Result;
use krnl_core::{AppResult, Table};
use serde_json::{Value, json};
use std::sync::Arc;

use super::Job;
use super::database_computed::sync_projection::refresh_marker;
use super::file_sweep::JOBS;
use crate::{App, rpc::ActionCtx};

thread_local! {
    static FIXTURE_TIME: Cell<Option<f64>> = const { Cell::new(None) };
}

pub(super) fn injected() -> Option<f64> {
    FIXTURE_TIME.get()
}

pub(crate) fn sweep(app: &App, now: u64) -> AppResult<Value> {
    let (_, Job::Action(sweep)) = JOBS[0] else { unreachable!("file sweep must be an action") };
    at(now, || sweep(&ActionCtx::new(app, None), json!(null)))
}

pub(crate) fn refresh(app: &Arc<App>, database: &str, row: &str, now: Option<u64>) -> Result<Value> {
    if let Some(now) = now {
        let work = at(now, || crate::scheduler::run_due(app, now as f64))?;
        for action in work.actions {
            action.join().map_err(|_| anyhow::anyhow!("fixture scheduler action panicked"))?;
        }
    }
    app.store.read(|r| {
        let marker = refresh_marker(r, database)?.ok_or_else(|| anyhow::anyhow!("no local formula refresh marker"))?;
        let row = r.get(Table::DatabaseRows, row)?.ok_or_else(|| anyhow::anyhow!("no formula fixture row"))?;
        anyhow::ensure!(
            row.get("databaseId").and_then(Value::as_str) == Some(database),
            "row is in a different database"
        );
        let clock = row.get("values").and_then(|values| values.get("clock"));
        let outbox: u64 =
            r.conn().query_row("select coalesce(max(seq), 0) from sync_outbox_v2", [], |row| row.get(0))?;
        Ok(json!({"due": marker.due, "generation": marker.generation, "clock": clock, "outbox": outbox}))
    })
}

fn at<T>(now: u64, run: impl FnOnce() -> T) -> T {
    FIXTURE_TIME.with(|time| {
        struct Restore<'a>(&'a Cell<Option<f64>>, Option<f64>);
        impl Drop for Restore<'_> {
            fn drop(&mut self) {
                self.0.set(self.1);
            }
        }
        let _restore = Restore(time, time.replace(Some(now as f64)));
        run()
    })
}

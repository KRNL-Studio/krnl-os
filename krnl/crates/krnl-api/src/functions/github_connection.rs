//! Local, credential-free status of the hosted GitHub connection exchanges.

use krnl_store::rusqlite::OptionalExtension;
use krnl_store::{Read, Write};
use serde::{Deserialize, Serialize};

use super::now_ms;

pub(super) const INTERRUPTED: &str = "The GitHub connection was interrupted. Reconnect to try again.";

#[derive(Clone, Copy, Deserialize, Eq, PartialEq, Serialize)]
pub(super) enum SetupPhase {
    Started,
    Connected,
    Interrupted,
}

#[derive(Deserialize, Serialize)]
pub(super) struct InstallationAttempt {
    pub(super) id: String,
    pub(super) started_at: f64,
    pub(super) interrupted: bool,
}

#[derive(Default, Deserialize, Serialize)]
pub(super) struct Status {
    pub(super) exchange: Option<String>,
    pub(super) phase: Option<SetupPhase>,
    pub(super) installation: Option<InstallationAttempt>,
    pub(super) changed_at: f64,
}

fn status_key(project: &str, member: &str) -> String {
    format!("github-connection/1:{project}:{member}")
}

pub(super) fn read(r: &Read, project: &str, member: &str) -> anyhow::Result<Status> {
    let stored: Option<String> = r
        .conn()
        .query_row("select value from meta where key = ?1", [status_key(project, member)], |row| row.get(0))
        .optional()?;
    Ok(stored.as_deref().map(serde_json::from_str).transpose()?.unwrap_or_default())
}

impl Status {
    pub(super) fn interrupted(&self) -> bool {
        let at = now_ms();
        self.phase == Some(SetupPhase::Interrupted)
            || (self.phase == Some(SetupPhase::Started) && at - self.changed_at >= 120_000.0)
            || self.installation.as_ref().is_some_and(|mint| mint.interrupted || at - mint.started_at >= 30_000.0)
    }

    pub(super) fn matches(&self, exchange: &str) -> bool {
        self.exchange.as_deref() == Some(exchange) && self.phase == Some(SetupPhase::Started)
    }

    pub(super) fn save(&self, w: &Write, project: &str, member: &str) -> anyhow::Result<()> {
        let key = status_key(project, member);
        if self.phase.is_some() || self.installation.is_some() {
            let value = serde_json::to_string(self)?;
            w.conn().execute(
                "insert into meta (key,value) values (?1,?2) on conflict(key) do update set value=excluded.value",
                (key, value),
            )?;
        } else {
            w.conn().execute("delete from meta where key = ?1", [key])?;
        }
        Ok(())
    }
}

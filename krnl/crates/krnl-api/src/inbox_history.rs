//! Move private inbox history into a workspace that has already moved from the legacy app.
//! The workspace import keeps row IDs. Rebinding a sign-in keeps the user and membership IDs too.

use std::collections::{BTreeMap, HashMap};
use std::fs::File;
use std::io::BufReader;
use std::path::Path;

use anyhow::{ensure, Context, Result};
use flate2::read::MultiGzDecoder;
use krnl_core::{id::is_id_of, Table};
use krnl_store::{Doc, Read, Store};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::functions::{inbox::BULK_LIMIT, now_ms};

const TARGETS: &[(&str, Table)] = &[
    ("issueId", Table::Issues),
    ("messageId", Table::Messages),
    ("channelId", Table::Channels),
    ("docId", Table::Docs),
    ("runId", Table::Runs),
    // A run the actor may have written in (session_route.rs, `recorded_from`), on an item routed to a session.
    ("actorRunId", Table::Runs),
    ("boardId", Table::Boards),
    ("boardCommentId", Table::BoardComments),
    ("sessionId", Table::LiveSessions),
];

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Archive {
    format: String,
    version: u32,
    workspace_id: String,
    members: Vec<Member>,
    notices: Vec<Notice>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Member {
    id: String,
    kind: String,
    user_id: Option<String>,
    email: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Notice {
    id: String,
    creation_time: f64,
    doc: Doc,
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    exported: usize,
    imported: usize,
    already_present: usize,
    missing_recipient: usize,
    missing_actor: usize,
    missing_target: usize,
}

/// Open the existing database exclusively, just as the offline auth commands do.
pub fn import_file(db: &Path, key: &[u8; 32], file: &Path) -> Result<Report> {
    let archive = serde_json::from_reader(MultiGzDecoder::new(BufReader::new(File::open(file)?)))
        .context("reading the private inbox archive")?;
    let store = crate::snapshot::open_auth_database(db, key)?;
    import(&store, archive, now_ms())
}

/// Add the archive to a private copy that no core serves yet. Every snoozed item keeps its timer,
/// and one already due wakes at the first start. So the row counts do not depend on the clock.
pub fn import_into_copy(store: &Store, archive: &[u8]) -> Result<Report> {
    let archive = serde_json::from_reader(MultiGzDecoder::new(archive)).context("reading the private inbox archive")?;
    import(store, archive, 0.0)
}

fn in_workspace(r: &Read, table: Table, id: &str, workspace: &str) -> Result<Option<Doc>> {
    Ok(r.get(table, id)?.filter(|row| text(row, "workspaceId") == Some(workspace)))
}

fn text<'a>(d: &'a Doc, key: &str) -> Option<&'a str> {
    d.get(key).and_then(Value::as_str)
}

fn member_here(r: &Read, member: &Member, workspace: &str) -> Result<Option<Doc>> {
    let Some(row) = in_workspace(r, Table::Members, &member.id, workspace)? else { return Ok(None) };
    if text(&row, "kind") != Some(member.kind.as_str()) {
        return Ok(None);
    }
    if member.kind == "agent" {
        return Ok(Some(row));
    }
    let (Some(user), Some(email)) = (member.user_id.as_deref(), member.email.as_deref()) else { return Ok(None) };
    if text(&row, "userId") == Some(user) && crate::snapshot::moved_user_matches(r, user, email)? {
        return Ok(Some(row));
    }
    Ok(None)
}

fn targets_here(r: &Read, doc: &Doc, workspace: &str) -> Result<bool> {
    for &(field, table) in TARGETS {
        if let Some(id) = text(doc, field) {
            if in_workspace(r, table, id, workspace)?.is_none() {
                return Ok(false);
            }
        }
    }
    for (field, table) in [("issueIds", Table::Issues), ("actorRunPeople", Table::Members)] {
        for id in doc.get(field).and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str) {
            if in_workspace(r, table, id, workspace)?.is_none() {
                return Ok(false);
            }
        }
    }
    Ok(true)
}

fn validate_notice(n: &Notice, workspace: &str) -> Result<()> {
    ensure!(is_id_of(&n.id, Table::Notifications) && n.creation_time >= 0.0, "invalid notification ID or time");
    ensure!(
        text(&n.doc, "workspaceId") == Some(workspace)
            && text(&n.doc, "recipientId").is_some()
            && text(&n.doc, "title").is_some()
            && matches!(
                text(&n.doc, "kind"),
                Some(
                    "mention"
                        | "reply"
                        | "question"
                        | "assigned"
                        | "comment"
                        | "run"
                        | "form_response"
                        | "errors"
                        | "workspace"
                        | "rules"
                        | "stale"
                )
            ),
        "invalid notification fields"
    );
    for (field, value) in &n.doc {
        let valid = match field.as_str() {
            "readAt" | "doneAt" | "snoozedUntil" | "returnedAt" => value.is_number(),
            "issueIds" | "actorRunPeople" => value.as_array().is_some_and(|ids| ids.iter().all(Value::is_string)),
            "kind" | "title" | "preview" | "workspaceId" | "recipientId" | "actorId" | "cardId" | "blockId"
            | "mcpClient" | "mcpVia" => value.is_string(),
            field => TARGETS.iter().any(|(name, _)| *name == field) && value.is_string(),
        };
        ensure!(valid, "invalid field in notification archive");
    }
    Ok(())
}

fn import(store: &Store, archive: Archive, now: f64) -> Result<Report> {
    ensure!(archive.format == "krnl-os-inbox" && archive.version == 1, "unsupported inbox archive");
    let workspace = archive.workspace_id;
    for n in &archive.notices {
        validate_notice(n, &workspace)?;
    }
    store.write(|w| {
        ensure!(w.get(Table::Workspaces, &workspace)?.is_some(), "the workspace has not moved into this database");
        let mut people = HashMap::new();
        for m in archive.members {
            let row = member_here(w, &m, &workspace)?;
            ensure!(people.insert(m.id, row).is_none(), "duplicate member in inbox archive");
        }
        let mut report = Report { exported: archive.notices.len(), ..Default::default() };
        let mut wakes = BTreeMap::<u64, Vec<String>>::new();
        for mut n in archive.notices {
            if w.moved_in_already(&n.id)? || w.get(Table::Notifications, &n.id)?.is_some() {
                report.already_present += 1;
                continue;
            }
            let recipient = text(&n.doc, "recipientId").expect("validated recipient");
            if !people
                .get(recipient)
                .and_then(Option::as_ref)
                .is_some_and(|m| m.get("removed") != Some(&Value::Bool(true)))
            {
                report.missing_recipient += 1;
                continue;
            }
            if text(&n.doc, "actorId").is_some_and(|id| !people.get(id).is_some_and(Option::is_some)) {
                report.missing_actor += 1;
                continue;
            }
            if !targets_here(w, &n.doc, &workspace)? {
                report.missing_target += 1;
                continue;
            }
            if let Some(deadline) = n.doc.get("snoozedUntil").cloned() {
                let until = deadline.as_f64().expect("validated snooze deadline");
                if until <= now {
                    // Match inbox:wake and keep the original deadline and read state.
                    n.doc.remove("snoozedUntil");
                    n.doc.insert("returnedAt".into(), deadline);
                } else {
                    wakes.entry(until.to_bits()).or_default().push(n.id.clone());
                }
            }
            w.insert_moved(Table::Notifications, &n.id, n.creation_time, n.doc)?;
            report.imported += 1;
        }
        for (deadline, ids) in wakes {
            for batch in ids.chunks(BULK_LIMIT) {
                crate::scheduler::run_at(w, f64::from_bits(deadline), "inbox:wake", json!({ "ids": batch }))?;
            }
        }
        Ok(report)
    })
}

#[cfg(test)]
mod tests;

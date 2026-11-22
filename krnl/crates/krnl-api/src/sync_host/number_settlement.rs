use std::collections::BTreeSet;

use anyhow::{ensure, Result};
use krnl_core::sync_types::{Change, Field, TypedRowId};
use krnl_core::{AppError, Table};
use krnl_store::rusqlite::OptionalExtension;
use krnl_store::sync_authority_store::Action;
use krnl_store::{Doc, Index, Order, Read, Write};
use serde_json::json;

use super::{authority, authority_unavailable, SyncHost};
use crate::functions::{settle_issue_numbers, str_of, ISSUE_NUMBER_SETTLEMENT_PAGE};
use crate::{scheduler, sync_authority};

const PREFIX: &str = "sync:issue-number-settlement/2/";

fn queue_project(w: &Write, project: &Doc) -> Result<()> {
    if Read::overlapping_issue_number_blocks(project) {
        w.conn().execute(
            "insert or ignore into meta (key, value) values (?1, ?2)",
            (format!("{PREFIX}{}", str_of(project, "_id")), hex::encode(rand::random::<[u8; 16]>())),
        )?;
    }
    Ok(())
}

/// Also recover overlapping claims accepted by an older host or under a prior authority.
pub(super) fn seed(w: &Write, workspace: &str) -> Result<()> {
    let projects = Index::get(Table::Projects, "by_workspaceId_and_order")?.eq("workspaceId", workspace);
    for row in crate::access::take(w.walk(&projects, Order::Asc, None)?, usize::MAX, |_| true) {
        if crate::access::live_project(w, str_of(&row, "_id"))?.is_some() {
            queue_project(w, &row)?;
        }
    }
    Ok(())
}

pub(super) fn enqueue(w: &Write, workspace: &str, dirty: &[(i64, TypedRowId)]) -> Result<()> {
    let mut projects = BTreeSet::new();
    for (_, row) in dirty {
        match row.table() {
            Table::Projects => {
                projects.insert(row.id().to_owned());
            }
            Table::Issues => {
                if let Some(issue) = w.get(Table::Issues, row.id())? {
                    if let Some(project) = issue.get("projectId").and_then(serde_json::Value::as_str) {
                        projects.insert(project.to_owned());
                    }
                } else {
                    // Tombstones and cuts can remove the materialized issue before projection.
                    for accepted in w.accepted_operations_v2(row)? {
                        if let Change::Set { field: Field::Column(field), value } = accepted.operation.change {
                            if let Some(project) = value.as_str().filter(|_| field == "projectId") {
                                projects.insert(project.to_owned());
                            }
                        }
                    }
                }
            }
            _ => {}
        }
    }
    for project in projects {
        if let Some(row) = crate::access::live_project(w, &project)?.filter(|row| row["workspaceId"] == workspace) {
            queue_project(w, &row)?;
        }
    }
    Ok(())
}

impl SyncHost {
    pub(super) fn settle_next_issue_number_page(&self) -> Result<bool> {
        let app = self.app.upgrade().ok_or_else(authority_unavailable)?;
        let next: Option<(String, String)> = app.store.read(|r| {
            Ok(r.conn()
                .query_row(
                    "select key, value from meta where key glob ?1 order by key limit 1",
                    [format!("{PREFIX}*")],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .optional()?)
        })?;
        let Some((key, request)) = next else { return Ok(false) };
        let project = key.strip_prefix(PREFIX).expect("settlement key has the selected prefix");
        let project = TypedRowId::new(Table::Projects, project.to_owned())?;
        let id: [u8; 16] = hex::decode(&request)?.try_into().map_err(|_| anyhow::anyhow!("invalid settlement ID"))?;
        let local = self.profile.device.id().0 .0;
        let committed = self.sync.with_active_policy(|state| {
            let (pin, workspace) = authority(state)?;
            if pin.device != local {
                return Ok(None);
            }
            let committed = sync_authority::execute(
                &app.store,
                local,
                sync_authority::Request {
                    workspace: pin.workspace,
                    epoch: pin.epoch,
                    id,
                    resource: key.as_bytes(),
                    action: Action::Control,
                    parameters: &json!(project.id()),
                },
                |_, _| Ok(sync_authority::Authorized { pin, claimant: local }),
                |read, _, _| {
                    let pending: Option<String> = read
                        .conn()
                        .query_row("select value from meta where key = ?1", [&key], |row| row.get(0))
                        .optional()?;
                    ensure!(pending.as_ref() == Some(&request), AppError::app("unavailable", "Settlement changed"));
                    Ok(())
                },
                |write, _| {
                    let count = match crate::access::live_project(write, project.id())? {
                        Some(row) if row["workspaceId"] == workspace => {
                            settle_issue_numbers(write, workspace, project.id())?
                        }
                        _ => 0,
                    };
                    if count == ISSUE_NUMBER_SETTLEMENT_PAGE {
                        write.conn().execute(
                            "update meta set value = ?1 where key = ?2",
                            (hex::encode(rand::random::<[u8; 16]>()), &key),
                        )?;
                    } else {
                        write.conn().execute("delete from meta where key = ?1", [&key])?;
                    }
                    Ok(json!(count))
                },
            )?;
            Ok(Some(committed))
        })?;
        let Some(committed) = committed else { return Ok(false) };
        scheduler::announce(&app, &committed.writes);
        // Even a page with no changes cleared a pending project. Leave the caller's
        // bounded loop running in case another project follows it.
        Ok(true)
    }
}

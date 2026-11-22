//! Keep a runner's authority-side row identities stable when the ledger moves.
use std::collections::BTreeSet;

use anyhow::{ensure, Context, Result};
use krnl_core::sync_types::TypedRowId;
use krnl_core::Table;
use krnl_identity::DeviceId;
use krnl_store::{Doc, Order, Read, Write};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::runner_binding::delegated_hash;
use crate::functions::{str_of, RUNNER_BINDING};

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct RunnerRow {
    id: String,
    created: f64,
    fields: Doc,
}

impl RunnerRow {
    fn from_doc(mut fields: Doc) -> Result<Self> {
        let id = fields.remove("_id").and_then(|id| id.as_str().map(str::to_owned)).context("missing runner row ID")?;
        let created = fields.remove("_creationTime").and_then(|at| at.as_f64()).context("missing runner row time")?;
        Ok(Self { id, created, fields })
    }

    fn install(&self, write: &Write, table: Table, workspace: &str) -> Result<()> {
        TypedRowId::new(table, self.id.clone())?;
        ensure!(self.fields["workspaceId"] == workspace, "runner row belongs to another workspace");
        if let Some(old) = write.get(table, &self.id)? {
            ensure!(old["workspaceId"] == workspace, "runner row conflicts with another workspace");
            match table {
                Table::ApiKeys => {
                    ensure!(old["createdBy"] == self.fields["createdBy"], "runner key belongs to another member");
                    if !old.contains_key(RUNNER_BINDING) {
                        // The successor may be the device that actually issued this key.
                        return Ok(());
                    }
                    ensure!(old[RUNNER_BINDING] == self.fields[RUNNER_BINDING], "runner key belongs to another device");
                    if old.get("revoked").and_then(Value::as_bool) == Some(true) {
                        return Ok(());
                    }
                }
                Table::Members => ensure!(old["kind"] == "agent", "runner row is not an agent"),
                Table::Grants => {
                    ensure!(old["memberId"] == self.fields["memberId"], "runner grant names another member")
                }
                _ => unreachable!("only local runner rows are transferred"),
            }
            write.patch(table, &self.id, self.fields.clone())?;
        } else {
            write.insert_moved(table, &self.id, self.created, self.fields.clone())?;
        }
        Ok(())
    }
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct RunnerRows {
    keys: Vec<RunnerRow>,
    agents: Vec<RunnerRow>,
    grants: Vec<RunnerRow>,
}

impl RunnerRows {
    pub(super) fn capture(read: &Read, workspace: &str, local: DeviceId) -> Result<Self> {
        let scope = [("workspaceId", json!(workspace))];
        let rows = crate::access::take(read.scan(Table::Members, &scope, Order::Asc, None)?, usize::MAX, |row| {
            str_of(row, "kind") == "agent" && row.get("agent").is_some_and(|agent| agent["keyId"].is_string())
        });
        let keys: BTreeSet<_> = rows.iter().filter_map(|row| row["agent"]["keyId"].as_str()).collect();
        let members: BTreeSet<_> = rows.iter().map(|row| str_of(row, "_id")).collect();
        let mut bound = Vec::new();
        for id in keys {
            let Some(mut key) = read
                .get(Table::ApiKeys, id)?
                .filter(|row| str_of(row, "workspaceId") == workspace && row.get("scope").is_none_or(Value::is_null))
            else {
                continue;
            };
            if !key.contains_key(RUNNER_BINDING) {
                let origin = hex::encode(local.0 .0);
                let hash = delegated_hash(workspace, &origin, id, str_of(&key, "tokenHash"))?;
                key.insert(RUNNER_BINDING.into(), json!(origin));
                key.insert("tokenHash".into(), json!(hash));
                key.remove("hint");
            }
            bound.push(RunnerRow::from_doc(key)?);
        }
        let grants = crate::access::take(read.scan(Table::Grants, &scope, Order::Asc, None)?, usize::MAX, |row| {
            row["memberId"].as_str().is_some_and(|member| members.contains(member))
        });
        Ok(Self {
            keys: bound,
            agents: rows.into_iter().map(RunnerRow::from_doc).collect::<Result<_>>()?,
            grants: grants.into_iter().map(RunnerRow::from_doc).collect::<Result<_>>()?,
        })
    }

    pub(super) fn install(&self, write: &Write, workspace: &str) -> Result<()> {
        write.project_locally(|write| {
            for (table, rows) in
                [(Table::ApiKeys, &self.keys), (Table::Members, &self.agents), (Table::Grants, &self.grants)]
            {
                for row in rows {
                    if table == Table::Members {
                        let existing = crate::access::unique(
                            write,
                            Table::Members,
                            &[("workspaceId", json!(workspace)), ("name", row.fields["name"].clone())],
                        )?;
                        ensure!(
                            existing.is_none_or(|member| member["_id"] == row.id),
                            "runner name conflicts on the successor"
                        );
                    }
                    row.install(write, table, workspace)?;
                }
            }
            Ok(())
        })
    }
}

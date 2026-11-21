//! What a read depended on and what a write touched, as scopes and tables, by the rules of today's
//! backend (hub/server/engine/runtime.ts: scopesOf, noteRangeRead, noteWrite), so a window re-runs
//! a query only when a write lands on a table it read, in a scope it read.
//!
//! - `ws:<id>`: a workspace. Everything in it is announced to its members only.
//! - `u:<id>`: a person's own rows.
//! - `id:<id>`: a row other rows point at (a channel, an issue, a thread's first message), so a post
//!   in one channel wakes that channel's readers, not every window open on the workspace.
//! - `global`: rows in no workspace and no person's (none in this slice).

use std::collections::{BTreeMap, BTreeSet};

use anyhow::Result;
use krnl_core::{table_number_of, Table};
use serde_json::Value;

use crate::{Doc, Read, Write};

/// Tables, by scope. Database metadata also has `databaseSchema` and the workspace-wide `databaseAccess`.
/// The latter wakes a reader when a relation target may have become visible.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Scopes(pub BTreeMap<String, BTreeSet<String>>);

impl Scopes {
    pub fn add(&mut self, scope: impl Into<String>, table: impl Into<String>) {
        self.0.entry(scope.into()).or_default().insert(table.into());
    }

    pub fn merge(&mut self, other: Scopes) {
        for (s, tables) in other.0 {
            self.0.entry(s).or_default().extend(tables);
        }
    }

    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }
}

/// A row in a workspace that other rows point at, which reads can be pinned to.
fn pinnable(v: &Value) -> Option<&str> {
    let s = v.as_str()?;
    let t = Table::from_number(table_number_of(s)?)?;
    t.in_workspace().then_some(s)
}

/// The workspace or person a row belongs to, looked up for rows that do not name one themselves.
fn via(read: &Read, table: Table, doc: &Doc) -> Result<Option<String>> {
    let (field, of) = match table {
        Table::IssueActivity => ("issueId", Table::Issues),
        _ => return Ok(None),
    };
    let Some(id) = doc.get(field).and_then(Value::as_str) else { return Ok(None) };
    scope_of_id(read, of, id)
}

fn scope_of_id(read: &Read, table: Table, id: &str) -> Result<Option<String>> {
    let found: Option<(Option<String>, Option<String>)> = rusqlite::OptionalExtension::optional(read.conn.query_row(
        &format!("select doc ->> '$.workspaceId', doc ->> '$.userId' from {} where id = ?1", table.name()),
        [id],
        |r| Ok((r.get(0)?, r.get(1)?)),
    ))?;
    Ok(match found {
        Some((Some(w), _)) => Some(format!("ws:{w}")),
        Some((None, Some(u))) => Some(format!("u:{u}")),
        _ => None,
    })
}

/// Every scope a row belongs to.
fn scopes_of(read: &Read, table: Table, doc: &Doc) -> Result<Vec<String>> {
    let mut out = Vec::new();
    let id = doc.get("_id").and_then(Value::as_str).unwrap_or_default();
    if table == Table::Workspaces {
        out.push(format!("ws:{id}"));
    }
    if table == Table::Users {
        out.push(format!("u:{id}"));
    }
    if let Some(w) = doc.get("workspaceId").and_then(Value::as_str) {
        out.push(format!("ws:{w}"));
    }
    if let Some(u) = doc.get("userId").and_then(Value::as_str) {
        out.push(format!("u:{u}"));
    }
    if out.is_empty() {
        out.extend(via(read, table, doc)?);
    }
    Ok(out)
}

pub(crate) fn note_doc_read(read: &Read, table: Table, doc: &Doc) -> Result<()> {
    // A database or one of its rows is pinned to its own id. TS: runtime.ts:245
    if matches!(table, Table::Databases | Table::DatabaseRows) {
        let id = doc.get("_id").and_then(Value::as_str).unwrap_or_default();
        read.reads.borrow_mut().add(format!("id:{id}"), table.name());
        return Ok(());
    }
    let scope = scopes_of(read, table, doc)?.into_iter().next().unwrap_or_else(|| "global".into());
    read.reads.borrow_mut().add(scope, table.name());
    Ok(())
}

/// Notes a range read by the first id it is pinned to. Returns whether it was pinned; if not, each
/// row the walk gives is noted instead.
pub(crate) fn note_range_read(read: &Read, table: Table, eq: &[(String, Value)]) -> Result<bool> {
    for (_, v) in eq {
        let Some(s) = v.as_str() else { continue };
        let Some(of) = table_number_of(s).and_then(Table::from_number) else { continue };
        let scope = match of {
            Table::Workspaces => format!("ws:{s}"),
            Table::Users => format!("u:{s}"),
            t if t.in_workspace() => format!("id:{s}"),
            t => match scope_of_id(read, t, s)? {
                Some(scope) => scope,
                None => continue,
            },
        };
        read.reads.borrow_mut().add(scope, table.name());
        return Ok(true);
    }
    Ok(false)
}

/// The fields of a database whose change makes its open views out of date. TS: runtime.ts:285
const DATABASE_SCHEMA_FIELDS: [&str; 7] =
    ["properties", "name", "description", "archived", "projectId", "folderId", "storedComputed"];

pub(crate) fn note_write(w: &Write, table: Table, before: Option<&Doc>, after: Option<&Doc>) -> Result<()> {
    // Only a change of a database, before and after, can say its schema changed: today's insert and delete note
    // one document. TS: runtime.ts:285
    if let (Table::Databases, Some(b), Some(a)) = (table, before, after) {
        if DATABASE_SCHEMA_FIELDS.iter().any(|k| b.get(*k) != a.get(*k)) {
            let id = a.get("_id").and_then(Value::as_str).unwrap_or_default();
            w.writes.borrow_mut().add(format!("id:{id}"), "databaseSchema");
        }
    }
    for doc in [before, after].into_iter().flatten() {
        let scopes = scopes_of(w, table, doc)?;
        let mut writes = w.writes.borrow_mut();
        // TS: runtime.ts:288-289
        let id = || doc.get("_id").and_then(Value::as_str).unwrap_or_default();
        if table == Table::Databases {
            writes.add(format!("id:{}", id()), table.name());
            if before.zip(after).is_none_or(|(b, a)| {
                ["properties", "archived", "projectId", "folderId"].iter().any(|key| b.get(*key) != a.get(*key))
            }) {
                if let Some(ws) = doc.get("workspaceId").and_then(Value::as_str) {
                    writes.add(format!("ws:{ws}"), "databaseAccess");
                }
            }
        }
        if table == Table::DatabaseRows {
            // `${d.databaseId}`: a row that names no database is noted under "undefined", as JavaScript writes it.
            let database = doc.get("databaseId").and_then(Value::as_str).unwrap_or("undefined");
            writes.add(format!("id:{database}"), "databaseRows");
            writes.add(format!("id:{}", id()), table.name());
        }
        if scopes.is_empty() {
            writes.add("global", table.name());
        }
        for s in scopes {
            writes.add(s, table.name());
        }
        for (k, v) in doc {
            if k != "_id" {
                if let Some(id) = pinnable(v) {
                    writes.add(format!("id:{id}"), table.name());
                }
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{temp_db, Order, Store};
    use serde_json::json;

    fn obj(v: Value) -> Doc {
        v.as_object().unwrap().clone()
    }

    /// A post in a channel wakes that channel's message list and nothing pinned elsewhere.
    #[test]
    fn a_write_wakes_the_reads_it_changes() {
        let store = Store::open(&temp_db("track"), &[4u8; 32]).unwrap();
        let (ws, a, b) = store
            .write(|w| {
                let ws = w.insert(Table::Workspaces, obj(json!({"name": "S"})))?;
                let a = w.insert(Table::Channels, obj(json!({"workspaceId": ws, "name": "a"})))?;
                let b = w.insert(Table::Channels, obj(json!({"workspaceId": ws, "name": "b"})))?;
                Ok((ws, a, b))
            })
            .unwrap();
        let ((), read_a) = store
            .read_tracked(|r| {
                r.scan(Table::Messages, &[("channelId", json!(a))], Order::Desc, None)?;
                Ok(())
            })
            .unwrap();
        assert_eq!(read_a.0.keys().collect::<Vec<_>>(), vec![&format!("id:{a}")]);
        let (_, wrote) = store
            .write_tracked(|w| w.insert(Table::Messages, obj(json!({"workspaceId": ws, "channelId": b, "body": "hi"}))))
            .unwrap();
        assert!(wrote.0.contains_key(&format!("id:{b}")));
        assert!(wrote.0.contains_key(&format!("ws:{ws}")));
        assert!(!wrote.0.contains_key(&format!("id:{a}")));
    }

    /// A delete wakes the reads a patch of the same row would, and deleting nothing wakes nothing.
    #[test]
    fn a_delete_wakes_what_a_patch_would() {
        let store = Store::open(&temp_db("track-delete"), &[4u8; 32]).unwrap();
        let (ws, channel, message) = store
            .write(|w| {
                let ws = w.insert(Table::Workspaces, obj(json!({"name": "S"})))?;
                let c = w.insert(Table::Channels, obj(json!({"workspaceId": ws, "name": "a"})))?;
                let m = w.insert(Table::Messages, obj(json!({"workspaceId": ws, "channelId": c, "body": "hi"})))?;
                Ok((ws, c, m))
            })
            .unwrap();
        let (_, patched) =
            store.write_tracked(|w| w.patch(Table::Messages, &message, obj(json!({"body": "edited"})))).unwrap();
        let (gone, deleted) = store.write_tracked(|w| w.delete(Table::Messages, &message)).unwrap();
        assert_eq!(gone.unwrap()["body"], "edited");
        assert_eq!(deleted, patched);
        assert!(deleted.0.contains_key(&format!("id:{channel}")) && deleted.0.contains_key(&format!("ws:{ws}")));
        assert_eq!(store.read(|r| r.get(Table::Messages, &message)).unwrap(), None);
        let (again, nothing) = store.write_tracked(|w| w.delete(Table::Messages, &message)).unwrap();
        assert_eq!(again, None);
        assert!(nothing.is_empty());
    }

    /// A database and its rows are pinned to their own ids, a row's write is announced to its database by the
    /// row's id, and only a change of what a view shows of a database is a schema change. TS: runtime.ts:245, :285
    #[test]
    fn database_reads_and_writes_are_pinned_to_their_ids() {
        let store = Store::open(&temp_db("track-databases"), &[4u8; 32]).unwrap();
        let (db, row) = store
            .write(|w| {
                let ws = w.insert(Table::Workspaces, obj(json!({"name": "S"})))?;
                let db =
                    w.insert(Table::Databases, obj(json!({"workspaceId": ws, "name": "Leads", "properties": []})))?;
                let row =
                    w.insert(Table::DatabaseRows, obj(json!({"workspaceId": ws, "databaseId": db, "values": {}})))?;
                Ok((db, row))
            })
            .unwrap();
        let (_, read) = store
            .read_tracked(|r| {
                r.get(Table::DatabaseRows, &row)?;
                r.get(Table::Databases, &db)?;
                Ok(())
            })
            .unwrap();
        let scopes = |s: &Scopes| {
            s.0.iter().map(|(k, v)| (k.clone(), v.iter().cloned().collect::<Vec<_>>())).collect::<Vec<_>>()
        };
        let mut want = vec![
            (format!("id:{db}"), vec!["databases".to_owned()]),
            (format!("id:{row}"), vec!["databaseRows".to_owned()]),
        ];
        want.sort();
        assert_eq!(scopes(&read), want);

        let (_, wrote) =
            store.write_tracked(|w| w.patch(Table::DatabaseRows, &row, obj(json!({"values": {"a": 1}})))).unwrap();
        assert!(wrote.0[&format!("id:{db}")].contains("databaseRows"));
        assert!(wrote.0[&format!("id:{row}")].contains("databaseRows"));
        assert!(!wrote.0[&format!("id:{db}")].contains("databaseSchema"));

        let (_, renamed) =
            store.write_tracked(|w| w.patch(Table::Databases, &db, obj(json!({"name": "Deals"})))).unwrap();
        assert!(renamed.0[&format!("id:{db}")].contains("databaseSchema"));
        assert!(renamed.0[&format!("id:{db}")].contains("databases"));
        let (_, iconed) = store.write_tracked(|w| w.patch(Table::Databases, &db, obj(json!({"icon": "x"})))).unwrap();
        assert!(!iconed.0[&format!("id:{db}")].contains("databaseSchema"));
        assert!(iconed.0[&format!("id:{db}")].contains("databases"));
    }

    /// A row that names no database is announced under "undefined", as JavaScript writes `${d.databaseId}`.
    #[test]
    fn a_row_without_a_database_is_announced_under_undefined() {
        let store = Store::open(&temp_db("track-row-undefined"), &[4u8; 32]).unwrap();
        let (_, wrote) = store
            .write_tracked(|w| {
                let ws = w.insert(Table::Workspaces, obj(json!({"name": "S"})))?;
                w.insert(Table::DatabaseRows, obj(json!({"workspaceId": ws, "values": {}})))
            })
            .unwrap();
        assert!(wrote.0["id:undefined"].contains("databaseRows"));
    }

    /// Announcing a row, as a computed value that changed does, wakes its database by the row's id and the row's
    /// own readers, and writes nothing. TS: runtime.ts:1646 announceDatabaseRows
    #[test]
    fn announcing_a_row_wakes_its_database_and_its_readers() {
        let store = Store::open(&temp_db("track-announce"), &[4u8; 32]).unwrap();
        let (db, row) = store
            .write(|w| {
                let ws = w.insert(Table::Workspaces, obj(json!({"name": "S"})))?;
                let db = w.insert(Table::Databases, obj(json!({"workspaceId": ws, "name": "Leads"})))?;
                let row =
                    w.insert(Table::DatabaseRows, obj(json!({"workspaceId": ws, "databaseId": db, "values": {}})))?;
                Ok((db, row))
            })
            .unwrap();
        let before = store.read(|r| r.get(Table::DatabaseRows, &row)).unwrap().unwrap();
        let ((), announced) = store.write_tracked(|w| w.announce(Table::DatabaseRows, &before)).unwrap();
        assert!(announced.0[&format!("id:{db}")].contains("databaseRows"));
        assert!(announced.0[&format!("id:{row}")].contains("databaseRows"));
        assert_eq!(store.read(|r| r.get(Table::DatabaseRows, &row)).unwrap(), Some(before));
    }
}

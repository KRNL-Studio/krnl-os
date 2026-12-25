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

use crate::{places, Doc, Read, Write};

/// Tables, by scope. An issue, a channel or a message read by itself has names of its own (places.rs).
/// Database metadata also has `databaseSchema` and the workspace-wide `databaseAccess`.
/// The latter wakes a reader when a relation target may have become visible.
/// `deletionsUnderWay` wakes a reader when what is being deleted for good has changed (deletions.rs).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Scopes(pub BTreeMap<String, BTreeSet<String>>, bool);

impl Scopes {
    pub fn add(&mut self, scope: impl Into<String>, table: impl Into<String>) {
        self.0.entry(scope.into()).or_default().insert(table.into());
    }

    pub fn merge(&mut self, other: Scopes) {
        self.1 |= other.1;
        for (s, tables) in other.0 {
            self.0.entry(s).or_default().extend(tables);
        }
    }

    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    /// Whether this transaction touched the local scheduler's queue.
    pub fn scheduled(&self) -> bool {
        self.1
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
        Table::BoardOps | Table::BoardMedia => ("boardId", Table::Boards),
        _ => return Ok(None),
    };
    let Some(id) = doc.get(field).and_then(Value::as_str) else { return Ok(None) };
    scope_of_id(read, of, id)
}

/// Worded as `home_of` words it (krnl-api live.rs), so both use one compiled statement for a table.
fn scope_of_id(read: &Read, table: Table, id: &str) -> Result<Option<String>> {
    let sql = format!("select doc ->> '$.workspaceId', doc ->> '$.userId' from {} where id = ?1", table.name());
    let found: Option<(Option<String>, Option<String>)> = rusqlite::OptionalExtension::optional(
        read.conn.prepare_cached(&sql)?.query_row([id], |r| Ok((r.get(0)?, r.get(1)?))),
    )?;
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
    if table.name().starts_with('_') {
        return Ok(());
    }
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
    if table.name().starts_with('_') {
        return Ok(true);
    }
    for (field, v) in eq {
        let Some(s) = v.as_str() else { continue };
        let Some(of) = table_number_of(s).and_then(Table::from_number) else { continue };
        let scope = match of {
            Table::Workspaces => format!("ws:{s}"),
            Table::Users => format!("u:{s}"),
            // TS: hub/server/engine/runtime.ts:259 (noteRangeRead): writes announce top-level fields.
            t if t.in_workspace() && !field.contains('.') => format!("id:{s}"),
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

/// The fields of a database whose change makes its open views out of date. TS: runtime.ts:288
const DATABASE_SCHEMA_FIELDS: [&str; 7] =
    ["properties", "name", "description", "archived", "projectId", "folderId", "storedComputed"];

// TS: hub/server/engine/runtime.ts:208 (quietBoardWrite).
fn quiet_board_write(before: &Doc, after: &Doc) -> bool {
    let minute = |d: &Doc| d.get("updatedAt").and_then(Value::as_f64).map(|at| (at / 60_000.0).floor());
    let Some(then) = minute(before) else { return false };
    if Some(then) != minute(after) {
        return false;
    }
    const LIVE: [&str; 5] = ["board", "snapshotAt", "theme", "updatedAt", "updatedBy"];
    before
        .keys()
        .chain(after.keys())
        .all(|key| key.starts_with('_') || LIVE.contains(&key.as_str()) || before.get(key) == after.get(key))
}

/// Only the number a project's next issue gets has moved on. Nothing shows it, so nobody is told: every window reads
/// its projects, and each new issue made all of them ask for nearly everything again. A project's first issue is told,
/// since a project with none yet looks different.
fn next_number_only(before: &Doc, after: &Doc) -> bool {
    const NEXT: &str = "nextIssueNumber";
    before.get(NEXT).and_then(Value::as_f64).is_some_and(|n| n > 1.0)
        && before.keys().chain(after.keys()).all(|key| key == NEXT || before.get(key) == after.get(key))
}

/// Only when an AI session was last seen has moved on, as it does every two minutes for as long as it is open. Its
/// agent's other sessions each find their own row by the agent (`agentLive:sessionPush`) and show no such time, so
/// each of them asked again whenever any of them called. The workspace and the session's owner are still told.
fn only_seen_again(before: &Doc, after: &Doc) -> bool {
    before.keys().chain(after.keys()).all(|key| key == "lastSeenAt" || before.get(key) == after.get(key))
}

pub(crate) fn note_write(w: &Write, table: Table, before: Option<&Doc>, after: Option<&Doc>) -> Result<()> {
    // TS: hub/server/engine/runtime.ts:282 (noteWrite).
    if table.name().starts_with('_') {
        if table == Table::ScheduledFunctions {
            w.writes.borrow_mut().1 = true;
        }
        return Ok(());
    }
    if table == Table::Deletions {
        w.deletions.borrow_mut().note(before, after);
    }
    if table == Table::Boards && before.zip(after).is_some_and(|(b, a)| quiet_board_write(b, a)) {
        return Ok(());
    }
    if table == Table::Projects && before.zip(after).is_some_and(|(b, a)| next_number_only(b, a)) {
        return Ok(());
    }
    // Only a change of a database, before and after, can say its schema changed: today's insert and delete note
    // one document. TS: runtime.ts:288
    if let (Table::Databases, Some(b), Some(a)) = (table, before, after) {
        if DATABASE_SCHEMA_FIELDS.iter().any(|k| b.get(*k) != a.get(*k)) {
            let id = a.get("_id").and_then(Value::as_str).unwrap_or_default();
            w.writes.borrow_mut().add(format!("id:{id}"), "databaseSchema");
        }
    }
    places::note_write(&mut w.writes.borrow_mut(), table, before, after);
    let rank_only = table == Table::Issues
        && before.zip(after).is_some_and(|(b, a)| {
            b.get("rank") != a.get("rank")
                && b.keys().chain(a.keys()).all(|key| key == "rank" || b.get(key) == a.get(key))
        });
    let seen_again = table == Table::LiveSessions && before.zip(after).is_some_and(|(b, a)| only_seen_again(b, a));
    for doc in [before, after].into_iter().flatten() {
        let scopes = scopes_of(w, table, doc)?;
        let mut writes = w.writes.borrow_mut();
        // TS: runtime.ts:291-292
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
        // TS: hub/server/engine/runtime.ts (noteWrite). Wake the board without naming other references.
        if rank_only {
            if let Some(project) = doc.get("projectId").and_then(pinnable) {
                writes.add(format!("id:{project}"), table.name());
            }
            continue;
        }
        for (k, v) in doc {
            if k != "_id" && !(seen_again && k == "agentId") {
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

    #[test]
    fn issue_rank_maintenance_does_not_name_the_restricted_folder() {
        let (_store_dir, store_path) = temp_db("issue-rank-topics");
        let store = Store::open_for_test(&store_path, &[4u8; 32]).unwrap();
        let (space, project, issue) = store
            .write(|w| {
                let space = w.insert(Table::Workspaces, Doc::new())?;
                let project = w.insert(Table::Projects, obj(json!({ "workspaceId": space })))?;
                let folder = w.insert(Table::Folders, obj(json!({ "workspaceId": space, "projectId": project })))?;
                let issue = w.insert(
                    Table::Issues,
                    obj(json!({ "workspaceId": space, "projectId": project, "folderId": folder, "rank": 1024 })),
                )?;
                Ok((space, project, issue))
            })
            .unwrap();
        let (_, writes) =
            store.write_tracked(|w| w.patch(Table::Issues, &issue, obj(json!({ "rank": 4096 })))).unwrap();
        let named: std::collections::BTreeSet<_> =
            [format!("id:{project}"), format!("id:{issue}"), format!("ws:{space}")].into();
        assert_eq!(writes.0.keys().cloned().collect::<std::collections::BTreeSet<_>>(), named);
    }

    // TS: hub/server/engine/runtime.ts:191 (VIA).
    #[test]
    fn board_data_without_its_own_workspace_is_scoped_via_the_board() {
        let (_store_dir, store_path) = temp_db("board-parent-track");
        let store = Store::open_for_test(&store_path, &[4u8; 32]).unwrap();
        let space = store.write(|w| w.insert(Table::Workspaces, obj(json!({ "name": "Studio" })))).unwrap();
        let board = store.write(|w| w.insert(Table::Boards, obj(json!({ "workspaceId": space })))).unwrap();
        for table in [Table::BoardOps, Table::BoardMedia] {
            let (id, writes) = store.write_tracked(|w| w.insert(table, obj(json!({ "boardId": board })))).unwrap();
            let (_, reads) = store.read_tracked(|r| r.get(table, &id)).unwrap();
            assert_eq!(reads.0.keys().next(), Some(&format!("ws:{space}")));
            assert!(writes.0[&format!("ws:{space}")].contains(table.name()));
            assert!(writes.0[&format!("id:{board}")].contains(table.name()));
            assert!(!writes.0.contains_key("global"));
        }
    }

    // TS: hub/server/engine/runtime.ts:259 (noteRangeRead, nested keys).
    #[test]
    fn a_nested_field_range_listens_at_the_workspace() {
        let (_store_dir, store_path) = temp_db("nested-track");
        let store = Store::open_for_test(&store_path, &[4u8; 32]).unwrap();
        let space = store.write(|w| w.insert(Table::Workspaces, obj(json!({ "name": "Studio" })))).unwrap();
        let key = store.write(|w| w.insert(Table::ApiKeys, obj(json!({ "workspaceId": space })))).unwrap();
        let (pinned, reads) =
            store.read_tracked(|r| note_range_read(r, Table::Members, &[("agent.keyId".into(), json!(key))])).unwrap();
        assert!(pinned);
        assert!(reads.0[&format!("ws:{space}")].contains("members"));
        assert!(!reads.0.contains_key(&format!("id:{key}")));
    }

    /// A list of issue activity asks this of every row it reads.
    #[test]
    fn where_a_row_belongs_is_asked_with_one_compiled_statement() {
        let (_store_dir, store_path) = temp_db("scope-statement");
        let store = Store::open_for_test(&store_path, &[4u8; 32]).unwrap();
        let space = krnl_core::new_id(Table::Workspaces);
        let issue = store.write(|w| w.insert(Table::Issues, obj(json!({ "workspaceId": space })))).unwrap();
        let noted = obj(json!({ "_id": krnl_core::new_id(Table::IssueActivity), "issueId": issue }));
        let compiled = crate::test_support::compiled(&store, |r| {
            for _ in 0..5 {
                note_doc_read(r, Table::IssueActivity, &noted)?;
            }
            assert!(r.reads.borrow().0[&format!("ws:{space}")].contains("issueActivity"));
            Ok(())
        });
        assert_eq!(compiled.unwrap().len(), 1);
    }

    // TS: hub/server/engine/runtime.ts:198 (silent). A job still wakes the scheduler.
    #[test]
    fn system_tables_do_not_broadcast_or_create_query_dependencies() {
        let (_store_dir, store_path) = temp_db("system-track");
        let store = Store::open_for_test(&store_path, &[4u8; 32]).unwrap();
        for table in [Table::ScheduledFunctions, Table::Storage] {
            let (id, writes) = store.write_tracked(|w| w.insert(table, Doc::new())).unwrap();
            assert!(writes.is_empty());
            assert_eq!(writes.scheduled(), table == Table::ScheduledFunctions);
            let (_, reads) = store
                .read_tracked(|r| {
                    r.get(table, &id)?;
                    r.first(table, &[("missing", json!("none"))])
                })
                .unwrap();
            assert!(reads.is_empty());
        }
    }

    // TS: hub/server/engine/runtime.ts:208 (quietBoardWrite).
    #[test]
    fn only_live_board_edits_in_the_same_minute_are_silent() {
        let (_store_dir, store_path) = temp_db("quiet-board-track");
        let store = Store::open_for_test(&store_path, &[4u8; 32]).unwrap();
        let (id, created) = store
            .write_tracked(|w| {
                w.insert(
                    Table::Boards,
                    obj(json!({
                        "workspaceId": krnl_core::new_id(Table::Workspaces), "name": "Plan", "updatedAt": 60_001,
                    })),
                )
            })
            .unwrap();
        assert!(!created.is_empty());
        let patch = |v: Value| store.write_tracked(|w| w.patch(Table::Boards, &id, obj(v))).unwrap().1;
        assert!(patch(json!({ "board": "more", "updatedAt": 119_999 })).is_empty());
        assert!(!patch(json!({ "board": "more again", "updatedAt": 120_000 })).is_empty());
        assert!(!patch(json!({ "name": "Second plan", "updatedAt": 120_001 })).is_empty());
    }

    /// Every window reads its projects. A new issue takes the project's next number, and that alone wakes nobody.
    #[test]
    fn the_next_issue_number_is_silent_after_the_first() {
        let (_store_dir, store_path) = temp_db("next-number-track");
        let store = Store::open_for_test(&store_path, &[4u8; 32]).unwrap();
        let project =
            json!({ "workspaceId": krnl_core::new_id(Table::Workspaces), "name": "Launch", "nextIssueNumber": 1 });
        let (id, _) = store.write_tracked(|w| w.insert(Table::Projects, obj(project))).unwrap();
        let patch = |v: Value| store.write_tracked(|w| w.patch(Table::Projects, &id, obj(v))).unwrap().1;
        assert!(!patch(json!({ "nextIssueNumber": 2 })).is_empty(), "a project's first issue changes how it looks");
        assert!(patch(json!({ "nextIssueNumber": 3 })).is_empty());
        assert!(!patch(json!({ "nextIssueNumber": 4, "name": "Lift off" })).is_empty());
    }

    /// An open AI session says hello every two minutes, and its agent's other sessions need not hear of it.
    #[test]
    fn a_session_seen_again_does_not_name_its_agent() {
        let (_store_dir, store_path) = temp_db("session-seen-track");
        let store = Store::open_for_test(&store_path, &[4u8; 32]).unwrap();
        let [space, agent, owner] = [Table::Workspaces, Table::Members, Table::Members].map(krnl_core::new_id);
        let session = json!({ "workspaceId": space, "agentId": agent, "ownerId": owner, "lastSeenAt": 1 });
        let (id, made) = store.write_tracked(|w| w.insert(Table::LiveSessions, obj(session))).unwrap();
        let mut others = vec![format!("ws:{space}"), format!("id:{owner}")];
        others.sort();
        let mut every = [others.clone(), vec![format!("id:{agent}")]].concat();
        every.sort();
        let named = |writes: Scopes| writes.0.into_keys().collect::<Vec<_>>();
        assert_eq!(named(made), every);
        let patch = |v: Value| named(store.write_tracked(|w| w.patch(Table::LiveSessions, &id, obj(v))).unwrap().1);
        assert_eq!(patch(json!({ "lastSeenAt": 2 })), others);
        assert_eq!(patch(json!({ "lastSeenAt": 3, "cwd": "atlas" })), every);
        assert_eq!(patch(json!({ "endedAt": 4 })), every);
    }

    /// A post in a channel wakes that channel's message list and nothing pinned elsewhere.
    #[test]
    fn a_write_wakes_the_reads_it_changes() {
        let (_store_dir, store_path) = temp_db("track");
        let store = Store::open_for_test(&store_path, &[4u8; 32]).unwrap();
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
        let (_store_dir, store_path) = temp_db("track-delete");
        let store = Store::open_for_test(&store_path, &[4u8; 32]).unwrap();
        let (ws, channel, message) = store
            .write(|w| {
                let ws = w.insert(Table::Workspaces, obj(json!({"name": "S"})))?;
                let c = w.insert(Table::Channels, obj(json!({"workspaceId": ws, "name": "a"})))?;
                let m = w.insert(Table::Messages, obj(json!({"workspaceId": ws, "channelId": c, "body": "hi"})))?;
                Ok((ws, c, m))
            })
            .unwrap();
        let (_, alone) = store.read_tracked(|r| r.one(Table::Messages, &message)).unwrap();
        let (_, patched) =
            store.write_tracked(|w| w.patch(Table::Messages, &message, obj(json!({"body": "edited"})))).unwrap();
        let (gone, deleted) = store.write_tracked(|w| w.delete(Table::Messages, &message)).unwrap();
        assert_eq!(gone.unwrap()["body"], "edited");
        let told = |s: &Scopes| -> Vec<String> {
            s.0.iter().filter(|(_, tables)| tables.contains("messages")).map(|(scope, _)| scope.clone()).collect()
        };
        assert_eq!(told(&deleted), told(&patched));
        // One who reads the row alone hears of both, though its own topic goes with it (places.rs).
        let ws_topic = format!("ws:{ws}");
        assert!(!patched.0[&format!("id:{message}")].is_disjoint(&alone.0[&format!("id:{message}")]));
        assert!(!deleted.0[&ws_topic].is_disjoint(&alone.0[&ws_topic]));
        assert!(deleted.0.contains_key(&format!("id:{channel}")) && deleted.0.contains_key(&format!("ws:{ws}")));
        assert_eq!(store.read(|r| r.get(Table::Messages, &message)).unwrap(), None);
        let (again, nothing) = store.write_tracked(|w| w.delete(Table::Messages, &message)).unwrap();
        assert_eq!(again, None);
        assert!(nothing.is_empty());
    }

    /// A database and its rows are pinned to their own ids, a row's write is announced to its database by the
    /// row's id, and only a change of what a view shows of a database is a schema change. TS: runtime.ts:248, :288
    #[test]
    fn database_reads_and_writes_are_pinned_to_their_ids() {
        let (_store_dir, store_path) = temp_db("track-databases");
        let store = Store::open_for_test(&store_path, &[4u8; 32]).unwrap();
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
        let (_store_dir, store_path) = temp_db("track-row-undefined");
        let store = Store::open_for_test(&store_path, &[4u8; 32]).unwrap();
        let (_, wrote) = store
            .write_tracked(|w| {
                let ws = w.insert(Table::Workspaces, obj(json!({"name": "S"})))?;
                w.insert(Table::DatabaseRows, obj(json!({"workspaceId": ws, "values": {}})))
            })
            .unwrap();
        assert!(wrote.0["id:undefined"].contains("databaseRows"));
    }

    /// Announcing a row, as a computed value that changed does, wakes its database by the row's id and the row's
    /// own readers, and writes nothing. TS: runtime.ts:1664 announceDatabaseRows
    #[test]
    fn announcing_a_row_wakes_its_database_and_its_readers() {
        let (_store_dir, store_path) = temp_db("track-announce");
        let store = Store::open_for_test(&store_path, &[4u8; 32]).unwrap();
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

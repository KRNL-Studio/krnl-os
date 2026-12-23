//! One issue, channel or message by id, heard for what the reader uses of it.
//!
//! `Read::get` listens to the row's whole table in its workspace: a window that asked about one issue asked
//! again after a change to any issue. Most reads want a row only to learn where it is filed, and so who may see
//! it, and what it is called. That seldom changes. So a write announces these beside the table's own name:
//!
//! - `<table>Places`, in the workspace: a row was moved, renamed, archived or deleted (`place_of`).
//! - `<table>Itself`, on the row's own topic: this row changed. Not told of a new row, which nobody has yet.
//! - `<table>Any`, in the workspace: a row has gone, and its own topic with it, or one write changed too many
//!   to name each.

use anyhow::{ensure, Result};
use krnl_core::Table;
use serde_json::Value;

use crate::track::Scopes;
use crate::{track, Doc, Read};

/// What a deleted chat message keeps in place of its words, so its thread stays (lib/threads.ts).
pub const DELETED_BODY: &str = "_This message was deleted._";

/// The most topics one write names rows on. A socket that falls 4,096 notices behind asks for everything again
/// (krnl-api/src/live.rs), so a write to thousands of rows says it once for all of them.
const TOPICS: usize = 256;

/// The fields that say where a row is and what it is called. None for a table that is not read this way.
fn place_fields(table: Table) -> Option<&'static [&'static str]> {
    Some(match table {
        Table::Issues => &["workspaceId", "projectId", "folderId", "number", "title"],
        Table::Channels => &["workspaceId", "projectId", "folderId", "name", "archivedAt"],
        Table::Messages => &["workspaceId", "channelId", "parentId", "deletedAt"],
        _ => return None,
    })
}

/// A row's place: only the fields a change of which `<table>Places` tells, so a reader cannot use another.
fn place_of(table: Table, row: &Doc) -> Option<Doc> {
    let mut place = Doc::new();
    for field in ["_id", "_creationTime"].iter().chain(place_fields(table)?) {
        if let Some(value) = row.get(*field) {
            place.insert((*field).to_owned(), value.clone());
        }
    }
    // A message deleted before `deletedAt` was kept says so by its words.
    let body = row.get("body").filter(|body| *body == DELETED_BODY);
    if let (Table::Messages, Some(body), Some(edited)) = (table, body, row.get("editedAt")) {
        place.insert("body".into(), body.clone());
        place.insert("editedAt".into(), edited.clone());
    }
    Some(place)
}

fn text<'a>(row: &'a Doc, field: &str) -> Option<&'a str> {
    row.get(field).and_then(Value::as_str)
}

impl Read<'_> {
    /// Where an issue, channel or message is filed and what it is called, and nothing else of it. The window asks
    /// again when that changes for any row of its table, and not when one is worked on or written in.
    pub fn place(&self, table: Table, id: &str) -> Result<Option<Doc>> {
        ensure!(place_fields(table).is_some(), "{} are not read by their place", table.name());
        let Some(row) = self.get_untracked(table, id)? else { return Ok(None) };
        match text(&row, "workspaceId") {
            Some(workspace) => {
                self.reads.borrow_mut().add(format!("ws:{workspace}"), format!("{}Places", table.name()));
            }
            None => track::note_doc_read(self, table, &row)?,
        }
        Ok(place_of(table, &row))
    }

    /// For something that names a row which is not here: listens to the whole table, as the row may still come from
    /// another device.
    pub fn await_row(&self, table: Table, workspace: &str) {
        self.reads.borrow_mut().add(format!("ws:{workspace}"), table.name());
    }

    /// One whole issue, channel or message. The window asks again when this row changes, and not when another does.
    pub fn one(&self, table: Table, id: &str) -> Result<Option<Doc>> {
        ensure!(place_fields(table).is_some(), "{} are not read one by one", table.name());
        let Some(row) = self.get_untracked(table, id)? else { return Ok(None) };
        match text(&row, "workspaceId") {
            Some(workspace) => {
                let mut reads = self.reads.borrow_mut();
                reads.add(format!("id:{id}"), format!("{}Itself", table.name()));
                reads.add(format!("ws:{workspace}"), format!("{}Any", table.name()));
            }
            None => track::note_doc_read(self, table, &row)?,
        }
        Ok(Some(row))
    }
}

/// Adds what a write to a row tells those who read it alone, or read its place.
pub(crate) fn note_write(writes: &mut Scopes, table: Table, before: Option<&Doc>, after: Option<&Doc>) {
    // Nobody has a new row yet. One who asked for it and got nothing listens as `Read::get` would have them.
    let Some(row) = before else { return };
    if place_fields(table).is_none() || before == after {
        return;
    }
    let moved = place_of(table, row) != after.and_then(|after| place_of(table, after));
    let named = after.is_some() && writes.0.len() < TOPICS;
    if let Some(id) = text(row, "_id").filter(|_| named) {
        writes.add(format!("id:{id}"), format!("{}Itself", table.name()));
    }
    for workspace in [before, after].into_iter().flatten().filter_map(|row| text(row, "workspaceId")) {
        if moved {
            writes.add(format!("ws:{workspace}"), format!("{}Places", table.name()));
        }
        if !named {
            writes.add(format!("ws:{workspace}"), format!("{}Any", table.name()));
        }
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::{temp_db, Store, Write};

    fn obj(v: Value) -> Doc {
        v.as_object().unwrap().clone()
    }

    /// What a write says of issues alone: by topic, the names it tells there other than the table's own.
    fn told(store: &Store, write: impl FnOnce(&Write) -> Result<()>) -> Vec<(String, String)> {
        let ((), writes) = store.write_tracked(write).unwrap();
        let named = |(topic, tables): (String, std::collections::BTreeSet<String>)| {
            tables.into_iter().filter(|t| *t != "issues").map(|t| (topic.clone(), t)).collect::<Vec<_>>()
        };
        writes.0.into_iter().flat_map(named).collect()
    }

    fn issue(ws: &str, n: usize) -> Doc {
        obj(json!({ "workspaceId": ws, "title": format!("Issue {n}"), "description": "Long", "status": "todo" }))
    }

    #[test]
    fn a_write_says_what_became_of_the_row_and_nothing_of_a_new_one() {
        let (_dir, path) = temp_db("places");
        let store = Store::open_for_test(&path, &[4u8; 32]).unwrap();
        let ws = krnl_core::new_id(Table::Workspaces);
        let id = store.write(|w| w.insert(Table::Issues, issue(&ws, 1))).unwrap();
        let (here, itself) = (format!("ws:{ws}"), (format!("id:{id}"), "issuesItself".to_owned()));
        let patch = |v: Value| told(&store, |w| w.patch(Table::Issues, &id, obj(v)).map(drop));

        assert!(told(&store, |w| w.insert(Table::Issues, issue(&ws, 2)).map(drop)).is_empty());
        let alone = vec![itself.clone()];
        assert_eq!(patch(json!({ "status": "done" })), alone);
        assert_eq!(patch(json!({ "rank": 3 })), alone, "though the folder and the rest hear nothing");
        assert_eq!(patch(json!({ "title": "Launch" })), [itself, (here.clone(), "issuesPlaces".into())]);
        // Its own topic went with it.
        let gone = told(&store, |w| w.delete(Table::Issues, &id).map(drop));
        assert_eq!(gone, [(here.clone(), "issuesAny".into()), (here, "issuesPlaces".into())]);
    }

    /// Thousands of topics in one write would push every socket behind, and each would then ask for everything again.
    #[test]
    fn a_write_to_many_rows_names_them_together() {
        let (_dir, path) = temp_db("places-many");
        let store = Store::open_for_test(&path, &[4u8; 32]).unwrap();
        let ws = krnl_core::new_id(Table::Workspaces);
        let ids: Vec<String> =
            store.write(|w| (0..600).map(|n| w.insert(Table::Issues, issue(&ws, n))).collect()).unwrap();
        let told = told(&store, |w| {
            ids.iter().try_for_each(|id| w.patch(Table::Issues, id, obj(json!({ "status": "done" }))).map(drop))
        });
        assert!(told.contains(&(format!("ws:{ws}"), "issuesAny".into())));
        assert!(told.len() <= TOPICS + 1, "{} names", told.len());
    }

    #[test]
    fn a_place_is_only_what_its_reader_hears_of() {
        let (_dir, path) = temp_db("places-read");
        let store = Store::open_for_test(&path, &[4u8; 32]).unwrap();
        let ws = krnl_core::new_id(Table::Workspaces);
        let id = store.write(|w| w.insert(Table::Issues, issue(&ws, 1))).unwrap();
        let (place, heard) = store.read_tracked(|r| r.place(Table::Issues, &id)).unwrap();
        let place = place.unwrap();
        assert_eq!(place.keys().collect::<Vec<_>>(), ["_creationTime", "_id", "title", "workspaceId"]);
        assert_eq!(json!(heard.0), json!({ format!("ws:{ws}"): ["issuesPlaces"] }));
        let (row, heard) = store.read_tracked(|r| r.one(Table::Issues, &id)).unwrap();
        assert_eq!(row.unwrap()["description"], "Long");
        assert_eq!(json!(heard.0), json!({ format!("id:{id}"): ["issuesItself"], format!("ws:{ws}"): ["issuesAny"] }));
        // A table that says nothing of its rows' places cannot be read this way.
        assert!(store.read(|r| r.place(Table::Docs, &krnl_core::new_id(Table::Docs))).is_err());
        // A message that was deleted before there was a time for it still says so.
        let said = |body: &str| obj(json!({ "workspaceId": ws, "body": body, "editedAt": 5 }));
        for (body, kept) in [(DELETED_BODY, Some(json!(DELETED_BODY))), ("Hello", None)] {
            let id = store.write(|w| w.insert(Table::Messages, said(body))).unwrap();
            let place = store.read(|r| r.place(Table::Messages, &id)).unwrap().unwrap();
            assert_eq!(place.get("body"), kept.as_ref());
        }
    }
}

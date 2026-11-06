//! Who this device signs in as, kept in its own local table. A synced person's tokenIdentifier
//! cannot change a binding. Only an account made by users:ensure may give way to another person.

use anyhow::{bail, Result};
use krnl_core::Table;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::{Read, Write};

/// How this device chose its person.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Via {
    Import,
    Ensure,
    Sync,
}

/// A token's binding, or whether the old users.tokenIdentifier lookup may still be used.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Binding {
    Bound {
        user_id: String,
        via: Via,
    },
    /// This token has no binding, but the database has others. No legacy lookup is allowed.
    Unbound,
    /// The database has no bindings at all, as on a database from before bindings.
    Empty,
}

#[derive(Deserialize)]
struct Row {
    #[serde(rename = "_id")]
    id: String,
    #[serde(rename = "userId")]
    user_id: String,
    via: Via,
}

fn row(r: &Read, token: &str) -> Result<Option<Row>> {
    r.first(Table::DeviceSignIns, &[("tokenIdentifier", json!(token))])?
        .map(|doc| Ok(serde_json::from_value(Value::Object(doc))?))
        .transpose()
}

/// The person bound to `token`, or whether this database has begun keeping bindings at all.
pub fn bound_user(r: &Read, token: &str) -> Result<Binding> {
    if let Some(row) = row(r, token)? {
        return Ok(Binding::Bound { user_id: row.user_id, via: row.via });
    }
    Ok(if r.count(Table::DeviceSignIns, &[])? == 0 { Binding::Empty } else { Binding::Unbound })
}

/// Bind this token to a person. The same person keeps their binding as it was; only a binding
/// made by users:ensure may be replaced, with a new row and creation time.
pub fn bind(w: &Write, token: &str, user_id: &str, via: Via) -> Result<()> {
    if let Some(row) = row(w, token)? {
        if row.user_id == user_id {
            return Ok(());
        }
        if row.via != Via::Ensure {
            bail!("{token}: this device already signs in as another person");
        }
        w.delete(Table::DeviceSignIns, &row.id)?;
    }
    let fields = json!({ "tokenIdentifier": token, "userId": user_id, "via": via });
    w.insert(Table::DeviceSignIns, fields.as_object().expect("an object").clone())?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{temp_db, Doc, Op, Store, TOMBSTONE};
    use krnl_core::{new_id, Hlc};

    fn store(name: &str) -> Store {
        Store::open(&temp_db(name), &[9u8; 32]).unwrap()
    }

    fn binding_row(store: &Store, token: &str) -> Doc {
        store.read(|r| Ok(r.first(Table::DeviceSignIns, &[("tokenIdentifier", json!(token))])?.unwrap())).unwrap()
    }

    #[test]
    fn a_binding_names_its_person_and_how_they_signed_in() {
        let store = store("bound-user");
        let user = new_id(Table::Users);
        store.write(|w| bind(w, "local|one", &user, Via::Import)).unwrap();
        assert_eq!(
            store.read(|r| bound_user(r, "local|one")).unwrap(),
            Binding::Bound { user_id: user.clone(), via: Via::Import }
        );
        let row = binding_row(&store, "local|one");
        assert_eq!(row.len(), 5);
        assert_eq!(row["tokenIdentifier"], "local|one");
        assert_eq!(row["userId"], user);
        assert_eq!(row["via"], "import");
        assert!(row["_creationTime"].as_f64().unwrap() > 0.0);
        assert!(Table::DeviceSignIns.is_local());
        assert!(!Table::DeviceSignIns.in_workspace());
        assert_eq!(Table::DeviceSignIns.number(), 41000);
    }

    #[test]
    fn no_bindings_and_only_other_bindings_are_different() {
        let store = store("unbound-user");
        assert_eq!(store.read(|r| bound_user(r, "local|one")).unwrap(), Binding::Empty);
        store.write(|w| bind(w, "local|two", &new_id(Table::Users), Via::Ensure)).unwrap();
        assert_eq!(store.read(|r| bound_user(r, "local|one")).unwrap(), Binding::Unbound);
    }

    #[test]
    fn an_ensure_binding_gives_way_in_a_new_row_at_a_later_time() {
        let store = store("replace-ensure");
        let (earlier, me) = (new_id(Table::Users), new_id(Table::Users));
        store.write(|w| bind(w, "local|one", &earlier, Via::Ensure)).unwrap();
        let before = binding_row(&store, "local|one");
        store.write(|w| bind(w, "local|one", &me, Via::Import)).unwrap();
        let after = binding_row(&store, "local|one");
        assert_ne!(after["_id"], before["_id"]);
        assert!(after["_creationTime"].as_f64().unwrap() > before["_creationTime"].as_f64().unwrap());
        assert_eq!(after["userId"], me);
        assert_eq!(after["via"], "import");
        store
            .read(|r| {
                assert_eq!(r.count(Table::DeviceSignIns, &[])?, 1);
                assert!(r.get(Table::DeviceSignIns, before["_id"].as_str().unwrap())?.is_none());
                Ok(())
            })
            .unwrap();
    }

    #[test]
    fn an_import_or_sync_binding_never_gives_way_to_another_person() {
        let store = store("refuse-rebinding");
        for (token, via) in [("local|import", Via::Import), ("local|sync", Via::Sync)] {
            store.write(|w| bind(w, token, &new_id(Table::Users), via)).unwrap();
            let before = binding_row(&store, token);
            for via in [Via::Ensure, Via::Import, Via::Sync] {
                let error = store.write(|w| bind(w, token, &new_id(Table::Users), via)).unwrap_err();
                assert!(error.to_string().contains(token), "{error}");
                assert!(error.to_string().contains("this device already signs in as another person"), "{error}");
                assert_eq!(binding_row(&store, token), before);
            }
        }
    }

    #[test]
    fn binding_the_same_person_again_changes_nothing() {
        let store = store("same-binding");
        let user = new_id(Table::Users);
        for (token, via) in [("local|ensure", Via::Ensure), ("local|import", Via::Import), ("local|sync", Via::Sync)] {
            store.write(|w| bind(w, token, &user, via)).unwrap();
            let before = binding_row(&store, token);
            for via in [Via::Ensure, Via::Import, Via::Sync] {
                let ((), writes) = store.write_tracked(|w| bind(w, token, &user, via)).unwrap();
                assert!(writes.is_empty());
                assert_eq!(binding_row(&store, token), before);
            }
        }
    }

    #[test]
    fn the_unique_index_refuses_a_second_row_even_outside_bind() {
        let store = store("binding-unique");
        let user = new_id(Table::Users);
        // One token starts through bind, the other through a direct insert before bind.
        store
            .write(|w| {
                bind(w, "local|bound", &user, Via::Import)?;
                let doc = json!({ "tokenIdentifier": "local|inserted", "userId": user, "via": "import" });
                w.insert(Table::DeviceSignIns, doc.as_object().unwrap().clone())?;
                bind(w, "local|inserted", &user, Via::Import)
            })
            .unwrap();
        for token in ["local|bound", "local|inserted"] {
            let before = binding_row(&store, token);
            let error = store
                .write(|w| {
                    let doc = json!({ "tokenIdentifier": token, "userId": new_id(Table::Users), "via": "ensure" });
                    w.insert(Table::DeviceSignIns, doc.as_object().unwrap().clone())
                })
                .unwrap_err();
            let sql = error.downcast_ref::<rusqlite::Error>().unwrap();
            assert!(
                matches!(sql, rusqlite::Error::SqliteFailure(e, _) if e.extended_code == rusqlite::ffi::SQLITE_CONSTRAINT_UNIQUE)
            );
            assert_eq!(binding_row(&store, token), before);
        }
    }

    #[test]
    fn bindings_write_nothing_to_the_change_log() {
        let store = store("binding-log");
        store.write(|w| bind(w, "local|one", &new_id(Table::Users), Via::Ensure)).unwrap();
        store.write(|w| bind(w, "local|one", &new_id(Table::Users), Via::Import)).unwrap();
        assert!(store.ops_since(0, 100).unwrap().0.is_empty());
    }

    #[test]
    fn incoming_changes_to_table_41000_are_dropped() {
        let store = store("binding-apply");
        let me = new_id(Table::Users);
        store.write(|w| bind(w, "local|one", &me, Via::Import)).unwrap();
        let before = binding_row(&store, "local|one");
        let incoming = new_id(Table::DeviceSignIns);
        let fields = [
            (incoming.as_str(), "_creationTime", json!(1)),
            (incoming.as_str(), "tokenIdentifier", json!("local|two")),
            (incoming.as_str(), "userId", json!(new_id(Table::Users))),
            (incoming.as_str(), "via", json!("sync")),
            (before["_id"].as_str().unwrap(), "userId", json!(new_id(Table::Users))),
            (before["_id"].as_str().unwrap(), TOMBSTONE, json!(true)),
        ];
        let ops: Vec<_> = fields
            .into_iter()
            .enumerate()
            .map(|(n, (id, field, value))| Op {
                hlc: Hlc { millis: 1, counter: n as u32, device: 42 }.encode(),
                table: 41000,
                id: id.to_owned(),
                field: field.to_owned(),
                value: Some(value),
            })
            .collect();
        let (changed, writes) = store.write_tracked(|w| w.apply(&ops)).unwrap();
        assert_eq!(changed, 0);
        assert!(writes.is_empty());
        assert_eq!(binding_row(&store, "local|one"), before);
        assert_eq!(store.read(|r| bound_user(r, "local|two")).unwrap(), Binding::Unbound);
        assert_eq!(store.read(|r| r.count(Table::DeviceSignIns, &[])).unwrap(), 1);
        assert!(store.ops_since(0, 100).unwrap().0.is_empty());
    }
}

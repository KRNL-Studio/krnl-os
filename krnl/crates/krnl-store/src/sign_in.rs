//! Who this device signs in as, kept in its own local table. A synced person's tokenIdentifier
//! cannot change a binding. Only an ensure binding, including one adopted at the upgrade, may
//! give way to another person.

use std::collections::{HashMap, HashSet};

use anyhow::{bail, Result};
use krnl_core::{new_id, Hlc, Table};
use rusqlite::{Connection, OptionalExtension};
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

/// The person this token signs in as, if this device has bound it to one.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Binding {
    Bound {
        user_id: String,
        via: Via,
    },
    /// This token has no binding on this device.
    Unbound,
}

#[derive(Deserialize)]
struct Row {
    #[serde(rename = "_id")]
    id: String,
    #[serde(rename = "userId")]
    user_id: String,
    via: Via,
    adoption: Option<Adoption>,
}

#[derive(Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
enum Adoption {
    Replayed,
    LegacyUnverified,
}

fn row(r: &Read, token: &str) -> Result<Option<Row>> {
    r.first(Table::DeviceSignIns, &[("tokenIdentifier", json!(token))])?
        .map(|doc| Ok(serde_json::from_value(Value::Object(doc))?))
        .transpose()
}

/// The person bound to `token`. A person's synced fields never choose who signs in.
pub fn bound_user(r: &Read, token: &str) -> Result<Binding> {
    if let Some(row) = row(r, token)? {
        return Ok(Binding::Bound { user_id: row.user_id, via: row.via });
    }
    Ok(Binding::Unbound)
}

/// Shared writes must wait for an explicit local selection if an older binding could have come
/// from the original adoption migration. Standalone sign-in continues using the existing binding.
pub fn needs_shared_reselection(r: &Read, token: &str) -> Result<bool> {
    Ok(row(r, token)?.is_some_and(|row| row.adoption == Some(Adoption::LegacyUnverified)))
}

/// Read the pairing binding in one snapshot. An audited legacy choice cannot be forwarded.
pub fn pairing_user(r: &Read, token: &str) -> Result<Option<String>> {
    let Some(row) = row(r, token)? else { return Ok(None) };
    if row.adoption == Some(Adoption::LegacyUnverified) {
        bail!("select the local sign-in again before pairing");
    }
    Ok(Some(row.user_id))
}

/// Adopt this device's own sign-ins once, inside the migration transaction. A local assignment
/// still has to hold on the unambiguous live user row.
pub(crate) fn adopt(conn: &Connection, migration: &str, existing: bool) -> Result<()> {
    if migration != "deviceSignIns/002-adopt" || !existing {
        return Ok(());
    }
    let device: Option<String> =
        conn.query_row("select value from meta where key = 'device'", [], |r| r.get(0)).optional()?;
    let Some(device) = device.and_then(|d| u64::from_str_radix(&d, 16).ok()) else { return Ok(()) };
    let ours = |hlc: &str| Hlc::decode(hlc).is_some_and(|h| h.device == device);
    // Clearing a row can revoke its own claim, but cannot reinstate an older claim on another row.
    let mut on_row = HashMap::<String, String>::new();
    let mut claims = HashMap::<String, String>::new();
    let mut deleted = HashSet::new();
    let mut history = conn.prepare(
        "select hlc, id, field, value from ops
          where tbl = ?1 and field in ('tokenIdentifier', '_deleted') order by hlc",
    )?;
    let mut history = history.query([Table::Users.number()])?;
    while let Some(row) = history.next()? {
        let id: String = row.get(1)?;
        let field: String = row.get(2)?;
        let token = if field == crate::TOMBSTONE {
            deleted.insert(id.clone());
            None
        } else {
            let value: Option<String> = row.get(3)?;
            value.and_then(|s| serde_json::from_str::<String>(&s).ok())
        };
        let gone = deleted.contains(&id);
        if let Some(previous) = on_row.get(&id).filter(|previous| gone || token.as_ref() != Some(*previous)) {
            if claims.get(previous) == Some(&id) {
                claims.remove(previous);
            }
            on_row.remove(&id);
        }
        let hlc: String = row.get(0)?;
        if let Some(token) = token.filter(|token| !gone && !token.contains('\0') && ours(&hlc)) {
            on_row.insert(id.clone(), token.clone());
            claims.insert(token, id);
        }
    }
    let people: Vec<(String, String)> = conn
        .prepare(
            "select u.id, u.doc ->> '$.tokenIdentifier' from users u
             where json_type(u.doc, '$.tokenIdentifier') = 'text'
             and (select count(*) from users other
                  where other.doc ->> '$.tokenIdentifier' = u.doc ->> '$.tokenIdentifier') = 1
             and not exists (select 1 from deviceSignIns b
                             where b.doc ->> '$.tokenIdentifier' = u.doc ->> '$.tokenIdentifier')",
        )?
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
        .collect::<rusqlite::Result<_>>()?;
    let mut first_created = conn.prepare(
        "select hlc from ops where tbl = ?1 and id = ?2 and field = '_creationTime' order by hlc asc limit 1",
    )?;
    for (user_id, token) in people {
        if claims.get(&token) != Some(&user_id) {
            continue;
        }
        let created: Option<String> =
            first_created.query_row(rusqlite::params![Table::Users.number(), user_id], |r| r.get(0)).optional()?;
        let Some(created) = created.as_deref().and_then(Hlc::decode) else { continue };
        let via = if created.device == device { Via::Ensure } else { Via::Import };
        let doc = json!({ "tokenIdentifier": token, "userId": user_id, "via": via, "adoption": "replayed" });
        conn.execute(
            "insert into deviceSignIns (id, created, doc) values (?1, ?2, ?3)",
            rusqlite::params![new_id(Table::DeviceSignIns), crate::now_ms(), doc.to_string()],
        )?;
    }
    Ok(())
}

/// Bind this token to a person. The same person keeps their binding as it was; only a binding
/// via ensure may be replaced, with a new row and creation time.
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

    fn store(name: &str) -> (crate::test_support::TempDir, Store) {
        let (dir, path) = temp_db(name);
        let store = Store::open_for_test(&path, &[9u8; 32]).unwrap();
        (dir, store)
    }

    fn binding_row(store: &Store, token: &str) -> Doc {
        store.read(|r| Ok(r.first(Table::DeviceSignIns, &[("tokenIdentifier", json!(token))])?.unwrap())).unwrap()
    }

    #[test]
    fn a_binding_names_its_person_and_how_they_signed_in() {
        let (_dir, store) = store("bound-user");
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
    fn a_missing_binding_is_unbound_with_or_without_other_bindings() {
        let (_dir, store) = store("unbound-user");
        assert_eq!(store.read(|r| bound_user(r, "local|one")).unwrap(), Binding::Unbound);
        store.write(|w| bind(w, "local|two", &new_id(Table::Users), Via::Ensure)).unwrap();
        assert_eq!(store.read(|r| bound_user(r, "local|one")).unwrap(), Binding::Unbound);
    }

    #[test]
    fn an_upgrade_adopts_all_unique_locally_written_tokens_once() {
        let (_path_dir, path) = temp_db("adopt-sign-ins");
        let key = [9u8; 32];
        let store = Store::open_with_legacy_ops(&path, &key).unwrap();
        let token = format!("local|{}", store.device());
        let (a, b, remote, overwritten, missing) = store
            .write(|w| {
                w.conn().execute_batch(
                    "drop table deviceSignIns;
                 delete from migrations where name like 'deviceSignIns/%';",
                )?;
                let person = |token: &str| {
                    w.insert(Table::Users, json!({ "tokenIdentifier": token }).as_object().unwrap().clone())
                };
                let a = person(&token)?;
                let b = person("test|bea")?;
                person("test|duplicated")?;
                person("test|duplicated")?;
                let overwritten = person("test|overwritten")?;
                let missing = person("test|no-log")?;
                w.conn().execute(
                    "delete from ops where tbl = ?1 and id = ?2 and field = 'tokenIdentifier'",
                    rusqlite::params![Table::Users.number(), missing],
                )?;
                let newest: String = w.conn().query_row("select max(hlc) from ops", [], |r| r.get(0))?;
                let clock = Hlc { millis: Hlc::decode(&newest).unwrap().millis + 1, counter: 0, device: 42 };
                let remote = new_id(Table::Users);
                let changes = [
                    (overwritten.as_str(), "tokenIdentifier", json!("test|overwritten")),
                    (remote.as_str(), "_creationTime", json!(1)),
                    (remote.as_str(), "tokenIdentifier", json!("test|remote")),
                ];
                let ops: Vec<_> = changes
                    .into_iter()
                    .enumerate()
                    .map(|(n, (id, field, value))| Op {
                        hlc: Hlc { counter: n as u32, ..clock }.encode(),
                        table: Table::Users.number(),
                        id: id.into(),
                        field: field.into(),
                        value: Some(value),
                    })
                    .collect();
                w.apply(&ops)?;
                // A later local change to another field does not make the remote token ours.
                w.patch(Table::Users, &remote, json!({ "name": "From elsewhere" }).as_object().unwrap().clone())?;
                // This arrived last, but its older HLC must not hide the local writer of A's token.
                w.apply(&[Op {
                    hlc: Hlc { millis: 1, counter: 0, device: 42 }.encode(),
                    table: Table::Users.number(),
                    id: a.clone(),
                    field: "tokenIdentifier".into(),
                    value: Some(json!("test|older")),
                }])?;
                Ok((a, b, remote, overwritten, missing))
            })
            .unwrap();
        let before = store.ops_since(0, 1000).unwrap();
        assert!(before
            .0
            .iter()
            .any(|op| op.id == remote && op.field == "tokenIdentifier" && Hlc::decode(&op.hlc).unwrap().device == 42));
        let users_before = store
            .read(|r| {
                [&a, &b, &remote, &overwritten, &missing]
                    .into_iter()
                    .map(|id| r.get(Table::Users, id))
                    .collect::<Result<Vec<_>>>()
            })
            .unwrap();
        drop(store);

        let store = Store::open_with_legacy_ops(&path, &key).unwrap();
        store
            .read(|r| {
                assert_eq!(bound_user(r, &token)?, Binding::Bound { user_id: a.clone(), via: Via::Ensure });
                assert_eq!(bound_user(r, "test|bea")?, Binding::Bound { user_id: b.clone(), via: Via::Ensure });
                // Another device wrote the same token later: this device still wrote it first.
                assert_eq!(
                    bound_user(r, "test|overwritten")?,
                    Binding::Bound { user_id: overwritten.clone(), via: Via::Ensure }
                );
                for token in ["test|duplicated", "test|remote", "test|no-log"] {
                    assert_eq!(bound_user(r, token)?, Binding::Unbound, "{token}");
                }
                assert_eq!(r.count(Table::DeviceSignIns, &[])?, 3);
                let users = [&a, &b, &remote, &overwritten, &missing]
                    .into_iter()
                    .map(|id| r.get(Table::Users, id))
                    .collect::<Result<Vec<_>>>()?;
                assert_eq!(users, users_before);
                Ok(())
            })
            .unwrap();
        assert_eq!(store.ops_since(0, 1000).unwrap(), before);
        let first = binding_row(&store, &token);
        let second = binding_row(&store, "test|bea");
        store
            .write(|w| {
                w.insert(
                    Table::Users,
                    json!({ "tokenIdentifier": "test|after-upgrade" }).as_object().unwrap().clone(),
                )?;
                Ok(())
            })
            .unwrap();
        drop(store);
        let store = Store::open_with_legacy_ops(&path, &key).unwrap();
        assert_eq!(binding_row(&store, &token), first);
        assert_eq!(binding_row(&store, "test|bea"), second);
        assert_eq!(store.read(|r| bound_user(r, "test|after-upgrade")).unwrap(), Binding::Unbound);
    }

    #[test]
    fn a_database_that_ran_the_table_migration_before_adoption_still_adopts_once() {
        // PR #304's first round (e30988d) shipped deviceSignIns/001-table without adoption, so a
        // database it opened has the table, perhaps some bindings, and people never adopted.
        let (_path_dir, path) = temp_db("adopt-after-first-round");
        let key = [9u8; 32];
        let store = Store::open_with_legacy_ops(&path, &key).unwrap();
        let token = format!("local|{}", store.device());
        let (me, bea) = store
            .write(|w| {
                w.conn().execute_batch("delete from migrations where name = 'deviceSignIns/002-adopt';")?;
                let person = |token: &str| {
                    w.insert(Table::Users, json!({ "tokenIdentifier": token }).as_object().unwrap().clone())
                };
                let me = person(&token)?;
                let bea = w.insert(Table::Users, Doc::new())?;
                person("test|bea")?;
                // Bea has an explicit binding even though the legacy user data suggests a different row.
                bind(w, "test|bea", &bea, Via::Ensure)?;
                Ok((me, bea))
            })
            .unwrap();
        let bea_binding = binding_row(&store, "test|bea");
        let logged = store.ops_since(0, 1000).unwrap();
        drop(store);

        let store = Store::open_with_legacy_ops(&path, &key).unwrap();
        store
            .read(|r| {
                assert_eq!(bound_user(r, &token)?, Binding::Bound { user_id: me.clone(), via: Via::Ensure });
                assert_eq!(bound_user(r, "test|bea")?, Binding::Bound { user_id: bea.clone(), via: Via::Ensure });
                assert_eq!(r.count(Table::DeviceSignIns, &[])?, 2);
                Ok(())
            })
            .unwrap();
        assert_eq!(binding_row(&store, "test|bea"), bea_binding);
        assert_eq!(store.ops_since(0, 1000).unwrap(), logged);
        let mine = binding_row(&store, &token);
        drop(store);
        let store = Store::open_with_legacy_ops(&path, &key).unwrap();
        assert_eq!(binding_row(&store, &token), mine);
        assert_eq!(store.read(|r| r.count(Table::DeviceSignIns, &[])).unwrap(), 2);
    }

    #[test]
    fn adoption_replays_clears_reassignments_and_deletions_without_fallback() {
        let (_path_dir, path) = temp_db("adopt-replay");
        let key = [9u8; 32];
        let store = Store::open_with_legacy_ops(&path, &key).unwrap();
        let moved_to = store
            .write(|w| {
                w.conn().execute("delete from migrations where name glob 'deviceSignIns/00[23]-*'", [])?;
                let person = |token: &str| {
                    w.insert(Table::Users, json!({"tokenIdentifier": token}).as_object().unwrap().clone())
                };
                let clear = |user: &str| {
                    w.patch(Table::Users, user, json!({"tokenIdentifier": null}).as_object().unwrap().clone())
                };
                let cleared = person("test|cleared")?;
                clear(&cleared)?;
                let moved_from = person("test|moved")?;
                clear(&moved_from)?;
                let moved_to = person("test|moved")?;
                person("test|deleted")?;
                let deleted = person("test|deleted")?;
                w.delete(Table::Users, &deleted)?;

                let latest: String = w.conn().query_row("select max(hlc) from ops", [], |row| row.get(0))?;
                let hlc = Hlc { millis: Hlc::decode(&latest).unwrap().millis + 1, counter: 0, device: 42 };
                w.apply(&[Op {
                    hlc: hlc.encode(),
                    table: Table::Users.number(),
                    id: cleared,
                    field: "tokenIdentifier".into(),
                    value: Some(json!("test|cleared")),
                }])?;
                Ok(moved_to)
            })
            .unwrap();
        drop(store);
        let store = Store::open_with_legacy_ops(&path, &key).unwrap();
        store
            .read(|r| {
                assert_eq!(bound_user(r, "test|cleared")?, Binding::Unbound);
                assert_eq!(bound_user(r, "test|deleted")?, Binding::Unbound);
                assert_eq!(bound_user(r, "test|moved")?, Binding::Bound { user_id: moved_to, via: Via::Ensure });
                assert!(!needs_shared_reselection(r, "test|moved")?);
                Ok(())
            })
            .unwrap();
        assert_eq!(binding_row(&store, "test|moved")["adoption"], "replayed");
    }

    #[test]
    fn audit_preserves_bindings_and_flags_only_unprovable_adoptions() {
        let (_path_dir, path) = temp_db("audit-adoption");
        let key = [9u8; 32];
        let store = Store::open_with_legacy_ops(&path, &key).unwrap();
        let user = new_id(Table::Users);
        store
            .write(|w| {
                for (token, created, via) in [
                    ("test|ambiguous", 10.0, Via::Import),
                    ("test|explicit", 10.25, Via::Ensure),
                    ("test|sync", 10.0, Via::Sync),
                ] {
                    let doc = json!({"tokenIdentifier": token, "userId": user, "via": via});
                    w.conn().execute(
                        "insert into deviceSignIns values (?1, ?2, ?3)",
                        (new_id(Table::DeviceSignIns), created, doc.to_string()),
                    )?;
                }
                w.conn().execute("delete from migrations where name = 'deviceSignIns/003-audit-adoption'", [])?;
                Ok(())
            })
            .unwrap();
        let explicit = binding_row(&store, "test|explicit");
        let sync = binding_row(&store, "test|sync");
        let ambiguous = binding_row(&store, "test|ambiguous");
        drop(store);
        for _ in 0..2 {
            let store = Store::open_with_legacy_ops(&path, &key).unwrap();
            store
                .read(|r| {
                    assert!(needs_shared_reselection(r, "test|ambiguous")?);
                    assert!(!needs_shared_reselection(r, "test|explicit")?);
                    assert!(!needs_shared_reselection(r, "test|sync")?);
                    assert_eq!(
                        bound_user(r, "test|ambiguous")?,
                        Binding::Bound { user_id: user.clone(), via: Via::Import }
                    );
                    Ok(())
                })
                .unwrap();
            assert_eq!(binding_row(&store, "test|explicit"), explicit);
            assert_eq!(binding_row(&store, "test|sync"), sync);
            let mut audited = binding_row(&store, "test|ambiguous");
            assert_eq!(audited.remove("adoption"), Some(json!("legacy_unverified")));
            assert_eq!(audited, ambiguous);
        }
    }

    #[test]
    fn a_new_database_adopts_no_one() {
        let (_dir, path) = temp_db("adopt-new");
        let store = Store::open_with_legacy_ops(&path, &[7; 32]).unwrap();
        store
            .read(|r| {
                assert_eq!(r.count(Table::DeviceSignIns, &[])?, 0);
                let ran: i64 = r.conn().query_row(
                    "select count(*) from migrations where name like 'deviceSignIns/%'",
                    [],
                    |row| row.get(0),
                )?;
                assert_eq!(ran, 3);
                Ok(())
            })
            .unwrap();
    }

    #[test]
    fn an_upgrade_binds_a_person_an_earlier_import_signed_in_as_via_import() {
        let (_path_dir, path) = temp_db("adopt-imported");
        let key = [9u8; 32];
        let store = Store::open_with_legacy_ops(&path, &key).unwrap();
        let token = format!("local|{}", store.device());
        let me = new_id(Table::Users);
        store
            .write(|w| {
                w.conn().execute_batch(
                    "drop table deviceSignIns;
                 delete from migrations where name like 'deviceSignIns/%';",
                )?;
                // As krnl-import wrote a person before bindings: their row on the file's own clock,
                // then this device's token on this device's clock.
                let ops: Vec<_> = [("_creationTime", json!(1)), ("email", json!("me@example.com"))]
                    .into_iter()
                    .enumerate()
                    .map(|(n, (field, value))| Op {
                        hlc: Hlc { millis: 1, counter: n as u32, device: 77 }.encode(),
                        table: Table::Users.number(),
                        id: me.clone(),
                        field: field.into(),
                        value: Some(value),
                    })
                    .collect();
                w.apply(&ops)?;
                w.patch(Table::Users, &me, json!({ "tokenIdentifier": token }).as_object().unwrap().clone())?;
                Ok(())
            })
            .unwrap();
        drop(store);
        let store = Store::open_with_legacy_ops(&path, &key).unwrap();
        assert_eq!(
            store.read(|r| bound_user(r, &token)).unwrap(),
            Binding::Bound { user_id: me.clone(), via: Via::Import }
        );
        let error = store.write(|w| bind(w, &token, &new_id(Table::Users), Via::Sync)).unwrap_err();
        assert!(error.to_string().contains("this device already signs in as another person"), "{error}");
    }

    #[test]
    fn an_ensure_binding_gives_way_in_a_new_row_at_a_later_time() {
        let (_dir, store) = store("replace-ensure");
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
        let (_dir, store) = store("refuse-rebinding");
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
        let (_dir, store) = store("same-binding");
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
        let (_dir, store) = store("binding-unique");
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
                matches!(sql, rusqlite::Error::SqliteFailure(e, _) if e.extended_code.get() == rusqlite::ffi::SQLITE_CONSTRAINT_UNIQUE)
            );
            assert_eq!(binding_row(&store, token), before);
        }
    }

    #[test]
    fn bindings_write_nothing_to_the_change_log() {
        let (_dir, store) = store("binding-log");
        store.write(|w| bind(w, "local|one", &new_id(Table::Users), Via::Ensure)).unwrap();
        store.write(|w| bind(w, "local|one", &new_id(Table::Users), Via::Import)).unwrap();
        assert!(store.ops_since(0, 100).unwrap().0.is_empty());
    }

    #[test]
    fn incoming_changes_to_table_41000_are_dropped() {
        let (_dir, store) = store("binding-apply");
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

//! Preview assertions from hub/convex/accountDeletion.test.ts:65-84, especially :68-70 and :83.
//! The other three TS cases (:86, :104, :157) exercise deletion mutations/jobs and are not ported
//! here. Extra cases cover the preview's source boundaries in accountDeletion.ts:35-90 only.

use super::*;
use crate::functions::world::{person, World};
use crate::functions::{fields, find, Run};

fn preview(w: &World) -> Value {
    w.ok(&w.owner, "accountDeletion:preview", json!({}))
}

fn account(w: &World) -> String {
    w.ok(&w.owner, "users:me", json!({}))["_id"].as_str().unwrap().to_owned()
}

fn place(ws: &str, name: &str) -> Value {
    json!({ "workspaceId": ws, "name": name })
}

// TS: accountDeletion.ts:69,80-81. Both an unprovisioned and a no-longer-present user return null.
#[test]
fn anonymous_and_missing_accounts_return_null_after_argument_validation() {
    let w = World::new("account-preview-anonymous");
    let stranger = person("new");
    assert_eq!(w.ok(&stranger, "accountDeletion:preview", json!({})), Value::Null);
    for bad in [Value::Null, json!([]), json!({ "extra": true })] {
        assert!(matches!(w.call(&stranger, "accountDeletion:preview", bad), Err(AppError::BadArgs(_))));
    }
    let user = account(&w);
    w.app.store.write(|tx| tx.delete(Table::Users, &user).map(|_| ())).unwrap();
    assert_eq!(preview(&w), Value::Null);
}

// TS: accountDeletion.ts:84-87. A new account has no workspaces and an absent email is ''.
#[test]
fn new_accounts_keep_their_real_email_and_optional_deletion_shape() {
    let w = World::new("account-preview-new");
    let newcomer = person("new");
    let user = w.ok(&newcomer, "users:ensure", json!({ "email": "new@example.test" }));
    assert_eq!(
        w.ok(&newcomer, "accountDeletion:preview", json!({})),
        json!({ "email": "new@example.test", "blockers": [], "alone": [] })
    );
    w.patch(Table::Users, user.as_str().unwrap(), json!({ "email": null }));
    assert_eq!(w.ok(&newcomer, "accountDeletion:preview", json!({}))["email"], "");
}

// TS: accountDeletion.test.ts:68-70, :83, with the lone owner isolated from the shared workspace.
#[test]
fn one_owner_is_alone_and_pending_deletion_still_previews_the_same_plan() {
    let w = World::new("account-preview-alone");
    let user = account(&w);
    w.patch(Table::Users, &user, json!({ "email": "Rohit@Example.test" }));
    let expected = json!({ "email": "Rohit@Example.test", "blockers": [], "alone": [place(&w.ws, "KRNL")] });
    assert_eq!(preview(&w), expected);
    w.patch(Table::Users, &user, json!({ "deletion": { "at": 12345.5, "requestedAt": 100, "job": "private" } }));
    let mut pending = expected;
    pending["deletion"] = json!({ "at": 12345.5 });
    assert_eq!(preview(&w), pending);
    assert_eq!(w.ok(&w.owner, "workspaces:get", json!({ "workspaceId": w.ws })), Value::Null);
}

// TS: accountDeletion.test.ts:68-73. Agents never count as other humans or other owners.
#[test]
fn only_owner_of_a_shared_workspace_is_blocked_until_another_human_is_owner() {
    let w = World::new("account-preview-blocker");
    let solo = w.ok(&w.owner, "workspaces:create", json!({ "name": "Solo" }));
    let (_, other) = w.join("priya");
    let agent = w.add_agent("Owner agent");
    w.patch(Table::Members, &agent, json!({ "role": "owner" }));
    assert_eq!(preview(&w)["blockers"], json!([place(&w.ws, "KRNL")]));
    assert_eq!(preview(&w)["alone"], json!([place(solo.as_str().unwrap(), "Solo")]));
    w.patch(Table::Members, &other, json!({ "role": "owner" }));
    assert_eq!(preview(&w)["blockers"], json!([]));
    w.patch(Table::Members, &other, json!({ "removed": true }));
    assert_eq!(preview(&w)["alone"].as_array().unwrap().len(), 2);
}

// TS: accountDeletion.ts:53-61 and lib/access.ts:99. Only current humans count, of any role.
#[test]
fn removed_and_archived_humans_do_not_count_but_a_non_owner_does() {
    let w = World::new("account-preview-current");
    let (_, other) = w.join("priya");
    w.patch(Table::Members, &other, json!({ "archivedAt": 1 }));
    assert_eq!(preview(&w)["alone"], json!([place(&w.ws, "KRNL")]));
    // A patch's null clears the optional field, as the existing mutations do.
    w.patch(Table::Members, &other, json!({ "archivedAt": null, "role": "guest" }));
    assert_eq!(preview(&w)["blockers"], json!([place(&w.ws, "KRNL")]));
    w.patch(Table::Members, &w.me, json!({ "role": "member" }));
    assert_eq!(preview(&w)["blockers"], json!([]));
    assert_eq!(preview(&w)["alone"], json!([]));
}

// TS: accountDeletion.ts:40-47. Only removed === true is refused; a pending workspace still exists.
#[test]
fn removed_memberships_and_deleted_workspaces_are_filtered_while_pending_workspaces_stay() {
    let w = World::new("account-preview-places");
    let pending = w.ok(&w.owner, "workspaces:create", json!({ "name": "Closing" }));
    let gone = w.ok(&w.owner, "workspaces:create", json!({ "name": "Gone" }));
    w.patch(Table::Workspaces, pending.as_str().unwrap(), json!({ "deletion": { "at": 123 } }));
    w.patch(Table::Members, &w.me, json!({ "removed": true }));
    w.app.store.write(|tx| tx.delete(Table::Workspaces, gone.as_str().unwrap()).map(|_| ())).unwrap();
    assert_eq!(preview(&w)["alone"], json!([place(pending.as_str().unwrap(), "Closing")]));
    w.patch(Table::Members, &w.me, json!({ "removed": false, "archivedAt": 5 }));
    assert_eq!(preview(&w)["alone"].as_array().unwrap().len(), 2, "mine filters removed only");
}

// TS: accountDeletion.ts:37-48 (takeVisible 200), with more than 200 refused rows before live ones.
#[test]
fn two_hundred_visible_memberships_follow_workspace_order_instead_of_insertion_order() {
    let w = World::new("account-preview-bound");
    let user = account(&w);
    w.patch(Table::Members, &w.me, json!({ "removed": true }));
    let mut expected = Vec::new();
    w.app
        .store
        .write(|tx| {
            for _ in 0..205 {
                tx.insert(
                    Table::Members,
                    fields(json!({
                        "userId": user, "workspaceId": krnl_core::new_id(Table::Workspaces),
                        "role": "owner", "kind": "human"
                    })),
                )?;
                tx.insert(
                    Table::Members,
                    fields(json!({
                        "userId": user, "workspaceId": w.ws, "removed": true, "role": "owner", "kind": "human"
                    })),
                )?;
            }
            for n in 0..203 {
                let ws = tx.insert(Table::Workspaces, fields(json!({ "name": format!("Place {n}") })))?;
                expected.push(place(&ws, &format!("Place {n}")));
            }
            expected.sort_by(|a, b| a["workspaceId"].as_str().cmp(&b["workspaceId"].as_str()));
            // Reverse insertion and creation order: the composite index's workspace key must win.
            for p in expected.iter().rev() {
                tx.insert(
                    Table::Members,
                    fields(json!({
                        "workspaceId": p["workspaceId"], "userId": user, "kind": "human", "role": "owner"
                    })),
                )?;
            }
            Ok(())
        })
        .unwrap();
    expected.truncate(200);
    let got = preview(&w);
    assert_eq!(got["alone"], json!(expected));
    assert_eq!(got["blockers"], json!([]));
    assert_eq!(preview(&w), got, "a second read keeps the same bounded order");
}

// A failed workspace read or membership walk must fail, never supply an empty or partial plan.
#[test]
fn database_errors_are_propagated_from_the_preview() {
    for table in ["members", "workspaces"] {
        let w = World::new(&format!("account-preview-failure-{table}"));
        let id = if table == "members" { &w.me } else { &w.ws };
        w.app
            .store
            .write(|tx| {
                if table == "members" {
                    tx.conn().execute("update members set created = 'broken' where id = ?1", [id])?;
                } else {
                    tx.conn().execute("update workspaces set doc = '[]' where id = ?1", [id])?;
                }
                Ok(())
            })
            .unwrap();
        let ctx = Ctx::new(&w.app, &w.owner);
        let got = w.app.store.read(|r| Ok(super::preview(&ctx, r, json!({}))));
        assert!(got.is_err() || got.unwrap().is_err(), "{table} read failure was suppressed");
    }
}

// Settings.tsx:87,144-146,173 and SettingsDeletion.tsx:103; shell/workspace.tsx supplies its context.
#[test]
fn settings_general_startup_queries_resolve_the_read_only_handler() {
    let w = World::new("account-preview-settings");
    for (path, args) in [
        ("users:me", json!({})),
        ("workspaces:mine", json!({})),
        ("workspaces:get", json!({ "workspaceId": w.ws })),
        ("members:list", json!({ "workspaceId": w.ws })),
        ("inbox:unreadCount", json!({ "workspaceId": w.ws })),
        ("accountDeletion:preview", json!({})),
    ] {
        assert!(matches!(find(path, "query"), Some(Run::Query(_))), "missing startup query: {path}");
        w.ok(&w.owner, path, args);
    }
    assert!(find("accountDeletion:preview", "mutation").is_none());
}

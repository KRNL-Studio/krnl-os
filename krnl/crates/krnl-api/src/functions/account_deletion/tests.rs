//! Account preview and lifecycle assertions from hub/convex/accountDeletion.test.ts: the local native lifecycle,
//! and a hosted WorkOS core deleting the account's WorkOS login against a fake WorkOS.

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
    w.patch(Table::Users, &user, json!({ "email": "Rohan@Example.test" }));
    let expected = json!({ "email": "Rohan@Example.test", "blockers": [], "alone": [place(&w.ws, "KRNL")] });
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
    for (table, failure) in [
        ("members", "reading members: Invalid column type Text at index: 1, name: created"),
        ("workspaces", "invalid type: sequence, expected a map at line 1 column 0"),
    ] {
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
        let err = match got {
            Err(e) => format!("{e:#}"),
            Ok(Err(e)) => format!("{e:#}"),
            Ok(Ok(_)) => panic!("{table} read failure was suppressed"),
        };
        assert_eq!(err, failure, "{table}");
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

// Native lifecycle surface: four public mutations and exactly two internal due mutations.
#[test]
fn lifecycle_registration_is_public_only_for_schedule_and_cancel() {
    for module in ["accountDeletion", "workspaceDeletion"] {
        for name in ["schedule", "cancel"] {
            let path = format!("{module}:{name}");
            assert!(matches!(find(&path, "mutation"), Some(Run::Mutation(_))), "missing {path}");
            assert!(find(&path, "query").is_none());
            assert!(find(&path, "action").is_none());
            assert!(crate::functions::job(&path).is_none());
        }
        let path = format!("{module}:due");
        for kind in ["query", "mutation", "action"] {
            assert!(find(&path, kind).is_none());
        }
        assert!(matches!(crate::functions::job(&path), Some(crate::functions::Job::Mutation(_))));
    }
    // Only the scheduler runs it: no caller can delete a login.
    assert!(matches!(crate::functions::job("accountDeletion:deleteLogin"), Some(crate::functions::Job::Action(_))));
    for kind in ["query", "mutation", "action"] {
        assert!(find("accountDeletion:deleteLogin", kind).is_none());
    }
}
// Test-only trusted verifier; proof is still obtained through the real launch-bearer native route.
struct OsSuccess;
impl crate::native_auth::Verifier for OsSuccess {
    fn verify(
        &self,
        _: crate::native_auth::Challenge,
    ) -> std::pin::Pin<
        Box<
            dyn std::future::Future<
                    Output = Result<crate::native_auth::Authenticated, crate::native_auth::VerificationError>,
                > + Send,
        >,
    > {
        Box::pin(async { Ok(crate::native_auth::Authenticated::now()) })
    }
}

fn native_world(name: &str) -> World {
    let mut w = World::new(name);
    let user = account(&w);
    let app = std::sync::Arc::get_mut(&mut w.app).unwrap();
    app.identity.token_identifier = format!("local|{}", app.store.device());
    w.owner = app.identity.clone();
    app.port.set(12345).unwrap();
    app.store
        .write(|tx| {
            krnl_store::sign_in::bind(tx, &app.identity.token_identifier, &user, krnl_store::sign_in::Via::Ensure)
        })
        .unwrap();
    app.install_native_verifier(OsSuccess);
    w
}

async fn os_auth(w: &World) {
    use tower::ServiceExt;
    let req = axum::http::Request::builder()
        .method("POST")
        .uri("/api/native/reauthenticate")
        .header("host", "127.0.0.1:12345")
        .header("authorization", format!("Bearer {}", w.app.token))
        .body(axum::body::Body::from("{}"))
        .unwrap();
    let res = crate::router(w.app.clone()).oneshot(req).await.unwrap();
    assert_eq!(res.status(), axum::http::StatusCode::OK);
}

fn get(w: &World, table: Table, id: &str) -> Option<Doc> {
    w.app.store.read(|r| r.get(table, id)).unwrap()
}

fn run_due_job(w: &World, user: &str) {
    w.app.store.write(|tx| Ok(super::due(&w.app, tx, json!({ "userId": user }))?)).unwrap();
}

fn finish_jobs(w: &World) {
    for _ in 0..100 {
        let pass = crate::scheduler::run_due(&w.app, super::now_ms() + 60_000.0).unwrap();
        for action in pass.actions {
            action.join().unwrap();
        }
        let pending = w.app.store.read(|r| Ok(r.conn().query_row(
            "select count(*) from _scheduled_functions where doc ->> '$.state.kind' = 'pending' and doc ->> '$.scheduledTime' <= ?1",
            [super::now_ms() + 60_000.0], |row| row.get::<_, i64>(0)
        )?)).unwrap();
        if pending == 0 {
            return;
        }
    }
    panic!("deletion jobs did not finish");
}

// TS: hub/convex/accountDeletion.test.ts:65-84, schedule/confirmation/owner-plan/7-day part.
// Stale and synthetic boundary controls are in native_auth::tests; preview assertions above stay.
#[tokio::test]
async fn confirmation_owner_plan_and_seven_day_schedule_use_real_native_proof() {
    let w = native_world("account-schedule");
    let user = account(&w);
    w.patch(Table::Users, &user, json!({ "email": "Rohan@Example.test" }));
    let (_, priya) = w.join("priya");
    let ask = |confirm: &str| w.call(&w.owner, "accountDeletion:schedule", json!({ "confirm": confirm }));
    let before = get(&w, Table::Users, &user).unwrap();
    assert_eq!(ask("wrong").unwrap_err().to_string(), "Type your email address exactly as it is shown");
    assert_eq!(
        ask("rohan@example.test").unwrap_err().to_result()["errorData"],
        json!({ "code": "reauth", "message": crate::native_auth::REAUTH })
    );
    assert_eq!(get(&w, Table::Users, &user).unwrap(), before);
    assert_eq!(w.app.store.read(|r| r.count(Table::ScheduledFunctions, &[])).unwrap(), 0);
    os_auth(&w).await;
    assert_eq!(
        ask("rohan@example.test").unwrap_err().to_string(),
        "You are the only owner of KRNL. Make someone else an owner there, or delete it, first."
    );
    w.ok(&w.owner, "members:setRole", json!({ "memberId": priya, "role": "owner" }));
    const PINNED: f64 = 1_760_000_000_000.0;
    w.app.pinned_now_ms.set(PINNED).unwrap();
    let out = ask("\u{feff}Rohan@Example.test \n").unwrap();
    let at = out["at"].as_f64().unwrap();
    assert_eq!(at, PINNED + super::ACCOUNT_GRACE_MS);
    let deletion = get(&w, Table::Users, &user).unwrap()["deletion"].clone();
    assert_eq!(deletion["at"], out["at"]);
    assert_eq!(deletion["at"].as_f64().unwrap() - deletion["requestedAt"].as_f64().unwrap(), super::ACCOUNT_GRACE_MS);
    let job = get(&w, Table::ScheduledFunctions, deletion["job"].as_str().unwrap()).unwrap();
    assert_eq!(job["name"], "accountDeletion:due");
    assert_eq!(job["scheduledTime"], out["at"]);
    assert_eq!(job["args"], json!([{ "userId": user }]));
    assert_eq!(job["state"], json!({ "kind": "pending" }));
    assert_eq!(preview(&w)["deletion"], json!({ "at": out["at"] }));
    assert_eq!(
        ask("wrong").unwrap_err().to_string(),
        format!("Your account is being deleted already, on {}", crate::access::deletion_day(at))
    );
}

// Native-only confirmation fallback: no email is invented, and the actual OS guard still runs.
#[tokio::test]
async fn no_email_requires_literal_local_profile_confirmation_and_os_proof() {
    let w = native_world("account-no-email");
    let user = account(&w);
    assert_eq!(preview(&w)["email"], "");
    let local = super::LOCAL_CONFIRM;
    for confirm in ["".to_owned(), "native@example.test".to_owned(), local.to_lowercase(), local.replace(' ', "  ")] {
        assert_eq!(
            w.refused(&w.owner, "accountDeletion:schedule", json!({ "confirm": confirm })),
            format!("Type {local} exactly as it is shown")
        );
    }
    let err = w.call(&w.owner, "accountDeletion:schedule", json!({ "confirm": super::LOCAL_CONFIRM })).unwrap_err();
    assert_eq!(err.to_result()["errorData"], json!({ "code": "reauth", "message": crate::native_auth::REAUTH }));
    assert!(get(&w, Table::Users, &user).unwrap().get("email").is_none());
    os_auth(&w).await;
    w.ok(&w.owner, "accountDeletion:schedule", json!({ "confirm": format!(" {local} ") }));
    assert!(get(&w, Table::Users, &user).unwrap().get("email").is_none());
}

// TS: hub/convex/accountDeletion.test.ts:86-102. Pending access, own-user/preview, cancel and old due.
#[tokio::test]
async fn pending_account_locks_access_and_cancel_restores_without_fresh_proof() {
    let w = native_world("account-pending");
    let user = account(&w);
    let (_, priya) = w.join("priya");
    w.patch(Table::Members, &priya, json!({ "role": "owner" }));
    os_auth(&w).await;
    w.ok(&w.owner, "accountDeletion:schedule", json!({ "confirm": super::LOCAL_CONFIRM }));
    let job = get(&w, Table::Users, &user).unwrap()["deletion"]["job"].as_str().unwrap().to_owned();
    assert_eq!(w.ok(&w.owner, "workspaces:get", json!({ "workspaceId": w.ws })), Value::Null);
    assert!(w.call(&w.owner, "messages:send", json!({ "channelId": w.general, "body": "still here?" })).is_err());
    assert!(w.ok(&w.owner, "users:me", json!({})).get("deletion").is_some());
    // The proof binds the old user document and is now invalid; cancel must not ask for it.
    assert_eq!(w.ok(&w.owner, "accountDeletion:cancel", json!({})), Value::Null);
    assert!(!get(&w, Table::Users, &user).unwrap().contains_key("deletion"));
    assert_eq!(get(&w, Table::ScheduledFunctions, &job).unwrap()["state"]["kind"], "canceled");
    w.ok(&w.owner, "messages:send", json!({ "channelId": w.general, "body": "back" }));
    run_due_job(&w, &user);
    for action in crate::scheduler::run_due(&w.app, super::now_ms() + 8.0 * 86_400_000.0).unwrap().actions {
        action.join().unwrap();
    }
    assert!(get(&w, Table::Users, &user).is_some());
    assert_ne!(w.ok(&w.owner, "workspaces:get", json!({ "workspaceId": w.ws })), Value::Null);
    let count = w.app.store.read(|r| r.count(Table::ScheduledFunctions, &[])).unwrap();
    assert_eq!(w.ok(&w.owner, "accountDeletion:cancel", json!({})), Value::Null);
    assert_eq!(w.app.store.read(|r| r.count(Table::ScheduledFunctions, &[])).unwrap(), count);
}

// TS: hub/convex/accountDeletion.test.ts:104-155, local/shared/history assertions only.
// :111-116,145-152 (the WorkOS login) and the whole :157 retry test are left out by the separate-host decision.
// Native time advances on disposable deletion metadata instead of the hosted fake Date (:117-118).
#[tokio::test]
async fn due_keeps_shared_authorship_and_purges_solo_history_bindings_and_local_files_only() {
    let w = native_world("account-due");
    let user = account(&w);
    // Even a provider-looking stored identifier must never produce a hosted deletion action.
    w.patch(Table::Users, &user, json!({ "tokenIdentifier": "https://api.workos.com|synthetic-never-delete" }));
    let (priya, other) = w.join("priya");
    w.patch(Table::Members, &other, json!({ "role": "owner" }));
    let other_user = w.ok(&priya, "users:me", json!({}));
    let shared_before = get(&w, Table::Workspaces, &w.ws).unwrap();
    let solo = w.ok(&w.owner, "workspaces:create", json!({ "name": "Solo" })).as_str().unwrap().to_owned();
    let msg = w
        .ok(&w.owner, "messages:send", json!({ "channelId": w.general, "body": "A message that stays" }))
        .as_str()
        .unwrap()
        .to_owned();
    let authored = get(&w, Table::Messages, &msg).unwrap();
    // The page goes with its account. The search below for anything that still names it covers this too.
    for (who, text) in [(&w.owner, "Likes tea"), (&priya, "Likes coffee")] {
        w.ok(who, "aboutMe:change", json!({ "change": "add", "text": text }));
        w.ok(who, "aboutMe:share", json!({ "workspaceId": w.ws, "shared": true }));
    }
    let history = w.put(Table::HistorySessions, json!({ "userId": user, "source": "claude", "sourceId": "local", "title": "Private session", "project": "atlas", "startedAt": 1, "endedAt": 2, "messageCount": 0 }));
    let node = w.put(Table::HistoryNodes, json!({ "userId": user, "sessionId": history }));
    let hm = w.put(Table::HistoryMessages, json!({ "userId": user, "sessionId": history }));
    let hi = w.put(Table::HistoryItems, json!({ "userId": user, "sessionId": history }));
    let foreign_history =
        w.put(Table::HistorySessions, json!({ "userId": other_user["_id"], "title": "Other private" }));
    let grant = w.put(Table::McpGrants, json!({ "userId": user, "memberId": w.me, "workspaceId": w.ws }));
    let token = w.put(Table::McpTokens, json!({ "userId": user, "grantId": grant }));
    let run = w.put(Table::Runs, json!({ "workspaceId": solo, "status": "queued", "requestedBy": w.ok(&w.owner, "workspaces:get", json!({ "workspaceId": solo }))["me"]["_id"] }));
    let file = w
        .app
        .store
        .write(|tx| {
            crate::storage::put_bytes(tx, "account-solo-bytes", b"solo bytes")?;
            tx.insert(Table::Storage, fields(json!({ "key": "account-solo-bytes", "workspaceId": solo, "size": 10 })))
        })
        .unwrap();
    let foreign_file = w
        .app
        .store
        .write(|tx| {
            crate::storage::put_bytes(tx, "account-shared-bytes", b"shared bytes")?;
            tx.insert(Table::Storage, fields(json!({ "key": "account-shared-bytes", "workspaceId": w.ws, "size": 12 })))
        })
        .unwrap();
    // Rows and files krnl-import kept aside go with their workspace: the solo one's with it, the shared one's stay.
    w.app
        .store
        .write(|tx| {
            for (id, ws) in [("account-kept-solo", solo.as_str()), ("account-kept-shared", w.ws.as_str())] {
                tx.conn().execute(
                    "insert into importedRows values (?1, 'releaseFeeds', 1, ?2, ?3)",
                    krnl_store::rusqlite::params![id, json!({ "workspaceId": ws, "name": id }).to_string(), ws],
                )?;
                tx.conn().execute(
                    "insert into importedFiles values (?1, ?2, 'text/plain', 4, 'held', ?3)",
                    krnl_store::rusqlite::params![id, ws, b"held".as_slice()],
                )?;
            }
            Ok(())
        })
        .unwrap();
    os_auth(&w).await;
    w.ok(&w.owner, "accountDeletion:schedule", json!({ "confirm": super::LOCAL_CONFIRM }));
    let deletion = get(&w, Table::Users, &user).unwrap()["deletion"].clone();
    // Drive time on disposable deletion metadata, not OS proof or a production clock.
    w.patch(Table::Users, &user, json!({ "deletion": { "at": super::now_ms() - 1.0, "requestedAt": deletion["requestedAt"], "job": deletion["job"] } }));
    w.patch(
        Table::ScheduledFunctions,
        deletion["job"].as_str().unwrap(),
        json!({ "scheduledTime": super::now_ms() - 1.0 }),
    );
    finish_jobs(&w);
    let retained = get(&w, Table::Members, &w.me).unwrap();
    assert_eq!(retained["name"], "Deleted user");
    assert_eq!(retained["removed"], true);
    assert!(!retained.contains_key("userId"));
    assert_eq!(get(&w, Table::Messages, &msg).unwrap(), authored);
    let feed = w.ok(
        &priya,
        "messages:list",
        json!({ "channelId": w.general, "paginationOpts": { "numItems": 10, "cursor": null } }),
    );
    assert!(feed["page"].as_array().unwrap().iter().any(|r| r["message"]["body"] == "A message that stays"));
    for (table, id) in [
        (Table::Users, &user),
        (Table::Workspaces, &solo),
        (Table::HistorySessions, &history),
        (Table::HistoryNodes, &node),
        (Table::HistoryMessages, &hm),
        (Table::HistoryItems, &hi),
        (Table::McpGrants, &grant),
        (Table::McpTokens, &token),
        (Table::Runs, &run),
        (Table::Storage, &file),
    ] {
        assert!(get(&w, table, id).is_none(), "{} {id}", table.name());
    }
    assert_eq!(w.app.store.read(|r| r.count(Table::DeviceSignIns, &[("userId", json!(user))])).unwrap(), 0);
    assert_eq!(get(&w, Table::Workspaces, &w.ws).unwrap(), shared_before);
    assert_eq!(w.ok(&priya, "users:me", json!({})), other_user);
    assert!(get(&w, Table::HistorySessions, &foreign_history).is_some());
    for table in [Table::AboutPages, Table::AboutChanges] {
        let left = w.app.store.read(|r| r.count(table, &[("userId", other_user["_id"].clone())])).unwrap();
        assert_eq!((left, w.app.store.read(|r| r.count(table, &[])).unwrap()), (1, 1), "{}", table.name());
    }
    assert!(get(&w, Table::Storage, &foreign_file).is_some());
    w.app
        .store
        .read(|r| {
            assert_eq!(
                r.conn().query_row("select count(*) from fileChunks where id = 'account-solo-bytes'", [], |r| r
                    .get::<_, i64>(0))?,
                0
            );
            assert_eq!(
                r.conn()
                    .query_row("select count(*) from fileChunks where id = 'account-shared-bytes'", [], |r| r
                        .get::<_, i64>(0))?,
                1
            );
            assert_eq!(
                r.conn().query_row(
                    "select count(*) from _scheduled_functions where doc ->> '$.name' = 'accountDeletion:deleteLogin'",
                    [],
                    |r| r.get::<_, i64>(0)
                )?,
                0
            );
            let tables: Vec<&str> = Table::ALL
                .into_iter()
                .filter(|t| !matches!(t, Table::ScheduledFunctions | Table::Deletions))
                .map(|t| t.name())
                .chain(["importedRows"])
                .collect();
            let found =
                |sql: &str, params: &[&dyn krnl_store::rusqlite::ToSql]| -> anyhow::Result<Vec<(String, String)>> {
                    let mut out = Vec::new();
                    for table in &tables {
                        let mut query = r.conn().prepare(&sql.replace("{table}", table))?;
                        for id in query.query_map(params, |r| r.get::<_, String>(0))? {
                            out.push((table.to_string(), id?));
                        }
                    }
                    Ok(out)
                };
            // TS :132-138: nothing names the account any more, but the shared workspace's maker.
            let naming = format!("%{user}%");
            assert_eq!(
                found("select id from {table} where id = ?1 or doc like ?2", &[&user, &naming])?,
                [("workspaces".to_owned(), w.ws.clone())]
            );
            // TS :140-144: the workspace he was alone in is gone, kept rows included.
            assert_eq!(
                found("select id from {table} where id = ?1 or doc ->> '$.workspaceId' = ?1", &[&solo])?,
                Vec::<(String, String)>::new()
            );
            for table in ["importedRows", "importedFiles"] {
                let left = |ws: &str| {
                    r.conn().query_row(&format!("select count(*) from {table} where workspaceId = ?1"), [ws], |r| {
                        r.get::<_, i64>(0)
                    })
                };
                assert_eq!(left(&solo)?, 0, "{table}");
                assert_eq!(left(&w.ws)?, 1, "{table}");
            }
            Ok(())
        })
        .unwrap();
}

// TS: hub/convex/accountDeletion.ts:135-142. More than 20 current memberships continue in another job.
#[test]
fn due_settles_twenty_memberships_then_continues_and_ignores_missing_cancelled_and_early() {
    let w = World::new("account-due-batch");
    let user = account(&w);
    run_due_job(&w, &krnl_core::new_id(Table::Users));
    run_due_job(&w, &user);
    w.patch(Table::Users, &user, json!({ "deletion": { "at": super::now_ms() + 60000.0 } }));
    let before = get(&w, Table::Members, &w.me).unwrap();
    run_due_job(&w, &user);
    assert_eq!(get(&w, Table::Members, &w.me).unwrap(), before);
    let mut targets = vec![w.ws.clone()];
    w.app
        .store
        .write(|tx| {
            for n in 0..20 {
                let ws = tx.insert(Table::Workspaces, fields(json!({ "name": format!("Batch {n}") })))?;
                tx.insert(
                    Table::Members,
                    fields(json!({ "workspaceId": ws, "userId": user, "kind": "human", "role": "owner" })),
                )?;
                targets.push(ws);
            }
            Ok(())
        })
        .unwrap();
    w.patch(Table::Users, &user, json!({ "deletion": { "at": super::now_ms() - 1.0 } }));
    run_due_job(&w, &user);
    assert!(get(&w, Table::Users, &user).is_some());
    assert_eq!(targets.iter().filter(|id| get(&w, Table::Workspaces, id).is_some()).count(), 1);
    let due = w
        .app
        .store
        .read(|r| Ok(r.first(Table::ScheduledFunctions, &[("name", json!("accountDeletion:due"))])?.unwrap()))
        .unwrap();
    assert_eq!(due["args"], json!([{ "userId": user }]));
    finish_jobs(&w);
    assert!(get(&w, Table::Users, &user).is_none());
    assert!(targets.iter().all(|id| get(&w, Table::Workspaces, id).is_none()));
    run_due_job(&w, &user);
}

#[test]
fn lifecycle_validators_and_missing_users_refuse_before_any_scheduling_write() {
    let w = World::new("deletion-validators");
    let stranger = person("unprovisioned");
    let before = w.ok(&w.owner, "users:me", json!({}));
    for (path, a) in [
        ("accountDeletion:schedule", Value::Null),
        ("accountDeletion:schedule", json!([])),
        ("accountDeletion:schedule", json!({})),
        ("accountDeletion:schedule", json!({ "confirm": null })),
        ("accountDeletion:schedule", json!({ "confirm": "", "extra": true })),
        ("accountDeletion:cancel", json!({ "extra": true })),
        ("workspaceDeletion:schedule", json!({ "workspaceId": w.ws })),
        ("workspaceDeletion:schedule", json!({ "workspaceId": w.general, "confirm": "KRNL" })),
        ("workspaceDeletion:schedule", json!({ "workspaceId": w.ws, "confirm": false })),
        ("workspaceDeletion:cancel", json!({ "workspaceId": "bad" })),
        ("workspaceDeletion:cancel", json!({ "workspaceId": w.ws, "extra": true })),
    ] {
        assert!(matches!(w.call(&stranger, path, a), Err(AppError::BadArgs(_))), "{path}");
    }
    for (path, a) in [
        ("accountDeletion:schedule", json!({ "confirm": super::LOCAL_CONFIRM })),
        ("accountDeletion:cancel", json!({})),
    ] {
        assert_eq!(w.refused(&stranger, path, a), "Sign in first");
    }
    assert_eq!(w.ok(&w.owner, "users:me", json!({})), before);
    assert_eq!(w.app.store.read(|r| r.count(Table::ScheduledFunctions, &[])).unwrap(), 0);
}

// TS: hub/convex/workspaceDeletion.test.ts:187
#[test]
fn workspace_and_account_cancellation_expire_at_the_deletion_deadline() {
    let w = World::new("cancellation-deadline");
    let user = account(&w);
    let at = super::now_ms();
    for (table, id, module, args) in [
        (Table::Workspaces, &w.ws, "workspaceDeletion", json!({ "workspaceId": w.ws })),
        (Table::Users, &user, "accountDeletion", json!({ "userId": user })),
    ] {
        let job =
            w.app.store.write(|tx| Ok(scheduler::run_at(tx, at, &format!("{module}:due"), args.clone())?)).unwrap();
        let deletion = json!({ "at": at, "requestedAt": at - 1.0, "by": user, "job": job });
        w.patch(table, id, json!({ "deletion": deletion }));
        let cancel = if table == Table::Users { json!({}) } else { args };
        assert_eq!(w.refused(&w.owner, &format!("{module}:cancel"), cancel), "The cancellation period has ended");
        assert_eq!(get(&w, table, id).unwrap()["deletion"], deletion);
        assert_eq!(get(&w, Table::ScheduledFunctions, &job).unwrap()["state"]["kind"], "pending");
    }
}

// ----- A hosted WorkOS core deletes the WorkOS login (TS: accountDeletion.test.ts:104-174) -----

const WORKOS_KEY: &str = "sk_test_workos_fixture";
const LOGIN: &str = "user_01ROHAN";
const DELETE_URL: &str = "DELETE https://api.workos.com/user_management/users/user_01ROHAN";

/// How the world's core verifies its callers.
enum Host {
    /// WorkOS, with its own WorkOS client (AuthKit), as os.krnl.studio's core signs in.
    Workos,
    /// WorkOS with no client of its own: someone else signs people in for it, as a KRNL Cloud dashboard does.
    WorkosWithoutClient,
    /// A token file (`--auth-mode token`).
    Token,
}

/// Rohan's world on a hosted core, his account bound to the WorkOS login `LOGIN`, its environment `env`, and
/// his account's deletion due.
fn hosted_world(name: &str, host: Host, env: &[(&str, &str)]) -> (World, String) {
    let mut w = World::new(name);
    let user = account(&w);
    let auth = match host {
        Host::Token => crate::remote_auth::RemoteAuth::tokens(
            &json!([{ "sha256": "00".repeat(32), "email": "host@example.com" }]).to_string(),
            None,
        ),
        Host::Workos | Host::WorkosWithoutClient => {
            let mut config = crate::remote_auth::WorkosConfig::new(
                url::Url::parse("https://api.workos.com/sso/jwks/client_test").unwrap(),
                "https://api.workos.com/user_management/client_test",
            );
            config.org_id = Some("org_test".into());
            if matches!(host, Host::Workos) {
                config.authkit = Some(crate::remote_auth::AuthKitConfig {
                    client_id: "client_test".into(),
                    api_key: WORKOS_KEY.into(),
                });
            }
            crate::remote_auth::RemoteAuth::workos(config, None)
        }
    };
    std::sync::Arc::get_mut(&mut w.app).unwrap().install_remote_auth(auth.unwrap());
    w.app.outbound.set_env(env);
    let login = format!("workos|{LOGIN}");
    w.app.store.write(|tx| krnl_store::sign_in::bind(tx, &login, &user, krnl_store::sign_in::Via::Import)).unwrap();
    w.patch(
        Table::Users,
        &user,
        json!({ "deletion": { "at": super::now_ms() - 1.0, "requestedAt": 1, "job": "gone" } }),
    );
    (w, user)
}

/// The deleteLogin jobs waiting, as their arguments.
fn login_jobs(w: &World) -> Vec<Value> {
    w.app
        .store
        .read(|r| {
            let mut stmt = r.conn().prepare(
                "select doc ->> '$.args[0]' from _scheduled_functions
                  where doc ->> '$.name' = 'accountDeletion:deleteLogin' and doc ->> '$.state.kind' = 'pending'
                  order by doc ->> '$.scheduledTime'",
            )?;
            let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;
            Ok(rows.map(|a| serde_json::from_str(&a.unwrap()).unwrap()).collect())
        })
        .unwrap()
}

/// When the one pending login job is due, as its own record says: the tests run jobs by that, not the clock.
fn login_job_due(w: &World) -> f64 {
    w.app
        .store
        .read(|r| {
            Ok(r.conn().query_row(
                "select doc ->> '$.scheduledTime' from _scheduled_functions
                  where doc ->> '$.name' = 'accountDeletion:deleteLogin' and doc ->> '$.state.kind' = 'pending'",
                [],
                |row| row.get::<_, f64>(0),
            )?)
        })
        .unwrap()
}

/// Runs the jobs due by `at`, and waits for the actions they start.
fn run_jobs_due_by(w: &World, at: f64) {
    for action in crate::scheduler::run_due(&w.app, at).unwrap().actions {
        action.join().unwrap();
    }
}

// TS: accountDeletion.test.ts:104-155, the login part. The account goes first, then its login, once.
#[test]
fn on_the_day_a_workos_core_deletes_the_accounts_workos_login_after_the_account() {
    let (w, user) = hosted_world("account-workos-login", Host::Workos, &[(super::DELETE_LOGINS, "1")]);
    let calls = w
        .app
        .outbound
        .route(crate::outbound::Routes::new().on(DELETE_URL, |_| Ok(crate::outbound::Response::new(200, Vec::new()))));
    run_due_job(&w, &user);
    // In the write that purged the account, nothing was sent yet: the login's deletion waits its turn.
    assert!(get(&w, Table::Users, &user).is_none());
    assert_eq!(login_jobs(&w), [json!({ "subject": LOGIN, "attempt": 1 })]);
    assert!(calls.seen().is_empty());
    finish_jobs(&w);
    let seen = calls.seen();
    assert_eq!(seen.iter().map(|r| r.key()).collect::<Vec<_>>(), [DELETE_URL]);
    assert_eq!(seen[0].header_value("authorization"), Some(format!("Bearer {WORKOS_KEY}").as_str()));
    assert!(login_jobs(&w).is_empty());
}

// TS: accountDeletion.test.ts:157-174. WorkOS failing, or out of reach, leaves the account deleted and the login
// tried again an hour later; a login WorkOS no longer has counts as deleted.
#[test]
fn a_login_workos_will_not_delete_yet_is_tried_again_later_and_the_account_stays_deleted() {
    let (w, user) = hosted_world("account-workos-retry", Host::Workos, &[(super::DELETE_LOGINS, "1")]);
    let tries = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let counted = tries.clone();
    w.app.outbound.route(crate::outbound::Routes::new().on(DELETE_URL, move |_| {
        match counted.fetch_add(1, std::sync::atomic::Ordering::SeqCst) {
            0 => Ok(crate::outbound::Response::new(503, Vec::new())),
            1 => Err(crate::outbound::Failure::Timeout),
            _ => Ok(crate::outbound::Response::new(404, Vec::new())),
        }
    }));
    run_due_job(&w, &user);
    let first = login_job_due(&w);
    finish_jobs(&w);
    assert_eq!(tries.load(std::sync::atomic::Ordering::SeqCst), 1);
    assert!(get(&w, Table::Users, &user).is_none());
    assert_eq!(login_jobs(&w), [json!({ "subject": LOGIN, "attempt": 2 })]);
    // An hour after the first try at the earliest, and not run before it is due.
    let second = login_job_due(&w);
    assert!(second >= first + super::RETRY_MS, "{second} is not an hour after {first}");
    run_jobs_due_by(&w, second - 1.0);
    assert_eq!(tries.load(std::sync::atomic::Ordering::SeqCst), 1);
    run_jobs_due_by(&w, second);
    assert_eq!(tries.load(std::sync::atomic::Ordering::SeqCst), 2);
    assert_eq!(login_jobs(&w), [json!({ "subject": LOGIN, "attempt": 3 })]);
    let third = login_job_due(&w);
    assert!(third >= first + super::RETRY_MS, "{third} is not an hour after {first}");
    run_jobs_due_by(&w, third);
    assert_eq!(tries.load(std::sync::atomic::Ordering::SeqCst), 3);
    assert!(login_jobs(&w).is_empty());
}

// TS: accountDeletion.ts:179-181. After the last try it stops, and says so.
#[test]
fn the_last_try_schedules_no_other() {
    let (w, _) = hosted_world("account-workos-last", Host::Workos, &[(super::DELETE_LOGINS, "1")]);
    let calls = w
        .app
        .outbound
        .route(crate::outbound::Routes::new().on(DELETE_URL, |_| Ok(crate::outbound::Response::new(500, Vec::new()))));
    let args = json!({ "subject": LOGIN, "attempt": super::TRIES });
    w.app.store.write(|tx| Ok(scheduler::run_after(tx, 0.0, "accountDeletion:deleteLogin", args.clone())?)).unwrap();
    finish_jobs(&w);
    assert_eq!(calls.seen().len(), 1);
    assert!(login_jobs(&w).is_empty());
}

// Never on a token core, a WorkOS core whose logins someone else signs in, or one not told to: the account goes
// and the login is left alone. A local core is covered by `due_keeps_shared_authorship_...` above.
#[test]
fn no_login_is_deleted_unless_a_workos_core_with_its_own_client_is_told_to() {
    let cases = [
        ("account-login-token", Host::Token, vec![(super::DELETE_LOGINS, "1")]),
        ("account-login-cloud", Host::WorkosWithoutClient, vec![(super::DELETE_LOGINS, "1")]),
        ("account-login-unset", Host::Workos, vec![]),
        ("account-login-other", Host::Workos, vec![(super::DELETE_LOGINS, "true")]),
    ];
    for (name, host, env) in cases {
        let (w, user) = hosted_world(name, host, &env);
        let calls = w.app.outbound.route(crate::outbound::Routes::new());
        run_due_job(&w, &user);
        finish_jobs(&w);
        assert!(get(&w, Table::Users, &user).is_none(), "{name}");
        assert!(login_jobs(&w).is_empty(), "{name}");
        assert!(calls.seen().is_empty(), "{name}");
    }
    // A job scheduled before the core stopped deleting logins sends nothing.
    let (w, _) = hosted_world("account-login-turned-off", Host::Workos, &[]);
    let calls = w.app.outbound.route(crate::outbound::Routes::new());
    let args = json!({ "subject": LOGIN, "attempt": 1 });
    w.app.store.write(|tx| Ok(scheduler::run_after(tx, 0.0, "accountDeletion:deleteLogin", args.clone())?)).unwrap();
    finish_jobs(&w);
    assert!(calls.seen().is_empty());
    assert!(login_jobs(&w).is_empty());
}

// Every WorkOS login the account signs in as goes, each once, and a sign-in that is not WorkOS's is not sent.
// Only a sign-in bound to the account names a login to delete. The row's own tokenIdentifier does not: it never
// chooses who signs in (krnl-store/src/sign_in.rs), so a row that names someone else's login costs them nothing.
#[test]
fn a_login_the_user_row_names_but_no_sign_in_binds_is_left_alone() {
    let (w, user) = hosted_world("account-workos-unbound", Host::Workos, &[(super::DELETE_LOGINS, "1")]);
    w.patch(Table::Users, &user, json!({ "tokenIdentifier": "workos|user_01SOMEONE_ELSE" }));
    let calls = w.app.outbound.route(
        crate::outbound::Routes::new().on("DELETE https://api.workos.com/user_management/users/", |_| {
            Ok(crate::outbound::Response::new(200, Vec::new()))
        }),
    );
    run_due_job(&w, &user);
    finish_jobs(&w);
    assert_eq!(calls.keys(), [DELETE_URL]);
}

#[test]
fn each_workos_login_of_the_account_is_deleted_once() {
    let (w, user) = hosted_world("account-workos-two", Host::Workos, &[(super::DELETE_LOGINS, "1")]);
    w.app
        .store
        .write(|tx| {
            krnl_store::sign_in::bind(tx, "workos|user_01SECOND", &user, krnl_store::sign_in::Via::Import)?;
            krnl_store::sign_in::bind(tx, "token|rohan", &user, krnl_store::sign_in::Via::Import)
        })
        .unwrap();
    w.patch(Table::Users, &user, json!({ "tokenIdentifier": format!("workos|{LOGIN}") }));
    let calls = w.app.outbound.route(
        crate::outbound::Routes::new().on("DELETE https://api.workos.com/user_management/users/", |_| {
            Ok(crate::outbound::Response::new(200, Vec::new()))
        }),
    );
    run_due_job(&w, &user);
    finish_jobs(&w);
    let mut keys = calls.keys();
    keys.sort();
    assert_eq!(keys, [DELETE_URL, "DELETE https://api.workos.com/user_management/users/user_01SECOND"]);
}

#[test]
fn a_provisioned_core_ignores_an_inherited_account_purge() {
    let mut w = World::new("cloud-account-purge");
    let user = account(&w);
    w.patch(Table::Users, &user, json!({"deletion":{"at":1}}));
    std::sync::Arc::get_mut(&mut w.app).unwrap().set_provisioned_workspace(Some(uuid::Uuid::from_u128(42)));
    run_due_job(&w, &user);
    assert!(get(&w, Table::Users, &user).is_some());
    assert!(get(&w, Table::Workspaces, &w.ws).is_some());
}

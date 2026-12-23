//! Workspace lifecycle ports and inherited direct run-settlement controls.

use super::*;
use crate::functions::find;
use crate::functions::world::World;
use krnl_store::Doc;

fn row(w: &World, id: &str) -> Doc {
    w.app.store.read(|r| r.get(Table::Runs, id)).unwrap().unwrap()
}

fn end(w: &World) {
    w.app.store.write(|tx| Ok(end_runs(tx, &w.ws)?)).unwrap();
}

// TS: hub/convex/workspaceDeletion.ts:124-137; workspaceDeletion.test.ts:127-185, queued/running
// subset only. The hosted test's scheduling, purge and byte-removal assertions are not ported.
#[test]
fn end_runs_drains_queued_then_running_batches_with_one_time_and_preserves_other_rows() {
    let w = World::new("end-runs-batches");
    let foreign = w.ok(&w.owner, "workspaces:create", json!({ "name": "Other" }));
    let mut target = Vec::new();
    let mut controls = Vec::new();
    w.app
        .store
        .write(|tx| {
            // Running rows predate queued rows: status order must still win over creation order.
            for status in ["running", "queued"] {
                for n in 0..203 {
                    target.push(tx.insert(
                        Table::Runs,
                        fields(json!({ "workspaceId": w.ws, "status": status,
                    "prompt": format!("keep {status} {n}"), "tail": "old", "endedAt": 17 })),
                    )?);
                }
            }
            for (ws, status) in [
                (w.ws.as_str(), "completed"),
                (w.ws.as_str(), "failed"),
                (foreign.as_str().unwrap(), "queued"),
                (foreign.as_str().unwrap(), "running"),
                (foreign.as_str().unwrap(), "completed"),
                (foreign.as_str().unwrap(), "failed"),
            ] {
                let id = tx.insert(
                    Table::Runs,
                    fields(json!({ "workspaceId": ws, "status": status,
                "tail": "retained tail", "endedAt": 42, "prompt": "retained prompt" })),
                )?;
                controls.push((id.clone(), tx.get(Table::Runs, &id)?.unwrap()));
            }
            tx.conn().execute_batch(&format!(
                "create trigger queued_before_running before update on runs
            when old.doc ->> '$.workspaceId' = '{}' and old.doc ->> '$.status' = 'running' begin
            select case when exists(select 1 from runs where doc ->> '$.workspaceId' = '{}'
                and doc ->> '$.status' = 'queued') then raise(abort, 'running before queued drained') end; end;",
                w.ws, w.ws
            ))?;
            Ok(())
        })
        .unwrap();
    let before: Vec<_> = target.iter().map(|id| row(&w, id)).collect();
    let notices = w.app.store.read(|r| r.count(Table::Notifications, &[])).unwrap();
    let bounds = (now_ms(), {
        end(&w);
        now_ms()
    });
    let at = row(&w, &target[0])["endedAt"].clone();
    assert!(at.as_f64().is_some_and(|at| at >= bounds.0 && at <= bounds.1));
    for (id, mut expected) in target.iter().zip(before) {
        expected.insert("status".into(), json!("failed"));
        expected.insert("endedAt".into(), at.clone());
        expected.insert("tail".into(), json!("Not finished: the workspace was deleted."));
        assert_eq!(row(&w, id), expected, "only three run fields change");
    }
    for (id, expected) in &controls {
        assert_eq!(&row(&w, id), expected);
    }
    assert_eq!(w.app.store.read(|r| r.count(Table::Notifications, &[])).unwrap(), notices);
    let settled: Vec<_> = target.iter().map(|id| row(&w, id)).collect();
    end(&w);
    assert_eq!(target.iter().map(|id| row(&w, id)).collect::<Vec<_>>(), settled, "repeat is a no-op");
    for (id, expected) in controls {
        assert_eq!(row(&w, &id), expected);
    }
}

// TS: hub/convex/accountDeletion.ts:154-155 ends the membership before endRuns.
#[test]
fn end_runs_keeps_prior_membership_failure_tail_and_time() {
    let w = World::new("end-runs-member-first");
    let (_, member) = w.join("priya");
    let asked = w.put(Table::Runs, json!({ "workspaceId": w.ws, "requestedBy": member, "status": "queued" }));
    let started = w.put(Table::Runs, json!({ "workspaceId": w.ws, "starterId": member, "status": "queued" }));
    let key = w.put(Table::ApiKeys, json!({ "workspaceId": w.ws, "createdBy": member, "revoked": false }));
    let agent = w.put(
        Table::Members,
        json!({ "workspaceId": w.ws, "kind": "agent", "name": "runner",
        "role": "member", "agent": { "keyId": key, "runtime": "local" } }),
    );
    let on_key = w.put(
        Table::Runs,
        json!({ "workspaceId": w.ws, "requestedBy": w.me,
        "deviceKeyId": key, "agentId": agent, "status": "queued" }),
    );
    w.ok(&w.owner, "members:remove", json!({ "memberId": member }));
    let device_before = row(&w, &on_key);
    assert_eq!(device_before["status"], "failed");
    assert_eq!(device_before["tail"], "Not started: its device was disconnected.");
    let before = [row(&w, &asked), row(&w, &started)];
    assert!(before
        .iter()
        .all(|r| r["status"] == "failed" && r["tail"] == "Not started: whoever asked for it left the workspace."));
    let running = w.put(Table::Runs, json!({ "workspaceId": w.ws, "status": "running" }));
    end(&w);
    assert_eq!([row(&w, &asked), row(&w, &started)], before);
    assert_eq!(row(&w, &on_key), device_before);
    assert_eq!(row(&w, &running)["tail"], "Not finished: the workspace was deleted.");
}

// Native SQL failure after earlier eligible writes: observe uncommitted changes before refusing.
#[test]
fn end_runs_sql_failure_rolls_back_queued_writes_and_retries() {
    let w = World::new("end-runs-rollback");
    let queued = w.put(Table::Runs, json!({ "workspaceId": w.ws, "status": "queued", "tail": "queued tail" }));
    let running = w.put(Table::Runs, json!({ "workspaceId": w.ws, "status": "running", "tail": "running tail" }));
    let before = [row(&w, &queued), row(&w, &running)];
    w.app
        .store
        .write(|tx| {
            tx.conn().execute_batch(&format!(
                "create trigger refuse_running before update on runs
            when old.id = '{running}' begin select raise(abort, 'scoped running failure'); end;"
            ))?;
            Ok(())
        })
        .unwrap();
    let mut observed = false;
    let failure = w.app.store.write(|tx| -> anyhow::Result<()> {
        let err = end_runs(tx, &w.ws).unwrap_err();
        assert!(err.to_string().contains("scoped running failure"));
        let staged = tx.get(Table::Runs, &queued)?.unwrap();
        assert_eq!(staged["status"], "failed");
        assert_eq!(staged["tail"], "Not finished: the workspace was deleted.");
        assert!(staged["endedAt"].is_number());
        assert_eq!(tx.get(Table::Runs, &running)?.unwrap(), before[1]);
        observed = true;
        Err(err.into())
    });
    assert!(failure.is_err() && observed);
    assert_eq!([row(&w, &queued), row(&w, &running)], before);
    w.app.store.write(|tx| Ok(tx.conn().execute_batch("drop trigger refuse_running")?)).unwrap();
    end(&w);
    assert_eq!(row(&w, &queued)["status"], "failed");
    assert_eq!(row(&w, &running)["status"], "failed");
    assert_eq!(row(&w, &queued)["endedAt"], row(&w, &running)["endedAt"]);
}

// Direct helpers stay private after registering only the bounded lifecycle endpoints/jobs.
#[test]
fn deletion_helpers_stay_private_after_lifecycle_registration() {
    for path in ["members:endForDeletedAccount", "workspaceDeletion:endRuns"] {
        for kind in ["query", "mutation", "action"] {
            assert!(find(path, kind).is_none(), "{path} {kind}");
        }
        assert!(crate::functions::job(path).is_none(), "{path}");
    }
}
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
    let user = w.ok(&w.owner, "users:me", json!({}))["_id"].as_str().unwrap().to_owned();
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
fn ask(w: &World, confirm: &str) -> AppResult<Value> {
    w.call(&w.owner, "workspaceDeletion:schedule", json!({ "workspaceId": w.ws, "confirm": confirm }))
}
fn due_now(w: &World) {
    w.app.store.write(|tx| Ok(super::due(&w.app, tx, json!({ "workspaceId": w.ws }))?)).unwrap();
}
fn finish_jobs(w: &World) {
    for _ in 0..100 {
        for action in crate::scheduler::run_due(&w.app, now_ms() + 60000.0).unwrap().actions {
            action.join().unwrap();
        }
        let pending = w.app.store.read(|r| Ok(r.conn().query_row(
            "select count(*) from _scheduled_functions where doc ->> '$.state.kind' = 'pending' and doc ->> '$.scheduledTime' <= ?1",
            [now_ms() + 60000.0], |r| r.get::<_, i64>(0)
        )?)).unwrap();
        if pending == 0 {
            return;
        }
    }
    panic!("workspace purge did not finish");
}
fn notices(w: &World, member: &str) -> Vec<Doc> {
    w.app
        .store
        .read(|r| {
            Ok(crate::access::take(
                r.scan(Table::Notifications, &[("recipientId", json!(member))], Order::Asc, None)?,
                100,
                |n| str_of(n, "kind") == "workspace",
            ))
        })
        .unwrap()
}

// TS: hub/convex/workspaceDeletion.test.ts:61-87. Stale proof is covered in native_auth::tests.
#[tokio::test]
async fn owner_confirmation_real_os_proof_fourteen_days_and_other_owner_notifications() {
    let w = native_world("workspace-schedule");
    let (priya, member) = w.join("priya");
    let before = get(&w, Table::Workspaces, &w.ws).unwrap();
    assert_eq!(
        w.refused(&priya, "workspaceDeletion:schedule", json!({ "workspaceId": w.ws, "confirm": "KRNL" })),
        "Only an owner can delete a workspace"
    );
    assert_eq!(ask(&w, "krnl").unwrap_err().to_string(), "Type the workspace name exactly as it is shown");
    assert_eq!(
        ask(&w, "KRNL").unwrap_err().to_result()["errorData"],
        json!({ "code": "reauth", "message": crate::native_auth::REAUTH })
    );
    assert_eq!(get(&w, Table::Workspaces, &w.ws).unwrap(), before);
    assert_eq!(w.app.store.read(|r| r.count(Table::ScheduledFunctions, &[])).unwrap(), 0);
    // A bound row of kind agent is not a human owner even if it has the owner role.
    w.patch(Table::Members, &member, json!({ "kind": "agent", "role": "owner" }));
    assert_eq!(
        w.refused(&priya, "workspaceDeletion:schedule", json!({ "workspaceId": w.ws, "confirm": "KRNL" })),
        "Only an owner can delete a workspace"
    );
    w.patch(Table::Members, &member, json!({ "kind": "human" }));
    w.patch(Table::Workspaces, &w.ws, json!({ "name": "\u{feff}KRNL " }));
    os_auth(&w).await;
    const PINNED: f64 = 1_760_000_000_000.0;
    w.app.pinned_now_ms.set(PINNED).unwrap();
    let out = ask(&w, " KRNL\u{feff}").unwrap();
    let at = out["at"].as_f64().unwrap();
    assert_eq!(at, PINNED + super::WORKSPACE_GRACE_MS);
    let ws = get(&w, Table::Workspaces, &w.ws).unwrap();
    let deletion = &ws["deletion"];
    assert_eq!(deletion["at"].as_f64().unwrap() - deletion["requestedAt"].as_f64().unwrap(), super::WORKSPACE_GRACE_MS);
    assert_eq!(deletion["by"], w.ok(&w.owner, "users:me", json!({}))["_id"]);
    let job = get(&w, Table::ScheduledFunctions, deletion["job"].as_str().unwrap()).unwrap();
    assert_eq!(job["name"], "workspaceDeletion:due");
    assert_eq!(job["args"], json!([{ "workspaceId": w.ws }]));
    assert_eq!(job["scheduledTime"], out["at"]);
    assert_eq!(
        ask(&w, "wrong").unwrap_err().to_string(),
        format!("It is being deleted already, on {}", crate::access::deletion_day(at))
    );
    assert!(notices(&w, &w.me).is_empty());
    let told = notices(&w, &member);
    assert_eq!(told.len(), 1);
    assert_eq!(told[0]["title"], "Rohan asked to delete \u{feff}KRNL ");
    assert_eq!(
        told[0]["preview"],
        format!(
            "It will be deleted on {}. Until then it is read-only, and any owner can cancel in Settings.",
            crate::access::deletion_day(at)
        )
    );
}

// TS: hub/convex/workspaceDeletion.test.ts:89-125, including all permissions, keys/agent/join/export.
#[tokio::test]
async fn closing_is_read_only_and_any_current_human_owner_can_cancel_without_proof() {
    let w = native_world("workspace-read-only");
    let (priya, member) = w.join("priya");
    let project = w.ok(&w.owner, "projects:create", json!({ "workspaceId": w.ws, "name": "Launch" }));
    let code = w.ok(&w.owner, "rooms:createCode", json!({ "workspaceId": w.ws }));
    let key = w.ok(&w.owner, "keys:create", json!({ "workspaceId": w.ws, "label": "ROG" }));
    let agent_world = crate::functions::agent_api::tests::World { app: w.app.clone(), _dir: None };
    let agent = || {
        agent_world.call(
            &crate::functions::sha256_hex(key["key"].as_str().unwrap()),
            "deletion@rog",
            "checkin",
            json!({}),
        )
    };
    agent().unwrap();
    w.ok(&w.owner, "messages:send", json!({ "channelId": w.general, "body": "before" }));
    os_auth(&w).await;
    ask(&w, "KRNL").unwrap();
    let ws = get(&w, Table::Workspaces, &w.ws).unwrap();
    let at = ws["deletion"]["at"].as_f64().unwrap();
    let job = ws["deletion"]["job"].as_str().unwrap().to_owned();
    let shown = w.ok(&w.owner, "workspaces:get", json!({ "workspaceId": w.ws }));
    assert_eq!(
        shown["perms"],
        json!({ "chat": "view", "issues": "view", "docs": "view", "boards": "view", "agents": "view" })
    );
    let closing = crate::access::closing_text(at);
    for (who, path, args) in [
        (&w.owner, "messages:send", json!({ "channelId": w.general, "body": "after" })),
        (&priya, "messages:send", json!({ "channelId": w.general, "body": "after" })),
        (&w.owner, "issues:create", json!({ "projectId": project, "title": "One more" })),
        (&w.owner, "projects:create", json!({ "workspaceId": w.ws, "name": "New" })),
        (&w.owner, "keys:create", json!({ "workspaceId": w.ws, "label": "Mac" })),
    ] {
        assert_eq!(w.refused(who, path, args), closing, "{path}");
    }
    assert_eq!(agent().unwrap_err().to_string(), closing);
    let anna = crate::functions::world::person("anna");
    w.ok(&anna, "users:ensure", json!({}));
    assert_eq!(
        w.ok(&anna, "rooms:enter", json!({ "code": code["display"] })),
        json!({ "ok": false, "error": "That workspace is being deleted." })
    );
    assert_eq!(w.ok(&w.owner, "exports:plan", json!({ "workspaceId": w.ws }))["scope"], "workspace");
    assert_eq!(
        w.refused(&priya, "workspaceDeletion:cancel", json!({ "workspaceId": w.ws })),
        "Only an owner can delete a workspace"
    );
    // The source's second owner control: role changes use a disposable fixture while closing.
    w.patch(Table::Members, &member, json!({ "role": "owner" }));
    w.ok(&priya, "workspaceDeletion:cancel", json!({ "workspaceId": w.ws }));
    assert!(!get(&w, Table::Workspaces, &w.ws).unwrap().contains_key("deletion"));
    assert_eq!(get(&w, Table::ScheduledFunctions, &job).unwrap()["state"]["kind"], "canceled");
    assert_eq!(notices(&w, &w.me)[0]["title"], "Priya cancelled deleting KRNL");
    assert_eq!(
        notices(&w, &w.me)[0]["preview"],
        "It is no longer read-only. Device keys and MCP connections work again."
    );
    w.ok(&w.owner, "messages:send", json!({ "channelId": w.general, "body": "back again" }));
    agent().unwrap();
    due_now(&w);
    for action in crate::scheduler::run_due(&w.app, now_ms() + 15.0 * 86_400_000.0).unwrap().actions {
        action.join().unwrap();
    }
    assert!(get(&w, Table::Workspaces, &w.ws).is_some());
    let told = notices(&w, &w.me);
    w.ok(&priya, "workspaceDeletion:cancel", json!({ "workspaceId": w.ws }));
    assert_eq!(notices(&w, &w.me), told, "repeat cancel is silent");
}

// TS: hub/convex/workspaceDeletion.ts:52-72. First eligible project in stored order wins, then docs.
#[tokio::test]
async fn release_refusals_precede_the_workspaces_docs_links_including_orphans() {
    let w = native_world("workspace-links");
    let later = w.put(
        Table::Projects,
        json!({ "workspaceId": w.ws, "name": "Linked", "order": 2, "whatChanged": { "productId": "old-shape" } }),
    );
    let first = w.put(
        Table::Projects,
        json!({ "workspaceId": w.ws, "name": "Pending", "order": 1, "whatChangedOpen": [{ "id": "pending" }] }),
    );
    let foreign = w.ok(&w.owner, "workspaces:create", json!({ "name": "Other" })).as_str().unwrap().to_owned();
    let orphan = krnl_core::new_id(Table::Projects);
    let foreign_link = w.put(Table::WhatsTrueLinks, json!({ "workspaceId": foreign, "projectId": first }));
    let target = w.put(Table::WhatsTrueLinks, json!({ "workspaceId": w.ws, "projectId": orphan }));
    assert_eq!(
        ask(&w, "KRNL").unwrap_err().to_result()["errorData"],
        json!({ "code": "reauth", "message": crate::native_auth::REAUTH }),
        "proof precedes all link checks"
    );
    os_auth(&w).await;
    assert_eq!(
        ask(&w, "KRNL").unwrap_err().to_string(),
        "An Enable releases in Pending did not finish, and what changed? may still hold a token for it. KRNL OS is revoking it: try again later."
    );
    w.patch(Table::Projects, &first, json!({ "whatChanged": [{ "productId": "new" }] }));
    assert_eq!(
        ask(&w, "KRNL").unwrap_err().to_string(),
        "Unlink Pending’s what changed? products first, on its Releases page, so their tokens are revoked"
    );
    w.patch(Table::Projects, &first, json!({ "whatChanged": null, "whatChangedOpen": null }));
    assert_eq!(
        ask(&w, "KRNL").unwrap_err().to_string(),
        "Unlink Linked’s what changed? products first, on its Releases page, so their tokens are revoked"
    );
    w.patch(Table::Projects, &later, json!({ "whatChanged": [] }));
    assert_eq!(
        ask(&w, "KRNL").unwrap_err().to_string(),
        "Unlink each project’s docs first, on its Docs page, so the token is revoked"
    );
    // Named link uses the stored project's name, never a caller or a name field of the link.
    w.patch(Table::WhatsTrueLinks, &target, json!({ "projectId": later, "name": "Not the project" }));
    assert_eq!(
        ask(&w, "KRNL").unwrap_err().to_string(),
        "Unlink Linked’s docs first, on its Docs page, so the token is revoked"
    );
    assert_eq!(w.app.store.read(|r| r.count(Table::ScheduledFunctions, &[])).unwrap(), 0);
    assert!(!get(&w, Table::Workspaces, &w.ws).unwrap().contains_key("deletion"));
    assert!(notices(&w, &w.me).is_empty());
    w.app.store.write(|tx| tx.delete(Table::WhatsTrueLinks, &target)).unwrap();
    ask(&w, "KRNL").unwrap();
    assert!(get(&w, Table::WhatsTrueLinks, &foreign_link).is_some());
}

// TS: hub/convex/whatsTrue.test.ts:398-410. The link is the row Enable docs leaves (`enabled`); the desktop
// cannot open a session to revoke its token (D4), so unlinking removes it and says the token is not revoked.
#[tokio::test]
async fn a_workspace_with_whats_true_links_is_not_deleted_until_they_are_unlinked() {
    let w = native_world("workspace-docs-linked");
    let project = w.ok(&w.owner, "projects:create", json!({ "workspaceId": w.ws, "name": "Cube Arena" }));
    w.put(
        Table::WhatsTrueLinks,
        json!({ "workspaceId": w.ws, "projectId": project, "origin": "https://true.krnl.studio", "productId": "prd_1",
            "remoteWorkspaceId": "ws_acme", "tokenId": "tok_1", "credential": "aXY.dGFn.Ym9keQ", "name": "Cube Arena",
            "slug": "cube-arena", "enabledBy": w.me }),
    );
    os_auth(&w).await;
    assert_eq!(
        ask(&w, "KRNL").unwrap_err().to_string(),
        "Unlink Cube Arena’s docs first, on its Docs page, so the token is revoked"
    );
    let unlinked = w.ok(&w.owner, "whatsTrue:unlink", json!({ "projectId": project }));
    assert_eq!(unlinked["revoked"], false);
    // The same guard applies to an older import's link before the move-in job runs.
    let doc = json!({ "workspaceId": w.ws, "projectId": project, "origin": "https://true.krnl.studio", "productId": "prd_1",
        "name": "Cube Arena", "slug": "cube-arena", "enabledBy": w.me });
    w.app
        .store
        .write(|tx| {
            Ok(tx.conn().execute(
            "insert into importedRows (id, tbl, created, doc, workspaceId) values (?1, 'whatsTrueLinks', 1, ?2, ?3)",
            [&krnl_core::new_id(Table::WhatsTrueLinks), &doc.to_string(), &w.ws],
        )?)
        })
        .unwrap();
    assert_eq!(
        ask(&w, "KRNL").unwrap_err().to_string(),
        "Unlink Cube Arena’s docs first, on its Docs page, so the token is revoked"
    );
    w.ok(&w.owner, "whatsTrue:unlink", json!({ "projectId": project }));
    assert!(ask(&w, "KRNL").unwrap()["at"].is_number());
}

// TS: hub/convex/workspaceDeletion.test.ts:127-185. Local bytes/kept boundaries extend the source.
// Uses existing purge continuation, not a new deletion engine or provider/R2 assertion.
#[tokio::test]
async fn due_purges_target_rows_kept_files_and_bytes_in_batches_and_preserves_other_users_and_workspace() {
    let w = native_world("workspace-due");
    let (priya, _) = w.join("priya");
    let other = w.ok(&priya, "workspaces:create", json!({ "name": "Other" })).as_str().unwrap().to_owned();
    let users = [w.ok(&w.owner, "users:me", json!({})), w.ok(&priya, "users:me", json!({}))];
    let other_ws = get(&w, Table::Workspaces, &other).unwrap();
    let other_members = w.ok(&priya, "members:list", json!({ "workspaceId": other }));
    let doc =
        w.ok(&w.owner, "docs:create", json!({ "workspaceId": w.ws, "title": "To go" })).as_str().unwrap().to_owned();
    finish_jobs(&w);
    w.ok(&w.owner, "messages:send", json!({ "channelId": w.general, "body": "a message that goes" }));
    let project = w.ok(&w.owner, "projects:create", json!({ "workspaceId": w.ws, "name": "Launch" }));
    w.ok(&w.owner, "issues:create", json!({ "projectId": project, "title": "An issue that goes" }));
    let mut storage_ids = Vec::new();
    let foreign_file = w
        .app
        .store
        .write(|tx| {
            for n in 0..510 {
                tx.insert(
                    Table::DocRevisions,
                    fields(json!({ "workspaceId": w.ws, "docId": doc, "revision": n + 10, "markdown": "gone" })),
                )?;
                let key = format!("deletion-target-{n}");
                crate::storage::put_bytes(tx, &key, b"target bytes")?;
                storage_ids
                    .push(tx.insert(Table::Storage, fields(json!({ "key": key, "workspaceId": w.ws, "size": 12 })))?);
            }
            crate::storage::put_bytes(tx, "deletion-foreign", b"foreign bytes")?;
            let file = tx.insert(
                Table::Storage,
                fields(json!({ "key": "deletion-foreign", "workspaceId": other, "size": 13 })),
            )?;
            for (id, ws, content) in
                [("kept-target", w.ws.as_str(), "target held"), ("kept-foreign", other.as_str(), "foreign held")]
            {
                tx.conn().execute(
                    "insert into importedRows values (?1, 'releaseFeeds', 1, ?2, ?3)",
                    krnl_store::rusqlite::params![id, json!({ "workspaceId": ws, "name": content }).to_string(), ws],
                )?;
                tx.conn().execute(
                    "insert into importedFiles values (?1, ?2, 'text/plain', ?3, 'held', ?4)",
                    krnl_store::rusqlite::params![id, ws, content.len() as i64, content.as_bytes()],
                )?;
            }
            tx.insert(Table::Runs, fields(json!({ "workspaceId": w.ws, "status": "running" })))?;
            Ok(file)
        })
        .unwrap();
    os_auth(&w).await;
    ask(&w, "KRNL").unwrap();
    let deletion = get(&w, Table::Workspaces, &w.ws).unwrap()["deletion"].clone();
    let before = w.app.store.read(|r| r.count(Table::DocRevisions, &[("docId", json!(doc))])).unwrap();
    due_now(&w);
    assert_eq!(
        w.app.store.read(|r| r.count(Table::DocRevisions, &[("docId", json!(doc))])).unwrap(),
        before,
        "early due changes nothing"
    );
    w.patch(
        Table::Workspaces,
        &w.ws,
        json!({ "deletion": { "at": now_ms() - 1.0, "job": deletion["job"], "by": deletion["by"] } }),
    );
    due_now(&w);
    let log = w.app.store.read(|r| r.first(Table::Deletions, &[("rootId", json!(w.ws))])).unwrap().unwrap();
    assert!(!log.contains_key("finishedAt"));
    assert!(log["rows"].as_i64().unwrap() + log["files"].as_i64().unwrap() <= 500);
    assert!(log["next"].is_string());
    assert!(get(&w, Table::Workspaces, &w.ws).is_some(), "root remains until continuation finishes");
    finish_jobs(&w);
    assert!(get(&w, Table::Workspaces, &w.ws).is_none());
    assert!(storage_ids.iter().all(|id| get(&w, Table::Storage, id).is_none()));
    assert!(get(&w, Table::Storage, &foreign_file).is_some());
    assert_eq!(get(&w, Table::Workspaces, &other).unwrap(), other_ws);
    assert_eq!(w.ok(&priya, "members:list", json!({ "workspaceId": other })), other_members);
    assert_eq!(w.ok(&w.owner, "users:me", json!({})), users[0]);
    assert_eq!(w.ok(&priya, "users:me", json!({})), users[1]);
    let log = get(&w, Table::Deletions, str_of(&log, "_id")).unwrap();
    assert_eq!(log["kind"], "workspace");
    assert_eq!(log["rootId"], w.ws);
    assert!(log.contains_key("finishedAt") && !log.contains_key("next"));
    assert!(
        log.keys().all(|k| [
            "_id",
            "_creationTime",
            "kind",
            "rootId",
            "by",
            "startedAt",
            "rows",
            "files",
            "bytes",
            "finishedAt"
        ]
        .contains(&k.as_str())),
        "log stores no content: {log:?}"
    );
    w.app
        .store
        .read(|r| {
            for table in Table::ALL.into_iter().filter(|t| !matches!(t, Table::ScheduledFunctions | Table::Deletions)) {
                assert_eq!(r.count(table, &[("workspaceId", json!(w.ws))])?, 0, "{}", table.name());
            }
            for table in ["importedRows", "importedFiles"] {
                assert_eq!(
                    r.conn().query_row(
                        &format!("select count(*) from {table} where workspaceId = ?1"),
                        [&w.ws],
                        |r| r.get::<_, i64>(0)
                    )?,
                    0
                );
                assert_eq!(
                    r.conn().query_row(
                        &format!("select count(*) from {table} where id = 'kept-foreign'"),
                        [],
                        |r| r.get::<_, i64>(0)
                    )?,
                    1
                );
            }
            assert_eq!(
                r.conn()
                    .query_row("select count(*) from fileChunks where id like 'deletion-target-%'", [], |r| r
                        .get::<_, i64>(0))?,
                0
            );
            let bytes: Vec<u8> =
                r.conn().query_row("select content from importedFiles where id = 'kept-foreign'", [], |r| r.get(0))?;
            assert_eq!(bytes, b"foreign held");
            assert_eq!(
                r.conn().query_row("select count(*) from fileChunks where id = 'deletion-foreign'", [], |r| r
                    .get::<_, i64>(0))?,
                1
            );
            Ok(())
        })
        .unwrap();
    due_now(&w); // Missing target is safe.
}

// Native live mutation rollback: schedule's job/metadata/notice and due's rows/files are atomic.
#[tokio::test]
async fn mutation_failures_roll_back_staged_schedule_jobs_notices_and_due_file_chunks() {
    let w = native_world("workspace-transaction");
    let (_, member) = w.join("priya");
    w.patch(Table::Members, &member, json!({ "role": "owner" }));
    os_auth(&w).await;
    let before = get(&w, Table::Workspaces, &w.ws).unwrap();
    w.app.store.write(|tx| Ok(tx.conn().execute_batch("create trigger refuse_notice before insert on notifications begin select raise(abort, 'notice failure'); end;")?)).unwrap();
    assert!(ask(&w, "KRNL").unwrap_err().to_string().contains("notice failure"));
    assert_eq!(get(&w, Table::Workspaces, &w.ws).unwrap(), before);
    assert_eq!(w.app.store.read(|r| r.count(Table::ScheduledFunctions, &[])).unwrap(), 0);
    assert!(notices(&w, &member).is_empty());
    w.app.store.write(|tx| Ok(tx.conn().execute_batch("drop trigger refuse_notice")?)).unwrap();
    ask(&w, "KRNL").unwrap();
    let deletion = get(&w, Table::Workspaces, &w.ws).unwrap()["deletion"].clone();
    w.patch(
        Table::Workspaces,
        &w.ws,
        json!({ "deletion": { "at": now_ms() - 1.0, "job": deletion["job"], "by": deletion["by"] } }),
    );
    let file = w.app.store.write(|tx| {
        crate::storage::put_bytes(tx, "rollback-deletion-bytes", b"original bytes")?;
        let file = tx.insert(Table::Storage, fields(json!({ "key": "rollback-deletion-bytes", "workspaceId": w.ws, "size": 14 })))?;
        tx.conn().execute_batch(&format!("create trigger refuse_workspace_delete before delete on workspaces when old.id = '{}' begin select raise(abort, 'root failure'); end;", w.ws))?;
        Ok(file)
    }).unwrap();
    let original = get(&w, Table::Storage, &file).unwrap();
    let mut observed = false;
    let result = w.app.store.write(|tx| -> anyhow::Result<()> {
        let error = super::due(&w.app, tx, json!({ "workspaceId": w.ws })).unwrap_err();
        assert!(error.to_string().contains("root failure"));
        assert!(tx.get(Table::Storage, &file)?.is_none());
        assert_eq!(
            tx.conn()
                .query_row("select count(*) from fileChunks where id = 'rollback-deletion-bytes'", [], |r| r
                    .get::<_, i64>(0))?,
            0
        );
        observed = true;
        Err(error.into())
    });
    assert!(result.is_err() && observed);
    assert_eq!(get(&w, Table::Storage, &file).unwrap(), original);
    assert!(get(&w, Table::Workspaces, &w.ws).is_some());
    assert_eq!(w.app.store.read(|r| r.count(Table::Deletions, &[])).unwrap(), 0);
    assert_eq!(
        w.app
            .store
            .read(|r| Ok(r.conn().query_row(
                "select count(*) from fileChunks where id = 'rollback-deletion-bytes'",
                [],
                |r| r.get::<_, i64>(0)
            )?))
            .unwrap(),
        1
    );
    w.app.store.write(|tx| Ok(tx.conn().execute_batch("drop trigger refuse_workspace_delete")?)).unwrap();
    due_now(&w);
    assert!(get(&w, Table::Workspaces, &w.ws).is_none());
    assert!(get(&w, Table::Storage, &file).is_none());
}

// TS: hub/convex/workspaceDeletion.ts:32-38. The 50-owner cap is after role/removed filtering.
#[tokio::test]
async fn owner_notifications_keep_the_source_fifty_row_bound_and_notify_filters() {
    let w = native_world("workspace-owner-bound");
    let mut owners = Vec::new();
    w.app.store.write(|tx| {
        for n in 0..60 {
            owners.push(tx.insert(Table::Members, fields(json!({ "workspaceId": w.ws, "kind": "human", "role": "owner", "name": format!("Owner {n}"), "removed": n < 5 })))?);
        }
        Ok(())
    }).unwrap();
    w.patch(Table::Members, &owners[10], json!({ "archivedAt": 1 }));
    os_auth(&w).await;
    ask(&w, "KRNL").unwrap();
    assert!(notices(&w, &w.me).is_empty());
    for (n, id) in owners.iter().enumerate() {
        // Sender + 49 other eligible rows use the budget; archived rows are excluded by notify.
        let expected = usize::from((5..54).contains(&n) && n != 10);
        assert_eq!(notices(&w, id).len(), expected, "owner {n}");
    }
}

#[tokio::test]
async fn a_failed_first_purge_retries_after_the_short_retries_run_out() {
    let w = native_world("workspace-first-purge");
    os_auth(&w).await;
    ask(&w, "KRNL").unwrap();
    let mut deletion = get(&w, Table::Workspaces, &w.ws).unwrap()["deletion"].clone();
    deletion["at"] = json!(1);
    let job = deletion["job"].as_str().unwrap();
    w.patch(Table::Workspaces, &w.ws, json!({ "deletion": deletion }));
    w.patch(Table::ScheduledFunctions, job, json!({ "scheduledTime": 1, "deletionRetries": 3 }));
    w.app.store.write(|tx| {
        tx.conn().execute_batch("create trigger refuse_purge before delete on workspaces begin select raise(abort, 'root failure'); end;")?;
        Ok(())
    }).unwrap();

    crate::scheduler::run_due(&w.app, 1.0).unwrap();
    assert_eq!(w.app.store.read(|r| r.count(Table::Deletions, &[])).unwrap(), 0);
    let retry = get(&w, Table::ScheduledFunctions, job).unwrap();
    assert_eq!(retry["state"]["kind"], "pending");
    let next = retry["scheduledTime"].as_f64().unwrap();
    assert!(next > 1.0);
    w.app.store.write(|tx| Ok(tx.conn().execute_batch("drop trigger refuse_purge")?)).unwrap();
    crate::scheduler::run_due(&w.app, next - 1.0).unwrap();
    assert!(get(&w, Table::Workspaces, &w.ws).is_some());
    crate::scheduler::run_due(&w.app, next).unwrap();
    assert!(get(&w, Table::Workspaces, &w.ws).is_none());
}

#[test]
fn a_provisioned_core_ignores_an_inherited_workspace_purge() {
    let mut w = World::new("cloud-workspace-purge");
    w.patch(Table::Workspaces, &w.ws, json!({"deletion":{"at":1,"by":w.me}}));
    std::sync::Arc::get_mut(&mut w.app).unwrap().set_provisioned_workspace(Some(uuid::Uuid::from_u128(42)));
    due_now(&w);
    assert!(get(&w, Table::Workspaces, &w.ws).is_some());
}

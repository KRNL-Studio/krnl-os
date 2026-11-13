//! Only workspaceDeletion.ts endRuns. No scheduling, grace period, purge, files or provider calls.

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

// TS: hub/convex/workspaceDeletion.ts:123-136; workspaceDeletion.test.ts:127-185, queued/running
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

// TS: hub/convex/accountDeletion.ts:149-153 invokes membership-ending before endRuns.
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

// Private future consumers stay unavailable through the public dispatcher and job registry.
#[test]
fn deletion_helpers_do_not_register_public_functions_or_jobs() {
    for path in [
        "members:endForDeletedAccount",
        "workspaceDeletion:endRuns",
        "accountDeletion:schedule",
        "accountDeletion:cancel",
        "accountDeletion:due",
        "workspaceDeletion:schedule",
        "workspaceDeletion:cancel",
        "workspaceDeletion:due",
    ] {
        for kind in ["query", "mutation", "action"] {
            assert!(find(path, kind).is_none(), "{path} {kind}");
        }
        assert!(crate::functions::job(path).is_none(), "{path}");
    }
}

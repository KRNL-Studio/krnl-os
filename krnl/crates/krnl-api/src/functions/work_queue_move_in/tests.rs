//! Open work queue snapshots an import kept aside in `importedRows`. The hosted app
//! has no move-in, so these are the core's own.

use krnl_core::{new_id, Table};
use krnl_store::rusqlite::{self, params};
use serde_json::{json, Value};

use super::move_in;
use crate::functions::world::World;

fn kept(w: &World, issue: &str, doc: &str, stamp: &str) {
    w.app
        .store
        .write(|t| {
            Ok(t.conn().execute(
                "insert into importedRows (id, tbl, created, doc, workspaceId) values (?1, 'issues.workQueue', 1.0, ?2, ?3)",
                params![issue, doc, stamp],
            )?)
        })
        .unwrap();
}

fn run(w: &World, args: Value) {
    w.app.store.write(|t| move_in(&w.app, t, args.clone()).map_err(anyhow::Error::from)).unwrap();
}

fn still_kept(w: &World) -> Vec<String> {
    w.app
        .store
        .read(|r| {
            let mut stmt =
                r.conn().prepare("select id from importedRows where tbl = 'issues.workQueue' order by id")?;
            let rows = stmt.query_map([], |row| row.get(0))?;
            Ok(rows.collect::<Result<_, _>>()?)
        })
        .unwrap()
}

fn follow_ups(w: &World) -> Vec<Value> {
    w.app
        .store
        .read(|r| {
            let mut stmt = r.conn().prepare(
                "select doc from _scheduled_functions where json_extract(doc, '$.name') = 'workQueue:moveIn' order by id",
            )?;
            let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;
            rows.map(|row| Ok(serde_json::from_str(&row?)?)).collect()
        })
        .unwrap()
}

fn job_ops(w: &World, id: &str) -> i64 {
    w.app
        .store
        .read(|r| {
            Ok(r.conn()
                .query_row("select count(*) from ops where id = ?1 and field = 'workQueue'", [id], |row| row.get(0))?)
        })
        .unwrap()
}

fn project(w: &World) -> String {
    w.ok(&w.owner, "projects:create", json!({ "workspaceId": w.ws, "name": "Queue" })).as_str().unwrap().to_owned()
}

fn issue(w: &World, project: &str, title: &str) -> String {
    w.ok(&w.owner, "issues:create", json!({ "projectId": project, "title": title }))["id"].as_str().unwrap().to_owned()
}

fn job_of(w: &World, issue: &str) -> Value {
    let row = w.app.store.read(|r| r.get(Table::Issues, issue)).unwrap().unwrap();
    row.get("workQueue").cloned().unwrap_or(Value::Null)
}

/// A job as the work queue writes one: configured on a spare issue, read back, and taken off it again.
fn open_job(w: &World, project: &str) -> Value {
    let spare = issue(w, project, "Spare");
    w.ok(
        &w.owner,
        "workQueue:configure",
        json!({ "issueId": spare, "reviewerId": w.me, "dependsOn": [], "budgetMinutes": 5, "maxAttempts": 2 }),
    );
    let job = job_of(w, &spare);
    assert_eq!(job["state"], "queued");
    w.app.store.write(|t| t.delete(Table::Issues, &spare)).unwrap();
    job
}

fn listed(w: &World, project: &str) -> Vec<String> {
    let list = w.ok(&w.owner, "workQueue:list", json!({ "projectId": project }));
    list["rows"].as_array().unwrap().iter().map(|row| row["issue"]["_id"].as_str().unwrap().to_owned()).collect()
}

/// Hub could have completed the queued attempt after the export was taken.
#[test]
fn a_queued_snapshot_does_not_create_a_second_claimable_job() {
    let w = World::new("work-queue-move-in");
    let queue = project(&w);
    let job = open_job(&w, &queue);
    let waiting = issue(&w, &queue, "Waiting");
    assert_eq!(job_ops(&w, &waiting), 0);
    kept(&w, &waiting, &json!({ "workQueue": job }).to_string(), &w.ws);
    assert!(!listed(&w, &queue).contains(&waiting));

    run(&w, json!({}));

    assert_eq!(still_kept(&w), vec![waiting.clone()]);
    assert!(follow_ups(&w).is_empty());
    assert_eq!(job_of(&w, &waiting), Value::Null);
    assert_eq!(job_ops(&w, &waiting), 0);
    assert!(!listed(&w, &queue).contains(&waiting));
    // Repeated runs leave the snapshot inert.
    run(&w, json!({}));
    assert_eq!(job_ops(&w, &waiting), 0);
}

/// A working job stays inert too, so a local recovery cannot reopen a hosted attempt.
#[test]
fn a_snapshot_of_a_working_job_cannot_be_recovered_locally() {
    let w = World::new("work-queue-move-in-working");
    let queue = project(&w);
    let mut job = open_job(&w, &queue);
    job["state"] = json!("working");
    job["claimedBy"] = json!(w.me);
    job["attempts"] = json!(1);
    job["revision"] = json!(2);
    let held = issue(&w, &queue, "Held");
    kept(&w, &held, &json!({ "workQueue": job }).to_string(), &w.ws);
    run(&w, json!({}));
    assert_eq!(job_of(&w, &held), Value::Null);
    assert_eq!(still_kept(&w), vec![held]);
    assert!(follow_ups(&w).is_empty());
}

/// A different live job takes precedence and keeps the imported copy aside. A deleted issue's job goes.
/// A job whose issue this device never had, one of another workspace, one with an id of another table and
/// one that does not read stay kept, and hold none of the others up.
#[test]
fn jobs_that_cannot_move_stay_kept_and_hold_nothing_up() {
    let w = World::new("work-queue-move-in-skips");
    let queue = project(&w);
    let job = open_job(&w, &queue);
    let kept_doc = json!({ "workQueue": job }).to_string();

    let has_own = issue(&w, &queue, "Has its own");
    w.ok(
        &w.owner,
        "workQueue:configure",
        json!({ "issueId": has_own, "reviewerId": w.me, "dependsOn": [], "budgetMinutes": 30, "maxAttempts": 3 }),
    );
    let own = job_of(&w, &has_own);
    kept(&w, &has_own, &kept_doc, &w.ws);
    let gone = issue(&w, &queue, "Gone");
    w.app.store.write(|t| t.delete(Table::Issues, &gone)).unwrap();
    kept(&w, &gone, &kept_doc, &w.ws);
    let never = new_id(Table::Issues);
    kept(&w, &never, &kept_doc, &w.ws);
    let other = w.ok(&w.owner, "workspaces:create", json!({ "name": "Other" })).as_str().unwrap().to_owned();
    let stamped_other = issue(&w, &queue, "Stamped elsewhere");
    kept(&w, &stamped_other, &kept_doc, &other);
    let wrong_table = new_id(Table::Docs);
    kept(&w, &wrong_table, &kept_doc, &w.ws);
    let unreadable = issue(&w, &queue, "Unreadable");
    kept(&w, &unreadable, "not json", &w.ws);
    let no_job = issue(&w, &queue, "No job in it");
    kept(&w, &no_job, "{}", &w.ws);
    let moves = issue(&w, &queue, "Moves");
    kept(&w, &moves, &kept_doc, &w.ws);
    let foreign_reviewer = issue(&w, &queue, "Foreign reviewer");
    let reviewer = w.ok(&w.owner, "members:list", json!({ "workspaceId": other }))[0]["member"]["_id"].clone();
    let mut foreign_job = job.clone();
    foreign_job["reviewerId"] = reviewer;
    kept(&w, &foreign_reviewer, &json!({ "workQueue": foreign_job }).to_string(), &w.ws);

    run(&w, json!({}));

    let mut stays = vec![
        never,
        stamped_other.clone(),
        wrong_table,
        unreadable.clone(),
        no_job.clone(),
        has_own.clone(),
        moves.clone(),
        foreign_reviewer.clone(),
    ];
    stays.sort_unstable();
    assert_eq!(still_kept(&w), stays);
    assert_eq!(job_of(&w, &has_own), own);
    assert_eq!(job_of(&w, &moves), Value::Null);
    for untouched in [&stamped_other, &unreadable, &no_job, &foreign_reviewer] {
        assert_eq!(job_of(&w, untouched), Value::Null);
    }
}

/// A run that takes a whole batch hands on to the next, after the last job it looked at.
#[test]
fn a_full_batch_hands_on_to_the_next_run() {
    let w = World::new("work-queue-move-in-batches");
    let mut ids: Vec<String> = (0..201).map(|_| new_id(Table::Issues)).collect();
    ids.sort_unstable();
    for id in &ids {
        kept(&w, id, "{}", &w.ws);
    }
    run(&w, json!({}));
    let next = follow_ups(&w);
    assert_eq!(next.len(), 1);
    assert_eq!(next[0]["args"], json!([{ "after": ids[199] }]));
    run(&w, json!({ "after": ids[199] }));
    assert_eq!(follow_ups(&w).len(), 1);
    w.app
        .store
        .read(|r| {
            let mut stmt = r.conn().prepare(
                "explain query plan select id, doc, workspaceId from importedRows
             where tbl = 'issues.workQueue' and id > ?1 order by id limit ?2",
            )?;
            let plan = stmt
                .query_map(params!["", 200], |row| row.get::<_, String>(3))?
                .collect::<rusqlite::Result<Vec<_>>>()?
                .join("\n");
            assert!(plan.contains("USING INDEX importedRows_work_queue_order"), "{plan}");
            assert!(!plan.contains("TEMP B-TREE"), "{plan}");
            Ok(())
        })
        .unwrap();
}

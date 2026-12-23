//! hub/convex/issueAging.test.ts, ported, and the digest case of hub/convex/triage.test.ts. Not here:
//! the backfill (issueAging.test.ts:124-158), which runs a script against Postgres.
//!
//! Today's tests move a fake clock between calls. Here the calls run at the real time and the digest
//! takes its time as an argument, so each issue's `statusAt` and `updatedAt` are set to where that
//! clock had them.

use krnl_core::Table;
use krnl_store::{Doc, Order};
use serde_json::{json, Value};

use super::{digest, stale_since, status_since, EARLIER_LOOKED, STALE_BATCH};
use crate::functions::js::date_parse;
use crate::functions::prosemirror::take_rows;
use crate::functions::world::World;
use crate::functions::{fields, now_ms};
use crate::Identity;

const DAY: f64 = 24.0 * 60.0 * 60_000.0;
const HOUR: f64 = 60.0 * 60_000.0;

/// As issueAging.test.ts `world()`: Rohan owns KRNL with two projects, and Priya is an admin.
struct Aging {
    w: World,
    build: String,
    site: String,
    priya: Identity,
}

impl Aging {
    fn new(name: &str) -> Aging {
        let w = World::new(name);
        let project = |name: &str| {
            w.ok(&w.owner, "projects:create", json!({ "workspaceId": w.ws, "name": name })).as_str().unwrap().to_owned()
        };
        let (build, site) = (project("KRNL OS Build"), project("ResumeGuru"));
        let (priya, member) = w.join("priya");
        w.patch(Table::Members, &member, json!({ "role": "admin" }));
        Aging { w, build, site, priya }
    }

    fn file(&self, project: &str, title: &str) -> String {
        let made = self.w.ok(&self.w.owner, "issues:create", json!({ "projectId": project, "title": title }));
        made["id"].as_str().unwrap().to_owned()
    }

    fn move_to(&self, issue: &str, status: &str) {
        self.w.ok(&self.w.owner, "issues:update", json!({ "issueId": issue, "status": status }));
    }

    fn comment(&self, issue: &str, body: &str) {
        self.w.ok(&self.w.owner, "issues:comment", json!({ "issueId": issue, "body": body }));
    }

    fn read(&self, issue: &str) -> Doc {
        fields(self.w.ok(&self.w.owner, "issues:get", json!({ "issueId": issue }))["issue"].clone())
    }

    /// Where the fake clock of today's test had an issue: when it entered its status, and when its
    /// activity last changed.
    fn clock(&self, issue: &str, status_at: f64, updated_at: f64) {
        self.w.patch(Table::Issues, issue, json!({ "statusAt": status_at, "updatedAt": updated_at }));
    }

    fn digest(&self, now: f64) -> Value {
        self.w.app.store.write(|w| digest(&self.w.app, w, now).map_err(anyhow::Error::from)).unwrap()
    }

    /// As `staleItems`: the stale-issue items in someone's inbox, open or done.
    fn stale_items(&self, who: &Identity, done: bool) -> Vec<Value> {
        let items = self.w.ok(who, "inbox:list", json!({ "workspaceId": self.w.ws, "done": done }));
        items.as_array().unwrap().iter().map(|i| i["n"].clone()).filter(|n| n["kind"] == "stale").collect()
    }
}

fn number(d: &Doc, field: &str) -> f64 {
    d.get(field).and_then(Value::as_f64).unwrap_or_else(|| panic!("{field} is not a number"))
}

fn titled<'a>(items: &'a [Value], start: &str) -> &'a Value {
    items.iter().find(|n| n["title"].as_str().unwrap().starts_with(start)).unwrap_or_else(|| panic!("{start}"))
}

fn ids(items: &[Value]) -> Vec<String> {
    let mut ids: Vec<String> = items.iter().map(|n| n["_id"].as_str().unwrap().to_owned()).collect();
    ids.sort();
    ids
}

// TS: issueAging.test.ts:39
#[test]
fn an_issue_records_when_it_entered_its_status_and_is_stale_only_once_it_has_waited_three_days() {
    let a = Aging::new("aging-status");
    let id = a.file(&a.build, "Review the importer");
    let before = now_ms();
    a.move_to(&id, "in_review");
    let moved = number(&a.read(&id), "statusAt");
    assert!(before <= moved && moved <= now_ms());

    // Comments are activity, not a move: the status keeps its time.
    a.comment(&id, "Still looking");
    let read = a.read(&id);
    assert_eq!(status_since(&read), moved);
    assert_eq!(stale_since(&read, moved + 2.0 * DAY), None);
    assert_eq!(stale_since(&read, moved + 4.0 * DAY), Some(moved));

    // In progress goes stale only after three days with nothing on its activity. The move is set
    // three days before the comment, as today's clock had it.
    let busy = a.file(&a.build, "Write the importer");
    a.move_to(&busy, "in_progress");
    let started = number(&a.read(&busy), "statusAt");
    a.w.patch(Table::Issues, &busy, json!({ "statusAt": started - 3.0 * DAY }));
    a.comment(&busy, "Half done");
    let read = a.read(&busy);
    let commented = number(&read, "updatedAt");
    assert!(commented >= started);
    assert_eq!(stale_since(&read, commented + 2.0 * DAY), None);
    assert!(stale_since(&read, commented + 4.0 * DAY).is_some());
}

// TS: issueAging.test.ts:65
#[test]
fn the_daily_digest_tells_each_owner_a_projects_stale_issues_longest_waiting_first_once_a_day() {
    let a = Aging::new("aging-digest");
    let t0 = date_parse("2030-03-01T09:00:00Z");
    let reviewed = a.file(&a.build, "Review the importer");
    let quiet = a.file(&a.build, "Write the importer");
    let busy = a.file(&a.build, "Write the exporter");
    let fresh = a.file(&a.build, "Review the exporter");
    a.file(&a.build, "Plan the next release");
    let other = a.file(&a.site, "Review the landing page");
    a.move_to(&reviewed, "in_review");
    a.move_to(&quiet, "in_progress");
    a.move_to(&busy, "in_progress");
    a.move_to(&other, "in_review");
    a.comment(&busy, "Nearly there");
    a.move_to(&fresh, "in_review");
    // Reviewed moves at t0; six days on, quiet, busy and other move; four days after that, busy has
    // a comment and fresh moves; the digest runs a day later.
    a.clock(&reviewed, t0, t0);
    a.clock(&quiet, t0 + 6.0 * DAY, t0 + 6.0 * DAY);
    a.clock(&busy, t0 + 6.0 * DAY, t0 + 10.0 * DAY);
    a.clock(&other, t0 + 6.0 * DAY, t0 + 6.0 * DAY);
    a.clock(&fresh, t0 + 10.0 * DAY, t0 + 10.0 * DAY);
    let now = t0 + 11.0 * DAY;

    assert_eq!(a.digest(now), json!({ "notices": 2, "finished": true }));
    let items = a.stale_items(&a.w.owner, false);
    let build = titled(&items, "KRNL OS Build");
    assert_eq!(build["title"], "KRNL OS Build: 2 issues have gone quiet");
    assert_eq!(build["preview"], "KOB-1 in review for 11 days · KOB-2 in progress, quiet for 5 days");
    assert_eq!(build["issueIds"], json!([reviewed, quiet]));
    let site = titled(&items, "ResumeGuru");
    assert_eq!(site["title"], "ResumeGuru: 1 issue has gone quiet");
    assert_eq!(site["issueIds"], json!([other]));
    // Owners hear; an admin does not.
    assert_eq!(a.stale_items(&a.priya, false), Vec::<Value>::new());

    // Once a day.
    assert_eq!(a.digest(now), Value::Null);

    // The next day's digest replaces the day before's, rather than stacking up.
    a.move_to(&other, "done");
    assert_eq!(a.digest(now + DAY), json!({ "notices": 1, "finished": true }));
    let next: Vec<Value> = a.stale_items(&a.w.owner, false).into_iter().map(|n| n["preview"].clone()).collect();
    assert_eq!(next, vec![json!("KOB-1 in review for 12 days · KOB-2 in progress, quiet for 6 days")]);
    assert_eq!(ids(&a.stale_items(&a.w.owner, true)), ids(&items));
}

// TS: issueAging.test.ts:111
#[test]
fn nothing_goes_out_before_the_hour_for_an_archived_project_or_for_a_project_with_nothing_stale() {
    let a = Aging::new("aging-quiet");
    let t0 = date_parse("2030-03-01T09:00:00Z");
    let id = a.file(&a.site, "Review the landing page");
    a.move_to(&id, "in_review");
    a.clock(&id, t0, t0);
    a.w.ok(&a.w.owner, "projects:update", json!({ "projectId": a.site, "status": "archived" }));
    let early = date_parse("2030-03-06T02:00:00Z");
    assert_eq!(a.digest(early), Value::Null);
    assert_eq!(a.digest(early + 2.0 * HOUR), json!({ "notices": 0, "finished": true }));
    assert_eq!(a.stale_items(&a.w.owner, false), Vec::<Value>::new());
}

// TS: triage.test.ts:304. Today's test files both through the agent API with triage on; here they
// are put in Triage directly.
#[test]
fn the_daily_digest_names_findings_waiting_in_triage_for_more_than_two_days() {
    let a = Aging::new("aging-triage");
    let t0 = date_parse("2030-03-01T09:00:00Z");
    let old = a.file(&a.build, "Board minimap is missing");
    let later = a.file(&a.build, "Comments on board cards");
    a.w.patch(Table::Issues, &old, json!({ "status": "triage", "statusAt": t0, "updatedAt": t0 }));
    let filed = t0 + 2.0 * DAY;
    a.w.patch(Table::Issues, &later, json!({ "status": "triage", "statusAt": filed, "updatedAt": filed }));
    a.digest(filed + DAY + HOUR);
    let items: Vec<(Value, Value)> =
        a.stale_items(&a.w.owner, false).into_iter().map(|n| (n["title"].clone(), n["preview"].clone())).collect();
    assert_eq!(
        items,
        vec![(json!("KRNL OS Build: 1 issue has waited too long"), json!("KOB-1 waiting for triage for 3 days"))]
    );
}

/// Rust only: a day with more workspaces than one run looks at goes on where the last run stopped,
/// and the day's record keeps the count and where it got to. Records older than thirty days go
/// when a new day starts.
#[test]
fn a_day_with_more_workspaces_than_one_batch_takes_several_runs() {
    let a = Aging::new("aging-batch");
    for i in 0..STALE_BATCH {
        a.w.put(Table::Workspaces, json!({ "name": format!("Empty {i}") }));
    }
    let old =
        a.w.put(Table::StaleDigests, json!({ "day": "2030-01-01", "startedAt": 0, "cursor": null, "notices": 0 }));
    let t0 = date_parse("2030-03-01T09:00:00Z");
    let id = a.file(&a.build, "Review the importer");
    a.move_to(&id, "in_review");
    a.clock(&id, t0 - 5.0 * DAY, t0 - 5.0 * DAY);

    // KRNL is the first workspace made, so the first run tells its owner.
    assert_eq!(a.digest(t0), json!({ "notices": 1, "finished": false }));
    let runs = || {
        a.w.app.store.read(|r| Ok(take_rows(r.scan(Table::StaleDigests, &[], Order::Asc, None)?, usize::MAX))).unwrap()
    };
    let first = runs();
    assert_eq!(first.len(), 1, "the day before the last thirty went: {old}");
    assert_eq!((first[0]["day"].clone(), first[0]["notices"].clone()), (json!("2030-03-01"), json!(1)));
    assert!(first[0]["cursor"].as_str().is_some_and(|c| c != "_end_cursor") && first[0].get("finishedAt").is_none());

    assert_eq!(a.digest(t0 + 5.0 * 60_000.0), json!({ "notices": 0, "finished": true }));
    let done = runs();
    assert_eq!((done[0]["cursor"].clone(), done[0]["notices"].clone()), (json!("_end_cursor"), json!(1)));
    assert_eq!(done[0]["finishedAt"].as_f64(), Some(t0 + 5.0 * 60_000.0));
    assert_eq!(a.digest(t0 + 10.0 * 60_000.0), Value::Null);
    assert_eq!(a.stale_items(&a.w.owner, false).len(), 1);
}

/// Rust only: an owner with more open inbox items than the clean-up looks at still gets one digest a
/// day. Yesterday's is among their newest items, so it is the one the next day's replaces.
#[test]
fn the_next_days_digest_replaces_the_last_for_an_owner_with_a_busy_inbox() {
    let a = Aging::new("aging-busy-inbox");
    let ws = a.w.ws.clone();
    let me = a.w.me.clone();
    a.w.app
        .store
        .write(|w| {
            for i in 0..EARLIER_LOOKED {
                let note =
                    json!({ "workspaceId": ws, "recipientId": me, "kind": "mention", "title": format!("Mention {i}") });
                w.insert(Table::Notifications, fields(note))?;
            }
            Ok(())
        })
        .unwrap();
    let t0 = date_parse("2030-03-01T09:00:00Z");
    let id = a.file(&a.build, "Review the importer");
    a.move_to(&id, "in_review");
    a.clock(&id, t0 - 5.0 * DAY, t0 - 5.0 * DAY);

    assert_eq!(a.digest(t0), json!({ "notices": 1, "finished": true }));
    assert_eq!(a.digest(t0 + DAY), json!({ "notices": 1, "finished": true }));
    // Counted in the store: the inbox list stops at fewer items than this owner has open.
    let open_stale =
        a.w.app
            .store
            .read(|r| {
                let range = krnl_store::Index::get(Table::Notifications, "by_recipientId_and_doneAt")?
                    .eq("recipientId", me.as_str())
                    .eq("doneAt", Value::Null);
                let open = take_rows(r.walk(&range, Order::Asc, None)?, usize::MAX);
                Ok(open.iter().filter(|n| n.get("kind") == Some(&json!("stale"))).count())
            })
            .unwrap();
    assert_eq!(open_stale, 1);
}

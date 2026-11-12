//! hub/convex/issueBulk.test.ts's cases for changing many issues at once and Undo (KOB-52), and the agent API's
//! issue_update with ids and issue_undo (agentDecisions.test.ts, triage.test.ts), including background jobs
//! (KOB-153). Moving issues is in issue_bulk_move_tests.rs.

use krnl_core::access::{Viewer, Visible};
use krnl_core::Table;
use krnl_store::{Doc, Order, Read};
use serde_json::{json, Value};

use super::agent_api::tests::{Studio, World};
use super::fields;
use super::issues::add_activity;
use super::keys::sha256;
use super::world::person;
use crate::Identity;

const LEAD: &str = "lead@mac";

/// Rohit owns the workspace and a MacBook whose runner hosts lead@mac. Priya is a member. Vale is a project (today's
/// Ops is for moves, not ported yet).
// TS: hub/convex/issueBulk.test.ts:11 (world)
struct Bulk {
    w: World,
    s: Studio,
    vale: String,
    rohit: Identity,
    priya: Identity,
    priya_id: String,
    lead: String,
}

impl Bulk {
    fn new(name: &str) -> Bulk {
        let w = World::new(name);
        let s = w.studio("KRNL");
        let vale = w.project(&s, "Vale");
        let code = w.ui("rooms:createCode", json!({ "workspaceId": s.ws }));
        let priya = person("priya");
        w.ui_as(&priya, "users:ensure", json!({})).unwrap();
        w.ui_as(&priya, "rooms:enter", json!({ "code": code["display"] })).unwrap();
        let priya_id = w.member(&s, "Priya");
        let made = w.ui("keys:create", json!({ "workspaceId": s.ws, "label": "MacBook" }));
        let hash = sha256(made["key"].as_str().unwrap());
        w.ok(&hash, LEAD, "runner_poll", json!({ "device": "mac", "agents": [LEAD], "sealed": true, "levels": true }));
        let lead = w.member(&s, LEAD);
        let rohit = w.app.identity.clone();
        Bulk { w, s, vale, rohit, priya, priya_id, lead }
    }

    /// An issue filed in Vale (or `project`), in `folder` when given, by `by` (Rohit when not).
    fn file_in(&self, title: &str, project: &str, folder: Option<&str>, by: Option<&Identity>) -> Value {
        let mut a = json!({ "projectId": project, "title": title });
        if let Some(f) = folder {
            a["folderId"] = json!(f);
        }
        self.w.ui_as(by.unwrap_or(&self.rohit), "issues:create", a).unwrap()
    }

    fn file(&self, title: &str) -> String {
        self.file_in(title, &self.vale, None, None)["id"].as_str().unwrap().to_owned()
    }

    fn filed_by(&self, title: &str, by: &Identity) -> String {
        self.file_in(title, &self.vale, None, Some(by))["id"].as_str().unwrap().to_owned()
    }

    fn filed_at(&self, title: &str, folder: &str) -> String {
        self.file_in(title, &self.vale, Some(folder), None)["id"].as_str().unwrap().to_owned()
    }

    fn folder(&self, name: &str) -> String {
        self.w.ui("folders:create", json!({ "projectId": self.vale, "name": name })).as_str().unwrap().to_owned()
    }

    /// A folder only Rohit is let into.
    fn shut(&self, name: &str) -> String {
        let f = self.folder(name);
        self.w.ui("folders:setAccess", json!({ "folderId": f, "members": [self.s.owner] }));
        f
    }

    fn file_into(&self, issue: &str, folder: &str) {
        self.w.ui("folders:file", json!({ "kind": "issue", "id": issue, "folderId": folder }));
    }

    fn update(&self, by: &Identity, mut a: Value) -> anyhow::Result<Value> {
        a["workspaceId"] = json!(self.s.ws);
        Ok(self.w.ui_as(by, "issueBulk:update", a)?)
    }

    fn undo(&self, by: &Identity, items: &Value) -> Value {
        self.w.ui_as(by, "issueBulk:undo", json!({ "workspaceId": self.s.ws, "items": items })).unwrap()
    }

    fn issue(&self, id: &str) -> Doc {
        self.w.app.store.read(|r| r.get(Table::Issues, id)).unwrap().unwrap()
    }

    fn lines(&self, id: &str) -> Vec<String> {
        let a = json!({ "issueId": id, "paginationOpts": { "numItems": 20, "cursor": null } });
        let page = self.w.ui("issues:activity", a);
        page["page"].as_array().unwrap().iter().map(|x| x["entry"]["body"].as_str().unwrap().to_owned()).collect()
    }

    fn inbox(&self, who: &Identity) -> Vec<Value> {
        let items = self.w.ui_as(who, "inbox:list", json!({ "workspaceId": self.s.ws })).unwrap();
        items.as_array().unwrap().iter().map(|i| i["n"].clone()).collect()
    }

    /// The agent's runs waiting to start, oldest first.
    fn runs_of(&self, agent: &str) -> Vec<Doc> {
        let anyone = Viewer { user_id: String::new(), memberships: Default::default() };
        let read = |r: &Read| {
            Ok(r.scan(Table::Runs, &[("agentId", json!(agent))], Order::Asc, None)?
                .visible_take(&anyone, &|_: &Viewer, _: &Doc| true, usize::MAX)
                .into_iter()
                .map(Visible::into_inner)
                .filter(|run| run["status"] == "queued")
                .collect::<Vec<Doc>>())
        };
        let mut runs = self.w.app.store.read(read).unwrap();
        runs.sort_by(|a, b| a["_creationTime"].as_f64().partial_cmp(&b["_creationTime"].as_f64()).unwrap());
        runs
    }

    /// Issues like `first`, numbered 2 to `last`, written straight to the store as today's test does.
    fn copies(&self, first: &str, last: u32, title: impl Fn(u32) -> String) -> Vec<String> {
        let one = self.issue(first);
        let mut out = vec![first.to_owned()];
        self.w
            .app
            .store
            .write(|t| {
                for n in 2..=last {
                    let mut doc = one.clone();
                    doc.remove("_id");
                    doc.remove("_creationTime");
                    doc.insert("number".into(), json!(n));
                    doc.insert("title".into(), json!(title(n)));
                    doc.insert("rank".into(), json!(n * 1024));
                    out.push(t.insert(Table::Issues, doc)?);
                }
                Ok(())
            })
            .unwrap();
        out
    }
}

fn ids(v: &[String]) -> Value {
    json!(v)
}

// TS: hub/convex/issueBulk.test.ts:46
#[test]
fn many_issues_change_at_once_each_as_if_alone_and_undo_puts_back_each_one_nobody_has_touched_since() {
    let b = Bulk::new("bulk-many");
    let issues = vec![b.file("One"), b.file("Two"), b.file("Three")];
    b.w.ui("issues:update", json!({ "issueId": issues[2], "labels": ["web", "ios"] }));
    let set = b
        .update(
            &b.priya,
            json!({ "issueIds": ids(&issues), "status": "in_progress", "priority": 2, "addLabels": ["Launch"],
                    "removeLabels": ["ios"] }),
        )
        .unwrap();
    assert_eq!((&set["updated"], &set["skipped"]), (&json!(3), &json!([])));
    let third = b.issue(&issues[2]);
    assert_eq!(
        (&third["status"], &third["priority"], &third["labels"]),
        (&json!("in_progress"), &json!(2), &json!(["web", "launch"]))
    );
    // Each issue has its own lines, as if it had been changed alone.
    assert_eq!(
        b.lines(&issues[0]),
        ["set labels to launch", "set priority to High", "moved it from Todo to In progress"]
    );

    // Someone changes one issue's priority afterwards. Undo keeps that issue as it is, all three of its changes, and
    // puts back the rest.
    b.w.ui("issues:update", json!({ "issueId": issues[1], "priority": 1 }));
    assert_eq!(b.undo(&b.priya, &set["undo"]), json!({ "restored": 2, "kept": 3, "skipped": [] }));
    let fields_of = |id: &str| {
        let i = b.issue(id);
        (i["status"].clone(), i["priority"].clone(), i["labels"].clone())
    };
    assert_eq!(fields_of(&issues[1]), (json!("in_progress"), json!(1), json!(["launch"])));
    assert_eq!(fields_of(&issues[0]), (json!("todo"), json!(0), json!([])));
    assert_eq!(fields_of(&issues[2]), (json!("todo"), json!(0), json!(["web", "ios"])));

    let refused = b.update(&b.priya, json!({ "issueIds": ids(&issues) })).unwrap_err();
    assert_eq!(refused.to_string(), "Choose what to change");
}

// TS: hub/convex/issueBulk.test.ts:89
#[test]
fn an_issue_that_cannot_be_changed_is_skipped_and_says_why_and_the_rest_still_change() {
    let b = Bulk::new("bulk-skipped");
    let shut = b.shut("Board only");
    let open = b.file("Open");
    let hidden = b.filed_at("Hidden", &shut);
    let full = b.file("Full");
    b.w.ui("issues:update", json!({ "issueId": full, "labels": ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j"] }));
    let other = person("stranger");
    b.w.ui_as(&other, "users:ensure", json!({})).unwrap();
    let theirs = b.w.ui_as(&other, "workspaces:create", json!({ "name": "Elsewhere" })).unwrap();
    let far_project = b.w.ui_as(&other, "projects:create", json!({ "workspaceId": theirs, "name": "Far" })).unwrap();
    let far = b.w.ui_as(&other, "issues:create", json!({ "projectId": far_project, "title": "Not yours" })).unwrap();
    let result =
        b.update(&b.priya, json!({ "issueIds": [open, hidden, full, far["id"]], "addLabels": ["k"] })).unwrap();
    assert_eq!(result["updated"], 1);
    assert_eq!(
        result["skipped"],
        json!([
            { "issueId": hidden, "reason": "you can’t edit it" },
            { "issueId": full, "reason": "An issue can have at most 10 labels, not 11" },
            { "issueId": far["id"], "reason": "you can’t edit it" },
        ])
    );
    assert_eq!(b.issue(&open)["labels"], json!(["k"]));
    assert_eq!(b.issue(&hidden)["labels"], json!([]));
}

// TS: hub/convex/issueBulk.test.ts:122
#[test]
fn one_call_changes_at_most_500_issues() {
    let b = Bulk::new("bulk-cap");
    let first = b.file("First");
    let issue_ids = b.copies(&first, 501, |n| format!("Issue {n}"));
    let refused = b.update(&b.rohit, json!({ "issueIds": issue_ids, "priority": 3 })).unwrap_err();
    assert_eq!(refused.to_string(), "Change at most 500 issues at once, not 501");
    // Each id once: the same id twice is one issue.
    let twice: Vec<&String> = issue_ids[..500].iter().chain(&issue_ids[..1]).collect();
    let done = b.update(&b.rohit, json!({ "issueIds": twice, "priority": 3 })).unwrap();
    assert_eq!((&done["updated"], &done["skipped"]), (&json!(500), &json!([])));
}

// TS: hub/convex/issueBulk.test.ts:145
#[test]
fn each_person_hears_once_about_a_bulk_change_and_one_issue_is_told_as_it_always_is() {
    let b = Bulk::new("bulk-told");
    let filed = vec![b.filed_by("One", &b.priya), b.filed_by("Two", &b.priya), b.filed_by("Three", &b.priya)];
    b.update(&b.rohit, json!({ "issueIds": filed, "assigneeId": b.priya_id, "status": "done" })).unwrap();
    let items = b.inbox(&b.priya);
    let of = |kind: &str| items.iter().filter(|n| n["kind"] == kind).collect::<Vec<_>>();
    let assigned = of("assigned");
    assert_eq!(assigned.len(), 1);
    assert_eq!(
        (&assigned[0]["title"], &assigned[0]["preview"]),
        (&json!("3 issues"), &json!("Rohit assigned you VAL-1, VAL-2, VAL-3"))
    );
    assert_eq!(assigned[0]["issueIds"], json!(filed));
    let done = of("comment");
    assert_eq!(done.len(), 1);
    assert_eq!(
        (&done[0]["title"], &done[0]["preview"]),
        (&json!("3 of your issues are done"), &json!("Rohit marked VAL-1, VAL-2, VAL-3 done"))
    );
    // One issue reads as it does when changed alone.
    let four = b.filed_by("Four", &b.priya);
    b.update(&b.rohit, json!({ "issueIds": [four], "assigneeId": b.priya_id })).unwrap();
    let first = &b.inbox(&b.priya)[0];
    assert_eq!(
        (&first["kind"], &first["title"], &first["issueId"]),
        (&json!("assigned"), &json!("VAL-4 Four"), &json!(four))
    );
}

// TS: hub/convex/issueBulk.test.ts:172
#[test]
fn an_agent_given_many_issues_gets_one_run_for_each_folder_they_are_in_naming_them_by_key_and_id() {
    let b = Bulk::new("bulk-agent-runs");
    let ops = b.folder("Ops");
    let given = vec![b.file("One"), b.file("Two"), b.filed_at("Three", &ops)];
    b.update(&b.rohit, json!({ "issueIds": given, "assigneeId": b.lead })).unwrap();
    let runs = b.runs_of(&b.lead);
    assert_eq!(runs.len(), 2);
    let both = runs.iter().find(|r| r["issueId"] == json!(given[0])).unwrap();
    let prompt = both["prompt"].as_str().unwrap();
    let want = format!(
        "Rohit assigned you 2 issues in Vale: VAL-1 ({}), VAL-2 ({}).\n\nRead each with issue {{id}}",
        given[0], given[1]
    );
    assert!(prompt.contains(&want), "{prompt}");
    assert!(!prompt.contains("Two"), "{prompt}");
    let third = runs.iter().find(|r| r["issueId"] == json!(given[2])).unwrap();
    assert!(third["prompt"].as_str().unwrap().contains("Rohit assigned you VAL-3: Three"));
    // The batch run covers its second issue, so the next word about it finds the run.
    let covered = b.w.first(Table::RunIssues, &[("runId", both["_id"].clone())]).unwrap();
    assert_eq!(covered["issueId"], json!(given[1]));
    // Its inbox has one item for the three.
    let told: Vec<Value> =
        b.w.app
            .store
            .read(|r| {
                r.scan(Table::Notifications, &[("recipientId", json!(b.lead))], Order::Asc, None).map(|w| {
                    let anyone = Viewer { user_id: String::new(), memberships: Default::default() };
                    w.visible_take(&anyone, &|_: &Viewer, _: &Doc| true, 10)
                        .into_iter()
                        .map(|n| n.into_inner()["title"].clone())
                        .collect()
                })
            })
            .unwrap();
    assert_eq!(told, [json!("3 issues")]);
}

// TS: hub/convex/issueBulk.test.ts:258
#[test]
fn undo_keeps_an_issue_anyone_has_touched_since_even_back_to_the_same_value_or_with_look_alike_labels() {
    let b = Bulk::new("bulk-undo-kept");
    let a = b.file("Labels");
    b.w.ui("issues:update", json!({ "issueId": a, "labels": ["a", "b"] }));
    let labelled = b.update(&b.rohit, json!({ "issueIds": [a], "addLabels": ["c"] })).unwrap();
    b.w.ui("issues:update", json!({ "issueId": a, "labels": ["a", "b,c"] }));
    let undone = b.undo(&b.rohit, &labelled["undo"]);
    assert_eq!((&undone["restored"], &undone["kept"]), (&json!(0), &json!(1)));
    assert_eq!(b.issue(&a)["labels"], json!(["a", "b,c"]));

    let p = b.file("Priority");
    let raised = b.update(&b.rohit, json!({ "issueIds": [p], "priority": 2 })).unwrap();
    b.w.ui_as(&b.priya, "issues:update", json!({ "issueId": p, "priority": 1 })).unwrap();
    b.w.ui_as(&b.priya, "issues:update", json!({ "issueId": p, "priority": 2 })).unwrap();
    let undone = b.undo(&b.rohit, &raised["undo"]);
    assert_eq!((&undone["restored"], &undone["kept"]), (&json!(0), &json!(1)));
    assert_eq!(b.issue(&p)["priority"], json!(2));

    // Two lines in the same millisecond are still two lines.
    let c = b.file("Same moment");
    let set = b.update(&b.rohit, json!({ "issueIds": [c], "priority": 3 })).unwrap();
    b.w.app.store.write(|w| Ok(add_activity(w, &c, &b.priya_id, "comment", "Leave it at Medium")?)).unwrap();
    let undone = b.undo(&b.rohit, &set["undo"]);
    assert_eq!((&undone["restored"], &undone["kept"]), (&json!(0), &json!(1)));

    // Filing an issue or moving it in its column writes no activity line, and is a change since all the same.
    let (d, e) = (b.file("Filed since"), b.file("Moved since"));
    let both = b.update(&b.rohit, json!({ "issueIds": [d, e], "priority": 3 })).unwrap();
    let shelf = b.folder("Shelf");
    b.w.ui_as(&b.priya, "folders:file", json!({ "kind": "issue", "id": d, "folderId": shelf })).unwrap();
    b.w.ui_as(&b.priya, "issues:move", json!({ "issueId": e, "status": "todo", "after": d })).unwrap();
    let undone = b.undo(&b.rohit, &both["undo"]);
    assert_eq!((&undone["restored"], &undone["kept"]), (&json!(0), &json!(2)));
}

// TS: hub/convex/issueBulk.test.ts:299, with the issue's row removed where today's test deletes it for good
// (deleteForever:remove is not ported yet).
#[test]
fn undo_says_the_same_of_an_issue_someone_cannot_see_as_of_one_that_is_gone_whatever_they_guess() {
    let b = Bulk::new("bulk-undo-unseen");
    let shut = b.shut("Private");
    let hidden =
        b.w.ui("issues:create", json!({ "projectId": b.vale, "folderId": shut, "title": "Private", "priority": 2 }));
    let hidden = hidden["id"].as_str().unwrap().to_owned();
    let f = json!({ "status": "todo", "priority": 0, "assigneeId": null, "dueDate": null, "labels": [] });
    let probe = |priority: u8| {
        let mut after = f.clone();
        after["priority"] = json!(priority);
        b.undo(&b.priya, &json!([{ "issueId": hidden, "before": f, "after": after, "seen": 0 }]))
    };
    let refused =
        json!({ "restored": 0, "kept": 0, "skipped": [{ "issueId": hidden, "reason": "you can’t edit it" }] });
    assert_eq!(probe(1), refused);
    assert_eq!(probe(2), refused);
    b.w.app.store.write(|w| w.delete(Table::Issues, &hidden)).unwrap();
    assert_eq!(probe(2), refused);
}

// TS: hub/convex/issueBulk.test.ts:317
#[test]
fn a_grouped_notice_goes_from_the_inbox_once_its_reader_cannot_see_an_issue_it_names() {
    let b = Bulk::new("bulk-grouped-notice");
    let shut = b.shut("Private");
    // Assigned to Priya together, then one is filed where she cannot see it.
    let given = vec![b.file("First"), b.file("Second")];
    b.update(&b.rohit, json!({ "issueIds": given, "assigneeId": b.priya_id })).unwrap();
    let titles: Vec<Value> = b.inbox(&b.priya).iter().map(|n| n["title"].clone()).collect();
    assert_eq!(titles, [json!("2 issues")]);
    b.file_into(&given[1], &shut);
    assert!(b.inbox(&b.priya).is_empty());
    // Filed by Priya, hidden from her, then marked done together: she is told nothing about them.
    let hers = vec![b.filed_by("Third", &b.priya), b.filed_by("Fourth", &b.priya)];
    for id in &hers {
        b.file_into(id, &shut);
    }
    b.update(&b.rohit, json!({ "issueIds": hers, "status": "done" })).unwrap();
    assert!(b.inbox(&b.priya).is_empty());
}

// TS: hub/convex/issueBulk.test.ts:334
#[test]
fn a_run_for_many_issues_names_every_one_by_key_and_id_alone_and_one_too_long_to_add_to_a_waiting_run_gets_its_own() {
    let b = Bulk::new("bulk-long-run");
    let first = b.file("Seed");
    let issue_ids = b.copies(&first, 100, |n| format!("Secret item {n} {}", "x".repeat(270)));
    // A title stays in a prompt after its issue moves where some who see the run cannot see it, so none is there.
    b.update(&b.rohit, json!({ "issueIds": issue_ids, "assigneeId": b.lead })).unwrap();
    let runs = b.runs_of(&b.lead);
    assert_eq!(runs.len(), 1);
    let run = &runs[0];
    let prompt = run["prompt"].as_str().unwrap().to_owned();
    // The agent works from the ID: a key names another issue once its project's key goes to another project.
    let start =
        format!("Rohit assigned you 100 issues in Vale: VAL-1 ({}), VAL-2 ({}), VAL-3", issue_ids[0], issue_ids[1]);
    assert!(prompt.contains(&start), "{prompt}");
    let end = format!(
        "VAL-100 ({}).\n\nRead each with issue {{id}}, giving the ID in brackets, and work through them.",
        issue_ids[99]
    );
    assert!(prompt.contains(&end), "{prompt}");
    assert!(!prompt.contains("Secret item"));

    // The run waits with no room for more. Given VAL-1 and two more again, it starts another run rather than cutting
    // them.
    b.update(&b.rohit, json!({ "issueIds": issue_ids, "assigneeId": b.priya_id })).unwrap();
    let full = format!("{prompt}\n\n{}", "f".repeat(39_990 - prompt.len()));
    b.w.patch(Table::Runs, run["_id"].as_str().unwrap(), json!({ "prompt": full }));
    let three = &issue_ids[..3];
    b.update(&b.rohit, json!({ "issueIds": three, "assigneeId": b.lead })).unwrap();
    let runs = b.runs_of(&b.lead);
    assert_eq!(runs.len(), 2);
    assert_eq!(runs.iter().find(|r| r["_id"] == run["_id"]).unwrap()["prompt"], json!(full));
    let second = runs.iter().find(|r| r["_id"] != run["_id"]).unwrap().clone();
    let named: Vec<String> = three.iter().enumerate().map(|(n, id)| format!("VAL-{} ({id})", n + 1)).collect();
    let want = format!("Rohit assigned you 3 issues in Vale: {}.", named.join(", "));
    assert!(second["prompt"].as_str().unwrap().contains(&want), "{}", second["prompt"]);
    // It waits for the full one, so the agent never works VAL-1 in two runs at once. A batch never joins a run, so the
    // next one waits behind this one in turn.
    assert_eq!(second["afterRunId"], run["_id"]);
    b.update(&b.rohit, json!({ "issueIds": three, "assigneeId": b.priya_id })).unwrap();
    b.update(&b.rohit, json!({ "issueIds": three, "assigneeId": b.lead })).unwrap();
    let after = b.runs_of(&b.lead);
    assert_eq!(after.len(), 3);
    let newest = after.iter().find(|r| r["_id"] != run["_id"] && r["_id"] != second["_id"]).unwrap();
    assert_eq!(newest["afterRunId"], second["_id"]);
}

// TS: hub/convex/issueBulk.test.ts:543
#[test]
fn an_assignment_that_would_start_more_runs_than_the_person_agreed_to_is_refused_and_changes_nothing() {
    let b = Bulk::new("bulk-runs-agreed");
    let shelf = b.folder("Shelf");
    let (here, there) = (b.file("Here"), b.filed_at("There", &shelf));
    let assign =
        |runs: u8| b.update(&b.rohit, json!({ "issueIds": [here, there], "assigneeId": b.lead, "runs": runs }));
    // One was filed in Shelf after the person was told one run would start.
    let refused = assign(1).unwrap_err().to_string();
    assert!(refused.contains("in other folders now, so this would start more runs"), "{refused}");
    assert!(b.issue(&here).get("assigneeId").is_none_or(Value::is_null));
    assert!(b.runs_of(&b.lead).is_empty());
    assert_eq!(assign(2).unwrap()["updated"], 2);
    assert_eq!(b.runs_of(&b.lead).len(), 2);
}

// TS: hub/convex/issueBulk.test.ts:557
#[test]
fn a_done_notice_counts_only_the_issues_its_reader_can_still_see() {
    let b = Bulk::new("bulk-done-seen");
    let shut = b.shut("Private");
    let ids: Vec<String> = (1..=11).map(|n| b.filed_by(&format!("Hers {n}"), &b.priya)).collect();
    // The eleventh is hidden from Priya, and comes after the ten a notice names.
    b.file_into(&ids[10], &shut);
    b.update(&b.rohit, json!({ "issueIds": ids, "status": "done" })).unwrap();
    let items = b.inbox(&b.priya);
    assert_eq!(items[0]["title"], "10 of your issues are done");
    assert!(!items[0]["preview"].as_str().unwrap().contains("VAL-11"));
    assert_eq!(
        items[0]["preview"],
        "Rohit marked VAL-1, VAL-2, VAL-3, VAL-4, VAL-5, VAL-6, VAL-7, VAL-8, VAL-9, VAL-10 done"
    );
}

// The keys a notice quotes: the first ten, and how many more (issues.ts keysText).
#[test]
fn a_notice_names_ten_keys_and_counts_the_rest() {
    let b = Bulk::new("bulk-keys-text");
    let ids: Vec<String> = (1..=12).map(|n| b.file(&format!("Issue {n}"))).collect();
    b.update(&b.rohit, json!({ "issueIds": ids, "assigneeId": b.priya_id })).unwrap();
    let items = b.inbox(&b.priya);
    assert_eq!(items.len(), 1);
    assert_eq!(items[0]["title"], "12 issues");
    assert_eq!(
        items[0]["preview"],
        "Rohit assigned you VAL-1, VAL-2, VAL-3, VAL-4, VAL-5, VAL-6, VAL-7, VAL-8, VAL-9, VAL-10 and 2 more"
    );
    assert_eq!(items[0]["issueIds"], json!(ids[..10]));
}

// TS: hub/convex/issueBulk.test.ts:571
#[test]
fn undo_gives_an_agent_its_issues_back_without_starting_a_run() {
    let b = Bulk::new("bulk-undo-no-run");
    let shelf = b.folder("Shelf");
    let ids = vec![b.file("Here"), b.filed_at("There", &shelf)];
    for id in &ids {
        b.w.patch(Table::Issues, id, json!({ "assigneeId": b.lead }));
    }
    let given = b.update(&b.rohit, json!({ "issueIds": ids, "assigneeId": b.priya_id })).unwrap();
    assert_eq!(b.undo(&b.rohit, &given["undo"])["restored"], 2);
    assert_eq!(b.issue(&ids[1])["assigneeId"], json!(b.lead));
    assert!(b.runs_of(&b.lead).is_empty());
    // It is told in its inbox, once for both.
    let told = b.w.first(Table::Notifications, &[("recipientId", json!(b.lead)), ("kind", json!("assigned"))]).unwrap();
    assert_eq!(told["title"], "2 issues");
}

// TS: hub/convex/issueBulk.test.ts:584
#[test]
fn words_about_one_issue_of_a_batch_get_a_run_of_their_own_which_waits_for_the_batch() {
    let b = Bulk::new("bulk-batch-words");
    let (a, bb, c) = (b.file("A"), b.file("B"), b.file("C"));
    b.update(&b.rohit, json!({ "issueIds": [a, bb], "assigneeId": b.lead })).unwrap();
    let batch = b.runs_of(&b.lead).remove(0);
    assert_eq!(batch["issueId"], json!(a));
    // Words about A, its first issue, join it. Words about B do not: who sees the batch follows A, and B may move.
    b.w.ui("issues:comment", json!({ "issueId": a, "body": format!("<@{}> A first, please", b.lead) }));
    b.w.ui("issues:comment", json!({ "issueId": bb, "body": format!("<@{}> B is urgent", b.lead) }));
    let runs = b.runs_of(&b.lead);
    assert_eq!(runs.len(), 2);
    let joined = runs.iter().find(|r| r["_id"] == batch["_id"]).unwrap();
    assert!(joined["prompt"].as_str().unwrap().contains("A first, please"));
    assert!(!joined["prompt"].as_str().unwrap().contains("B is urgent"));
    let for_b = runs.iter().find(|r| r["_id"] != batch["_id"]).unwrap().clone();
    assert_eq!((&for_b["issueId"], &for_b["afterRunId"]), (&json!(bb), &batch["_id"]));
    // An overlapping batch waits too, behind the newest run on its issues.
    b.w.ui("issues:update", json!({ "issueId": bb, "assigneeId": b.priya_id }));
    b.update(&b.rohit, json!({ "issueIds": [bb, c], "assigneeId": b.lead })).unwrap();
    let runs = b.runs_of(&b.lead);
    let third = runs.iter().find(|r| r["_id"] != batch["_id"] && r["_id"] != for_b["_id"]).unwrap();
    assert_eq!(third["afterRunId"], for_b["_id"]);
}

// Not in today's tests: parents go last, so closing a parent with its sub-issues in one change is not refused
// (issueBulk.ts:127, KOB-127).
#[test]
fn a_parent_closed_together_with_its_sub_issues_goes_last_and_is_not_refused() {
    let b = Bulk::new("bulk-parents-last");
    let parent = b.file("Parent");
    let child = b.w.ui("issues:create", json!({ "projectId": b.vale, "title": "Child", "parentId": parent }));
    let child = child["id"].as_str().unwrap().to_owned();
    let alone = b.update(&b.rohit, json!({ "issueIds": [parent], "status": "done" })).unwrap();
    assert_eq!(alone["updated"], 0);
    assert_eq!(alone["skipped"][0]["issueId"], json!(parent));
    let done = b.update(&b.rohit, json!({ "issueIds": [parent, child], "status": "done" })).unwrap();
    assert_eq!((&done["updated"], &done["skipped"]), (&json!(2), &json!([])));
    let order: Vec<&Value> = done["undo"].as_array().unwrap().iter().map(|u| &u["issueId"]).collect();
    assert_eq!(order, [&json!(child), &json!(parent)]);
    // Each undo item notes the revision once the change is done.
    for u in done["undo"].as_array().unwrap() {
        assert_eq!(u["seen"], b.issue(u["issueId"].as_str().unwrap())["revision"]);
    }
}

// Not in today's tests: an Undo list sent back changed is refused by its validators, as Convex's would be.
#[test]
fn undo_refuses_an_item_that_is_not_one_it_gave() {
    let b = Bulk::new("bulk-undo-validators");
    let one = b.file("One");
    let set = b.update(&b.rohit, json!({ "issueIds": [one], "priority": 2 })).unwrap();
    let mut bad = set["undo"].clone();
    bad[0]["before"]["status"] = json!("nope");
    let e = b.w.ui_as(&b.rohit, "issueBulk:undo", json!({ "workspaceId": b.s.ws, "items": bad })).unwrap_err();
    assert!(e.to_string().contains("ArgumentValidationError"), "{e}");
    let mut missing = set["undo"].clone();
    missing[0]["after"].as_object_mut().unwrap().remove("dueDate");
    let e = b.w.ui_as(&b.rohit, "issueBulk:undo", json!({ "workspaceId": b.s.ws, "items": missing })).unwrap_err();
    assert!(e.to_string().contains("ArgumentValidationError"), "{e}");
    let too_many: Vec<Value> = (0..501).map(|_| set["undo"][0].clone()).collect();
    let e = b.w.ui_as(&b.rohit, "issueBulk:undo", json!({ "workspaceId": b.s.ws, "items": too_many })).unwrap_err();
    assert_eq!(e.to_string(), "Undo at most 500 issues at once, not 501");
}

/* ------------------------------------------------------------------ the agent API */

/// Rohit's key and Priya's, as agentDecisions.test.ts's `rohits` and `priyas`.
fn keys(b: &Bulk) -> (String, String) {
    let (_, rohits) = b.w.key(&b.s, "Rohit's MacBook");
    let (id, priyas) = b.w.key(&b.s, "Priya's iPad");
    b.w.patch(Table::ApiKeys, &id, json!({ "createdBy": b.priya_id }));
    (rohits, priyas)
}

fn key_of(b: &Bulk, issue: &str) -> String {
    format!("VAL-{}", b.issue(issue)["number"])
}

// TS: hub/convex/agentDecisions.test.ts:340, with the issues filed in the app (issue_add is not ported yet).
#[test]
fn an_agent_changes_many_issues_in_one_issue_update_skipping_what_it_cannot_change_and_undoes_it() {
    let b = Bulk::new("bulk-agent-api");
    let (rohits, priyas) = keys(&b);
    let file = |title: &str, extra: Value| {
        let mut a = json!({ "projectId": b.vale, "title": title });
        a.as_object_mut().unwrap().extend(fields(extra));
        b.w.ui("issues:create", a)["key"].as_str().unwrap().to_owned()
    };
    let (one, two, three) =
        (file("One", json!({ "labels": ["web"] })), file("Two", json!({})), file("Three", json!({})));
    let done = file("Already done", json!({ "status": "done" }));
    let codex = |a: Value| b.w.call(&rohits, "codex@mac", "issue_update", a);

    let r = codex(json!({ "ids": [one, two, three, "VAL-999", one], "status": "in_review", "add_labels": ["launch"],
                          "remove_labels": ["web"], "comment": "Ready for a look" }))
    .unwrap();
    assert_eq!(r["updated"], json!([one, two, three]));
    assert_eq!(r["skipped"], json!([{ "issue": "VAL-999", "reason": "no such issue here" }]));
    let read = |k: &str| b.w.ok(&rohits, "codex@mac", "issue", json!({ "id": k }));
    let first = read(&one);
    assert_eq!((&first["status"], &first["labels"]), (&json!("in_review"), &json!(["launch"])));
    let activity = read(&two)["activity"].clone();
    assert!(activity.as_array().unwrap().iter().any(|x| x["text"] == "Ready for a look"), "{activity}");

    // Only the fields the bulk bar sets; the rest are changed one issue at a time.
    let e = codex(json!({ "ids": [one], "title": "x" })).unwrap_err().to_string();
    assert_eq!(
        e,
        "With ids, issue_update changes status, priority, assignee, due and labels (add_labels, remove_labels), and comments. Change title one issue at a time."
    );
    let e = codex(json!({ "ids": [one] })).unwrap_err().to_string();
    assert_eq!(e, "Choose what to change: status, priority, assignee, due, add_labels, remove_labels or comment");
    let e = codex(json!({ "ids": "VAL-1" })).unwrap_err().to_string();
    assert_eq!(e, "ids must be a list of issue keys or ids, like [\"VAL-3\", \"VAL-4\"]");
    let e = codex(json!({ "ids": ["VAL-1"], "add_labels": "web" })).unwrap_err().to_string();
    assert_eq!(e, "add_labels must be a list of labels");

    // A person changes one meanwhile: Undo keeps that one as it is, and puts the others back.
    b.w.ui("issues:update", json!({ "issueId": read(&three)["id"], "priority": 1 }));
    let undone = b.w.ok(&rohits, "codex@mac", "issue_undo", json!({ "undo": r["undo"] }));
    assert_eq!(undone, json!({ "restored": 2, "kept": 2, "skipped": [] }));
    let first = read(&one);
    assert_eq!((&first["status"], &first["labels"]), (&json!("todo"), &json!(["web"])));
    let third = read(&three);
    assert_eq!((&third["status"], &third["labels"]), (&json!("in_review"), &json!(["launch"])));
    let mut bad = r["undo"][0].clone();
    bad["before"]["status"] = json!("nope");
    let e = b.w.call(&rohits, "codex@mac", "issue_undo", json!({ "undo": [bad] })).unwrap_err().to_string();
    assert_eq!(e, "undo must be the undo list a bulk issue_update returned, unchanged");
    let e = b.w.call(&rohits, "codex@mac", "issue_undo", json!({ "undo": [] })).unwrap_err().to_string();
    assert_eq!(e, "undo must be the undo list a bulk issue_update returned");

    // An issue the agent cannot change is skipped, not a failure of the rest.
    let leadership = b.shut("Leadership");
    let hidden = b.filed_at("Hidden", &leadership);
    let mixed = b.w.ok(&priyas, "claude@pad", "issue_update", json!({ "ids": [two, hidden, done], "priority": 2 }));
    assert_eq!(mixed["updated"], json!([two, done]));
    assert_eq!(mixed["skipped"], json!([{ "issue": hidden, "reason": "no such issue here" }]));
    assert!(mixed.get("undo").is_some());
    // Nothing changed, so nothing to undo: the list is left out.
    let same = b.w.ok(&priyas, "claude@pad", "issue_update", json!({ "ids": [two], "priority": 2 }));
    assert_eq!(same, json!({ "updated": [], "skipped": [] }));
}

// TS: hub/convex/triage.test.ts:153, with the findings written straight to the store (issue_add is not ported yet).
#[test]
fn with_triage_on_no_agent_moves_another_agents_findings_out_of_it_in_bulk() {
    let b = Bulk::new("bulk-triage");
    b.w.ui("workspaces:setAgentTriage", json!({ "workspaceId": b.s.ws, "on": true }));
    let (rohits, _) = keys(&b);
    // Another agent filed them, on a key of its own: a key speaks as one agent.
    let (_, scouts) = b.w.key(&b.s, "Scout's laptop");
    b.w.ok(&scouts, "scout@mac", "checkin", json!({}));
    let scout = b.w.member(&b.s, "scout@mac");
    let findings: Vec<String> = ["Board minimap is missing", "Comments on board cards"]
        .into_iter()
        .map(|title| {
            let id = b.file(title);
            b.w.patch(Table::Issues, &id, json!({ "status": "triage", "creatorId": scout }));
            key_of(&b, &id)
        })
        .collect();
    let r = b.w.ok(&rohits, "codex@mac", "issue_update", json!({ "ids": findings, "status": "in_progress" }));
    assert_eq!(r["updated"], json!([]));
    let skipped = r["skipped"].as_array().unwrap();
    assert_eq!(skipped.len(), 2);
    for (s, key) in skipped.iter().zip(&findings) {
        assert_eq!(s["issue"], json!(key));
        assert!(s["reason"].as_str().unwrap().contains("is waiting for triage"), "{s}");
    }
}

impl Bulk {
    // TS: hub/convex/issueBulk.test.ts:877 (many)
    fn many(&self, n: u32, folders: &[Option<&str>]) -> Vec<String> {
        let ids = self.copies(&self.file("Seed"), n, |i| format!("Item {i}"));
        self.w
            .app
            .store
            .write(|w| {
                for (i, id) in ids.iter().enumerate().skip(1) {
                    w.patch(Table::Issues, id, fields(json!({ "folderId": folders[(i + 1) % folders.len()] })))?;
                }
                Ok(())
            })
            .unwrap();
        ids
    }

    fn start(&self, mut a: Value) -> String {
        a["workspaceId"] = json!(self.s.ws);
        self.w.ui("issueBulk:start", a).as_str().unwrap().to_owned()
    }

    fn progress(&self, id: &str) -> Value {
        self.w.ui("issueBulk:job", json!({ "workspaceId": self.s.ws, "jobId": id }))
    }

    fn undo_job(&self, id: &str) -> String {
        self.w.ui("issueBulk:undoJob", json!({ "workspaceId": self.s.ws, "jobId": id })).as_str().unwrap().to_owned()
    }

    fn pieces(&self, id: &str) -> Vec<Doc> {
        self.w
            .app
            .store
            .read(|r| {
                Ok(super::prosemirror::take_rows(
                    r.walk(
                        &krnl_store::Index::get(Table::IssueBulkPieces, "by_jobId_and_index")?.eq("jobId", json!(id)),
                        Order::Asc,
                        None,
                    )?,
                    10,
                ))
            })
            .unwrap()
    }

    // Like finishAllScheduledFunctions, leaving the one-day forget jobs for later.
    fn jobs(&self) {
        for _ in 0..100 {
            let now = super::now_ms();
            let pass = crate::scheduler::run_due(&self.w.app, now).unwrap();
            for action in pass.actions {
                action.join().unwrap();
            }
            let failed: i64 = self
                .w
                .app
                .store
                .read(|r| {
                    Ok(r.conn().query_row(
                        "select count(*) from _scheduled_functions where doc ->> '$.state.kind' = 'failed'",
                        [],
                        |r| r.get(0),
                    )?)
                })
                .unwrap();
            assert_eq!(failed, 0, "a scheduled job failed");
            if pass.next.is_none_or(|next| next > super::now_ms()) {
                return;
            }
        }
        panic!("the jobs never settled");
    }
}

// TS: hub/convex/issueBulk.test.ts:895
#[test]
fn _1_200_issues_change_in_the_background_in_pieces_and_one_undo_puts_them_all_back_but_for_what_changed_since() {
    let b = Bulk::new("bulk-job-many");
    let parent = b.file("Parent");
    let ids = b.many(1200, &[None]);
    b.w.ui("issues:update", json!({ "issueId": ids[1100], "parentId": parent }));
    let all: Vec<_> = std::iter::once(parent.clone()).chain(ids.iter().cloned()).collect();
    let job_id = b.start(json!({ "issueIds": all, "status": "done" }));
    let pieces = b.pieces(&job_id);
    assert_eq!(pieces.iter().map(|p| p["issueIds"].as_array().unwrap().len()).collect::<Vec<_>>(), [500, 500, 201]);
    assert_eq!(pieces[2]["issueIds"].as_array().unwrap().last(), Some(&json!(parent)));
    b.jobs();
    let job = b.progress(&job_id);
    for (field, want) in fields(
        json!({ "kind": "update", "total": 1201, "processed": 1201, "updated": 1201, "skipped": 0, "finished": true }),
    ) {
        assert_eq!(job[&field], want, "{field}");
    }
    for id in [&ids[0], &ids[600], &ids[1199], &parent] {
        assert_eq!(b.issue(id)["status"], "done");
    }
    b.w.ui_as(&b.priya, "issues:update", json!({ "issueId": ids[700], "status": "in_progress" })).unwrap();
    let undo_id = b.undo_job(&job_id);
    b.jobs();
    let undone = b.progress(&undo_id);
    for (field, want) in fields(json!({ "kind": "undo", "total": 1201, "updated": 1200, "kept": 1, "finished": true }))
    {
        assert_eq!(undone[&field], want, "{field}");
    }
    assert_eq!(b.issue(&ids[0])["status"], "todo");
    assert_eq!(b.issue(&ids[1199])["status"], "todo");
    assert_eq!(b.issue(&ids[700])["status"], "in_progress");
    assert!(b
        .w
        .ui_as(&b.rohit, "issueBulk:undoJob", json!({ "workspaceId": b.s.ws, "jobId": job_id }))
        .unwrap_err()
        .to_string()
        .contains("cannot be undone"));
    assert_eq!(
        b.w.ui_as(&b.priya, "issueBulk:job", json!({ "workspaceId": b.s.ws, "jobId": job_id })).unwrap(),
        Value::Null
    );
}

// TS: hub/convex/issueBulk.test.ts:924
#[test]
fn a_job_past_500_tells_each_person_once_and_starts_one_run_per_folder_and_says_what_it_skipped() {
    let b = Bulk::new("bulk-job-tell");
    let folder = b.folder("Inner");
    b.w.ui("folders:setAccess", json!({ "folderId": folder, "members": [b.lead, b.priya_id] }));
    let ids = b.many(1200, &[None, Some(&folder)]);
    let job = b.start(json!({ "issueIds": ids, "assigneeId": b.priya_id, "runs": 0 }));
    b.jobs();
    assert_eq!(b.progress(&job)["updated"], 1200);
    let titles: Vec<_> =
        b.inbox(&b.priya).into_iter().filter(|n| n["kind"] == "assigned").map(|n| n["title"].clone()).collect();
    assert_eq!(titles, [json!("1200 issues")]);
    let refused =
        b.w.ui_as(
            &b.rohit,
            "issueBulk:start",
            json!({ "workspaceId": b.s.ws, "issueIds": ids, "assigneeId": b.lead, "runs": 1 }),
        )
        .unwrap_err();
    assert!(refused.to_string().contains("more runs"));
    assert_eq!(b.issue(&ids[0])["assigneeId"], b.priya_id);
    b.start(json!({ "issueIds": ids, "assigneeId": b.lead, "runs": 2 }));
    b.jobs();
    assert_eq!(b.runs_of(&b.lead).len(), 2);
    assert_eq!(b.issue(&ids[1199])["assigneeId"], b.lead);
    let count: i64 =
        b.w.app
            .store
            .read(|r| Ok(r.conn().query_row("select count(*) from issueBulkJobs", [], |r| r.get(0))?))
            .unwrap();
    assert_eq!(count, 2);
}

// TS: hub/convex/issueBulk.test.ts:946
#[test]
fn an_issue_that_cannot_change_is_counted_as_skipped_over_every_piece_and_the_rest_go_on() {
    let b = Bulk::new("bulk-job-skipped");
    let ids = b.many(700, &[None]);
    b.w.app
        .store
        .write(|w| {
            w.delete(Table::Issues, &ids[3])?;
            w.delete(Table::Issues, &ids[650])?;
            Ok(())
        })
        .unwrap();
    let id = b.start(json!({ "issueIds": ids, "priority": 1 }));
    b.jobs();
    let job = b.progress(&id);
    assert_eq!(job["updated"], 698);
    assert_eq!(job["skipped"], 2);
    assert_eq!(job["finished"], true);
}

// TS: hub/convex/issueBulk.test.ts:957
#[test]
fn a_job_refuses_more_than_it_can_take_and_nothing_to_change() {
    let b = Bulk::new("bulk-job-refused");
    let ids = b.many(2, &[None]);
    let refused =
        b.w.ui_as(&b.rohit, "issueBulk:start", json!({ "workspaceId": b.s.ws, "issueIds": ids })).unwrap_err();
    assert_eq!(refused.to_string(), "Choose what to change");
    let fake: Vec<_> = (0..5001).map(|_| krnl_core::new_id(Table::Issues)).collect();
    let refused =
        b.w.ui_as(&b.rohit, "issueBulk:start", json!({ "workspaceId": b.s.ws, "issueIds": fake, "status": "done" }))
            .unwrap_err();
    assert_eq!(refused.to_string(), "Change at most 5000 issues at once, not 5001");
}

// TS: hub/convex/issueBulk.ts:293-415
#[test]
fn jobs_act_as_their_starter_keep_progress_private_and_forget_their_pieces_after_a_day() {
    let b = Bulk::new("bulk-job-lifetime");
    let issue = b.file("Priya's change");
    let job =
        b.w.ui_as(
            &b.priya,
            "issueBulk:start",
            json!({
                "workspaceId": b.s.ws, "issueIds": [issue, issue], "priority": 2,
            }),
        )
        .unwrap();
    let a = json!({ "workspaceId": b.s.ws, "jobId": job });
    assert_eq!(b.w.ui("issueBulk:job", a.clone()), Value::Null);
    assert_eq!(b.w.ui_as(&person("outsider"), "issueBulk:job", a.clone()).unwrap(), Value::Null);
    assert_eq!(
        b.w.ui_as(&b.priya, "issueBulk:undoJob", a.clone()).unwrap_err().to_string(),
        "That change cannot be undone now"
    );
    b.jobs();
    assert_eq!(b.issue(&issue)["priority"], 2);
    assert_eq!(
        b.w.first(Table::IssueActivity, &[("issueId", json!(issue)), ("kind", json!("change"))]).unwrap()["authorId"],
        b.priya_id
    );
    assert_eq!(b.w.ui_as(&b.priya, "issueBulk:job", a.clone()).unwrap()["total"], 1);
    assert_eq!(b.w.ui_as(&b.rohit, "issueBulk:undoJob", a).unwrap_err().to_string(), "That change is too old to undo");
    let pieces = b.pieces(job.as_str().unwrap());
    let undo = pieces[0]["undo"].as_str().unwrap();
    assert!(undo.starts_with(&format!("[{{\"issueId\":\"{issue}\",\"before\":{{\"status\":\"todo\",\"priority\":0,")));
    assert!(undo.contains("\"priority\":2,\"assigneeId\":null,\"dueDate\":null,\"labels\":[]}"));
    assert_eq!(pieces[0]["told"], "{\"assigned\":[],\"done\":[]}");

    let untouched = b.file("A departed member's change");
    let stopped =
        b.w.ui_as(
            &b.priya,
            "issueBulk:start",
            json!({
                "workspaceId": b.s.ws, "issueIds": [untouched], "priority": 3,
            }),
        )
        .unwrap();
    b.w.patch(Table::Members, &b.priya_id, json!({ "removed": true }));
    b.jobs();
    assert_eq!(b.issue(&untouched)["priority"], 0);
    let stopped_row = b.w.app.store.read(|r| r.get(Table::IssueBulkJobs, stopped.as_str().unwrap())).unwrap().unwrap();
    assert_eq!(stopped_row["phase"], "done");
    for action in crate::scheduler::run_due(&b.w.app, super::now_ms() + 86_400_001.0).unwrap().actions {
        action.join().unwrap();
    }
    for id in [job, stopped] {
        assert!(b.pieces(id.as_str().unwrap()).is_empty());
        assert_eq!(b.progress(id.as_str().unwrap()), Value::Null);
    }
}

use super::issues_tests::{issue_snapshot, legacy_patch};

impl Bulk {
    fn legacy_labels(&self, id: &str) {
        legacy_patch(&self.w.app.store, Table::Issues, id, json!({"labels":["x\0","x"]}));
        assert_eq!(self.issue(id)["labels"], json!(["x\0", "x"]));
    }

    fn worker(&self, id: &str) -> anyhow::Result<Value> {
        let super::Job::Mutation(work) = super::job("issueBulk:work").unwrap() else { panic!() };
        self.w.app.store.write(|tx| Ok(work(&self.w.app, tx, json!({"jobId":id}))?))
    }

    fn failed_work(&self, id: &str) {
        let pass = crate::scheduler::run_due(&self.w.app, super::now_ms()).unwrap();
        for a in pass.actions {
            a.join().unwrap();
        }
        let scheduled = self.w.app.store.read(|r| {
            let scheduled_id:String=r.conn().query_row("select id from _scheduled_functions where doc ->> '$.name' = 'issueBulk:work' and doc ->> '$.args[0].jobId' = ?1 order by created,id limit 1",[id],|row|row.get(0))?;
            r.get(Table::ScheduledFunctions,&scheduled_id)
        }).unwrap().unwrap();
        assert_eq!(scheduled["args"], json!([{"jobId":id}]));
        assert_eq!(scheduled["state"]["kind"], "failed", "worker succeeded: {:?}", self.pieces(id));
        assert!(scheduled["state"]["error"].as_str().unwrap().contains("U+0000"));
    }
}

#[test]
fn legacy_scheduled_removal_never_removes_a_clean_alias_and_rolls_back_the_piece() {
    let b = Bulk::new("legacy-scheduled-removal");
    let sync = b.file("Synchronous");
    b.legacy_labels(&sync);
    let removed = b.update(&b.rohit, json!({"issueIds":[sync],"removeLabels":["x\0"]})).unwrap();
    assert_eq!(removed["updated"], 1);
    assert_eq!(b.issue(&sync)["labels"], json!(["x"]));
    assert_eq!(removed["undo"][0]["before"]["labels"], json!(["x\0", "x"]));
    let good = b.file("Earlier clean edit");
    b.w.ui("issues:update", json!({"issueId":good,"labels":["x"]}));
    let old = b.file("Scheduled");
    b.legacy_labels(&old);
    let job = b.start(json!({"issueIds":[good,old],"removeLabels":["x\0"],"priority":2}));
    let stored = b.w.app.store.read(|r| r.get(Table::IssueBulkJobs, &job)).unwrap().unwrap();
    assert_eq!(stored["change"]["removeLabels"], json!(["x"]));
    assert_eq!(b.pieces(&job)[0]["issueIds"], json!([good, old]));
    // Observe earlier writes in the registered worker transaction before propagating its error.
    let before = issue_snapshot(&b.w.app.store, true);
    let super::Job::Mutation(work) = super::job("issueBulk:work").unwrap() else { panic!() };
    let result = b.w.app.store.write(|tx| {
        let result = work(&b.w.app, tx, json!({"jobId":job}));
        assert_eq!(tx.get(Table::Issues, &good)?.unwrap()["priority"], 2);
        assert_eq!(tx.get(Table::Issues, &good)?.unwrap()["labels"], json!([]));
        assert!(tx.count(Table::IssueActivity, &[("issueId", json!(good))])? > 2);
        Ok(result?)
    });
    assert!(result.is_err(), "selector removed another label: {:?}", b.issue(&old));
    assert_eq!(issue_snapshot(&b.w.app.store, true), before);
    let before = issue_snapshot(&b.w.app.store, false);
    b.failed_work(&job);
    assert_eq!(issue_snapshot(&b.w.app.store, false), before);
    assert_eq!(b.issue(&old)["labels"], json!(["x\0", "x"]));
}

#[test]
fn legacy_public_undo_consumes_the_returned_before_without_cleaning_and_rolls_back_prior_items() {
    let b = Bulk::new("legacy-public-undo");
    let good = b.file("Clean undo first");
    b.w.ui("issues:update", json!({"issueId":good,"labels":["x"]}));
    b.w.patch(Table::Issues, &good, json!({"assigneeId":b.lead}));
    let old = b.file("Legacy undo second");
    b.legacy_labels(&old);
    let changed = b
        .update(&b.rohit, json!({"issueIds":[good,old],"removeLabels":["x\0"],"priority":2,"assigneeId":b.priya_id}))
        .unwrap();
    assert_eq!(changed["updated"], 2);
    assert_eq!(changed["undo"][1]["before"]["labels"], json!(["x\0", "x"]));
    assert_eq!(b.issue(&old)["labels"], json!(["x"]));
    // The first item really restores, including its activity, when submitted alone.
    let first = json!([changed["undo"][0]]);
    let super::Run::Mutation(undo) = super::find("issueBulk:undo", "mutation").unwrap() else { panic!() };
    let ctx = crate::rpc::Ctx::new(&b.w.app, &b.rohit);
    let before = issue_snapshot(&b.w.app.store, true);
    let probe: anyhow::Result<()> = b.w.app.store.write(|tx| {
        let notices = tx.count(Table::Notifications, &[("recipientId", json!(b.lead))])?;
        let runs = tx.count(Table::Runs, &[])?;
        assert_eq!(undo(&ctx, tx, json!({"workspaceId":b.s.ws,"items":first}))?["restored"], 1);
        assert_eq!(tx.get(Table::Issues, &good)?.unwrap()["priority"], 0);
        assert_eq!(tx.get(Table::Issues, &good)?.unwrap()["assigneeId"], b.lead);
        assert!(tx.count(Table::Notifications, &[("recipientId", json!(b.lead))])? > notices);
        assert_eq!(tx.count(Table::Runs, &[])?, runs);
        anyhow::bail!("rollback eligibility probe")
    });
    assert_eq!(probe.unwrap_err().to_string(), "rollback eligibility probe");
    assert_eq!(issue_snapshot(&b.w.app.store, true), before);
    let result = b.w.app.store.write(|tx| {
        let activity = tx.count(Table::IssueActivity, &[("issueId", json!(good))])?;
        let ops: i64 = tx.conn().query_row("select count(*) from ops", [], |r| r.get(0))?;
        let result = undo(&ctx, tx, json!({"workspaceId":b.s.ws,"items":changed["undo"]}));
        assert_eq!(tx.get(Table::Issues, &good)?.unwrap()["priority"], 0);
        assert!(tx.count(Table::IssueActivity, &[("issueId", json!(good))])? > activity);
        assert!(tx.conn().query_row("select count(*) from ops", [], |r| r.get::<_, i64>(0))? > ops);
        Ok(result?)
    });
    assert!(result.is_err(), "undo reported success with changed bytes: {result:?}; {:?}", b.issue(&old));
    assert!(result.unwrap_err().to_string().contains("U+0000"));
    assert_eq!(issue_snapshot(&b.w.app.store, true), before);
    assert!(
        matches!(b.w.ui_as(&b.rohit,"issueBulk:undo",json!({"workspaceId":b.s.ws,"items":changed["undo"]})),Err(krnl_core::AppError::Internal(e)) if e.to_string().contains("U+0000"))
    );
    assert_eq!(issue_snapshot(&b.w.app.store, true), before);
}

#[test]
fn legacy_scheduled_undo_checks_decoded_before_and_rolls_back_worker_writes() {
    let b = Bulk::new("legacy-scheduled-undo");
    let good = b.file("Clean first");
    let old = b.file("Old second");
    b.legacy_labels(&old);
    let job = b.start(json!({"issueIds":[good,old],"removeLabels":[r"x\u0000"],"priority":2}));
    // Use a raw legacy selector in a pre-cleanup persisted job, as an upgraded local database can contain.
    legacy_patch(&b.w.app.store, Table::IssueBulkJobs, &job, json!({"change":{"priority":2,"removeLabels":["x\0"]}}));
    // A sync removal supplies the same real undo payload the old worker used to persist.
    let changed = b.update(&b.rohit, json!({"issueIds":[good,old],"priority":2,"removeLabels":["x\0"]})).unwrap();
    let piece = b.pieces(&job)[0]["_id"].as_str().unwrap().to_owned();
    b.w.patch(Table::IssueBulkPieces, &piece, json!({"undo":serde_json::to_string(&changed["undo"]).unwrap()}));
    b.w.patch(Table::IssueBulkJobs, &job, json!({"phase":"done"}));
    let undo = b.undo_job(&job);
    let encoded = b.pieces(&undo)[0]["undo"].as_str().unwrap().to_owned();
    assert!(!encoded.contains('\0'));
    assert_eq!(serde_json::from_str::<Value>(&encoded).unwrap(), changed["undo"]);
    let before = issue_snapshot(&b.w.app.store, true);
    let super::Job::Mutation(work) = super::job("issueBulk:work").unwrap() else { panic!() };
    let result = b.w.app.store.write(|tx| {
        let activity = tx.count(Table::IssueActivity, &[("issueId", json!(good))])?;
        let result = work(&b.w.app, tx, json!({"jobId":undo}));
        assert_eq!(tx.get(Table::Issues, &good)?.unwrap()["priority"], 0);
        assert!(tx.count(Table::IssueActivity, &[("issueId", json!(good))])? > activity);
        Ok(result?)
    });
    assert!(result.is_err(), "decoded undo silently cleaned legacy labels");
    assert_eq!(issue_snapshot(&b.w.app.store, true), before);
    let before = issue_snapshot(&b.w.app.store, false);
    b.failed_work(&undo);
    assert_eq!(issue_snapshot(&b.w.app.store, false), before);
    assert_eq!(b.progress(&undo)["processed"], 0);
    assert_eq!(b.w.app.store.read(|r| r.get(Table::IssueBulkJobs, &job)).unwrap().unwrap()["undone"], true);
}

#[test]
fn legacy_clean_scheduled_controls_retain_fresh_sync_and_job_string_differences() {
    let b = Bulk::new("fresh-job-strings");
    let sync = b.file("Sync");
    let scheduled = b.file("Scheduled");
    for id in [&sync, &scheduled] {
        b.w.ui("issues:update", json!({"issueId":id,"labels":["x"]}));
    }
    assert_eq!(b.update(&b.rohit, json!({"issueIds":[sync],"removeLabels":["x\0"]})).unwrap()["updated"], 0);
    assert_eq!(b.issue(&sync)["labels"], json!(["x"]));
    let job = b.start(json!({"issueIds":[scheduled],"removeLabels":["x\0"],"addLabels":["Y\0",r"literal\u0000"]}));
    let stored = b.w.app.store.read(|r| r.get(Table::IssueBulkJobs, &job)).unwrap().unwrap();
    assert_eq!(stored["change"]["removeLabels"], json!(["x"]));
    assert_eq!(stored["change"]["addLabels"], json!(["Y", r"literal\u0000"]));
    b.jobs();
    assert_eq!(b.issue(&scheduled)["labels"], json!(["y", r"literal\u0000"]));
    assert_eq!(b.progress(&job)["updated"], 1);
    let undo = b.undo_job(&job);
    b.jobs();
    assert_eq!(b.issue(&scheduled)["labels"], json!(["x"]));
    assert_eq!(b.progress(&undo)["updated"], 1);
    let clean = b.start(json!({"issueIds":[sync],"removeLabels":["x"]}));
    b.jobs();
    assert_eq!(b.issue(&sync)["labels"], json!([]));
    assert_eq!(b.progress(&clean)["updated"], 1);
}

#[test]
fn legacy_undo_ignores_unchanged_labels_and_keeps_stale_changed_after_and_hidden_results() {
    let b = Bulk::new("legacy-undo-order");
    let old = b.file("Old");
    b.legacy_labels(&old);
    let priority = b.update(&b.rohit, json!({"issueIds":[old],"priority":2})).unwrap();
    assert_eq!(priority["undo"][0]["before"]["labels"], json!(["x\0", "x"]));
    assert_eq!(b.undo(&b.rohit, &priority["undo"]), json!({"restored":1,"kept":0,"skipped":[]}));
    assert_eq!(b.issue(&old)["labels"], json!(["x\0", "x"]));
    let changed = b.update(&b.rohit, json!({"issueIds":[old],"removeLabels":["x\0"]})).unwrap();
    let mut stale = changed["undo"].clone();
    stale[0]["seen"] = json!(-1);
    assert_eq!(b.undo(&b.rohit, &stale), json!({"restored":0,"kept":1,"skipped":[]}));
    let mut mismatch = changed["undo"].clone();
    mismatch[0]["after"]["labels"] = json!(["elsewhere"]);
    assert_eq!(b.undo(&b.rohit, &mismatch), json!({"restored":0,"kept":1,"skipped":[]}));
    let shut = b.shut("Closed");
    b.file_into(&old, &shut);
    assert_eq!(
        b.undo(&b.priya, &changed["undo"]),
        json!({"restored":0,"kept":0,"skipped":[{"issueId":old,"reason":"you can’t edit it"}]})
    );
}

#[test]
fn legacy_undo_preserves_canonical_queue_and_field_refusals_before_consumed_data() {
    let b = Bulk::new("legacy-undo-refusals");
    let old = b.file("Old");
    b.legacy_labels(&old);
    let changed = b.update(&b.rohit, json!({"issueIds":[old],"removeLabels":["x\0"],"status":"in_progress"})).unwrap();
    b.w.patch(Table::Issues, &old, json!({"workQueue":{"state":"queued"}}));
    let refused = b.undo(&b.rohit, &changed["undo"]);
    assert_eq!(
        refused,
        json!({"restored":0,"kept":0,"skipped":[{"issueId":old,"reason":"Use Work queue to claim, review or cancel this issue"}]})
    );
    b.w.patch(Table::Issues, &old, json!({"workQueue":null}));
    let mut invalid = changed["undo"].clone();
    invalid[0]["before"]["priority"] = json!(99);
    assert_eq!(
        b.undo(&b.rohit, &invalid)["skipped"][0]["reason"],
        "priority must be a whole number from 0 to 4 (0 none, 1 urgent, 2 high, 3 medium, 4 low); got 99"
    );
    b.w.patch(Table::Issues, &old, json!({"claim":{"memberId":b.priya_id,"at":super::now_ms()}}));
    let me = b.w.app.store.read(|r| r.get(Table::Members, &b.lead)).unwrap().unwrap();
    let items: Vec<super::issue_bulk::UndoItem> = serde_json::from_value(changed["undo"].clone()).unwrap();
    let before = issue_snapshot(&b.w.app.store, true);
    let ctx = crate::rpc::Ctx::new(&b.w.app, &b.rohit);
    let done = b.w.app.store.write(|tx| Ok(super::issue_bulk::undo_many_for(&ctx, tx, &me, &items)?)).unwrap();
    assert_eq!(done.restored, 0);
    assert_eq!(done.skipped.len(), 1);
    assert!(done.skipped[0].reason.contains("holds this issue"));
    assert_eq!(issue_snapshot(&b.w.app.store, true), before);
}

#[test]
fn legacy_scheduled_clean_selector_refuses_only_after_normal_item_validation() {
    let b = Bulk::new("legacy-clean-selector");
    let sync = b.file("Sync clean selector");
    b.legacy_labels(&sync);
    assert_eq!(b.update(&b.rohit, json!({"issueIds":[sync],"removeLabels":["x"]})).unwrap()["updated"], 1);
    assert_eq!(b.issue(&sync)["labels"], json!(["x\0"]));
    // Open m-issue-label-activity: the safe source carry survives, but activity storage
    // cleans its derived text. This documents the known gap, not legacy-history parity.
    assert_eq!(b.lines(&sync)[0], "set labels to x");
    let old = b.file("Scheduled clean selector");
    b.legacy_labels(&old);
    let invalid = b.start(json!({"issueIds":[old],"removeLabels":["x"],"priority":99}));
    b.jobs();
    assert_eq!(b.progress(&invalid)["skipped"], 1);
    assert_eq!(b.issue(&old)["labels"], json!(["x\0", "x"]));
    let job = b.start(json!({"issueIds":[old],"removeLabels":["x"]}));
    let before = issue_snapshot(&b.w.app.store, true);
    assert!(b.worker(&job).is_err(), "scheduled removal chose the clean alias");
    assert_eq!(issue_snapshot(&b.w.app.store, true), before);
}

#[test]
fn legacy_scheduled_removal_masks_ineligible_issues_and_rechecks_revoked_permissions() {
    let b = Bulk::new("legacy-job-permissions");
    let shut = b.shut("Private");
    let hidden = b.filed_at("Hidden", &shut);
    b.legacy_labels(&hidden);
    let stranger = person("stranger");
    b.w.ui_as(&stranger, "users:ensure", json!({})).unwrap();
    let foreign_ws = b.w.ui_as(&stranger, "workspaces:create", json!({"name":"Foreign"})).unwrap();
    let foreign_project =
        b.w.ui_as(&stranger, "projects:create", json!({"workspaceId":foreign_ws,"name":"Foreign"})).unwrap();
    let far = b.w.ui_as(&stranger, "issues:create", json!({"projectId":foreign_project,"title":"Far"})).unwrap();
    b.legacy_labels(far["id"].as_str().unwrap());
    let missing = krnl_core::new_id(Table::Issues);
    let job =
        b.w.ui_as(
            &b.priya,
            "issueBulk:start",
            json!({"workspaceId":b.s.ws,"issueIds":[hidden,far["id"],missing],"removeLabels":["x\0"]}),
        )
        .unwrap();
    b.jobs();
    let progress = b.w.ui_as(&b.priya, "issueBulk:job", json!({"workspaceId":b.s.ws,"jobId":job})).unwrap();
    assert_eq!(progress["updated"], 0);
    assert_eq!(progress["skipped"], 3);
    assert_eq!(progress["finished"], true);
    assert_eq!(b.issue(&hidden)["labels"], json!(["x\0", "x"]));
    assert_eq!(b.issue(far["id"].as_str().unwrap())["labels"], json!(["x\0", "x"]));
    let old = b.file("Revoked after start");
    b.legacy_labels(&old);
    let job =
        b.w.ui_as(&b.priya, "issueBulk:start", json!({"workspaceId":b.s.ws,"issueIds":[old],"removeLabels":["x\0"]}))
            .unwrap();
    b.file_into(&old, &shut);
    b.jobs();
    assert_eq!(b.w.ui_as(&b.priya, "issueBulk:job", json!({"workspaceId":b.s.ws,"jobId":job})).unwrap()["skipped"], 1);
    let empty = b.start(json!({"issueIds":[],"removeLabels":["x\0"]}));
    b.jobs();
    assert_eq!(b.progress(&empty)["finished"], true);
    let removed =
        b.w.ui_as(&b.priya, "issueBulk:start", json!({"workspaceId":b.s.ws,"issueIds":[old],"removeLabels":["x\0"]}))
            .unwrap();
    b.w.patch(Table::Members, &b.priya_id, json!({"removed":true}));
    b.jobs();
    let stopped = b.w.app.store.read(|r| r.get(Table::IssueBulkJobs, removed.as_str().unwrap())).unwrap().unwrap();
    assert_eq!(stopped["phase"], "done");
    assert_eq!(stopped["processed"], 0);
    assert_eq!(b.issue(&old)["labels"], json!(["x\0", "x"]));
}

#[test]
fn legacy_scheduled_removal_keeps_committed_pieces_and_rolls_back_only_the_failing_piece() {
    let b = Bulk::new("legacy-job-pieces");
    let ids = b.many(501, &[None]);
    b.w.app
        .store
        .write(|tx| {
            for id in &ids[..500] {
                tx.patch(Table::Issues, id, fields(json!({"labels":["x"]})))?;
            }
            Ok(())
        })
        .unwrap();
    b.legacy_labels(&ids[500]);
    let job = b.start(json!({"issueIds":ids,"removeLabels":["x\0"],"priority":2}));
    assert_eq!(b.pieces(&job).len(), 2);
    b.worker(&job).unwrap();
    assert_eq!(b.progress(&job)["processed"], 500);
    assert_eq!(b.progress(&job)["updated"], 500);
    for id in &ids[..500] {
        assert_eq!(b.issue(id)["labels"], json!([]));
    }
    let first = b.pieces(&job)[0].clone();
    assert_eq!(serde_json::from_str::<Value>(first["undo"].as_str().unwrap()).unwrap().as_array().unwrap().len(), 500);
    let before = issue_snapshot(&b.w.app.store, true);
    assert!(b.worker(&job).is_err(), "second piece removed a clean alias");
    assert_eq!(issue_snapshot(&b.w.app.store, true), before);
    assert_eq!(b.pieces(&job)[0], first);
    assert_eq!(b.issue(&ids[500])["priority"], 0);
    assert_eq!(b.issue(&ids[500])["labels"], json!(["x\0", "x"]));
}

#[test]
fn legacy_persisted_raw_selector_is_guarded_but_literal_escape_undo_is_safe() {
    let b = Bulk::new("legacy-persisted-removal");
    let old = b.file("Old job");
    b.legacy_labels(&old);
    let job = b.start(json!({"issueIds":[old],"removeLabels":["x"]}));
    legacy_patch(&b.w.app.store, Table::IssueBulkJobs, &job, json!({"change":{"removeLabels":["x\0"]}}));
    assert_eq!(
        b.w.app.store.read(|r| r.get(Table::IssueBulkJobs, &job)).unwrap().unwrap()["change"]["removeLabels"],
        json!(["x\0"])
    );
    let before = issue_snapshot(&b.w.app.store, true);
    assert!(b.worker(&job).is_err());
    assert_eq!(issue_snapshot(&b.w.app.store, true), before);
    // Leave the refused old job for the scheduler to mark failed, then test another real job.
    b.failed_work(&job);
    let clean = b.file("Literal before");
    b.w.ui("issues:update", json!({"issueId":clean,"labels":[r"literal\u0000"]}));
    let job = b.start(json!({"issueIds":[clean],"removeLabels":[r"literal\u0000"]}));
    // Drive each registered worker transaction without draining the intentionally failed old job.
    for _ in 0..3 {
        b.worker(&job).unwrap();
    }
    assert_eq!(b.progress(&job)["finished"], true);
    assert_eq!(b.issue(&clean)["labels"], json!([]));
    let undo = b.undo_job(&job);
    let decoded: Value = serde_json::from_str(b.pieces(&undo)[0]["undo"].as_str().unwrap()).unwrap();
    assert_eq!(decoded[0]["before"]["labels"], json!([r"literal\u0000"]));
    for _ in 0..2 {
        b.worker(&undo).unwrap();
    }
    assert_eq!(b.progress(&undo)["finished"], true);
    assert_eq!(b.progress(&undo)["updated"], 1);
    assert_eq!(b.issue(&clean)["labels"], json!([r"literal\u0000"]));
}

#[test]
fn legacy_job_keeps_public_argument_membership_empty_limit_and_runs_refusal_order() {
    let b = Bulk::new("legacy-job-refusal-order");
    let old = b.file("Old");
    b.legacy_labels(&old);
    let outsider = person("outsider");
    let bad =
        b.w.ui_as(
            &outsider,
            "issueBulk:start",
            json!({"workspaceId":b.s.ws,"issueIds":[old],"status":"invalid","removeLabels":["x\0"]}),
        )
        .unwrap_err();
    assert!(bad.to_string().contains("ArgumentValidationError"));
    let not_member =
        b.w.ui_as(&outsider, "issueBulk:start", json!({"workspaceId":b.s.ws,"issueIds":[old],"removeLabels":["x\0"]}))
            .unwrap_err();
    assert!(matches!(not_member, krnl_core::AppError::App { .. }));
    let many: Vec<_> = (0..5001).map(|_| krnl_core::new_id(Table::Issues)).collect();
    assert_eq!(
        b.w.ui_as(&b.rohit, "issueBulk:start", json!({"workspaceId":b.s.ws,"issueIds":many})).unwrap_err().to_string(),
        "Choose what to change"
    );
    assert_eq!(
        b.w.ui_as(&b.rohit, "issueBulk:start", json!({"workspaceId":b.s.ws,"issueIds":many,"removeLabels":["x\0"]}))
            .unwrap_err()
            .to_string(),
        "Change at most 5000 issues at once, not 5001"
    );
    let before = issue_snapshot(&b.w.app.store, true);
    let runs =
        b.w.ui_as(
            &b.rohit,
            "issueBulk:start",
            json!({"workspaceId":b.s.ws,"issueIds":[old],"removeLabels":["x\0"],"assigneeId":b.lead,"runs":0}),
        )
        .unwrap_err();
    assert_eq!(
        runs.to_string(),
        "Some of these issues are in other folders now, so this would start more runs. Look again."
    );
    assert_eq!(issue_snapshot(&b.w.app.store, true), before);
}

fn parent_bulk_carried_label_normalization(scheduled: bool) {
    for label in ["X\0", " x\0 "] {
        let b = Bulk::new("parent-carried-label-normalization");
        let good = b.file("Clean first");
        b.w.ui("issues:update", json!({"issueId":good,"labels":["x"]}));
        let old = b.file("Legacy second");
        legacy_patch(&b.w.app.store, Table::Issues, &old, json!({"labels":[label,"x"]}));
        let args = json!({"workspaceId":b.s.ws,"issueIds":[good,old],"addLabels":["new"],"priority":2});
        let job = scheduled.then(|| b.start(args.clone()));
        let before = issue_snapshot(&b.w.app.store, true);
        let ctx = crate::rpc::Ctx::new(&b.w.app, &b.rohit);
        let super::Run::Mutation(update) = super::find("issueBulk:update", "mutation").unwrap() else { panic!() };
        let super::Job::Mutation(work) = super::job("issueBulk:work").unwrap() else { panic!() };
        let result = b.w.app.store.write(|tx| {
            let result = if let Some(job) = &job {
                work(&b.w.app, tx, json!({"jobId":job}))
            } else {
                update(&ctx, tx, args.clone())
            };
            assert_eq!(tx.get(Table::Issues, &good)?.unwrap()["priority"], 2);
            assert_eq!(tx.get(Table::Issues, &good)?.unwrap()["labels"], json!(["x", "new"]));
            Ok(result?)
        });
        let error = result.expect_err(&format!("carried label {label:?} became {:?}", b.issue(&old)["labels"]));
        assert!(error.to_string().contains("U+0000"), "{error}");
        assert_eq!(issue_snapshot(&b.w.app.store, true), before);
    }
}

#[test]
fn parent_bulk_sync_refuses_normalizing_carried_legacy_labels() {
    parent_bulk_carried_label_normalization(false);
}

#[test]
fn parent_bulk_scheduled_refuses_normalizing_carried_legacy_labels() {
    parent_bulk_carried_label_normalization(true);
}

// TRACKER m-label-job-noop remains OPEN: cleanup of a fresh persisted selector can miss an old raw label.
#[test]
fn known_limit_m_label_job_noop_single_label_and_combined_priority() {
    let b = Bulk::new("known-label-job-noop");
    for priority in [None, Some(2)] {
        let old = b.file("Only raw label");
        legacy_patch(&b.w.app.store, Table::Issues, &old, json!({"labels":["x\0"]}));
        let original = b.issue(&old);
        let mut change = json!({"issueIds":[old],"removeLabels":["x\0"]});
        if let Some(priority) = priority {
            change["priority"] = json!(priority);
        }
        let job = b.start(change.clone());
        let stored = b.w.app.store.read(|r| r.get(Table::IssueBulkJobs, &job)).unwrap().unwrap();
        assert_eq!(stored["change"]["removeLabels"], json!(["x"]));
        b.worker(&job).unwrap();
        assert_eq!(b.issue(&old)["labels"], json!(["x\0"]));
        assert_eq!(b.issue(&old)["priority"], json!(priority.unwrap_or(0)));
        b.worker(&job).unwrap();
        b.worker(&job).unwrap();
        let progress = b.progress(&job);
        assert_eq!(progress["updated"], json!(usize::from(priority.is_some())));
        assert_eq!(progress["skipped"], 0);
        assert_eq!(progress["finished"], true);
        if priority.is_none() {
            assert_eq!(b.issue(&old), original);
        }
        // Public synchronous removal consumes the raw selector and removes the requested label.
        let sync = b.update(&b.rohit, change).unwrap();
        assert_eq!(sync["updated"], 1);
        assert_eq!(b.issue(&old)["labels"], json!([]));
    }
    let clean = b.file("Fresh clean selector control");
    b.w.ui("issues:update", json!({"issueId":clean,"labels":["x"]}));
    let job = b.start(json!({"issueIds":[clean],"removeLabels":["x\0"]}));
    b.worker(&job).unwrap();
    assert_eq!(b.issue(&clean)["labels"], json!([]));
    b.worker(&job).unwrap();
    b.worker(&job).unwrap();
    assert_eq!(b.progress(&job)["updated"], 1);
    let invalid = b.file("Ordinary per-item priority refusal");
    legacy_patch(&b.w.app.store, Table::Issues, &invalid, json!({"labels":["x\0"]}));
    let before = b.issue(&invalid);
    let job = b.start(json!({"issueIds":[invalid],"priority":99,"removeLabels":["x\0"]}));
    b.worker(&job).unwrap();
    assert_eq!(b.issue(&invalid), before);
    assert_eq!(b.progress(&job)["updated"], 0);
    assert_eq!(b.progress(&job)["skipped"], 1);
    let sync = b.update(&b.rohit, json!({"issueIds":[invalid],"priority":99,"removeLabels":["x\0"]})).unwrap();
    assert!(sync["skipped"][0]["reason"].as_str().unwrap().contains("priority must be a whole number"));
    assert_eq!(b.issue(&invalid), before);
}

//! Moves from outside (TS: hub/convex/issues.ts:819-873): GitHub and a linked service move an issue with no member
//! behind the change. Today's tests reach these through the webhook (github.test.ts) and what's true?'s events
//! (whatsTrue.test.ts), which come with their own ports; these check the movers themselves. Rohan files the issues
//! in a project Vale, and Priya is a member beside him.

use serde_json::{json, Value};

use super::super::world::World;
use super::*;
use crate::Identity;

struct Vale {
    w: World,
    project: String,
    priya: Identity,
}

fn vale(name: &str) -> Vale {
    let w = World::new(name);
    let project = w.ok(&w.owner, "projects:create", json!({ "workspaceId": w.ws, "name": "Vale" }));
    let (priya, _) = w.join("priya");
    Vale { w, project: project.as_str().unwrap().to_owned(), priya }
}

impl Vale {
    fn file(&self, who: &Identity, title: &str, extra: Value) -> String {
        let mut a = json!({ "projectId": self.project, "title": title, "status": "todo" });
        a.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
        self.w.ok(who, "issues:create", a)["id"].as_str().unwrap().to_owned()
    }

    fn issue(&self, id: &str) -> Value {
        self.w.ok(&self.w.owner, "issues:get", json!({ "issueId": id }))["issue"].clone()
    }

    fn lines(&self, id: &str) -> Vec<Value> {
        let page = self.w.ok(
            &self.w.owner,
            "issues:activity",
            json!({ "issueId": id, "paginationOpts": { "numItems": 50, "cursor": null } }),
        );
        page["page"].as_array().unwrap().iter().map(|l| l["entry"].clone()).collect()
    }

    fn inbox(&self, who: &Identity) -> Vec<Value> {
        let items = self.w.ok(who, "inbox:list", json!({ "workspaceId": self.w.ws }));
        items.as_array().unwrap().iter().map(|i| i["n"].clone()).collect()
    }

    fn by_github(&self, id: &str, status: &str, login: Option<&str>, what: &str) {
        let cause = GitHubCause { login, url: "https://github.com/krnl/atlas/pull/12", what };
        self.w
            .app
            .store
            .write(|w| {
                let issue = w.get(Table::Issues, id)?.unwrap();
                move_from_github(w, &issue, status, &cause).map_err(anyhow::Error::from)
            })
            .unwrap();
    }

    fn by_service(&self, id: &str, status: &str, what: &str) {
        self.w
            .app
            .store
            .write(|w| {
                let issue = w.get(Table::Issues, id)?.unwrap();
                move_from_service(w, &issue, status, "what's true?", "https://docs.example/records/7", what)
                    .map_err(anyhow::Error::from)
            })
            .unwrap();
    }
}

// TS: issues.ts:825-827, :846-871. In review from a merge: the line is GitHub's, with no author, and whoever filed
// the issue hears, from no one.
#[test]
fn github_moves_an_issue_as_github_and_its_creator_hears() {
    let x = vale("outside-github");
    let id = x.file(&x.priya, "Webhooks", json!({}));
    let before = x.issue(&id);
    x.by_github(&id, "in_review", Some("rohan-dev"), "krnl/atlas#12 merged");
    let after = x.issue(&id);
    assert_eq!(after["status"], "in_review");
    assert!(after["statusAt"].as_f64().unwrap() >= before["statusAt"].as_f64().unwrap_or(0.0));
    assert_eq!(after["rank"].as_f64(), Some(1024.0));
    assert!(after.get("completedAt").is_none());
    assert_eq!(after["revision"].as_f64(), Some(before["revision"].as_f64().unwrap_or(0.0) + 1.0));
    let lines = x.lines(&id);
    assert_eq!(lines.len(), 1, "{lines:?}");
    let line = &lines[0];
    assert_eq!(line["github"], json!({ "login": "rohan-dev", "url": "https://github.com/krnl/atlas/pull/12" }));
    assert_eq!(
        (&line["kind"], &line["body"]),
        (&json!("change"), &json!("moved it from Todo to In review: krnl/atlas#12 merged"))
    );
    assert!(line.get("authorId").is_none() && line.get("source").is_none());
    let told = x.inbox(&x.priya);
    assert_eq!(told.len(), 1, "{told:?}");
    assert_eq!(
        (&told[0]["kind"], &told[0]["title"], &told[0]["preview"], &told[0]["issueId"]),
        (&json!("comment"), &json!("VAL-1 Webhooks"), &json!("In review on GitHub: krnl/atlas#12 merged"), &json!(id))
    );
    assert!(told[0].get("actorId").is_none());
}

// TS: issues.ts:855 (completedAt), :826 (a login GitHub did not send is not written). With no member behind it,
// even the person who filed it hears of their own issue.
#[test]
fn done_from_github_sets_when_it_was_completed() {
    let x = vale("outside-done");
    let id = x.file(&x.w.owner, "Changelog", json!({}));
    x.by_github(&id, "done", None, "krnl/atlas#12 merged");
    let after = x.issue(&id);
    assert_eq!(after["status"], "done");
    assert_eq!(after["completedAt"], after["statusAt"]);
    assert_eq!(x.lines(&id)[0]["github"], json!({ "url": "https://github.com/krnl/atlas/pull/12" }));
    let told = x.inbox(&x.w.owner);
    assert_eq!(told.len(), 1, "{told:?}");
    assert_eq!(told[0]["preview"], "Done on GitHub: krnl/atlas#12 merged");
    // Out of Done again, the time it was completed goes.
    x.by_service(&id, "todo", "the record was reopened");
    assert!(x.issue(&id).get("completedAt").is_none());
}

// TS: issues.ts:831-833. A service's line names it and the record, and only Done or In review tells anyone.
#[test]
fn a_service_moves_an_issue_as_itself() {
    let x = vale("outside-service");
    let id = x.file(&x.priya, "Docs drift", json!({}));
    x.by_service(&id, "in_progress", "the record was claimed");
    assert_eq!(x.issue(&id)["status"], "in_progress");
    let line = &x.lines(&id)[0];
    assert_eq!(line["source"], json!({ "name": "what's true?", "url": "https://docs.example/records/7" }));
    assert_eq!(line["body"], "moved it from Todo to In progress: the record was claimed");
    assert!(line.get("authorId").is_none() && line.get("github").is_none());
    assert!(x.inbox(&x.priya).is_empty());
    x.by_service(&id, "done", "the record was closed");
    let told = x.inbox(&x.priya);
    assert_eq!(told.len(), 1, "{told:?}");
    assert_eq!(told[0]["preview"], "Done in what's true?: the record was closed");
}

// TS: issues.ts:844-845, in that order: a job the work queue still holds is left alone, and so is an issue already
// where it would go. Neither writes a line or tells anyone.
#[test]
fn an_open_queue_job_or_the_same_status_moves_nothing() {
    let x = vale("outside-nothing");
    let id = x.file(&x.priya, "Queued", json!({}));
    for state in ["queued", "working", "in_review"] {
        x.w.patch(Table::Issues, &id, json!({ "workQueue": { "state": state } }));
        x.by_github(&id, "done", Some("rohan-dev"), "krnl/atlas#12 merged");
        assert_eq!(x.issue(&id)["status"], "todo", "{state}");
    }
    x.w.patch(Table::Issues, &id, json!({ "workQueue": { "state": "accepted" } }));
    let before = x.issue(&id);
    x.by_github(&id, "todo", Some("rohan-dev"), "krnl/atlas#12 opened");
    assert_eq!(x.issue(&id), before);
    assert!(x.lines(&id).is_empty());
    assert!(x.inbox(&x.priya).is_empty());
    // Once the job is handed back, the move goes through.
    x.by_github(&id, "in_progress", Some("rohan-dev"), "krnl/atlas#12 opened");
    assert_eq!(x.issue(&id)["status"], "in_progress");
}

// TS: issues.ts:857. A parent counts its sub-issue done.
#[test]
fn a_parent_counts_a_sub_issue_github_finished() {
    let x = vale("outside-parent");
    let parent = x.file(&x.w.owner, "Releases", json!({}));
    let child = x.file(&x.w.owner, "Feeds", json!({ "parentId": parent }));
    assert_eq!(x.issue(&parent)["children"], json!({ "done": 0, "total": 1 }));
    x.by_github(&child, "done", Some("rohan-dev"), "krnl/atlas#12 merged");
    assert_eq!(x.issue(&parent)["children"], json!({ "done": 1, "total": 1 }));
}

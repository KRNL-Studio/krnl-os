//! Agent filing and checklist parity. Calls use the dispatcher so refusals roll back the whole write.

use krnl_core::Table;
use krnl_store::Doc;
use serde_json::{json, Value};

use super::tests::{Studio, World};
use crate::functions::agent_dispatch::Reply;
use crate::functions::{now_ms, str_of};

struct Filing {
    w: World,
    s: Studio,
    project: String,
    key: String,
}

impl Filing {
    fn new(name: &str) -> Self {
        let w = World::new(name);
        let s = w.studio("KRNL");
        let project = w.project(&s, "Vale");
        let (_, key) = w.key(&s, "Filing tests");
        w.ok(&key, "codex@test", "checkin", json!({}));
        Self { w, s, project, key }
    }

    fn call(&self, action: &str, args: Value) -> Reply {
        self.w.dispatch(&self.key, "codex@test", action, args)
    }

    fn ok(&self, action: &str, args: Value) -> Value {
        match self.call(action, args) {
            Reply::Result(v) => v,
            other => panic!("{action}: {other:?}"),
        }
    }

    fn add(&self, extra: Value) -> Value {
        let mut a = json!({ "project": "Vale", "source": "Filing tests" });
        a.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
        self.ok("issue_add", a)
    }

    fn refused(&self, action: &str, args: Value, code: &str, expected: &str) {
        let Reply::Refused { status, code: got, message, .. } = self.call(action, args) else {
            panic!("{action} was not refused")
        };
        let expected_status = match code {
            "conflict" => 409,
            "not_found" => 404,
            "forbidden" => 403,
            _ => 400,
        };
        assert_eq!((status, got.as_str(), message.as_str()), (expected_status, code, expected));
    }

    fn rows(&self) -> Vec<Doc> {
        self.w
            .app
            .store
            .read(|r| {
                Ok(super::names::decide(
                    r.scan(Table::Issues, &[("projectId", json!(self.project))], krnl_store::Order::Asc, None)?,
                    usize::MAX,
                ))
            })
            .unwrap()
    }

    fn row(&self, id: &Value) -> Doc {
        self.w.app.store.read(|r| r.get(Table::Issues, id.as_str().unwrap())).unwrap().unwrap()
    }

    fn lines(&self, id: &Value) -> Vec<String> {
        self.w
            .app
            .store
            .read(|r| {
                Ok(super::names::decide(
                    r.scan(Table::IssueActivity, &[("issueId", id.clone())], krnl_store::Order::Asc, None)?,
                    usize::MAX,
                )
                .iter()
                .map(|d| str_of(d, "body").to_owned())
                .collect())
            })
            .unwrap()
    }
}

// TS: hub/convex/agentIssueWrites.test.ts:120. issue_update and issues checks belong to their ports.
#[test]
fn an_unknown_filing_status_lists_the_valid_ones() {
    let f = Filing::new("filing-status");
    f.refused("issue_add", json!({ "project": "Vale", "title": "New", "status": "finished" }), "bad_request",
        "status must be one of triage, backlog, todo, in_progress, in_review, done, canceled; got \"finished\". To say you are blocked, comment on the issue or post a question with needs_reply: there is no blocked status.");
    assert!(f.rows().is_empty());
}

// TS: hub/convex/agentIssueWrites.test.ts:154. issue_update's priority changes are outside this unit.
#[test]
fn a_filing_priority_outside_zero_to_four_is_refused() {
    let f = Filing::new("filing-priority");
    let original = f.w.ui("issues:create", json!({ "projectId": f.project, "title": "Rank", "priority": 2 }));
    for bad in [json!(9), json!(5), json!(-1), json!(2.5), json!("2"), json!("high"), json!(true), json!({})] {
        let Reply::Refused { status, code, message, .. } =
            f.call("issue_add", json!({ "project": "Vale", "title": "New", "priority": bad }))
        else {
            panic!("priority accepted")
        };
        assert_eq!((status, code.as_str()), (400, "bad_request"));
        assert!(message.starts_with("priority must be a whole number from 0 to 4"));
    }
    assert_eq!(f.row(&original["id"])["priority"], 2);
    assert_eq!(f.rows().len(), 1);
}

// TS: hub/convex/agentIssueWrites.test.ts:178. issue_update and issues flags are outside this unit.
#[test]
fn filing_labels_and_create_project_are_checked() {
    let f = Filing::new("filing-flags");
    let original = f.w.ui("issues:create", json!({ "projectId": f.project, "title": "Tags" }));
    f.refused(
        "issue_add",
        json!({ "project": "Vale", "title": "New", "labels": [{}] }),
        "bad_request",
        "labels must be a list of text",
    );
    f.refused(
        "issue_add",
        json!({ "project": "Nowhere", "title": "New", "create_project": "yes" }),
        "bad_request",
        "create_project must be true or false; got \"yes\"",
    );
    let issue = f.row(&original["id"]);
    assert_eq!(issue["labels"], json!([]));
    assert_eq!(issue["status"], "todo");
    assert!(issue.get("assigneeId").is_none());
}

// TS: hub/convex/agentIssueWrites.test.ts:200
#[test]
fn a_refused_batch_files_nothing_and_a_good_batch_files_both() {
    let f = Filing::new("filing-atomic");
    f.refused(
        "issue_add",
        json!({ "project": "Vale", "issues": [{ "title": "Fine" }, { "title": "Bad", "priority": 9 }] }),
        "bad_request",
        "issues[1]: priority must be a whole number from 0 to 4 (0 none, 1 urgent, 2 high, 3 medium, 4 low); got 9",
    );
    assert!(f.rows().is_empty());
    let good = f.add(json!({ "status": "backlog", "issues": [{ "title": "One", "priority": 1 }, { "title": "Two", "priority": 4 }] }));
    assert_eq!(good.as_array().unwrap().len(), 2);
    for (i, priority) in [1, 4].into_iter().enumerate() {
        assert_eq!(f.row(&good[i]["id"])["priority"], priority);
        assert_eq!(f.row(&good[i]["id"])["status"], "backlog");
        assert_eq!(good[i].as_object().unwrap().len(), 2);
    }
}

// TS: hub/convex/agentIssueWrites.test.ts:458. issue_update and issue_comment text limits are outside this unit.
#[test]
fn filing_text_over_its_limit_is_refused_and_the_limit_fits() {
    let f = Filing::new("filing-text");
    let original = f.w.ui("issues:create", json!({ "projectId": f.project, "title": "Limits", "description": "v0" }));
    f.refused(
        "issue_add",
        json!({ "project": "Vale", "title": "x".repeat(301) }),
        "bad_request",
        "title is 301 characters; the limit is 300",
    );
    f.refused(
        "issue_add",
        json!({ "project": "Vale", "title": "Long", "description": "x".repeat(20001) }),
        "bad_request",
        "description is 20,001 characters; the limit is 20,000",
    );
    assert_eq!(f.rows().len(), 1);
    assert_eq!(f.row(&original["id"])["description"], "v0");
    let fits = f.add(json!({ "title": "x".repeat(300), "description": "x".repeat(20000) }));
    assert_eq!(f.row(&fits[0]["id"])["title"].as_str().unwrap().len(), 300);
    assert_eq!(f.row(&fits[0]["id"])["description"].as_str().unwrap().len(), 20000);
}

// TS: hub/convex/agentIssueWrites.test.ts:480
#[test]
fn a_batch_over_fifty_files_nothing_and_fifty_fit() {
    let f = Filing::new("filing-batch-limit");
    let items = |n| (1..=n).map(|i| json!({ "title": format!("Batch {i}") })).collect::<Vec<_>>();
    f.refused(
        "issue_add",
        json!({ "project": "Vale", "issues": items(51) }),
        "bad_request",
        "issues has 51 items; the limit is 50. Send them in smaller batches.",
    );
    assert!(f.rows().is_empty());
    let mut bad = items(3);
    bad.push(json!({ "title": "y".repeat(301) }));
    f.refused(
        "issue_add",
        json!({ "project": "Vale", "issues": bad }),
        "bad_request",
        "issues[3]: title is 301 characters; the limit is 300",
    );
    assert!(f.rows().is_empty());
    assert_eq!(f.add(json!({ "issues": items(50) })).as_array().unwrap().len(), 50);
    assert_eq!(f.rows().len(), 50);
}

// TS: hub/convex/triage.test.ts:46. Existing issues::a_workspace_starts_with_triage_off only covers people;
// this exercises agent landing, assignments and accepted parents through issue_add.
#[test]
fn an_agent_files_into_triage_unless_assigned_started_or_under_accepted_work() {
    let f = Filing::new("filing-triage");
    f.w.ui("workspaces:setAgentTriage", json!({ "workspaceId": f.s.ws, "on": true }));
    let finding = f.add(json!({ "title": "Board minimap is missing" }));
    assert_eq!(finding[0]["status"], "triage");
    let handed = f.add(json!({ "title": "Write the release notes", "assignee": "owner" }));
    let started = f.add(json!({ "title": "Fix the importer", "status": "in_progress" }));
    let person =
        f.w.ui("issues:create", json!({ "projectId": f.project, "title": "Plan the launch", "status": "backlog" }));
    assert_eq!(f.row(&handed[0]["id"])["status"], "todo");
    assert_eq!(f.row(&started[0]["id"])["status"], "in_progress");
    assert_eq!(f.row(&person["id"])["status"], "backlog");
    let step = f.add(json!({ "title": "Step three of the launch", "parent": person["key"] }));
    assert_eq!(f.row(&step[0]["id"])["status"], "todo");
}

// TS: hub/convex/triage.test.ts:110. issues::a_workspace_starts_with_triage_off covers the switch and
// people's landing through issues:create, not agent filing. Single and bulk issue_update are left to their ports.
#[test]
fn a_workspace_starts_with_triage_off_for_agent_filing() {
    let f = Filing::new("filing-triage-off");
    assert!(f.w.app.store.read(|r| r.get(Table::Workspaces, &f.s.ws)).unwrap().unwrap().get("agentTriage").is_none());
    let filed = f.add(json!({ "title": "Export is slow" }));
    assert!(filed[0].get("status").is_none());
    assert_eq!(f.row(&filed[0]["id"])["status"], "todo");
    let waiting = f.add(json!({ "title": "Templates gallery", "status": "triage" }));
    assert_eq!(waiting[0]["status"], "triage");
    assert_eq!(f.row(&waiting[0]["id"])["status"], "triage");
}

// TS: hub/convex/triage.test.ts:144. issue_bulk_tests::with_triage_on_no_agent_moves_another_agents_findings_out_of_it_in_bulk
// covers bulk refusals using seeded findings. Here the issue_add parts are real; issue_update is outside this unit.
#[test]
fn with_triage_on_both_agent_findings_wait() {
    let f = Filing::new("filing-triage-pair");
    f.w.ui("workspaces:setAgentTriage", json!({ "workspaceId": f.s.ws, "on": true }));
    let a = f.add(json!({ "title": "Board minimap is missing" }));
    let b = f.add(json!({ "title": "Comments on board cards" }));
    assert_eq!((&a[0]["status"], &b[0]["status"]), (&json!("triage"), &json!("triage")));
    assert_eq!(f.row(&a[0]["id"])["status"], "triage");
    assert_eq!(f.row(&b[0]["id"])["status"], "triage");
}

// TS: hub/convex/triage.test.ts:232. issues::triage_decisions_as_todays_backend_makes_them covers parent
// decisions through issues:create. Those and list counts are outside this unit; audit filing is not covered there.
#[test]
fn more_than_five_findings_file_under_one_parent() {
    let f = Filing::new("filing-audit");
    f.w.ui("workspaces:setAgentTriage", json!({ "workspaceId": f.s.ws, "on": true }));
    let titles =
        ["Minimap", "Templates gallery", "Comment threads", "Presence cursors", "Export to PDF", "Snap to grid"];
    let made = f.add(
        json!({ "source": "Boards audit", "issues": titles.iter().map(|t| json!({ "title": t })).collect::<Vec<_>>() }),
    );
    assert_eq!(made.as_array().unwrap().len(), 6);
    let parent_key = &made[0]["parent"];
    for m in made.as_array().unwrap() {
        assert_eq!(&m["parent"], parent_key);
        assert_eq!(m["status"], "triage");
    }
    let parent = f.ok("issue", json!({ "id": parent_key }));
    let row = f.row(&parent["id"]);
    assert_eq!(row["title"], "Boards audit: findings");
    assert_eq!(row["status"], "triage");
    assert_eq!(row["children"], json!({ "done": 0, "total": 6 }));
    assert_eq!(row["description"], "6 findings codex@test filed at once. Accepting or declining this issue does the same to the findings still waiting with it; each can also be triaged on its own.");
    let few = f.add(json!({ "issues": [{ "title": "Undo for deletes" }, { "title": "Keyboard zoom" }] }));
    assert!(few.as_array().unwrap().iter().all(|m| m.get("parent").is_none()));
}

// TS: hub/convex/triage.test.ts:280
#[test]
fn duplicate_filings_refuse_or_record_the_override_and_roll_back_a_batch() {
    use crate::functions::duplicates::{likeness, words_of};
    assert!(likeness(&words_of("Board minimap is missing"), &words_of("Add a minimap to boards")) >= 0.6);
    assert!(likeness(&words_of("Fix the board export"), &words_of("Fix the doc export")) < 0.6);
    assert!(likeness(&words_of("Step 3"), &words_of("Step 4")) < 0.6);
    let f = Filing::new("filing-duplicates");
    f.w.ui("workspaces:setAgentTriage", json!({ "workspaceId": f.s.ws, "on": true }));
    let original = f.w.ui("issues:create", json!({ "projectId": f.project, "title": "Add a minimap to boards" }));
    let key = original["key"].as_str().unwrap();
    f.refused("issue_add", json!({ "project": "Vale", "title": "Board minimap is missing" }), "conflict",
        &format!("\"Board minimap is missing\" looks like {key} \"Add a minimap to boards\". Comment there instead, or pass not_duplicate: true to file it anyway."));
    let filed = f.add(json!({ "title": "Board minimap is missing", "not_duplicate": true }));
    assert!(f.lines(&filed[0]["id"]).contains(&format!("filed it although it looks like {key}")));
    let Reply::Refused { code, message, .. } = f.call("issue_add", json!({ "project": "Vale", "issues": [{ "title": "Presence cursors on boards" }, { "title": "Boards presence cursors" }] })) else { panic!("duplicate batch accepted") };
    assert_eq!(code, "conflict");
    assert!(message.starts_with("issues[1]: \"Boards presence cursors\" looks like"));
    assert_eq!(f.rows().len(), 2, "the first entry written before the refusal was rolled back");
}

// TS: hub/convex/subIssues.test.ts:154. UI description edits and stale UI ticks are covered by the
// issues port; only issue_check's ticks, unticks, proof, words and missing item are ported here.
#[test]
fn checklist_ticking_keeps_who_when_and_proof_and_words_can_untick() {
    let f = Filing::new("filing-check");
    let made = f.add(json!({ "title": "Ship checklists", "description": "Make long work visible.\n\n**Done when:**\n- A parent shows \"3 of 7 done\"\n- Each `Done when` item can be ticked\n  on its own\n  - by a person or an agent\n\nNotes after the list." }));
    let id = &made[0]["id"];
    f.w.ui(
        "issues:check",
        json!({ "issueId": id, "index": 0, "text": "A parent shows \"3 of 7 done\"", "done": true }),
    );
    let ticked = f.ok("issue_check", json!({ "id": made[0]["key"], "item": 3, "ref": "#214" }));
    assert_eq!(ticked["key"], made[0]["key"]);
    assert_eq!(ticked["checklist"][0]["by"], "Rohit");
    assert_eq!(ticked["checklist"][0]["done"], true);
    assert_eq!(ticked["checklist"][1]["done"], false);
    assert_eq!(ticked["checklist"][2]["by"], "codex@test");
    assert_eq!(ticked["checklist"][2]["done"], true);
    assert_eq!(ticked["checklist"][2]["ref"], "#214");
    assert!(ticked["checklist"][2]["at"].as_str().unwrap().ends_with('Z'));
    f.ok("issue_check", json!({ "id": made[0]["key"], "item": " a PARENT\tshows  \"3 of 7 done\" ", "done": false }));
    assert_eq!(f.ok("issue", json!({ "id": id }))["checklist"][0]["done"], false);
    let lines = f.lines(id);
    for line in [
        "ticked “A parent shows \"3 of 7 done\"”",
        "ticked “by a person or an agent” (#214)",
        "unticked “A parent shows \"3 of 7 done\"”",
    ] {
        assert!(lines.contains(&line.to_owned()), "{lines:?}");
    }
    assert_eq!(f.row(id)["ticks"].as_array().unwrap().len(), 1);
    f.refused(
        "issue_check",
        json!({ "id": id, "item": 7 }),
        "bad_request",
        "No item 7 in the \"Done when\" list. It has 3; read the issue to see them.",
    );
}

// TS: hub/convex/subIssues.test.ts:205. issue_update status changes and detaching are outside this unit.
#[test]
fn agents_file_sub_issues_under_the_named_parent() {
    let f = Filing::new("filing-sub-issues");
    let parent = f.w.ui("issues:create", json!({ "projectId": f.project, "title": "KOB-9 remaining work" }));
    let made = f.add(json!({ "parent": parent["key"], "issues": [{ "title": "Step 3" }, { "title": "Step 4" }] }));
    assert_eq!(made.as_array().unwrap().len(), 2);
    for child in made.as_array().unwrap() {
        assert_eq!(f.row(&child["id"])["parentId"], parent["id"]);
        assert_eq!(f.ok("issue", json!({ "id": child["key"] }))["parent"], parent["key"]);
    }
    assert_eq!(f.row(&parent["id"])["children"], json!({ "done": 0, "total": 2 }));
    let read = f.ok("issue", json!({ "id": parent["key"] }));
    assert_eq!(read["sub_issues_done"], "0 of 2");
    assert_eq!(read["sub_issues"][0]["key"], made[0]["key"]);
    assert_eq!(read["sub_issues"][1]["key"], made[1]["key"]);
}

// TS: hub/convex/issueFixes.test.ts:137
#[test]
fn a_mistyped_filing_project_is_suggested_and_never_created() {
    let f = Filing::new("filing-project-typo");
    for typo in ["Vael", "VLA"] {
        f.refused(
            "issue_add",
            json!({ "project": typo, "title": "Typo" }),
            "not_found",
            &format!("No project \"{typo}\". Did you mean \"Vale\" (VAL)? The projects tool lists them."),
        );
    }
    let projects = f.w.ui("workspaces:get", json!({ "workspaceId": f.s.ws }));
    assert_eq!(projects["projects"].as_array().unwrap().len(), 1);
    let made = f.add(json!({ "project": "vale", "title": "Right" }));
    assert_eq!(made, json!([{ "id": made[0]["id"], "key": "VAL-1" }]));
}

// TS: hub/convex/issueFixes.test.ts:175. UI create label checks are covered by issues; this is issue_add.
#[test]
fn labels_over_their_size_or_count_limit_are_not_cut() {
    let f = Filing::new("filing-label-limits");
    for (labels, part) in [
        (json!(["x".repeat(31)]), "at most 30 characters"),
        (json!((0..11).map(|n| format!("l{n}")).collect::<Vec<_>>()), "at most 10 labels"),
    ] {
        let Reply::Refused { status, message, .. } =
            f.call("issue_add", json!({ "project": "Vale", "title": "L", "labels": labels }))
        else {
            panic!("labels accepted")
        };
        assert_eq!(status, 400);
        assert!(message.contains(part), "{message}");
    }
    assert!(f.rows().is_empty());
    let ok = f.add(json!({ "title": "L", "labels": ["x".repeat(30)] }));
    assert_eq!(f.row(&ok[0]["id"])["labels"], json!(["x".repeat(30)]));
}

#[test]
fn filing_argument_refusals_keep_their_words_and_order() {
    let f = Filing::new("filing-refusals");
    for (args, expected) in [
        (json!({}), "project is required".to_owned()),
        (json!({ "project": "Vale" }), "title is required".to_owned()),
        (json!({ "project": "Vale", "title": " " }), "Give the issue a title".to_owned()),
        (json!({ "project": "Vale", "issues": [null] }), "issues[0] must be an object".to_owned()),
        (json!({ "project": "Vale", "issues": [{ "typo": 1 }] }), format!("issues[0] takes {}; not typo", "project, title, description, assignee, priority, due, labels, status, folder, create_project, parent, not_duplicate")),
        // An entry reaches today's backend through convexToJson, which sorts its keys by code unit,
        // and Object.keys then puts index keys first (checked with convex/values).
        (
            json!({ "project": "Vale", "issues": [{ "zeta": 1, "title": "T", "Zed": 1, "10": 1, "_x": 1, "2": 1, "b": 1, "01": 1 }] }),
            format!("issues[0] takes {}; not 2, 10, 01, Zed, _x, b, zeta", "project, title, description, assignee, priority, due, labels, status, folder, create_project, parent, not_duplicate"),
        ),
        (json!({ "project": "Vale", "title": "New", "not_duplicate": "yes" }), "not_duplicate must be true or false; got \"yes\"".to_owned()),
        (json!({ "project": "Vale", "title": "New", "parent": null }), "parent must name one; leave it out to name none".to_owned()),
        (json!({ "project": "Vale", "title": "New", "source": 5 }), "source must be text".to_owned()),
        (json!({ "project": "Vale", "title": "New", "source": "x".repeat(101) }), "source is 101 characters; the limit is 100".to_owned()),
        (json!({ "project": "Vale", "title": "New", "due": "x".repeat(11) }), "due is 11 characters; the limit is 10".to_owned()),
    ] {
        f.refused("issue_add", args, "bad_request", &expected);
    }
    assert!(f.rows().is_empty());
    assert_eq!(f.add(json!({ "issues": [] })), json!([]));
    for (field, max) in [
        ("project", 20000),
        ("folder", 200),
        ("assignee", 20000),
        ("parent", 200),
        ("title", 300),
        ("description", 20000),
        ("due", 10),
    ] {
        let mut args = json!({ "project": "Vale", "title": "New" });
        args[field] = json!(5);
        let message = if field == "parent" {
            "parent must name one; leave it out to name none".to_owned()
        } else {
            format!("{field} must be text")
        };
        f.refused("issue_add", args.clone(), "bad_request", &message);
        args[field] = json!("x".repeat(max + 1));
        let count = if max == 20000 { "20,001".to_owned() } else { (max + 1).to_string() };
        let limit = if max == 20000 { "20,000".to_owned() } else { max.to_string() };
        f.refused("issue_add", args, "bad_request", &format!("{field} is {count} characters; the limit is {limit}"));
    }
}

#[test]
fn an_audit_parent_and_prior_finding_roll_back_after_a_late_refusal() {
    let f = Filing::new("filing-audit-rollback");
    f.w.ui("workspaces:setAgentTriage", json!({ "workspaceId": f.s.ws, "on": true }));
    let mut entries: Vec<_> = (1..=5).map(|n| json!({ "title": format!("Finding {n}") })).collect();
    entries.push(json!({ "title": "Finding 1" }));
    let Reply::Refused { code, message, .. } =
        f.call("issue_add", json!({ "project": "Vale", "source": "Audit", "issues": entries }))
    else {
        panic!("duplicate audit accepted")
    };
    assert_eq!(code, "conflict");
    assert!(message.starts_with("issues[5]: \"Finding 1\" looks like"));
    assert!(f.rows().is_empty(), "audit parent and five earlier writes must all roll back");
}

#[test]
fn a_runs_token_cannot_file_or_tick_beyond_its_starters_access() {
    let f = Filing::new("filing-run-access");
    let made = f.add(json!({ "title": "Checklist", "description": "Done when:\n- Ship it" }));
    let starter =
        f.w.put(Table::Members, json!({ "workspaceId": f.s.ws, "kind": "human", "name": "Guest", "role": "guest" }));
    let key = f.w.first(Table::ApiKeys, &[("tokenHash", json!(f.key))]).unwrap();
    let hash = super::tests::sha256("atlasrun_filing");
    f.w.put(Table::Runs, json!({ "workspaceId": f.s.ws, "agentId": f.w.member(&f.s, "codex@test"), "status": "running", "tokenHash": hash, "deviceKeyId": key["_id"], "startedAt": now_ms(), "requestedBy": starter, "starterId": starter }));
    for (action, args, expected) in [
        ("issue_add", json!({ "project": "Vale", "title": "Outside" }), "No project \"Vale\"".to_owned()),
        (
            "issue_add",
            json!({ "project": "Vale", "create_project": true, "title": "Outside" }),
            "No project \"Vale\"".to_owned(),
        ),
        (
            "issue_check",
            json!({ "id": made[0]["key"], "item": 1 }),
            "No issue \"VAL-1\". Use a key like VAL-12.".to_owned(),
        ),
    ] {
        let Reply::Refused { status, code, message, .. } = f.w.dispatch(&hash, "codex@test", action, args) else {
            panic!("run access allowed")
        };
        assert_eq!((status, code.as_str(), message), (404, "not_found", expected));
    }
    assert_eq!(f.rows().len(), 1);
    assert!(f.row(&made[0]["id"]).get("ticks").is_none());
}

#[test]
fn checklist_refusals_check_the_item_before_an_empty_list_and_done_after_the_range() {
    let f = Filing::new("filing-check-refusals");
    let plain = f.add(json!({ "title": "Plain" }));
    let list = f.add(json!({ "title": "Checklist", "description": "Done when:\n- Ship it" }));
    f.refused("issue_check", json!({}), "bad_request", "Pass the issue key or id, e.g. {id: \"RES-104\"}");
    f.refused(
        "issue_check",
        json!({ "id": "VAL-999", "item": 1 }),
        "not_found",
        "No issue \"VAL-999\". Use a key like VAL-12.",
    );
    for item in [Value::Null, json!(1.5), json!(true), json!(" "), json!({})] {
        f.refused(
            "issue_check",
            json!({ "id": plain[0]["id"], "item": item }),
            "bad_request",
            "item must be the item's number in the \"Done when\" list (1 is the first) or its text",
        );
    }
    f.refused(
        "issue_check",
        json!({ "id": plain[0]["id"], "item": 1, "done": "yes" }),
        "bad_request",
        "This issue has no \"Done when\" list. Its description needs a \"Done when:\" line with bullets under it.",
    );
    for (item, shown) in [(json!(0), "0"), (json!(2), "2"), (json!("missing"), "\"missing\"")] {
        f.refused(
            "issue_check",
            json!({ "id": list[0]["id"], "item": item, "done": "yes" }),
            "bad_request",
            &format!("No item {shown} in the \"Done when\" list. It has 1; read the issue to see them."),
        );
    }
    for done in [json!("yes"), Value::Null] {
        f.refused(
            "issue_check",
            json!({ "id": list[0]["id"], "item": 1, "done": done }),
            "bad_request",
            "done must be true or false",
        );
    }
    f.refused("issue_check", json!({ "id": list[0]["id"], "item": 1, "ref": 5 }), "bad_request", "ref must be text");
    f.refused(
        "issue_check",
        json!({ "id": list[0]["id"], "item": 1, "ref": "x".repeat(301) }),
        "bad_request",
        "ref is 301 characters; the limit is 300",
    );
    assert!(f.row(&list[0]["id"]).get("ticks").is_none());
    assert!(f.lines(&list[0]["id"]).is_empty());
}

#[test]
fn an_audit_uses_the_utc_clock_and_groups_each_project_separately() {
    let f = Filing::new("filing-audit-projects");
    f.w.ui("workspaces:setAgentTriage", json!({ "workspaceId": f.s.ws, "on": true }));
    f.w.project(&f.s, "Other");
    let before = super::shapes::iso(now_ms()).unwrap()[..10].to_owned();
    let items = ["Vale", "Other"]
        .into_iter()
        .flat_map(|p| (1..=6).map(move |n| json!({ "project": p, "title": format!("Finding {n}") })))
        .collect::<Vec<_>>();
    let made = f.ok("issue_add", json!({ "issues": items }));
    let after = super::shapes::iso(now_ms()).unwrap()[..10].to_owned();
    assert_ne!(made[0]["parent"], made[6]["parent"]);
    for n in [0, 6] {
        let parent = f.ok("issue", json!({ "id": made[n]["parent"] }));
        let title = parent["title"].as_str().unwrap();
        assert!([&before, &after].into_iter().any(|date| title == format!("codex@test, {date}: findings")));
        assert_eq!(f.row(&parent["id"])["children"]["total"], 6);
    }
}

#[test]
fn project_creation_is_explicit_and_rolls_back_with_a_later_refusal() {
    let f = Filing::new("filing-create-project");
    f.refused("issue_add", json!({ "project": "New project", "create_project": true, "issues": [{ "title": "Fine" }, { "title": "Bad", "priority": 9 }] }), "bad_request", "issues[1]: priority must be a whole number from 0 to 4 (0 none, 1 urgent, 2 high, 3 medium, 4 low); got 9");
    assert!(f.w.first(Table::Projects, &[("name", json!("New project"))]).is_none());
    let made = f.add(json!({ "project": "New project", "create_project": true, "title": "First" }));
    assert_eq!(made[0]["key"], "NP-1");
    let agent = f.w.member(&f.s, "codex@test");
    f.w.patch(Table::Members, &agent, json!({ "role": "guest" }));
    f.refused(
        "issue_add",
        json!({ "project": "Unseen project", "create_project": true, "title": "No" }),
        "forbidden",
        "This agent cannot create projects",
    );
}

#[test]
fn agent_api_open_titles_keeps_status_rank_order_and_checks_view_access() {
    use crate::access::access;
    use crate::functions::duplicates::open_titles;
    use crate::rpc::Ctx;

    let f = Filing::new("filing-open-titles");
    let private = f.w.ui("folders:create", json!({ "projectId": f.project, "name": "Private" }));
    f.w.ui("folders:setAccess", json!({ "folderId": private, "members": [f.s.owner] }));
    let mut expected = Vec::new();
    for (status, number, rank) in [
        ("in_review", 1.0, 1),
        ("todo", 2.5, 20),
        ("triage", 3.0, 1),
        ("todo", 4.0, 10),
        ("in_progress", 5.0, 1),
        ("backlog", 6.0, 1),
        ("done", 7.0, 1),
        ("canceled", 8.0, 1),
    ] {
        expected.push(f.w.put(Table::Issues, json!({ "workspaceId": f.s.ws, "projectId": f.project, "title": status, "number": number, "status": status, "rank": rank })));
    }
    f.w.put(Table::Issues, json!({ "workspaceId": f.s.ws, "projectId": f.project, "folderId": private, "title": "Secret", "number": 9, "status": "triage", "rank": 0 }));
    let me = f.w.first(Table::Members, &[("name", json!("codex@test"))]).unwrap();
    let project = f.w.app.store.read(|r| r.get(Table::Projects, &f.project)).unwrap().unwrap();
    let ctx = Ctx::new(&f.w.app, &f.w.app.identity);
    let candidates =
        f.w.app.store.read(|r| open_titles(r, &access(&ctx, r, &me), &project).map_err(anyhow::Error::from)).unwrap();
    let ids: Vec<_> = candidates.iter().map(|c| c.id.as_str()).collect();
    assert_eq!(ids, [2, 5, 3, 1, 4, 0].map(|n| expected[n].as_str()));
    assert_eq!(candidates[3].key, "VAL-2.5");
    assert_eq!(candidates[0].words, crate::functions::duplicates::words_of("triage"));
}

#[test]
fn agent_api_open_titles_counts_hidden_rows_towards_the_read_limit() {
    use crate::access::access;
    use crate::functions::duplicates::open_titles;
    use crate::functions::fields;
    use crate::rpc::Ctx;

    let f = Filing::new("filing-open-budget");
    let private = f.w.ui("folders:create", json!({ "projectId": f.project, "name": "Private" }));
    f.w.ui("folders:setAccess", json!({ "folderId": private, "members": [f.s.owner] }));
    f.w.app.store.write(|w| {
        for n in 1..=2001 {
            let mut row = json!({ "workspaceId": f.s.ws, "projectId": f.project, "title": "Finding", "number": n, "status": "triage", "rank": n });
            if n < 2000 { row["folderId"] = private.clone(); }
            w.insert(Table::Issues, fields(row))?;
        }
        Ok(())
    }).unwrap();
    let me = f.w.first(Table::Members, &[("name", json!("codex@test"))]).unwrap();
    let project = f.w.app.store.read(|r| r.get(Table::Projects, &f.project)).unwrap().unwrap();
    let ctx = Ctx::new(&f.w.app, &f.w.app.identity);
    let candidates =
        f.w.app.store.read(|r| open_titles(r, &access(&ctx, r, &me), &project).map_err(anyhow::Error::from)).unwrap();
    assert_eq!(candidates.len(), 1);
    assert_eq!(candidates[0].key, "VAL-2000");
}

#[test]
fn agent_api_duplicates_are_stable_likeliest_first_capped_at_three_and_skip_the_parent() {
    use crate::functions::duplicates::{duplicates_of, words_of, Candidate};
    let candidates: Vec<_> = [
        "Board minimap missing corner",
        "Board minimap missing",
        "Minimap missing board",
        "Missing minimap board",
        "Board minimap missing",
        "Unrelated issue",
    ]
    .into_iter()
    .enumerate()
    .map(|(n, title)| Candidate {
        id: n.to_string(),
        key: format!("VAL-{n}"),
        title: title.to_owned(),
        words: words_of(title),
    })
    .collect();
    let ids = |skip| {
        duplicates_of("Board minimap missing", &candidates, skip).iter().map(|c| c.id.clone()).collect::<Vec<_>>()
    };
    assert_eq!(ids(None), ["1", "2", "3"]);
    assert_eq!(ids(Some("2")), ["1", "3", "4"]);
    assert_eq!(ids(Some("1")), ["2", "3", "4"]);
    assert_eq!(
        duplicates_of("Board minimap missing", &candidates[..2], None)
            .iter()
            .map(|c| c.id.as_str())
            .collect::<Vec<_>>(),
        ["1", "0"]
    );
}

#[test]
fn an_archived_project_refuses_agent_filing() {
    let f = Filing::new("archived-filing");
    f.w.patch(Table::Projects, &f.project, json!({ "status": "archived" }));
    f.refused(
        "issue_add",
        json!({ "project": "Vale", "title": "Find a venue" }),
        "bad_request",
        "Vale is archived. Restore it to create issues in it.",
    );
    assert!(f.rows().is_empty());
}

//! The agent API's delete_forever and archive: deleteForever.test.ts's agent case, agentDecisions.test.ts's
//! delete forever case, knowledgeBulk.test.ts's agent case (its archive and delete_forever parts; file is
//! files.rs's), and the refusals no TS test reaches.

use krnl_core::{AppError, AppResult, Table};
use serde_json::{json, Value};

use super::tests::sha256;
use crate::access::IN_A_RUN;
use crate::functions::delete_forever::tests::Fx;

const CODEX: &str = "codex@mac";
const CLAUDE: &str = "claude@pad";

/// Rohit's key and Priya's, as agentDecisions.test.ts's `rohits` and `priyas`. Priya is a member.
fn keys(x: &Fx) -> (String, String) {
    let (_, rohits) = x.w.key(&x.s, "MacBook");
    let (id, priyas) = x.w.key(&x.s, "ThinkPad");
    x.w.patch(Table::ApiKeys, &id, json!({ "createdBy": x.priya_id }));
    x.w.ok(&rohits, CODEX, "checkin", json!({}));
    x.w.ok(&priyas, CLAUDE, "checkin", json!({}));
    (rohits, priyas)
}

fn no(r: AppResult<Value>) -> String {
    match r {
        Err(AppError::App { message, .. }) => message,
        other => panic!("expected a refusal, got {other:?}"),
    }
}

// TS: hub/convex/deleteForever.test.ts:288: the refusals, the deletion, and IN_A_RUN with the run's own token, given to
// the agent call directly rather than over /api/agent. Deleting its own chat message inside a run is
// messages_tests.rs's. Added here: archiving, which a run may do.
#[test]
fn an_agent_deletes_a_doc_database_or_board_for_good_but_never_from_a_run() {
    let x = Fx::new("removal-agent");
    let (rohits, _) = keys(&x);
    let call = |a: Value| x.w.call(&rohits, CODEX, "delete_forever", a);
    let doc = x.doc(&x.rohit, "Old notes", None);
    assert!(no(call(json!({ "kind": "doc", "id": doc, "confirm": "Old" }))).contains("Type Old notes"));
    assert!(no(call(json!({ "kind": "issue", "id": doc, "confirm": "Old notes" }))).contains("No such issue"));
    assert_eq!(
        call(json!({ "kind": "doc", "id": doc, "confirm": "Old notes" })).unwrap(),
        json!({ "ok": true, "done": true })
    );
    assert!(x.gone(Table::Docs, &doc));

    // Inside a run, with the run's own token, it is refused.
    let run = x.w.ui("runs:start", json!({ "agentId": x.w.member(&x.s, CODEX), "prompt": "Tidy up" }));
    let claim = json!({ "id": run, "device": "mac", "runner": "r1", "hold": true, "levels": true });
    let claimed = x.w.ok(&rohits, CODEX, "run_claim", claim);
    let in_run = sha256(claimed["token"].as_str().unwrap());
    let board =
        x.made(&x.rohit, "boards:create", json!({ "workspaceId": x.s.ws, "projectId": x.vale, "name": "Scratch" }));
    let refused =
        x.w.call(&in_run, CODEX, "delete_forever", json!({ "kind": "board", "id": board, "confirm": "Scratch" }));
    assert_eq!(no(refused), IN_A_RUN);
    assert!(!x.gone(Table::Boards, &board));
    // Archiving is what a run may do instead: it can be undone.
    let archive = json!({ "targets": [{ "kind": "board", "id": board }], "archived": true });
    assert_eq!(x.w.call(&in_run, CODEX, "archive", archive).unwrap(), json!({ "archived": 1, "skipped": [] }));
}

// TS: hub/convex/agentDecisions.test.ts:145, all of it. Priya's key is made by Rohit and given to her, where today's
// world makes it while she is an admin; either way her agent decides as a member.
#[test]
fn an_agent_deletes_a_channel_an_issue_and_an_archived_project_for_good_each_by_the_name_it_goes_by() {
    let x = Fx::new("removal-names");
    let (rohits, priyas) = keys(&x);
    let rohits = |a: Value| x.w.call(&rohits, CODEX, "delete_forever", a);
    let priyas_call = |action: &str, a: Value| x.w.call(&priyas, CLAUDE, action, a);
    let priyas = |a: Value| priyas_call("delete_forever", a);

    let id =
        x.made(&x.rohit, "channels:create", json!({ "workspaceId": x.s.ws, "projectId": x.vale, "name": "old-news" }));
    let by_name = json!({ "kind": "channel", "id": "old-news", "project": "Vale", "confirm": "old-news" });
    assert!(no(rohits(by_name)).contains("Type #old-news"));
    let refusal = no(priyas(json!({ "kind": "channel", "id": id, "confirm": "#old-news" })));
    assert!(refusal.contains("Only an owner or admin can delete a channel"), "{refusal}");
    let by_name = json!({ "kind": "channel", "id": "old-news", "project": "Vale", "confirm": "#old-news" });
    assert_eq!(rohits(by_name).unwrap()["ok"], true);
    x.settle();
    assert!(x.gone(Table::Channels, &id));

    // An issue by its key. Its maker may delete it for good; so may an owner's agent.
    let mine = priyas_call("issue_add", json!({ "project": "Vale", "title": "Mistaken report" })).unwrap()[0].clone();
    let (key, issue) = (mine["key"].as_str().unwrap(), mine["id"].as_str().unwrap());
    let refusal = no(priyas(json!({ "kind": "issue", "id": key, "project": "Vale", "confirm": key })));
    assert!(refusal.contains("project names where a channel is"), "{refusal}");
    assert_eq!(priyas(json!({ "kind": "issue", "id": key, "confirm": key })).unwrap()["ok"], true);
    x.settle();
    assert!(x.gone(Table::Issues, issue));
    assert!(no(priyas(json!({ "kind": "issue", "id": "VAL-99", "confirm": "VAL-99" }))).contains("No such issue"));

    // A project only once it is archived, and only by an owner's or admin's agent.
    let refusal = no(rohits(json!({ "kind": "project", "id": "Vale", "confirm": "Vale" })));
    assert!(refusal.contains("Archive the project first"), "{refusal}");
    x.archive_project(&x.vale);
    let refusal = no(priyas(json!({ "kind": "project", "id": "VAL", "confirm": "Vale" })));
    assert!(refusal.contains("Only an owner or admin can delete a project"), "{refusal}");
    let mut done = rohits(json!({ "kind": "project", "id": "VAL", "confirm": "Vale" })).unwrap()["done"] == true;
    while !done {
        x.settle();
        done =
            rohits(json!({ "kind": "project", "id": x.vale, "confirm": "Vale" })).map_or(true, |r| r["done"] == true);
    }
    x.settle();
    assert!(x.gone(Table::Projects, &x.vale));
    let refusal = no(rohits(json!({ "kind": "shelf", "id": "x", "confirm": "x" })));
    assert!(refusal.contains("kind is doc, database, row, board, channel, issue or project"), "{refusal}");
}

// TS: hub/convex/knowledgeBulk.test.ts:202, its archive and delete_forever parts. Its `file` lines are files_tests.rs's.
#[test]
fn the_agent_tools_archive_and_delete_forever_several_as_the_app_does() {
    let x = Fx::new("removal-many");
    let (rohits, _) = keys(&x);
    let call = |action: &str, a: Value| x.w.call(&rohits, CODEX, action, a);
    let a = x.doc(&x.rohit, "A", None);
    let b = x.doc(&x.rohit, "B", None);
    let board = x.made(&x.rohit, "boards:create", json!({ "workspaceId": x.s.ws, "projectId": x.vale, "name": "Map" }));

    let both = json!({ "targets": [{ "kind": "doc", "id": a }, { "kind": "doc", "id": b }], "archived": true });
    assert_eq!(call("archive", both).unwrap(), json!({ "archived": 2, "skipped": [] }));
    let back = json!({ "targets": [{ "kind": "doc", "id": b }], "archived": false });
    assert_eq!(call("archive", back).unwrap(), json!({ "restored": 1, "skipped": [] }));

    let mixed = json!({ "targets": [{ "kind": "doc", "id": a }], "kind": "doc", "confirm": "1" });
    assert!(no(call("delete_forever", mixed)).contains("not both"));
    let two = json!({ "targets": [{ "kind": "doc", "id": a }, { "kind": "board", "id": board }], "confirm": "2" });
    assert_eq!(call("delete_forever", two).unwrap(), json!({ "deleted": 2, "still_going": 0, "skipped": [] }));
    x.settle();
    assert!(x.gone(Table::Docs, &a) && x.gone(Table::Boards, &board));
    assert_eq!(x.row(Table::Docs, &b).unwrap()["archived"], false);
}

#[test]
fn archive_says_what_it_needs_and_what_it_cannot_find() {
    let x = Fx::new("removal-archive-refusals");
    let (rohits, _) = keys(&x);
    let call = |a: Value| x.w.call(&rohits, CODEX, "archive", a);
    let doc = x.doc(&x.rohit, "Plan", None);
    let targets = json!([{ "kind": "doc", "id": doc }]);
    for archived in [Value::Null, json!("yes"), json!(1)] {
        let refusal = no(call(json!({ "targets": targets, "archived": archived })));
        assert_eq!(refusal, "Give archived: true to archive, false to restore");
    }
    let refusal = no(call(json!({ "targets": [{ "kind": "row", "id": doc }], "archived": true })));
    assert_eq!(refusal, "kind is doc, database, board, channel or project");
    let refusal = no(call(json!({ "targets": [{ "kind": "board", "id": doc }], "archived": true })));
    assert_eq!(refusal, format!("No such board {doc}"));
    assert!(
        no(call(json!({ "targets": [{ "kind": "project", "id": "Nowhere" }], "archived": true }))).contains("Nowhere")
    );
    // A project by its name, as everywhere else.
    assert_eq!(
        call(json!({ "targets": [{ "kind": "project", "id": "Vale" }], "archived": true })).unwrap()["archived"],
        1
    );
    assert_eq!(x.row(Table::Projects, &x.vale).unwrap()["status"], "archived");
}

#[test]
fn delete_forever_names_a_doc_database_board_or_row_by_its_id_only() {
    let x = Fx::new("removal-ids");
    let (rohits, _) = keys(&x);
    let call = |a: Value| x.w.call(&rohits, CODEX, "delete_forever", a);
    let doc = x.doc(&x.rohit, "Plan", None);
    for kind in ["database", "board", "row"] {
        assert_eq!(no(call(json!({ "kind": kind, "id": doc, "confirm": "Plan" }))), format!("No such {kind}"));
    }
    let refusal = no(call(json!({ "kind": "doc", "id": doc, "project": "Vale", "confirm": "Plan" })));
    assert_eq!(refusal, "project names where a channel is; leave it out for any other kind");
    // Several at once are typed as a count.
    let one = json!({ "targets": [{ "kind": "doc", "id": doc }], "confirm": "Plan" });
    assert_eq!(no(call(one)), "Type 1 to delete it for good");
    assert!(!x.gone(Table::Docs, &doc));
}

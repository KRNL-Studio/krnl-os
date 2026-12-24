use krnl_core::Table;
use serde_json::{json, Value};

use crate::functions::now_ms;
use crate::functions::world::World;

fn project(w: &World, name: &str) -> String {
    let made = w.ok(&w.owner, "projects:create", json!({ "workspaceId": w.ws, "name": name }));
    made.as_str().unwrap().to_owned()
}

fn listed(w: &World, who: &crate::Identity, project: Option<&str>, replaced: bool) -> Vec<Value> {
    let args = json!({ "workspaceId": w.ws, "projectId": project, "replaced": replaced });
    w.ok(who, "decisions:list", args)["decisions"].as_array().unwrap().clone()
}

fn whats(rows: &[Value]) -> Vec<&str> {
    rows.iter().map(|d| d["what"].as_str().unwrap()).collect()
}

async fn save(w: &World, token: &str, args: Value) -> Value {
    w.tool(token, "decision_write", args).await.unwrap()
}

#[tokio::test]
async fn an_ai_saves_a_decision_and_it_is_a_page_like_any_other() {
    let w = World::new("decision-save");
    let me = w.owner.clone();
    let p = project(&w, "Ledger");
    let claude = w.connect(&w.me, "Claude", "write");
    let saved = save(
        &w,
        &claude,
        json!({ "what": "Use Postgres\nfor the ledger", "why": "The team knows it. We turned down MySQL.",
                "project": "LED", "source": "Ledger planning", "decided_by": "Priya and Rohan" }),
    )
    .await;
    assert_eq!((&saved["saved"], &saved["project"], &saved["stands"]), (&json!(true), &json!("LED"), &json!(true)));
    let rows = listed(&w, &me, Some(&p), false);
    let d = &rows[0];
    assert_eq!(
        (&d["what"], &d["why"]),
        (&json!("Use Postgres for the ledger"), &json!("The team knows it. We turned down MySQL."))
    );
    assert_eq!((&d["decidedBy"], &d["savedBy"]), (&json!("Priya and Rohan"), &json!("Claude via Rohan")));
    assert_eq!(d["source"], json!({ "kind": "conversation", "title": "Ledger planning" }));
    assert_eq!(d["path"], format!("/w/{}/p/{p}/docs/{}", w.ws, d["id"].as_str().unwrap()));

    // It is there to read, search and edit as a page from the moment it is saved.
    let page = w.ok(&me, "docs:get", json!({ "docId": d["id"] }))["doc"].clone();
    assert_eq!((&page["docType"], &page["title"]), (&json!("decision"), &json!("Use Postgres for the ledger")));
    let found = w.tool(&claude, "knowledge_search", json!({ "query": "turned down MySQL" })).await.unwrap();
    assert!(found.to_string().contains(d["id"].as_str().unwrap()), "{found}");
    let read = w.tool(&claude, "doc_read", json!({ "id": d["id"] })).await.unwrap();
    assert!(read["markdown"].as_str().unwrap().contains("The team knows it."), "{read}");

    // Said twice, it is kept once.
    let again = save(&w, &claude, json!({ "what": "use postgres for the ledger", "why": "Again", "project": p })).await;
    assert_eq!((&again["id"], &again["saved"]), (&saved["id"], &json!(false)));
    assert_eq!(listed(&w, &me, Some(&p), true).len(), 1);

    // One the person writes themselves needs no AI.
    let id = w.ok(
        &me,
        "decisions:create",
        json!({ "workspaceId": w.ws, "what": "Ship on Mondays", "why": "Support is in" }),
    );
    let d = listed(&w, &me, None, false)[0].clone();
    assert_eq!(
        (&d["id"], &d["decidedBy"], &d["savedBy"], &d["projectId"]),
        (&id, &json!("Rohan"), &json!("Rohan"), &Value::Null)
    );
}

#[tokio::test]
async fn a_replaced_decision_stays_readable_and_no_longer_stands() {
    let w = World::new("decision-replace");
    let me = w.owner.clone();
    let p = project(&w, "Ledger");
    let claude = w.connect(&w.me, "Claude", "write");
    let old = save(&w, &claude, json!({ "what": "Use MySQL", "why": "It was there", "project": p })).await;
    // The new one takes the old one's project.
    let new = save(&w, &claude, json!({ "what": "Use Postgres", "why": "Better types", "replaces": old["id"] })).await;
    assert_eq!(new["project"], "LED");
    assert_eq!(whats(&listed(&w, &me, Some(&p), false)), ["Use Postgres"]);
    let all = listed(&w, &me, Some(&p), true);
    assert_eq!(whats(&all), ["Use Postgres", "Use MySQL"]);
    assert_eq!((&all[1]["stands"], &all[1]["replacedBy"]["id"]), (&json!(false), &new["id"]));
    let read = w.tool(&claude, "decisions", json!({ "replaced": true })).await.unwrap();
    assert_eq!(read["decisions"][1]["replacedBy"]["what"], "Use Postgres");
    let brief = w.tool(&claude, "brief", json!({})).await.unwrap().as_str().unwrap().to_owned();
    assert!(
        brief.contains("Use Postgres (LED). Why: Better types. Decided by Rohan") && !brief.contains("MySQL"),
        "{brief}"
    );
    assert!(w.tool(&claude, "doc_read", json!({ "id": old["id"] })).await.is_ok());

    let twice = json!({ "what": "Use SQLite", "why": "Smaller", "replaces": old["id"] });
    let refused = w.tool(&claude, "decision_write", twice).await.unwrap_err();
    assert!(refused.contains("already been replaced"), "{refused}");
    assert_eq!(listed(&w, &me, Some(&p), true).len(), 2, "a refused save leaves nothing behind");

    // The person can say the old one stands after all, and which one replaces another.
    w.ok(&me, "decisions:replace", json!({ "id": old["id"], "by": null }));
    assert_eq!(whats(&listed(&w, &me, Some(&p), false)), ["Use Postgres", "Use MySQL"]);
    w.ok(&me, "decisions:replace", json!({ "id": new["id"], "by": old["id"] }));
    assert_eq!(whats(&listed(&w, &me, Some(&p), false)), ["Use MySQL"]);
}

#[test]
fn a_person_edits_a_decision_and_removes_it() {
    let w = World::new("decision-edit");
    let me = &w.owner;
    let id =
        w.ok(me, "decisions:create", json!({ "workspaceId": w.ws, "what": "Ship on Mondays", "why": "Support is in" }));
    let before = listed(&w, me, None, false)[0].clone();
    let edit = json!({ "id": id, "what": "Ship on Tuesdays", "why": "Mondays are busy", "decidedBy": "Priya", "revision": before["revision"] });
    w.ok(me, "decisions:update", edit.clone());
    let after = listed(&w, me, None, false)[0].clone();
    assert_eq!(
        (&after["what"], &after["why"], &after["decidedBy"]),
        (&json!("Ship on Tuesdays"), &json!("Mondays are busy"), &json!("Priya"))
    );
    // An edit made from an older copy changes nothing, its other fields included.
    w.refused(me, "decisions:update", edit);
    let mut late = json!({ "id": id, "what": "Ship never", "why": "Tired", "revision": before["revision"] });
    w.refused(me, "decisions:update", late.clone());
    late.as_object_mut().unwrap().remove("revision");
    assert!(w.refused(me, "decisions:update", late).contains("revision"));
    assert_eq!(listed(&w, me, None, false)[0], after);

    w.ok(me, "decisions:remove", json!({ "id": id }));
    assert!(listed(&w, me, None, true).is_empty());
    w.ok(me, "docs:update", json!({ "docId": id, "archived": false }));
    assert_eq!(whats(&listed(&w, me, None, false)), ["Ship on Tuesdays"]);

    // These calls change decisions only.
    let page = w.ok(me, "docs:create", json!({ "workspaceId": w.ws, "title": "Plan" }));
    for (path, args) in [
        ("decisions:remove", json!({ "id": page })),
        ("decisions:update", json!({ "id": page, "what": "Mine" })),
        ("decisions:replace", json!({ "id": id, "by": page })),
    ] {
        assert!(w.refused(me, path, args).contains("No such decision"), "{path}");
    }
}

#[tokio::test]
async fn a_source_is_shown_to_whoever_can_open_it() {
    let w = World::new("decision-source");
    let me = w.owner.clone();
    let p = project(&w, "Ledger");
    let claude = w.connect(&w.me, "Claude", "write");
    let folder = w.ok(&me, "folders:create", json!({ "projectId": p, "name": "Private" }));
    w.patch(Table::Folders, folder.as_str().unwrap(), json!({ "restrictedTo": [w.me] }));
    let issue = w.ok(&me, "issues:create", json!({ "projectId": p, "title": "Pick a database", "folderId": folder }));
    let post = w.ok(&me, "messages:send", json!({ "channelId": w.general, "body": "Postgres then" }));
    let page = w.ok(&me, "docs:create", json!({ "workspaceId": w.ws, "projectId": p, "title": "Options" }));
    let mut n = 0;
    for (source, kind, title) in [
        (&issue["key"], "issue", "Pick a database"),
        (&issue["id"], "issue", "Pick a database"),
        (&post, "message", "Thread in #general"),
        (&page, "doc", "Options"),
        (&json!("GPT-5 planning chat"), "conversation", "GPT-5 planning chat"),
        (&json!("GPT-5"), "conversation", "GPT-5"),
    ] {
        n += 1;
        let saved = save(
            &w,
            &claude,
            json!({ "what": format!("Choice {n}"), "why": "Because", "project": p, "source": source }),
        )
        .await;
        assert_eq!((&saved["source"]["kind"], &saved["source"]["title"]), (&json!(kind), &json!(title)));
    }
    let (priya, priya_id) = w.join("priya");
    let seen: Vec<_> = listed(&w, &priya, Some(&p), false).iter().map(|d| d["source"]["title"].clone()).collect();
    assert_eq!(
        seen,
        [
            json!("GPT-5"),
            json!("GPT-5 planning chat"),
            json!("Options"),
            json!("Thread in #general"),
            Value::Null,
            Value::Null
        ]
    );
    let theirs = w.connect(&priya_id, "Claude", "write");
    let brief = w.tool(&theirs, "brief", json!({ "project": p })).await.unwrap().as_str().unwrap().to_owned();
    assert!(brief.contains("from \"Options\"") && !brief.contains("Pick a database"), "{brief}");
    // Naming one you cannot open is refused as one that does not exist.
    let missing = krnl_core::new_id(Table::Issues);
    for source in [issue["id"].as_str().unwrap(), &missing] {
        let args = json!({ "what": "Theirs", "why": "Because", "source": source });
        let refused = w.tool(&theirs, "decision_write", args).await.unwrap_err();
        assert_eq!(refused, format!("No issue \"{source}\" to name as the source"));
    }
    // By its key it is what any text is that names no issue: a conversation.
    let args = json!({ "what": "Theirs", "why": "Because", "project": p, "source": issue["key"] });
    let saved = save(&w, &theirs, args).await;
    assert_eq!(saved["source"], json!({ "kind": "conversation", "title": issue["key"] }));
}

#[tokio::test]
async fn a_decision_is_seen_and_changed_only_by_whoever_can_do_so_to_its_page() {
    let w = World::new("decision-access");
    let me = w.owner.clone();
    let p = project(&w, "Ledger");
    let claude = w.connect(&w.me, "Claude", "write");
    let hidden = save(&w, &claude, json!({ "what": "Close the Pune office", "why": "Rent", "project": p })).await;
    let folder = w.ok(&me, "folders:create", json!({ "projectId": p, "name": "Private" }));
    w.patch(Table::Folders, folder.as_str().unwrap(), json!({ "restrictedTo": [w.me] }));
    w.patch(Table::Docs, hidden["id"].as_str().unwrap(), json!({ "folderId": folder }));
    let (priya, priya_id) = w.join("priya");
    let theirs = w.connect(&priya_id, "Claude", "write");
    assert!(listed(&w, &priya, Some(&p), true).is_empty());
    let told = [
        w.tool(&theirs, "decisions", json!({ "replaced": true })).await.unwrap().to_string(),
        w.tool(&theirs, "brief", json!({ "project": p })).await.unwrap().to_string(),
    ];
    assert!(!told.concat().contains("Pune"), "{told:?}");
    let missing = krnl_core::new_id(Table::Docs);
    let refusal = |id: &str| format!("No decision \"{id}\". The decisions tool lists them.");
    for id in [hidden["id"].as_str().unwrap(), &missing] {
        let args = json!({ "what": "Keep it", "why": "Because", "replaces": id });
        assert_eq!(w.tool(&theirs, "decision_write", args).await.unwrap_err(), refusal(id));
        assert!(w.refused(&priya, "decisions:remove", json!({ "id": id })).contains("No such decision"));
    }

    // Someone who can only read pages reads decisions and saves none.
    let open = save(&w, &claude, json!({ "what": "Use Postgres", "why": "Types", "project": p })).await;
    let view = json!({ "chat": "view", "issues": "view", "docs": "view", "boards": "view", "agents": "view" });
    let grant = w.app.store.read(|r| r.first(Table::Grants, &[("memberId", json!(priya_id))])).unwrap().unwrap();
    w.patch(Table::Grants, grant["_id"].as_str().unwrap(), json!({ "perms": view }));
    assert_eq!(whats(&listed(&w, &priya, Some(&p), false)), ["Use Postgres"]);
    w.tool(&theirs, "decision_write", json!({ "what": "Use MySQL", "why": "Habit", "project": p })).await.unwrap_err();
    w.refused(&priya, "decisions:remove", json!({ "id": open["id"] }));

    // Another workspace is another world.
    let (stranger, stranger_id) = w.join("stranger");
    w.patch(Table::Members, &stranger_id, json!({ "removed": true }));
    assert!(listed(&w, &stranger, Some(&p), true).is_empty());
    let elsewhere = w.ok(&stranger, "workspaces:create", json!({ "name": "Elsewhere" }));
    let args = json!({ "workspaceId": elsewhere, "projectId": p });
    assert_eq!(w.ok(&stranger, "decisions:list", args)["decisions"], json!([]));
    let args = json!({ "workspaceId": elsewhere, "projectId": p, "what": "Mine", "why": "Now" });
    w.refused(&stranger, "decisions:create", args);
}

#[tokio::test]
async fn an_archived_project_keeps_its_decisions_and_a_deleted_one_shows_none() {
    let w = World::new("decision-over");
    let me = w.owner.clone();
    let p = project(&w, "Ledger");
    let claude = w.connect(&w.me, "Claude", "write");
    save(&w, &claude, json!({ "what": "Use Postgres", "why": "Types", "project": p })).await;
    let everywhere =
        || async { w.tool(&claude, "decisions", json!({})).await.unwrap()["decisions"].as_array().unwrap().len() };
    assert_eq!(everywhere().await, 1);
    w.patch(Table::Projects, &p, json!({ "status": "archived" }));
    assert_eq!(everywhere().await, 0);
    assert_eq!(listed(&w, &me, Some(&p), false).len(), 1);
    w.patch(Table::Projects, &p, json!({ "status": "active", "deletingAt": now_ms() }));
    assert_eq!(everywhere().await, 0);
    assert!(listed(&w, &me, Some(&p), false).is_empty());
}

#[tokio::test]
async fn limits_count_characters_and_what_is_kept_is_never_cut() {
    let w = World::new("decision-limits");
    let claude = w.connect(&w.me, "Claude", "write");
    let (what, why) = ("🎻".repeat(200), "猫".repeat(1000));
    let saved = save(&w, &claude, json!({ "what": what, "why": why })).await;
    assert_eq!((&saved["what"], &saved["why"], saved.get("cut")), (&json!(what), &json!(why), None));
    w.ok(&w.owner, "decisions:update", json!({ "id": saved["id"], "what": format!("{}é", "🎻".repeat(199)) }));
    assert_eq!(listed(&w, &w.owner, None, false)[0]["what"].as_str().unwrap().chars().count(), 200);
    for (args, told) in [
        (
            json!({ "what": "🎻".repeat(201), "why": "x" }),
            "what is 201 characters; the limit is 200. Say it more briefly.",
        ),
        (
            json!({ "what": "x", "why": "猫".repeat(1001) }),
            "why is 1001 characters; the limit is 1000. Say it more briefly.",
        ),
        (json!({ "what": "x", "why": " " }), "why is required"),
    ] {
        assert_eq!(w.tool(&claude, "decision_write", args).await.unwrap_err(), told);
    }
}

#[tokio::test]
async fn two_ais_that_save_or_replace_at_once_agree() {
    let w = World::new("decision-race");
    let me = w.owner.clone();
    let (claude, codex) = (w.connect(&w.me, "Claude", "write"), w.connect(&w.me, "Codex", "write"));
    let args = json!({ "what": "Use Postgres", "why": "Types" });
    let (a, b) = tokio::join!(save(&w, &claude, args.clone()), save(&w, &codex, args));
    assert_eq!(a["id"], b["id"]);
    assert_ne!(a["saved"], b["saved"]);
    let swap = |what: &str| json!({ "what": what, "why": "Better", "replaces": a["id"] });
    let (x, y) = tokio::join!(
        w.tool(&claude, "decision_write", swap("Use SQLite")),
        w.tool(&codex, "decision_write", swap("Use DuckDB")),
    );
    let (won, lost) = if x.is_ok() { (x, y) } else { (y, x) };
    assert!(lost.unwrap_err().contains("already been replaced"));
    assert_eq!(listed(&w, &me, None, false)[0]["id"], won.unwrap()["id"]);
}

#[test]
fn a_workspace_that_syncs_says_so_instead_of_offering_what_it_refuses() {
    let w = World::new("decision-sync");
    let args = json!({ "workspaceId": w.ws, "what": "Ship on Mondays", "why": "Support is in" });
    w.ok(&w.owner, "decisions:create", args.clone());
    let list = |w: &World| w.ok(&w.owner, "decisions:list", json!({ "workspaceId": w.ws, "projectId": null }));
    assert_eq!(list(&w)["syncs"], Value::Null);

    crate::functions::knowledge::tests::pair(&w);
    let page = list(&w);
    assert_eq!((&page["syncs"], page["decisions"].as_array().unwrap().len()), (&json!(true), 1));
    let mut other = args;
    other["what"] = json!("Ship on Fridays");
    assert_eq!(
        w.refused(&w.owner, "decisions:create", other),
        "Decisions cannot be saved in a workspace that syncs yet"
    );
}

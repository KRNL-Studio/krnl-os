use krnl_core::Table;
use serde_json::{json, Value};

use super::*;
use crate::functions::now_ms;
use crate::functions::world::World;
use crate::Identity;

const SECRET: &str = "Rohan is learning the cello";

fn page(w: &World, who: &Identity) -> Value {
    w.ok(who, "aboutMe:get", json!({}))
}

fn texts(page: &Value) -> Vec<&str> {
    page["lines"].as_array().unwrap().iter().map(|l| l["text"].as_str().unwrap()).collect()
}

fn change(w: &World, who: &Identity, args: Value) -> Value {
    w.ok(who, "aboutMe:change", args)["line"].clone()
}

fn add(w: &World, who: &Identity, text: &str) -> String {
    change(w, who, json!({ "change": "add", "text": text })).as_str().unwrap().to_owned()
}

/// Settled changes, newest first.
fn changes(w: &World, who: &Identity) -> Vec<Value> {
    let opts = json!({ "paginationOpts": { "numItems": 100, "cursor": null } });
    w.ok(who, "aboutMe:history", opts)["page"].as_array().unwrap().clone()
}

fn undo(w: &World, who: &Identity, change: &Value) {
    w.ok(who, "aboutMe:undo", json!({ "id": change["id"] }));
}

/// Make every line look as if nobody had confirmed it for `ms`.
fn age(w: &World, user: &str, ms: f64) {
    let page = w.app.store.read(|r| r.first(Table::AboutPages, &[("userId", json!(user))])).unwrap().unwrap();
    let mut lines = page["lines"].clone();
    for l in lines.as_array_mut().unwrap() {
        l["confirmedAt"] = json!((now_ms() - ms) as i64);
    }
    w.patch(Table::AboutPages, page["_id"].as_str().unwrap(), json!({ "lines": lines }));
}

fn user_of(w: &World, member: &str) -> String {
    w.app.store.read(|r| r.get(Table::Members, member)).unwrap().unwrap()["userId"].as_str().unwrap().to_owned()
}

#[tokio::test]
async fn an_ai_and_its_person_change_lines_and_each_change_names_its_writer() {
    let w = World::new("about-write");
    let me = w.owner.clone();
    let claude = w.connect(&w.me, "Claude", "write");
    let write = |args: Value| w.tool(&claude, "about_me_write", args);
    // Someone who has set nothing lets their AIs write.
    assert_eq!(page(&w, &me)["mode"], "write");
    let made = write(json!({ "change": "add", "text": " - Works from\nDelhi " })).await.unwrap();
    let expected =
        json!({ "saved": true, "change": "add", "line": "a1", "text": "Works from Delhi", "used": 16, "limit": 6000 });
    assert_eq!(made, expected);
    let line = &page(&w, &me)["lines"][0];
    assert_eq!((&line["writtenBy"], &line["confirmedBy"]), (&json!("Claude via Rohan"), &json!("Claude via Rohan")));

    // Told the same thing again, the page says it once.
    let again = write(json!({ "change": "add", "text": "works from delhi" })).await.unwrap();
    assert_eq!((&again["change"], &again["line"]), (&json!("confirm"), &json!("a1")));

    // The person edits what the AI wrote. The AI's copy of the line is then out of date.
    assert_eq!(change(&w, &me, json!({ "change": "replace", "line": "a1", "text": "Works from Goa" })), "a2");
    let line = page(&w, &me)["lines"][0].clone();
    assert_eq!((&line["id"], &line["writtenBy"]), (&json!("a2"), &json!("Rohan")));
    for ask in ["replace", "remove", "confirm"] {
        let late = write(json!({ "change": ask, "line": "a1", "text": "Works from Pune" })).await.unwrap_err();
        assert_eq!(late, "Line a1 was changed or removed. Read About me again.");
    }
    let codex = w.connect(&w.me, "Codex", "write");
    w.tool(&codex, "about_me_write", json!({ "change": "confirm", "line": "a2" })).await.unwrap();
    let line = page(&w, &me)["lines"][0].clone();
    assert_eq!((&line["writtenBy"], &line["confirmedBy"]), (&json!("Rohan"), &json!("Codex via Rohan")));
    w.tool(&codex, "about_me_write", json!({ "change": "remove", "line": "a2" })).await.unwrap();
    assert_eq!(page(&w, &me)["lines"], json!([]));

    let told: Vec<_> = changes(&w, &me)
        .iter()
        .map(|c| (c["kind"].clone(), c["by"].clone(), c.get("before").cloned(), c.get("after").cloned()))
        .collect();
    let (delhi, goa) = (Some(json!("Works from Delhi")), Some(json!("Works from Goa")));
    let (claude, codex, rohan) = (json!("Claude via Rohan"), json!("Codex via Rohan"), json!("Rohan"));
    let expected = [
        (json!("remove"), codex.clone(), goa.clone(), None),
        (json!("confirm"), codex, goa.clone(), goa.clone()),
        (json!("replace"), rohan, delhi.clone(), goa),
        (json!("confirm"), claude.clone(), delhi.clone(), delhi.clone()),
        (json!("add"), claude, None, delhi),
    ];
    assert_eq!(told, expected);
}

#[tokio::test]
async fn an_ai_is_told_what_a_change_needs() {
    let w = World::new("about-ask");
    let claude = w.connect(&w.me, "Claude", "write");
    for (args, told) in [
        (json!({ "change": "add" }), "text is required"),
        (json!({ "change": "add", "text": " \n " }), "text is required"),
        (json!({ "change": "remove" }), "line is required: the id of the line, like a3"),
        (json!({ "change": "forget", "line": "a1" }), "change must be add, replace, remove or confirm; got \"forget\""),
    ] {
        assert_eq!(w.tool(&claude, "about_me_write", args).await.unwrap_err(), told);
    }
    // A connection that only reads is refused before the page is reached.
    let reader = w.connect(&w.me, "Reader", "read");
    let args = json!({ "change": "add", "text": "Likes tea" });
    assert_eq!(
        crate::functions::agent_dispatch::tests::mcp_tool(&w.app, &reader, None, "about_me_write", args).await.0,
        403
    );
    assert_eq!(page(&w, &w.owner)["lines"], json!([]));
}

#[test]
fn every_kind_of_change_can_be_undone_until_that_line_changes_again() {
    let w = World::new("about-undo");
    let me = &w.owner;
    for text in ["One", "Two", "Three"] {
        add(&w, me, text);
    }
    // A removed line goes back to where it was.
    change(&w, me, json!({ "change": "remove", "line": "a2" }));
    undo(&w, me, &changes(&w, me)[0]);
    assert_eq!(texts(&page(&w, me)), ["One", "Two", "Three"]);
    // Undoing is a change too, and can be undone.
    let last = changes(&w, me)[0].clone();
    assert_eq!((&last["kind"], &last["after"]), (&json!("undo"), &json!("Two")));
    undo(&w, me, &last);
    assert_eq!(texts(&page(&w, me)), ["One", "Three"]);

    change(&w, me, json!({ "change": "replace", "line": "a1", "text": "Uno" }));
    let replaced = changes(&w, me)[0].clone();
    change(&w, me, json!({ "change": "replace", "line": "a4", "text": "Eins" }));
    let stale = changes(&w, me).into_iter().find(|c| c["id"] == replaced["id"]).unwrap();
    assert_eq!(stale["canUndo"], false);
    let refused = w.refused(me, "aboutMe:undo", json!({ "id": replaced["id"] }));
    assert!(refused.contains("changed since"), "{refused}");
    undo(&w, me, &changes(&w, me)[0]);
    undo(&w, me, &replaced);
    assert_eq!(texts(&page(&w, me)), ["One", "Three"]);

    // Taking back a confirmation leaves a later one alone.
    let user = user_of(&w, &w.me);
    age(&w, &user, 100.0 * 86_400_000.0);
    change(&w, me, json!({ "change": "confirm", "line": "a1" }));
    let first = changes(&w, me)[0].clone();
    assert_eq!(page(&w, me)["lines"][0]["old"], false);
    undo(&w, me, &first);
    assert_eq!(page(&w, me)["lines"][0]["old"], true);
    assert!(w.refused(me, "aboutMe:undo", json!({ "id": first["id"] })).contains("changed since"));

    // Nobody else can undo it, or learn that it is there.
    let (priya, _) = w.join("priya");
    let last = changes(&w, me)[0].clone();
    let missing = krnl_core::new_id(Table::AboutChanges);
    let theirs = w.refused(&priya, "aboutMe:undo", json!({ "id": last["id"] }));
    assert_eq!(theirs, w.refused(&priya, "aboutMe:undo", json!({ "id": missing })));
}

#[tokio::test]
async fn in_suggest_mode_an_ais_change_waits_for_its_person() {
    let w = World::new("about-suggest");
    let me = w.owner.clone();
    add(&w, &me, "Uses Figma");
    w.ok(&me, "aboutMe:setMode", json!({ "mode": "suggest" }));
    let claude = w.connect(&w.me, "Claude", "write");
    let write = |args: Value| w.tool(&claude, "about_me_write", args);
    for _ in 0..2 {
        let said = write(json!({ "change": "add", "text": "Likes tea" })).await.unwrap();
        assert_eq!(said["saved"], false, "{said}");
    }
    write(json!({ "change": "replace", "line": "a1", "text": "Uses Penpot" })).await.unwrap();
    let got = page(&w, &me);
    assert_eq!(texts(&got), ["Uses Figma"]);
    // Asked twice, it waits once.
    let waiting = got["waiting"].as_array().unwrap().clone();
    assert_eq!(waiting.len(), 2);
    assert_eq!((&waiting[0]["after"], &waiting[0]["by"]), (&json!("Likes tea"), &json!("Claude via Rohan")));
    assert_eq!(changes(&w, &me).len(), 1, "what waits is not history yet");
    let seen = w.tool(&claude, "about_me", json!({})).await.unwrap();
    assert_eq!(
        (&seen["changes"], &seen["waiting"][1]["after"]),
        (&json!("wait for the person's approval"), &json!("Uses Penpot"))
    );

    w.ok(&me, "aboutMe:decide", json!({ "id": waiting[0]["id"], "approve": true }));
    w.ok(&me, "aboutMe:decide", json!({ "id": waiting[1]["id"], "approve": false }));
    let got = page(&w, &me);
    assert_eq!((texts(&got), &got["waiting"]), (vec!["Uses Figma", "Likes tea"], &json!([])));
    assert_eq!(
        (&got["lines"][1]["writtenBy"], &got["lines"][1]["confirmedBy"]),
        (&json!("Claude via Rohan"), &json!("Rohan"))
    );
    let settled = changes(&w, &me);
    assert!(settled.iter().any(|c| c["state"] == "declined" && c["canUndo"] == false));
    assert!(w
        .refused(&me, "aboutMe:decide", json!({ "id": waiting[1]["id"], "approve": true }))
        .contains("No such change"));

    // The person's own changes never wait. One can overtake a suggestion.
    write(json!({ "change": "remove", "line": "a1" })).await.unwrap();
    change(&w, &me, json!({ "change": "replace", "line": "a1", "text": "Uses Sketch" }));
    let late = page(&w, &me)["waiting"][0]["id"].clone();
    assert!(w.refused(&me, "aboutMe:decide", json!({ "id": late, "approve": true })).contains("changed or removed"));
    w.ok(&me, "aboutMe:decide", json!({ "id": late, "approve": false }));

    for i in 0..WAITING {
        write(json!({ "change": "add", "text": format!("Fact {i}") })).await.unwrap();
    }
    let full = write(json!({ "change": "add", "text": "One more" })).await.unwrap_err();
    assert_eq!(full, "20 suggestions already wait for this person. Ask them to look first.");

    w.ok(&me, "aboutMe:setMode", json!({ "mode": "read" }));
    let refused = write(json!({ "change": "confirm", "line": "a2" })).await.unwrap_err();
    assert_eq!(refused, "This person keeps About me themselves. AIs can read it but not change it.");
    add(&w, &me, "Reads on trains");
}

#[tokio::test]
async fn a_private_page_is_read_by_its_person_and_their_own_ais_only() {
    let w = World::new("about-private");
    let me = w.owner.clone();
    add(&w, &me, SECRET);
    let (priya, priya_id) = w.join("priya");
    let (admin, admin_id) = w.join("admin");
    w.patch(Table::Members, &admin_id, json!({ "role": "admin" }));
    let claude = w.connect(&w.me, "Claude", "read");
    assert_eq!(w.tool(&claude, "about_me", json!({})).await.unwrap()["lines"][0]["text"], SECRET);

    for (who, id) in [(&priya, &priya_id), (&admin, &admin_id)] {
        let theirs = w.connect(id, "Claude", "write");
        let mut told = vec![
            w.ok(who, "aboutMe:ofMember", json!({ "memberId": w.me })),
            page(&w, who),
            json!(changes(&w, who)),
            w.ok(who, "search:all", json!({ "workspaceId": w.ws, "q": "cello" })),
            w.tool(&theirs, "brief", json!({})).await.unwrap(),
            w.tool(&theirs, "knowledge_search", json!({ "query": "cello" })).await.unwrap(),
        ];
        assert_eq!(told[0], Value::Null);
        // Refusals say the same of a private page, an empty one and someone who does not exist.
        let refusal = |name: &str| format!("Nobody called \"{name}\" shares an About me page with this workspace");
        for name in ["Rohan", "Priya", "Nobody"] {
            let args = json!({ "member": name });
            assert_eq!(w.tool(&theirs, "about_me", args).await.unwrap_err(), refusal(name));
        }
        if *id == admin_id {
            let plan = w.ok(who, "exports:plan", json!({ "workspaceId": w.ws }));
            for table in plan["tables"].as_array().unwrap() {
                assert!(!["aboutPages", "aboutChanges"].contains(&table.as_str().unwrap()));
            }
            assert!(plan["skipped"].to_string().contains("aboutPages"), "{plan}");
            for table in ["aboutPages", "aboutChanges"] {
                w.refused(who, "exports:page", json!({ "workspaceId": w.ws, "table": table, "cursor": null }));
            }
        }
        let mine = w.ok(who, "exports:personalPlan", json!({}));
        for table in mine["tables"].as_array().unwrap() {
            told.push(w.ok(who, "exports:personalPage", json!({ "table": table, "cursor": null })));
        }
        let told = json!(told).to_string();
        assert!(!told.contains("cello"), "{told}");
    }
}

#[tokio::test]
async fn a_shared_page_is_read_by_that_workspaces_members_and_written_by_nobody_else() {
    let w = World::new("about-shared");
    let me = w.owner.clone();
    add(&w, &me, "Mornings are for deep work");
    let (priya, priya_id) = w.join("priya");
    let of_me = json!({ "memberId": w.me });
    let sharing = |who: &Identity| w.ok(who, "aboutMe:shared", json!({ "workspaceId": w.ws }));
    assert_eq!(sharing(&priya), json!([]));
    w.ok(&me, "aboutMe:share", json!({ "workspaceId": w.ws, "shared": true }));
    assert_eq!(page(&w, &me)["sharedWith"], json!([w.ws]));
    assert_eq!(sharing(&priya), json!([{ "memberId": w.me, "name": "Rohan" }]));
    // Nobody is told about their own page, or about an empty one.
    w.ok(&priya, "aboutMe:share", json!({ "workspaceId": w.ws, "shared": true }));
    assert_eq!(sharing(&me), json!([]));
    let shown = w.ok(&priya, "aboutMe:ofMember", of_me.clone());
    assert_eq!((&shown["name"], &shown["lines"][0]["text"]), (&json!("Rohan"), &json!("Mornings are for deep work")));
    // How they work, but not the ids, the authors, the settings or the history.
    assert_eq!(shown["lines"][0].as_object().unwrap().keys().collect::<Vec<_>>(), ["confirmedAt", "old", "text"]);
    assert_eq!(shown.as_object().unwrap().len(), 2);
    let theirs = w.connect(&priya_id, "Claude", "write");
    let read = w.tool(&theirs, "about_me", json!({ "member": "rohan" })).await.unwrap();
    assert_eq!(read["lines"][0]["text"], "Mornings are for deep work");
    // Priya's AI writes Priya's page, whatever line it names.
    let refused = w.tool(&theirs, "about_me_write", json!({ "change": "remove", "line": "a1" })).await.unwrap_err();
    assert_eq!(refused, "Line a1 was changed or removed. Read About me again.");
    assert_eq!(texts(&page(&w, &me)).len(), 1);

    // Not guests, not agents, not someone outside, and not another workspace of theirs.
    let (guest, guest_id) = w.join("guest");
    w.patch(Table::Members, &guest_id, json!({ "role": "guest" }));
    assert_eq!(w.ok(&guest, "aboutMe:ofMember", of_me.clone()), Value::Null);
    assert_eq!(sharing(&guest), json!([]));
    let (stranger, stranger_id) = w.join("stranger");
    w.patch(Table::Members, &stranger_id, json!({ "removed": true }));
    assert_eq!(w.ok(&stranger, "aboutMe:ofMember", of_me.clone()), Value::Null);
    assert_eq!(sharing(&stranger), json!([]));
    let agent = w.add_agent("Scout");
    let agent = w.app.store.read(|r| r.get(Table::Members, &agent)).unwrap().unwrap();
    let ctx = crate::rpc::Ctx::new(&w.app, &w.owner);
    for args in [json!({}), json!({ "member": "Rohan" })] {
        let asked = w.app.store.read(|r| Ok(tool_read(&ctx, r, &agent, args.as_object().unwrap()).is_err())).unwrap();
        assert!(asked, "an agent account read a page with {args}");
    }
    let other = w.ok(&priya, "workspaces:create", json!({ "name": "Elsewhere" }));
    let mine = w.app.store.read(|r| r.get(Table::Members, &w.me)).unwrap().unwrap();
    let there = w.put(
        Table::Members,
        json!({ "workspaceId": other, "kind": "human", "userId": mine["userId"], "name": "Rohan", "role": "member" }),
    );
    assert_eq!(w.ok(&priya, "aboutMe:ofMember", json!({ "memberId": there })), Value::Null);

    // A page whose account is being deleted is hidden at once.
    let user = user_of(&w, &w.me);
    w.patch(Table::Users, &user, json!({ "deletion": { "at": now_ms() + 1.0 } }));
    assert_eq!(w.ok(&priya, "aboutMe:ofMember", of_me.clone()), Value::Null);
    w.patch(Table::Users, &user, json!({ "deletion": null }));

    w.ok(&me, "aboutMe:share", json!({ "workspaceId": w.ws, "shared": false }));
    assert_eq!(w.ok(&priya, "aboutMe:ofMember", of_me), Value::Null);
}

#[test]
fn sharing_ends_when_the_person_leaves() {
    let w = World::new("about-leave");
    let (priya, priya_id) = w.join("priya");
    add(&w, &priya, "Prefers calls to chat");
    w.ok(&priya, "aboutMe:share", json!({ "workspaceId": w.ws, "shared": true }));
    let of_priya = json!({ "memberId": priya_id });
    assert!(w.ok(&w.owner, "aboutMe:ofMember", of_priya.clone()).is_object());
    w.ok(&w.owner, "members:remove", json!({ "memberId": priya_id }));
    assert_eq!(w.ok(&w.owner, "aboutMe:ofMember", of_priya.clone()), Value::Null);
    // Let back in, she starts private again.
    w.patch(Table::Members, &priya_id, json!({ "removed": null }));
    assert_eq!(w.ok(&w.owner, "aboutMe:ofMember", of_priya), Value::Null);
    let hers = page(&w, &priya);
    assert_eq!((texts(&hers), &hers["sharedWith"]), (vec!["Prefers calls to chat"], &json!([])));
    // Nobody shares a page with a workspace they are not in.
    let elsewhere = w.ok(&priya, "workspaces:create", json!({ "name": "Hers" }));
    w.refused(&w.owner, "aboutMe:share", json!({ "workspaceId": elsewhere, "shared": true }));
}

#[tokio::test]
async fn a_line_nobody_confirms_for_90_days_looks_old_and_stays() {
    const DAY: f64 = 86_400_000.0;
    let w = World::new("about-old");
    let me = w.owner.clone();
    add(&w, &me, "Uses a standing desk");
    let user = user_of(&w, &w.me);
    age(&w, &user, 90.0 * DAY - 60_000.0);
    assert_eq!(page(&w, &me)["lines"][0]["old"], false);
    age(&w, &user, 90.0 * DAY + 60_000.0);
    assert_eq!(page(&w, &me)["lines"][0]["old"], true);
    let claude = w.connect(&w.me, "Claude", "write");
    let brief = w.tool(&claude, "brief", json!({})).await.unwrap().as_str().unwrap().to_owned();
    assert!(brief.contains("- [a1] Uses a standing desk (old: last confirmed "), "{brief}");
    assert!(brief.contains("ask if it still holds"), "{brief}");
    w.tool(&claude, "about_me_write", json!({ "change": "confirm", "line": "a1" })).await.unwrap();
    let line = page(&w, &me)["lines"][0].clone();
    assert_eq!(
        (&line["old"], &line["writtenBy"], &line["confirmedBy"]),
        (&json!(false), &json!("Rohan"), &json!("Claude via Rohan"))
    );
    let brief = w.tool(&claude, "brief", json!({})).await.unwrap().as_str().unwrap().to_owned();
    assert!(brief.contains("- [a1] Uses a standing desk\n") && !brief.contains("(old"), "{brief}");
}

#[tokio::test]
async fn limits_count_characters_and_not_bytes() {
    let w = World::new("about-limits");
    let me = w.owner.clone();
    let claude = w.connect(&w.me, "Claude", "write");
    // An emoji is one character, two UTF-16 units and four bytes.
    let line = |i: usize, n: usize| format!("{}{}", char::from(b'a' + i as u8), "🎻".repeat(n - 1));
    let long = w.tool(&claude, "about_me_write", json!({ "change": "add", "text": line(0, 501) })).await.unwrap_err();
    assert_eq!(long, "That line is 501 characters; the limit is 500. Keep one fact to a line.");
    for i in 0..12 {
        let said = w.tool(&claude, "about_me_write", json!({ "change": "add", "text": line(i, 500) })).await.unwrap();
        assert_eq!(said["used"], 500 * (i + 1));
    }
    let full = w.tool(&claude, "about_me_write", json!({ "change": "add", "text": "x" })).await.unwrap_err();
    assert_eq!(
        full,
        "About me is full: this would make it 6001 characters and the limit is 6000. Remove, shorten or merge lines first."
    );
    // A full page is still sent whole, and can still be made shorter or confirmed.
    let brief = w.tool(&claude, "brief", json!({})).await.unwrap().as_str().unwrap().to_owned();
    assert_eq!(brief.matches('🎻').count(), 12 * 499);
    w.tool(&claude, "about_me_write", json!({ "change": "confirm", "line": "a1" })).await.unwrap();
    change(&w, &me, json!({ "change": "replace", "line": "a1", "text": "Short" }));
    add(&w, &me, &line(13, 400));

    let (priya, _) = w.join("priya");
    for i in 0..LINES {
        add(&w, &priya, &format!("Fact {i}"));
    }
    assert!(w.refused(&priya, "aboutMe:change", json!({ "change": "add", "text": "More" })).contains("100 lines"));
}

#[tokio::test]
async fn two_ais_writing_at_once_lose_nothing_and_never_overwrite_each_other() {
    let w = World::new("about-race");
    let me = w.owner.clone();
    let line = add(&w, &me, "Uses Vim");
    let (claude, codex) = (w.connect(&w.me, "Claude", "write"), w.connect(&w.me, "Codex", "write"));
    for i in 0..10 {
        let (a, b) = tokio::join!(
            w.tool(&claude, "about_me_write", json!({ "change": "add", "text": format!("Claude {i}") })),
            w.tool(&codex, "about_me_write", json!({ "change": "add", "text": format!("Codex {i}") })),
        );
        assert_ne!(a.unwrap()["line"], b.unwrap()["line"]);
    }
    assert_eq!(texts(&page(&w, &me)).len(), 21);
    let (a, b) = tokio::join!(
        w.tool(&claude, "about_me_write", json!({ "change": "replace", "line": line, "text": "Uses Emacs" })),
        w.tool(&codex, "about_me_write", json!({ "change": "replace", "line": line, "text": "Uses Zed" })),
    );
    let (won, lost) = if a.is_ok() { (a, b) } else { (b, a) };
    assert_eq!(lost.unwrap_err(), "Line a1 was changed or removed. Read About me again.");
    assert_eq!(texts(&page(&w, &me))[0], won.unwrap()["text"]);
}

#[test]
fn history_is_bounded_and_can_be_forgotten() {
    let w = World::new("about-history");
    let me = &w.owner;
    let line = add(&w, me, "password: hunter2");
    change(&w, me, json!({ "change": "remove", "line": line }));
    assert!(json!(changes(&w, me)).to_string().contains("hunter2"));
    assert_eq!(w.ok(me, "aboutMe:clearHistory", json!({})), json!(2));
    assert_eq!(w.app.store.read(|r| r.count(Table::AboutChanges, &[])).unwrap(), 0);

    let user = user_of(&w, &w.me);
    let line = add(&w, me, "Likes tea");
    w.app
        .store
        .write(|tx| {
            let kept = tx.first(Table::AboutChanges, &[])?.unwrap();
            for _ in 0..HISTORY + 5 {
                let mut copy = kept.clone();
                copy.retain(|k, _| !k.starts_with('_'));
                tx.insert(Table::AboutChanges, copy)?;
            }
            Ok(())
        })
        .unwrap();
    change(&w, me, json!({ "change": "confirm", "line": line }));
    let left = w.app.store.read(|r| r.count(Table::AboutChanges, &[("userId", json!(user))])).unwrap();
    assert_eq!(left, HISTORY);
    assert_eq!(changes(&w, me)[0]["kind"], "confirm", "the oldest go, not the newest");
}

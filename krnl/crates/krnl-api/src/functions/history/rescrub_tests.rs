//! hub/convex/historyRescrub.test.ts (KOB-62), test for test, through `World`: history saved before the
//! server took secrets out as text arrived (KOB-31) is cleaned by a job, and labels are cleaned as they
//! are written. The old rows are made here by writing them straight to the tables, as they were saved:
//! with the secret in them.
//!
//! - scripts/rescrub-history.ts (the command) is not ported: `sweep` walks the pages as it does, with its
//!   progress kept in memory rather than in a state file, and without its printed lines. The test made
//!   only of what it prints and of its state file ("the command prints counts and no text, title or id")
//!   is not here.
//! - A row's version is how many changes the store's change log holds for it, where today's test reads
//!   Postgres's `xmin`. The store makes a write of what a row already holds no write at all.
//! - Search (`withSearchIndex`) is not ported, so what it finds is not asked.

use std::collections::HashMap;

use krnl_core::Table;
use serde_json::{json, Value};

use super::redact::remove_secrets;
use super::rescrub::{rescrub_with_budget, RESCRUB_CHARS, RESCRUB_ROWS};
use super::tests::{assert_has, job, put_key, rows};
use crate::functions::world::{person, World};
use crate::Identity;

// Built from parts so that no whole token sits in this file for a secret scanner to find.
const GOOGLE: &str = concat!("ya29", ".a0AfH6SMBx1234567890abcdefghijklmnop");
const AWS: &str = concat!("wJalrXUtnFEMI/K7MDENG", "/bPxRfiCYEXAMPLEKEY");
const SECRETS: [&str; 4] = ["DB_PASS=hunter2", "the password is Tr0ub4dor&3", GOOGLE, AWS];
const PIECES: [&str; 4] = ["hunter2", "Tr0ub4dor", "a0AfH6SMBx", "K7MDENG"];
const CLEAN: &str = "The export drops the tax line, so the rounding happens before it is added.";

fn dirty(extra: &str) -> String {
    format!("Set {} and {} Token {} aws {} {extra}", SECRETS[0], SECRETS[1], SECRETS[2], SECRETS[3]).trim().to_owned()
}

struct Rw {
    w: World,
    rohit: Identity,
    rohit_id: String,
    priya_id: String,
    key: String,
}

fn world(name: &str) -> Rw {
    let w = World::new(name);
    let rohit = w.owner.clone();
    let priya = person("priya");
    w.ok(&priya, "users:ensure", json!({}));
    let user_id = |who: &Identity| w.ok(who, "users:me", json!({}))["_id"].as_str().unwrap().to_owned();
    let (rohit_id, priya_id) = (user_id(&rohit), user_id(&priya));
    let key = format!("{name}-macbook");
    put_key(&w, &w.me.clone(), &key, json!({}));
    Rw { w, rohit, rohit_id, priya_id, key }
}

impl Rw {
    fn label_op(&self, body: Value) {
        let mut a = json!({ "tokenHash": self.key });
        for (k, v) in body.as_object().unwrap() {
            a[k] = v.clone();
        }
        job(&self.w, "history:labelOp", a).unwrap();
    }

    fn rescrub(&self, table: &str, cursor: Value, limit: f64) -> Value {
        job(&self.w, "history:rescrub", json!({ "table": table, "cursor": cursor, "limit": limit, "dryRun": true }))
            .unwrap()
    }
}

/// A session as it was stored: its fields as given, its map row, and messages with the given texts.
fn store(w: &Rw, user_id: &str, source_id: &str, fields: Value, texts: &[String]) -> (String, Vec<String>) {
    let title = fields.get("title").and_then(Value::as_str).unwrap_or("Fix the invoice export").to_owned();
    let mut row = json!({ "userId": user_id, "source": "claude", "sourceId": source_id, "title": title,
                          "project": "billing", "startedAt": 1, "endedAt": 1 + texts.len(), "messageCount": texts.len(),
                          "searchText": title });
    for (k, v) in fields.as_object().unwrap() {
        row[k] = v.clone();
    }
    let session_id = w.w.put(Table::HistorySessions, row);
    let message_ids = texts
        .iter()
        .enumerate()
        .map(|(seq, text)| {
            let role = if seq % 2 == 1 { "assistant" } else { "user" };
            w.w.put(
                Table::HistoryMessages,
                json!({ "userId": user_id, "sessionId": session_id, "seq": seq, "role": role, "at": 1 + seq,
                        "text": text, "project": "billing", "source": "claude" }),
            )
        })
        .collect();
    let session = get(w, Table::HistorySessions, &session_id);
    let name = session.get("heading").unwrap_or(&session["title"]).as_str().unwrap();
    let mut node = json!({ "userId": user_id, "sessionId": session_id, "title": name.chars().take(80).collect::<String>(),
                           "project": "billing", "source": "claude", "endedAt": session["endedAt"], "messages": texts.len() });
    for f in ["topic", "kind", "outcome"] {
        if let Some(v) = session.get(f) {
            node[f] = v.clone();
        }
    }
    w.w.put(Table::HistoryNodes, node);
    (session_id, message_ids)
}

fn get(w: &Rw, table: Table, id: &str) -> Value {
    rows(&w.w, table).into_iter().find(|r| r["_id"] == id).unwrap()
}

fn of_session(w: &Rw, table: Table, session_id: &str) -> Vec<Value> {
    rows(&w.w, table).into_iter().filter(|r| r["sessionId"] == session_id).collect()
}

fn everything(w: &Rw) -> String {
    let tables = [Table::HistorySessions, Table::HistoryMessages, Table::HistoryItems, Table::HistoryNodes];
    json!(tables.map(|t| rows(&w.w, t))).to_string()
}

/// The version of each history row: how many changes the change log holds for it.
fn versions(w: &Rw) -> HashMap<String, i64> {
    let tables = [Table::HistoryItems, Table::HistoryMessages, Table::HistoryNodes, Table::HistorySessions];
    let numbers: Vec<String> = tables.iter().map(|t| t.number().to_string()).collect();
    let sql = format!("select id, count(*) from ops where tbl in ({}) group by id", numbers.join(", "));
    w.w.app
        .store
        .read(|r| {
            let mut stmt = r.conn().prepare(&sql)?;
            let found = stmt.query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?)))?;
            Ok(found.collect::<krnl_store::rusqlite::Result<HashMap<_, _>>>()?)
        })
        .unwrap()
}

#[derive(Clone, Debug, Default, PartialEq)]
struct Held {
    cursor: Option<String>,
    done: bool,
    scanned: u64,
    changed: u64,
    pages: u64,
}

const TABLES: [&str; 2] = ["historySessions", "historyMessages"];

/// The whole job, as the command runs it, with every page of every table counted. `progress` is what
/// the command keeps in its state file; `stop_after` pages, it stops as a command that dies would.
fn sweep_from(
    w: &Rw,
    page_size: u64,
    dry_run: bool,
    progress: &mut HashMap<&'static str, Held>,
    stop_after: Option<u64>,
) -> Option<HashMap<&'static str, Held>> {
    let mut pages = 0;
    for table in TABLES {
        let held = progress.entry(table).or_default();
        while !held.done {
            if stop_after.is_some_and(|n| pages >= n) {
                return None;
            }
            pages += 1;
            let a = json!({ "table": table, "cursor": held.cursor, "limit": page_size, "dryRun": dry_run });
            let page = job(&w.w, "history:rescrub", a).unwrap();
            held.scanned += page["scanned"].as_u64().unwrap();
            held.changed += page["changed"].as_u64().unwrap();
            held.pages += 1;
            held.cursor = page["nextCursor"].as_str().map(str::to_owned);
            held.done = held.cursor.is_none();
        }
    }
    Some(progress.clone())
}

fn sweep(w: &Rw, page_size: u64, dry_run: bool) -> HashMap<&'static str, Held> {
    sweep_from(w, page_size, dry_run, &mut HashMap::new(), None).unwrap()
}

/// (sessions changed, messages changed)
fn changed(totals: &HashMap<&'static str, Held>) -> (u64, u64) {
    (totals["historySessions"].changed, totals["historyMessages"].changed)
}

fn clean_of(saved: &str, pieces: &[&str]) {
    for piece in pieces {
        assert!(!saved.contains(piece), "{piece} is still there");
    }
}

#[test]
fn a_stored_message_holding_a_secret_is_cleaned_and_the_clean_ones_next_to_it_are_not_written() {
    let w = world("rescrub-one");
    let (_, message_ids) = store(&w, &w.rohit_id, "s1", json!({}), &[CLEAN.into(), dirty(""), CLEAN.into()]);
    let before = versions(&w);
    let totals = sweep(&w, 100, false);
    assert_eq!(changed(&totals), (0, 1));
    assert_eq!(totals["historyMessages"].scanned, 3);

    let saved: Vec<Value> = message_ids.iter().map(|id| get(&w, Table::HistoryMessages, id)).collect();
    clean_of(&json!(saved).to_string(), &PIECES);
    assert_eq!(saved[1]["text"], remove_secrets(&dirty("")).0);
    assert!(saved[1]["text"].as_str().unwrap().contains("DB_PASS=[redacted]"));
    assert_eq!(saved[0]["text"], CLEAN);
    // Only the one row was written again.
    let after = versions(&w);
    assert_eq!(after[&message_ids[0]], before[&message_ids[0]]);
    assert_eq!(after[&message_ids[2]], before[&message_ids[2]]);
    assert_ne!(after[&message_ids[1]], before[&message_ids[1]]);
}

#[test]
fn running_it_twice_changes_nothing_the_second_time() {
    let w = world("rescrub-twice");
    let labels = json!({ "title": "Deploy with DB_PASS=hunter2", "summary": format!("Used {}", SECRETS[1]), "topic": "Deploys" });
    store(&w, &w.rohit_id, "s1", labels, &[dirty(""), CLEAN.into()]);
    store(&w, &w.priya_id, "s2", json!({}), &[CLEAN.into(), dirty(" Again.")]);
    let first = sweep(&w, 100, false);
    assert_eq!(changed(&first), (1, 2));
    let settled = everything(&w);
    let versions_after_first = versions(&w);
    let second = sweep(&w, 100, false);
    assert_eq!(changed(&second), (0, 0));
    assert_eq!(second["historyMessages"].scanned, 4);
    assert_eq!(everything(&w), settled);
    assert_eq!(versions(&w), versions_after_first);
}

#[test]
fn a_session_whose_only_dirty_part_is_a_decision_is_cleaned_and_counted() {
    let w = world("rescrub-decision");
    let fine = json!({ "summary": "Fine", "topic": "Fine", "searchText": "Fix the invoice export · Fine · Fine" });
    let (session_id, _) = store(&w, &w.rohit_id, "s1", fine, &[CLEAN.into()]);
    let item = |text: &str| {
        w.w.put(
            Table::HistoryItems,
            json!({ "userId": w.rohit_id, "sessionId": session_id, "type": "decision", "seq": 0, "text": text,
                    "project": "billing", "at": 1 }),
        )
    };
    let bad = item(&format!("Use {}", SECRETS[1]));
    let good = item("Cap retries at three");
    let before = versions(&w);
    assert_eq!(changed(&sweep(&w, 100, false)), (1, 0));
    let after = versions(&w);
    assert_ne!(after[&bad], before[&bad]);
    assert_eq!(after[&good], before[&good]);
    // The session and its map row were clean and are left as they were.
    assert_eq!(after[&session_id], before[&session_id]);
    assert_eq!(get(&w, Table::HistoryItems, &bad)["text"], "Use the password is [redacted]");
}

#[test]
fn a_dry_run_counts_what_would_change_and_writes_nothing() {
    let w = world("rescrub-dry");
    let labels = json!({ "title": "Deploy with DB_PASS=hunter2", "heading": "Rotate DB_PASS=hunter2" });
    let (session_id, _) = store(&w, &w.rohit_id, "s1", labels, &[dirty(""), CLEAN.into()]);
    w.w.put(
        Table::HistoryItems,
        json!({ "userId": w.rohit_id, "sessionId": session_id, "type": "decision", "seq": 0,
                "text": format!("Use {}", SECRETS[1]), "project": "billing", "at": 1 }),
    );
    let stored = everything(&w);
    let before = versions(&w);
    let dry = sweep(&w, 100, true);
    assert_eq!(changed(&dry), (1, 1));
    assert_eq!(everything(&w), stored);
    assert_eq!(versions(&w), before);
    // (The command's "Dry run: nothing was written" line is the command's, which is not ported.)
    // The real run finds exactly what the dry run counted.
    assert_eq!(changed(&sweep(&w, 100, false)), changed(&dry));
    assert_ne!(everything(&w), stored);
}

#[test]
fn a_run_stopped_half_way_and_resumed_from_its_cursor_ends_where_one_run_does() {
    let w = world("rescrub-resume");
    let texts: Vec<String> =
        (0..9).map(|i| if i % 2 == 1 { dirty(&format!(" {i}")) } else { format!("{CLEAN} {i}") }).collect();
    store(&w, &w.rohit_id, "s1", json!({}), &texts);
    store(&w, &w.priya_id, "s2", json!({ "title": "Deploy with DB_PASS=hunter2" }), &texts[..5]);
    let expected = changed(&sweep(&w, 100, true));

    // Two rows at a time, and the command dies after four pages.
    let mut progress = HashMap::new();
    assert_eq!(sweep_from(&w, 2, false, &mut progress, Some(4)), None);
    assert!(progress.values().any(|t| !t.done));
    let left = rows(&w.w, Table::HistoryMessages);
    assert!(left.iter().any(|m| PIECES.iter().any(|p| m["text"].as_str().unwrap().contains(p))));
    // (That the state file is kept from other users is the command's, which is not ported.)

    let resumed = sweep_from(&w, 2, false, &mut progress, None).unwrap();
    assert_eq!(changed(&resumed), expected);
    // It carried on: the pages already done were not read again.
    assert_eq!(resumed["historyMessages"].scanned, texts.len() as u64 + 5);
    clean_of(&everything(&w), &PIECES);
}

#[test]
fn every_row_is_visited_once_whatever_the_page_size_across_people_tools_and_sessions() {
    let w = world("rescrub-every-row");
    // Session ids that would break a cursor made carelessly: quotes, bars, commas and brackets.
    let source_ids = ["s1", "s|2", "s\"3", "s,4", "s]5", "s6"];
    let (mut sessions, mut messages, mut dirty_messages) = (0u64, 0u64, 0u64);
    for (user, source) in [(&w.rohit_id, "claude"), (&w.rohit_id, "codex"), (&w.priya_id, "claude")] {
        for (n, source_id) in source_ids.iter().enumerate() {
            let texts: Vec<String> = (0..1 + (n + sessions as usize) % 5)
                .map(|i| if (i + n) % 3 == 0 { dirty(&format!(" {i}")) } else { format!("{CLEAN} {i}") })
                .collect();
            store(&w, user, source_id, json!({ "source": source }), &texts);
            sessions += 1;
            messages += texts.len() as u64;
            dirty_messages += texts
                .iter()
                .enumerate()
                .filter(|(i, t)| **t != format!("{CLEAN} {i}") && PIECES.iter().any(|p| t.contains(p)))
                .count() as u64;
        }
    }
    for page_size in [1, 2, 3, 7, 18, 19, 500] {
        let dry = sweep(&w, page_size, true);
        // A dry run counts a dirty row each time it is met, so a row skipped or read twice shows here.
        assert_eq!((dry["historyMessages"].scanned, dry["historyMessages"].changed), (messages, dirty_messages));
        assert_eq!((dry["historySessions"].scanned, dry["historySessions"].changed), (sessions, 0));
        assert_eq!(dry["historyMessages"].pages, messages / page_size.min(RESCRUB_ROWS as u64) + 1, "{page_size}");
    }
    let page = w.rescrub("historyMessages", Value::Null, 5.0);
    assert_eq!(page["scanned"], 5);
    assert!(!page["nextCursor"].is_null());
    let mut keys: Vec<&String> = page.as_object().unwrap().keys().collect();
    keys.sort();
    assert_eq!(keys, ["changed", "nextCursor", "scanned"]);
    // And a real run leaves nothing behind.
    sweep(&w, 4, false);
    clean_of(&everything(&w), &PIECES);
}

#[test]
fn a_page_stops_at_the_character_budget_and_always_reads_at_least_one_row() {
    assert_eq!(RESCRUB_CHARS, 4_000_000);
    const BUDGET: usize = 12;
    let w = world("rescrub-budget");
    let half = "🧾".repeat(3); // Six UTF-16 code units.
    let texts = [half.clone(), half.clone(), half.clone(), half, "x".repeat(BUDGET + 1)];
    let (session, _) = store(&w, &w.rohit_id, "s1", json!({}), &texts);
    let page = |cursor| {
        let args = json!({ "table": "historyMessages", "cursor": cursor, "limit": 100, "dryRun": true });
        w.w.app.store.write(|tx| Ok(rescrub_with_budget(tx, args, BUDGET)?)).unwrap()
    };

    let first = page(Value::Null);
    assert_eq!(first, json!({ "scanned": 2, "changed": 0, "nextCursor": json!([session, 1]).to_string() }));
    let second = page(first["nextCursor"].clone());
    assert_eq!(second, json!({ "scanned": 2, "changed": 0, "nextCursor": json!([session, 3]).to_string() }));
    let oversized = page(second["nextCursor"].clone());
    assert_eq!(oversized, json!({ "scanned": 1, "changed": 0, "nextCursor": json!([session, 4]).to_string() }));
    // A page that stops on the budget leaves the end for the next call to find.
    assert_eq!(page(oversized["nextCursor"].clone()), json!({ "scanned": 0, "changed": 0, "nextCursor": null }));

    assert_eq!(
        w.rescrub("historyMessages", Value::Null, 100.0),
        json!({ "scanned": 5, "changed": 0, "nextCursor": null })
    );
}

#[test]
fn a_page_never_holds_more_rows_than_the_cap_whatever_size_is_asked_for() {
    let w = world("rescrub-cap");
    let texts: Vec<String> = (0..RESCRUB_ROWS + 5).map(|i| format!("{CLEAN} {i}")).collect();
    store(&w, &w.rohit_id, "s1", json!({}), &texts);
    let page = w.rescrub("historyMessages", Value::Null, 100_000.0);
    assert_eq!(page["scanned"], RESCRUB_ROWS);
    assert_eq!(w.rescrub("historyMessages", page["nextCursor"].clone(), 0.0)["scanned"], 1);
}

#[test]
fn labels_already_stored_are_cleaned_the_title_and_every_label_of_a_session_its_map_row_its_search_text_and_its_decisions(
) {
    let w = world("rescrub-labels");
    let labels = [
        ("title", "Deploy with DB_PASS=hunter2".to_owned()),
        ("heading", format!("Rotate {GOOGLE}")),
        ("summary", format!("Used {} and {AWS}", SECRETS[1])),
        ("topic", "Deploys DB_PASS=hunter2".to_owned()),
        ("kind", "chore".to_owned()),
        ("outcome", "done".to_owned()),
    ];
    let search_text = labels.iter().map(|(_, v)| v.as_str()).collect::<Vec<_>>().join(" · ");
    let mut fields = json!({ "searchText": search_text });
    for (k, v) in &labels {
        fields[*k] = json!(v);
    }
    let (session_id, _) = store(&w, &w.rohit_id, "s1", fields, &[CLEAN.into(), CLEAN.into()]);
    let plain = json!({ "title": "Plain", "summary": "Nothing to hide", "topic": "Plain", "searchText": "Plain · Nothing to hide · Plain" });
    let (clean_session, clean_messages) = store(&w, &w.rohit_id, "s2", plain, &[CLEAN.into()]);
    w.w.put(
        Table::HistoryItems,
        json!({ "userId": w.rohit_id, "sessionId": session_id, "type": "decision", "seq": 0,
                "text": format!("Decided: {}", SECRETS[0]), "project": "billing", "topic": labels[3].1, "at": 1 }),
    );
    w.w.put(
        Table::HistoryItems,
        json!({ "userId": w.rohit_id, "sessionId": session_id, "type": "open", "seq": 1, "text": "Add a test",
                "project": "billing", "at": 2 }),
    );
    let before = versions(&w);
    let totals = sweep(&w, 100, false);
    assert_eq!(changed(&totals), (1, 0));

    let mut pieces = PIECES.to_vec();
    pieces.push("hunter2");
    clean_of(&everything(&w), &pieces);
    let session = get(&w, Table::HistorySessions, &session_id);
    let nodes = of_session(&w, Table::HistoryNodes, &session_id);
    assert_eq!(nodes.len(), 1);
    let items = of_session(&w, Table::HistoryItems, &session_id);
    assert_has(
        &session,
        json!({ "title": "Deploy with DB_PASS=[redacted]", "kind": "chore", "outcome": "done",
                "topic": "Deploys DB_PASS=[redacted]" }),
    );
    assert_eq!(session["heading"], "Rotate [redacted]");
    assert!(session["searchText"].as_str().unwrap().contains("DB_PASS=[redacted]"));
    assert_has(&nodes[0], json!({ "title": "Rotate [redacted]", "topic": "Deploys DB_PASS=[redacted]" }));
    let mut texts: Vec<&str> = items.iter().map(|i| i["text"].as_str().unwrap()).collect();
    texts.sort();
    assert_eq!(texts, ["Add a test", "Decided: DB_PASS=[redacted]"]);
    assert_eq!(items.iter().find(|i| i["type"] == "decision").unwrap()["topic"], "Deploys DB_PASS=[redacted]");
    // A session with nothing to take out keeps its rows as they were.
    let after = versions(&w);
    let untouched = of_session(&w, Table::HistoryNodes, &clean_session)[0]["_id"].as_str().unwrap().to_owned();
    for id in [clean_session, untouched].iter().chain(&clean_messages) {
        assert_eq!(after[id], before[id], "{id}");
    }
}

// ------------------------------------------------------------ labels, as they are written

fn written(over: Value) -> Value {
    let mut w = json!({ "source": "claude", "id": "s1", "count": 2,
                        "summary": format!("Deployed with {} then {}", SECRETS[0], SECRETS[1]),
                        "topic": format!("Deploys {GOOGLE}"),
                        "items": [{ "type": "decision", "seq": 0, "text": format!("Keep {} out of git", SECRETS[3]) },
                                  { "type": "open", "seq": 1, "text": "Rotate the key" }] });
    for (k, v) in over.as_object().unwrap() {
        w[k] = v.clone();
    }
    w
}

fn stored(w: &Rw) -> String {
    store(w, &w.rohit_id, "s1", json!({}), &[CLEAN.into(), CLEAN.into()]).0
}

/// The session, its map row and its decisions.
fn session_rows(w: &Rw, session_id: &str) -> (Value, Value, Vec<Value>) {
    let nodes = of_session(w, Table::HistoryNodes, session_id);
    assert_eq!(nodes.len(), 1);
    (get(w, Table::HistorySessions, session_id), nodes[0].clone(), of_session(w, Table::HistoryItems, session_id))
}

fn no_secrets(value: Value) {
    let text = value.to_string();
    for piece in PIECES.iter().chain(&["hunter2"]) {
        assert!(!text.contains(piece), "{piece}");
    }
    assert!(text.contains("[redacted]"));
}

#[test]
fn label_path_1_the_writer_the_summary_the_topic_and_the_text_of_each_decision_are_cleaned_when_written() {
    let w = world("rescrub-path-writer");
    let session_id = stored(&w);
    w.label_op(json!({ "op": "written", "written": [written(json!({}))] }));
    let (session, node, items) = session_rows(&w, &session_id);
    no_secrets(json!([session, node, items]));
    assert_eq!(session["summary"], "Deployed with DB_PASS=[redacted] then the password is [redacted]");
    assert_eq!(session["topic"], "Deploys [redacted]");
    assert_eq!(
        items.iter().map(|i| i["topic"].clone()).collect::<Vec<_>>(),
        ["Deploys [redacted]", "Deploys [redacted]"]
    );
    assert_eq!(items.iter().find(|i| i["type"] == "decision").unwrap()["text"], "Keep [redacted] out of git");
}

#[test]
fn label_path_2_the_judge_the_kind_the_outcome_and_the_topic_are_cleaned_when_written() {
    let w = world("rescrub-path-judge");
    let session_id = stored(&w);
    w.label_op(json!({ "op": "written", "written": [written(json!({ "summary": "Deployed.", "topic": "Deploys", "items": [] }))] }));
    w.label_op(json!({ "op": "judged", "judged": [{
        "source": "claude", "id": "s1", "kind": format!("ops {}", SECRETS[0]), "outcome": format!("done {GOOGLE}"),
        "topic": format!("Deploys {}", SECRETS[0]), "conf": { "kind": 0.9, "outcome": 0.9, "topic": 0.9 }, "items": [] }] }));
    let (session, node, _) = session_rows(&w, &session_id);
    no_secrets(json!([session, node]));
    assert_has(
        &session,
        json!({ "kind": "ops DB_PASS=[redacted]", "outcome": "done [redacted]", "topic": "Deploys DB_PASS=[redacted]" }),
    );
    assert!(session["searchText"].as_str().unwrap().contains("ops DB_PASS=[redacted]"));
}

#[test]
fn label_path_2_the_judge_the_topic_its_decisions_carry_is_cleaned_too() {
    let w = world("rescrub-path-judge-items");
    let session_id = stored(&w);
    w.label_op(json!({ "op": "written", "written": [written(json!({ "summary": "Deployed.", "topic": "Deploys" }))] }));
    let (_, _, items) = session_rows(&w, &session_id);
    let judged_items: Vec<Value> = items.iter().map(|i| json!({ "id": i["_id"], "conf": 0.9 })).collect();
    w.label_op(json!({ "op": "judged", "judged": [{
        "source": "claude", "id": "s1", "kind": "ops", "outcome": "done", "topic": format!("Deploys {}", SECRETS[0]),
        "conf": { "kind": 0.9, "outcome": 0.9, "topic": 0.9 }, "items": judged_items }] }));
    no_secrets(json!(session_rows(&w, &session_id).2));
}

#[test]
fn label_path_3_the_grouping_the_topic_and_the_heading_are_cleaned_when_written() {
    let w = world("rescrub-path-grouping");
    let session_id = stored(&w);
    w.label_op(json!({ "op": "written", "written": [written(json!({ "summary": "Deployed.", "topic": "Deploys" }))] }));
    w.label_op(json!({ "op": "retopic", "retopic": [{
        "source": "claude", "id": "s1", "topic": format!("Deploys {}", SECRETS[0]),
        "heading": format!("Rotate {GOOGLE} and {}", SECRETS[1]) }] }));
    let (session, node, items) = session_rows(&w, &session_id);
    no_secrets(json!([session, node, items]));
    assert_eq!(session["heading"], "Rotate [redacted] and the password is [redacted]");
    assert_eq!(session["topic"], "Deploys DB_PASS=[redacted]");
    assert_eq!(node["title"], "Rotate [redacted] and the password is [redacted]");
}

#[test]
fn a_key_is_taken_out_of_a_label_before_the_label_is_cut_to_length_not_after() {
    let w = world("rescrub-cut");
    let session_id = stored(&w);
    // The key starts 50 characters in and the topic is cut at 60: a cut first would leave ten characters of it.
    let topic = format!("{:<50}{GOOGLE}", "Deploy to staging and check it first.");
    let lead = "x ".repeat(295);
    w.label_op(json!({ "op": "written", "written": [written(json!({ "summary": format!("{lead}{GOOGLE}"), "topic": topic, "items": [] }))] }));
    let (session, _, _) = session_rows(&w, &session_id);
    assert_eq!(session["topic"], format!("{}[redacted]", &topic[..50]));
    assert_eq!(session["summary"], format!("{lead}[redacted]"));
    assert!(!session.to_string().contains("ya29"));
}

#[test]
fn the_browser_import_and_the_device_import_still_clean_titles_and_messages_through_the_same_call() {
    let w = world("rescrub-browser");
    let session = json!({ "source": "claude.ai", "id": "c1", "title": "Deploy with DB_PASS=hunter2", "startedAt": 1, "from": 0,
                          "messages": [{ "role": "user", "at": 1, "text": dirty("") }] });
    w.w.ok(&w.rohit, "historyWeb:ingestMine", json!({ "sessions": [session] }));
    clean_of(&everything(&w), &PIECES);
    // And there is nothing left for the job to do.
    assert_eq!(changed(&sweep(&w, 100, true)), (0, 0));
}

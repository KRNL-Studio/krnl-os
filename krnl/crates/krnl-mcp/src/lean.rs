//! An AI pays for every word of an answer. This leaves out of the longest ones what it reads nothing from: a
//! second copy, an id beside the key that every tool takes, a field that is empty. Only what goes to an AI is made
//! lean. A script that calls the agent API itself gets the whole answer, as before.

use serde_json::{Map, Value};

/// An action's answer as an AI is given it.
pub fn lean(action: &str, mut answer: Value) -> Value {
    match action {
        "issues" => each_in(&mut answer, "issues", issue),
        "checkin" => {
            each_in(&mut answer, "yourIssues", issue);
            each_in(&mut answer, "waiting", waiting);
        }
        "messages" => each(&mut answer, message),
        "thread" => {
            each(&mut answer, message);
            // Every reply is in the thread that was asked for, and so in its channel.
            for reply in answer.as_array_mut().into_iter().flatten().skip(1).filter_map(Value::as_object_mut) {
                reply.remove("thread");
                reply.remove("where");
            }
        }
        "inbox" => each_in(&mut answer, "messages", message),
        "channels" => {
            each_in(&mut answer, "channels", without_empty);
            each_in(&mut answer, "threads", message);
        }
        "docs_page" => library(&mut answer),
        // The project is in the address of each.
        "knowledge_search" => each_in(&mut answer, "results", |hit| {
            hit.remove("projectId");
            hit.remove("folderId");
        }),
        "db_query" => each_in(&mut answer, "rows", |row| {
            for k in ["errors", "relations"] {
                if row.get(k).is_some_and(empty) {
                    row.remove(k);
                }
            }
            let relations = row.get_mut("relations").and_then(Value::as_object_mut);
            relations.into_iter().flat_map(Map::values_mut).filter_map(Value::as_object_mut).for_each(relation);
        }),
        _ => {}
    }
    answer
}

fn each(list: &mut Value, f: impl Fn(&mut Map<String, Value>)) {
    list.as_array_mut().into_iter().flatten().filter_map(Value::as_object_mut).for_each(f);
}

fn each_in(answer: &mut Value, list: &str, f: impl Fn(&mut Map<String, Value>)) {
    if let Some(list) = answer.get_mut(list) {
        each(list, f);
    }
}

fn empty(v: &Value) -> bool {
    match v {
        Value::Null => true,
        Value::Array(a) => a.is_empty(),
        Value::Object(o) => o.is_empty(),
        _ => false,
    }
}

fn without_empty(o: &mut Map<String, Value>) {
    o.retain(|_, v| !empty(v));
}

/// An issue in a list. A new description takes the revision from reading the issue, which the list does not give.
fn issue(i: &mut Map<String, Value>) {
    without_empty(i);
    if i.contains_key("key") {
        i.remove("id");
    }
    i.remove("description_revision");
    if i.get("priority").and_then(Value::as_f64) == Some(0.0) {
        i.remove("priority");
    }
}

/// A message. One that starts a thread has the thread's id, and most are notes.
fn message(m: &mut Map<String, Value>) {
    without_empty(m);
    if m.get("thread") == m.get("id") {
        m.remove("thread");
    }
    if m.get("kind").is_some_and(|k| k == "note") {
        m.remove("kind");
    }
}

/// The rows one cell links to. The schema names their database, so an id finds each of them without its address.
/// How many are hidden, and that none may be seen, are said only when they are so.
fn relation(cell: &mut Map<String, Value>) {
    if let Some(rows) = cell.get_mut("rows") {
        each(rows, |row| {
            row.remove("href");
        });
    }
    if cell.get("hidden").and_then(Value::as_f64) == Some(0.0) {
        cell.remove("hidden");
    }
    if cell.get("available") == Some(&Value::Bool(true)) {
        cell.remove("available");
    }
}

/// Something waiting for an agent. Its title names the issue it is about.
fn waiting(w: &mut Map<String, Value>) {
    if let Some(m) = w.get_mut("message").and_then(Value::as_object_mut) {
        message(m);
    }
    let named = w.get("title").and_then(Value::as_str).map(str::to_owned).unwrap_or_default();
    if let Some(i) = w.get_mut("issue").and_then(Value::as_object_mut) {
        issue(i);
        if i.get("title").and_then(Value::as_str).is_some_and(|title| named.ends_with(title)) {
            i.remove("title");
        }
    }
}

/// The library's list, which gives every page twice and says who and when in the store's own words.
fn library(answer: &mut Value) {
    let Some(o) = answer.as_object_mut().filter(|o| o.contains_key("documents")) else { return };
    o.remove("page");
    o.remove("continueCursor");
    each(&mut o["documents"], |d| {
        without_empty(d);
        for k in ["_id", "_creationTime", "workspaceId", "createdBy"] {
            d.remove(k);
        }
        if d.contains_key("updatedByLabel") {
            d.remove("updatedBy");
        }
        if d.get("shownStatus") == d.get("status") {
            d.remove("shownStatus");
        }
        if d.get("archived") == Some(&Value::Bool(false)) {
            d.remove("archived");
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// Each answer as the core gives it, and as an AI reads it.
    #[test]
    fn an_ai_is_given_each_thing_once_and_nothing_empty() {
        let cases = [
            (
                "issues",
                json!({ "issues": [
                    { "id": "k1", "key": "WEB-2", "title": "Fix it", "status": "todo", "project": "Web", "assignee": "codex@laptop", "priority": 0, "labels": [], "description_revision": 3 },
                    { "id": "k2", "title": "No key", "status": "todo", "priority": 1, "labels": ["bug"], "due": null },
                ], "nextCursor": null }),
                json!({ "issues": [
                    { "key": "WEB-2", "title": "Fix it", "status": "todo", "project": "Web", "assignee": "codex@laptop" },
                    { "id": "k2", "title": "No key", "status": "todo", "priority": 1, "labels": ["bug"] },
                ], "nextCursor": null }),
            ),
            (
                "checkin",
                json!({ "you": "codex@laptop", "waiting": [
                    { "id": "n1", "kind": "comment", "title": "WEB-2 Fix it", "text": "Done?", "issue": { "id": "k1", "key": "WEB-2", "title": "Fix it", "status": "todo", "priority": 2 } },
                    { "id": "n2", "kind": "mention", "title": "Ana mentioned you", "message": { "id": "m1", "thread": "m1", "kind": "note", "text": "Look" } },
                ], "yourIssues": [{ "id": "k1", "key": "WEB-2", "title": "Fix it", "status": "todo", "priority": 2 }] }),
                json!({ "you": "codex@laptop", "waiting": [
                    { "id": "n1", "kind": "comment", "title": "WEB-2 Fix it", "text": "Done?", "issue": { "key": "WEB-2", "status": "todo", "priority": 2 } },
                    { "id": "n2", "kind": "mention", "title": "Ana mentioned you", "message": { "id": "m1", "text": "Look" } },
                ], "yourIssues": [{ "key": "WEB-2", "title": "Fix it", "status": "todo", "priority": 2 }] }),
            ),
            (
                "messages",
                json!([
                    { "id": "m1", "thread": "m1", "kind": "note", "text": "Hello", "where": "Web #general" },
                    { "id": "m2", "thread": "m1", "kind": "question", "text": "Why?", "where": "Web #general" },
                ]),
                json!([
                    { "id": "m1", "text": "Hello", "where": "Web #general" },
                    { "id": "m2", "thread": "m1", "kind": "question", "text": "Why?", "where": "Web #general" },
                ]),
            ),
            (
                "thread",
                json!([
                    { "id": "m1", "thread": "m1", "kind": "note", "text": "Hello", "where": "Web #general", "replies": 1 },
                    { "id": "m2", "thread": "m1", "kind": "result", "text": "Done", "where": "Web #general" },
                ]),
                json!([
                    { "id": "m1", "text": "Hello", "where": "Web #general", "replies": 1 },
                    { "id": "m2", "kind": "result", "text": "Done" },
                ]),
            ),
            (
                "channels",
                json!({ "channels": [{ "channel_id": "c1", "name": "general", "folderId": null, "projectId": null }], "threads": [] }),
                json!({ "channels": [{ "channel_id": "c1", "name": "general" }], "threads": [] }),
            ),
            (
                "docs_page",
                json!({
                    "page": [{ "_id": "d1", "title": "Plan" }],
                    "documents": [{ "_id": "d1", "id": "d1", "_creationTime": 1, "workspaceId": "w", "projectId": "p", "title": "Plan", "excerpt": "We", "archived": false, "status": "draft", "shownStatus": "draft", "revision": 4, "createdBy": "u", "updatedBy": "u", "updatedByLabel": "Ana", "updatedAt": 2 }],
                    "isDone": false, "continueCursor": "c", "nextCursor": "c",
                }),
                json!({
                    "documents": [{ "id": "d1", "projectId": "p", "title": "Plan", "excerpt": "We", "status": "draft", "revision": 4, "updatedByLabel": "Ana", "updatedAt": 2 }],
                    "isDone": false, "nextCursor": "c",
                }),
            ),
            (
                "db_query",
                json!({ "rows": [{ "id": "r1", "values": { "Name": "One", "Status": null }, "errors": {}, "relations": {} }], "total": 1 }),
                // A blank cell is an answer, so it stays.
                json!({ "rows": [{ "id": "r1", "values": { "Name": "One", "Status": null } }], "total": 1 }),
            ),
            (
                "db_query",
                json!({ "rows": [{ "id": "r1", "values": { "Project": ["p1"] }, "relations": {
                    "Project": { "rows": [{ "id": "p1", "title": "Site", "href": "/databases/d?row=p1" }], "hidden": 0, "available": true },
                    "Unlinked": { "rows": [], "hidden": 0, "available": true },
                    "Partly hidden": { "rows": [{ "id": "p2", "title": "App", "href": "/databases/d?row=p2" }], "hidden": 2, "available": true },
                    "Unavailable": { "rows": [], "hidden": 1, "available": false },
                } }] }),
                // What is withheld is still said.
                json!({ "rows": [{ "id": "r1", "values": { "Project": ["p1"] }, "relations": {
                    "Project": { "rows": [{ "id": "p1", "title": "Site" }] },
                    "Unlinked": { "rows": [] },
                    "Partly hidden": { "rows": [{ "id": "p2", "title": "App" }], "hidden": 2 },
                    "Unavailable": { "rows": [], "hidden": 1, "available": false },
                } }] }),
            ),
        ];
        for (action, whole, short) in cases {
            assert_eq!(lean(action, whole), short, "{action}");
        }
    }

    /// An answer of another shape (a refusal, a string, a list where there was none) goes through as it is.
    #[test]
    fn an_answer_it_does_not_know_is_left_alone() {
        for action in [
            "issues",
            "checkin",
            "messages",
            "thread",
            "inbox",
            "channels",
            "docs_page",
            "knowledge_search",
            "db_query",
            "issue",
        ] {
            for answer in [json!({ "note": "nothing", "id": "x" }), json!("words"), json!([]), Value::Null] {
                assert_eq!(lean(action, answer.clone()), answer, "{action}");
            }
        }
        for relations in [
            json!("words"),
            json!([1]),
            json!({ "Project": null, "Client": { "rows": "words" }, "Team": { "rows": [null, "p1"] } }),
        ] {
            let answer = json!({ "rows": [{ "id": "r1", "relations": relations }] });
            assert_eq!(lean("db_query", answer.clone()), answer);
        }
    }
}

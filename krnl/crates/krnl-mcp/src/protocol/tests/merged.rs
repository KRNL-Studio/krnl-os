//! The merged tools (`merged.rs`): what each connection is shown, and that a call to one is judged and answered as
//! the call to the tool behind it.

use super::*;
use crate::catalog::merged_tools;
use crate::groups::{Group, Setting};
use crate::merged::{Merged, Op};

fn key(read_only: bool, permissions: Permissions) -> Principal {
    Principal::Agent {
        token_hash: "key-hash".into(),
        agent: "codex@test".into(),
        grant_token_hash: None,
        read_only,
        permissions,
    }
}

fn everywhere(scope: Scope) -> Principal {
    Principal::Everywhere {
        connection_id: "all".into(),
        scope,
        client_id: "test-client".into(),
        permissions: Permissions::default(),
    }
}

/// Every kind of connection.
fn connections() -> Vec<(&'static str, Principal)> {
    vec![
        ("an agent", key(false, Permissions::default())),
        ("a read-only key", key(true, Permissions::default())),
        ("a person who edits", principal(Scope::Write)),
        ("a person who reads", principal(Scope::Read)),
        ("all spaces, editing", everywhere(Scope::Write)),
        ("all spaces, reading", everywhere(Scope::Read)),
    ]
}

async fn ask(who: &Principal, method: &str, params: Value) -> (Answer, Vec<Called>) {
    let fake = Fake::as_(Some(who.clone()));
    let answer = send(modern(method, params), crate::remote_tools(), Some(crate::agent_tools()), &fake).await;
    let calls = fake.calls();
    (answer, calls)
}

async fn call(who: &Principal, name: &str, args: &Map<String, Value>) -> (Answer, Vec<Called>) {
    ask(who, "tools/call", json!({ "name": name, "arguments": args })).await
}

async fn list(who: &Principal) -> Vec<Value> {
    ask(who, "tools/list", json!({})).await.0.json()["result"]["tools"].as_array().unwrap().clone()
}

fn named<'a>(listed: &'a [Value], name: &str) -> &'a Value {
    listed.iter().find(|t| t["name"] == name).unwrap_or_else(|| panic!("{name} is not listed"))
}

fn ops(tool: &Value) -> Vec<&str> {
    let all = tool["inputSchema"]["properties"].as_object().unwrap();
    let which = all.get("op").or(all.get("what")).unwrap();
    which["enum"].as_array().unwrap().iter().map(|o| o.as_str().unwrap()).collect()
}

/// Every argument an op takes, each with a value.
fn all_arguments(op: &Op) -> Map<String, Value> {
    op.takes.iter().map(|a| (a.clone(), json!("x"))).collect()
}

fn each_op() -> impl Iterator<Item = (&'static Merged, &'static Op)> {
    merged_tools().iter().flat_map(|m| m.ops.iter().map(move |o| (m, o)))
}

/// A call to a merged tool must never do what the tool behind it would refuse, nor refuse what it would do.
#[tokio::test]
async fn a_merged_call_is_judged_and_answered_as_the_call_it_stands_for() {
    for (who, principal) in connections() {
        for (m, op) in each_op() {
            let mut args = all_arguments(op);
            if matches!(principal, Principal::Everywhere { .. }) {
                args.insert("space".into(), json!("Team"));
            }
            let mut merged = args.clone();
            merged.insert(m.arg.clone(), json!(op.op));
            let (old, did) = call(&principal, &op.tool, &args).await;
            let (new, does) = call(&principal, &m.name, &merged).await;
            let case = format!("{who}: {} {}", m.name, op.op);
            assert_eq!((new.status, new.json()), (old.status, old.json()), "{case}");
            assert_eq!(new.header("www-authenticate"), old.header("www-authenticate"), "{case}");
            assert_eq!(does, did, "{case}");
        }
    }
}

/// old-arguments.json is every tool with its arguments as they were before any were merged. Saved prompts and bots
/// use them, so nothing may be taken out of it.
#[tokio::test]
async fn every_old_name_still_answers_with_its_old_arguments() {
    let old: Map<String, Value> = serde_json::from_str(include_str!("old-arguments.json")).unwrap();
    assert_eq!(old.len(), 147);
    let who = key(false, Permissions::default());
    for (name, args) in &old {
        let tool = crate::find_tool(crate::kit_tools(), name).unwrap_or_else(|| panic!("{name} is gone"));
        let args: Map<String, Value> =
            args.as_array().unwrap().iter().map(|a| (a.as_str().unwrap().to_owned(), json!("x"))).collect();
        let unknown = crate::unknown_arguments(tool, args.keys().map(String::as_str));
        assert!(unknown.is_empty(), "{name} no longer takes {unknown:?}");
        // The rest are for a device or a person only. The kit's own server answers those.
        if crate::find_tool(crate::agent_tools(), name).is_none() || ["messages", "post"].contains(&name.as_str()) {
            continue;
        }
        for name in [name.clone(), format!("atlas_{name}")] {
            let (answer, calls) = call(&who, &name, &args).await;
            assert!(answer.json()["result"].get("isError").is_none(), "{name}: {}", answer.text);
            assert_eq!(calls, [(tool.action.clone(), args.clone())], "{name}");
        }
    }
}

/// Nothing a family's tools could do is lost: each op takes all that its tool takes.
#[test]
fn an_op_takes_every_argument_of_its_tool() {
    for (m, op) in each_op() {
        let tool = crate::find_tool(crate::kit_tools(), &op.tool).unwrap();
        let had = tool.input_schema["properties"].as_object().unwrap();
        let left_out: Vec<&String> = had.keys().filter(|a| !op.takes.contains(a)).collect();
        // Reading a row's page is apart from writing it, which db_row does.
        let want: &[&str] = match (m.name.as_str(), op.op.as_str()) {
            ("db_read", "row") => &["baseVersion", "blocks", "expectedRevision", "markdown", "mode"],
            _ => &[],
        };
        assert_eq!(left_out, want, "{} {}", m.name, op.op);
        for a in &op.takes {
            assert!(had.contains_key(a) && m.properties.contains_key(a), "{} {} {a}", m.name, op.op);
        }
        for a in tool.input_schema["required"].as_array().into_iter().flatten() {
            let a = a.as_str().unwrap();
            assert!(a == "database" || op.says.contains(&format!("{a},")) || op.says.contains(&format!("{a})")));
        }
        assert!(!m.read_only || tool.read_only || op.tool == "db_row_page", "{} reads only", m.name);
    }
}

#[tokio::test]
async fn each_connection_is_shown_the_ops_it_may_use() {
    let tables = |listed: &[Value]| -> Vec<String> {
        let names = listed.iter().map(|t| t["name"].as_str().unwrap().to_owned());
        names.filter(|n| n.starts_with("db_")).collect()
    };
    let agent = list(&key(false, Permissions::default())).await;
    let mut names = tables(&agent);
    names.sort();
    assert_eq!(
        names,
        [
            "db_create",
            "db_form",
            "db_import_sheet",
            "db_list",
            "db_property",
            "db_query",
            "db_read",
            "db_row",
            "db_rows_add",
            "db_rows_update",
            "db_template",
            "db_update",
            "db_view"
        ]
    );
    // An upload from a file on the device is the device kit's.
    let row = ["write_page", "move", "copy", "attach", "comment", "delete_comment"];
    assert_eq!(ops(named(&agent, "db_row")), row);
    assert!(named(&agent, "db_row")["inputSchema"]["properties"].get("path").is_none());
    assert_eq!(ops(named(&agent, "db_read")), ["schema", "templates", "forms", "row", "comments"]);

    // A person has one tool of some families, so that one is listed as it always was.
    let mut person = tables(&list(&principal(Scope::Write)).await);
    person.sort();
    assert_eq!(
        person,
        [
            "db_create",
            "db_import_sheet",
            "db_list",
            "db_property_add",
            "db_query",
            "db_read",
            "db_row_page",
            "db_rows_add",
            "db_rows_update"
        ]
    );
    for reader in [principal(Scope::Read), key(true, Permissions::default())] {
        let listed = list(&reader).await;
        let mut names = tables(&listed);
        names.sort();
        // A read-only key could never read a row's page or query (they can write), so it is not offered either.
        let (want, ops_want): (&[&str], &[&str]) = if reader.is_agent() {
            (&["db_list", "db_read"], &["schema", "templates", "forms", "comments"])
        } else {
            (&["db_list", "db_query", "db_read"], &["schema", "templates", "forms", "row"])
        };
        assert_eq!(names, want);
        assert_eq!(ops(named(&listed, "db_read")), ops_want);
    }
    let spaces = list(&everywhere(Scope::Write)).await;
    assert!(spaces.iter().all(|t| t["inputSchema"]["properties"].get("space").is_some()));
}

#[tokio::test]
async fn reading_and_writing_are_apart_and_each_says_which_it_is() {
    for (who, principal) in connections() {
        for t in list(&principal).await {
            let Some(m) = merged_tools().iter().find(|m| m.name == t["name"].as_str().unwrap()) else { continue };
            assert_eq!(t["annotations"]["readOnlyHint"], m.read_only, "{who}: {}", m.name);
            assert_eq!(t["annotations"]["destructiveHint"], !m.read_only, "{who}: {}", m.name);
        }
    }
    let mut args = json!({ "what": "row", "database": "d", "row": "r", "markdown": "no" });
    let args = args.as_object_mut().unwrap();
    let who = key(false, Permissions::default());
    let (refused, calls) = call(&who, "db_read", args).await;
    let text = refused.json()["result"]["content"][0]["text"].clone();
    assert_eq!(text, "db_read with what row does not take \"markdown\". It takes: database, row.");
    assert!(calls.is_empty());
}

/// Each op follows the setting of its own action: one turned off is not listed, one that asks says so.
#[tokio::test]
async fn a_setting_holds_for_each_op() {
    let with = |group, setting| Permissions::stored(Some(&Permissions::default().with(group, setting)));
    let listed = list(&key(false, with(Group::Delete, Setting::Off))).await;
    assert!(!ops(named(&listed, "db_property")).contains(&"remove"));
    assert!(!ops(named(&listed, "db_row")).contains(&"delete_comment"));
    assert_eq!(ops(named(&listed, "db_template")), ["save", "copy", "set"]);
    // With its delete gone there is one thing left to do with a view.
    assert!(listed.iter().any(|t| t["name"] == "db_view_save") && !listed.iter().any(|t| t["name"] == "db_view"));

    let listed = list(&key(false, with(Group::Delete, Setting::Ask))).await;
    let says = named(&listed, "db_view")["description"].as_str().unwrap().to_owned();
    let asks: Vec<&str> = says.lines().filter(|l| l.contains("The person is asked first")).collect();
    assert!(asks.len() == 1 && asks[0].starts_with("delete (view)"), "{says}");

    // Reading is never turned off, a row's page included.
    let listed = list(&key(false, with(Group::Databases, Setting::Off))).await;
    let left: Vec<&str> = listed.iter().filter_map(|t| t["name"].as_str()).filter(|n| n.starts_with("db_")).collect();
    assert_eq!(ops(named(&listed, "db_read")), ["schema", "templates", "forms", "row", "comments"]);
    assert!(!left.iter().any(|n| ["db_row", "db_row_page", "db_view", "db_form", "db_create"].contains(n)), "{left:?}");
}

/// Claude Code keeps the first 2 KB of a server's instructions and of each tool's description, and drops the rest
/// without a word. A setting that asks adds a note to each op, so every connection is tried with all of them on.
#[tokio::test]
async fn an_app_that_keeps_2_kb_of_a_text_loses_none_of_ours() {
    let asks = Group::ALL
        .into_iter()
        .fold(Permissions::default(), |set, group| Permissions::stored(Some(&set.with(group, Setting::Ask))));
    let mut person = principal(Scope::Write);
    if let Principal::OAuth { permissions, .. } = &mut person {
        *permissions = asks.clone();
    }
    let mut all = connections();
    all.extend([("an agent that asks", key(false, asks)), ("a person's AI that asks", person)]);
    for (kind, who) in &all {
        let discovered = ask(who, "server/discover", json!({})).await.0.json();
        let instructions = discovered["result"]["instructions"].as_str().unwrap();
        assert!(instructions.len() < 2048, "{kind}: instructions of {} bytes", instructions.len());
        for tool in list(who).await {
            let text = tool["description"].as_str().unwrap();
            assert!(text.len() < 2048, "{kind}: {} has a description of {} bytes", tool["name"], text.len());
        }
    }
}

/// An app can only call what it is shown, so no text may send it to a tool that is not.
#[tokio::test]
async fn nothing_listed_names_a_tool_that_is_not() {
    let hidden: Vec<&str> = each_op().map(|(_, op)| op.tool.as_str()).collect();
    for (who, principal) in connections() {
        let listed = list(&principal).await;
        for t in &listed {
            let text = t.to_string();
            let words: Vec<&str> = text.split(|c: char| !c.is_ascii_alphanumeric() && c != '_').collect();
            for name in hidden.iter().filter(|h| t["name"] != **h && words.contains(h)) {
                assert!(listed.iter().any(|l| l["name"] == *name), "{who}: {} names {name}", t["name"]);
            }
        }
    }
}

#[tokio::test]
async fn a_merged_tool_says_how_to_put_a_call_right() {
    let who = key(false, Permissions::default());
    let said = |answer: Answer| answer.json()["result"]["content"][0]["text"].as_str().unwrap().to_owned();
    for op in [json!({}), json!({ "op": "drop" }), json!({ "op": 3 }), json!({ "op": null })] {
        let (answer, calls) = call(&who, "db_view", op.as_object().unwrap()).await;
        assert_eq!(said(answer), "db_view needs op, one of: save, delete.");
        assert!(calls.is_empty());
    }
    // Reading a database's schema is what db_read is mostly for, so that need not be said.
    let (_, calls) = call(&who, "db_read", json!({ "database": "d" }).as_object().unwrap()).await;
    assert_eq!(calls, [("db_schema".to_owned(), json!({ "database": "d" }).as_object().unwrap().clone())]);
    let (wrong, _) = ask(&who, "tools/call", json!({ "name": "db_read", "arguments": [] })).await;
    assert_eq!(wrong.json()["error"]["message"], "Arguments must be an object");
    // Someone who may use none of it hears what they hear of any tool they do not have.
    let (none, _) = call(&principal(Scope::Write), "db_view", &Map::new()).await;
    assert_eq!(none.json()["error"]["message"], "Unknown or unavailable tool");
}

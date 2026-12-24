//! What wakes a window. Many reads take only a row's place, or listen to one row and not its table (`Read::place`,
//! `Read::one`), so what a write announces has to match what they show. The rule these tests hold every such query to:
//! whatever changes, a window whose answer would now be different is woken.

use std::collections::BTreeMap;

use krnl_core::access::Visible;
use krnl_core::Table;
use krnl_store::{Scopes, Write};
use serde_json::{json, Value};

use super::attached_files::tests::upload;
use super::world::World;
use super::{fields, find, Run};
use crate::rpc::{topic_access, Ctx};
use crate::Identity;

fn level(level: &str) -> Value {
    json!({ "chat": level, "issues": level, "docs": level, "boards": level, "agents": level })
}

struct Open {
    answer: Value,
    /// The topics and tables it listens to, of those this person may hear.
    deps: Vec<Value>,
}

struct Desk {
    w: World,
    priya: Identity,
    /// Every query, by a name for it.
    asks: Vec<(&'static str, &'static str, Value)>,
    open: BTreeMap<&'static str, Open>,
    /// The queries whose answer has changed at least once, so none is checked against nothing.
    changed: std::collections::BTreeSet<&'static str>,
}

impl Desk {
    fn ask(&self, path: &str, a: &Value) -> Open {
        let ctx = Ctx::new(&self.w.app, &self.priya);
        let Some(Run::Query(q)) = find(path, "query") else { panic!("{path}") };
        let store = &self.w.app.store;
        let (answer, reads) = store
            .read_tracked(|r| Ok(q(&ctx, r, a.clone()).map(Visible::into_inner)?))
            .unwrap_or_else(|e| panic!("{path}: {e}"));
        let deps = store
            .read(|r| {
                let who = topic_access(&ctx, r).unwrap();
                self.w.app.topics.deps(r, &reads, Some(&|home| who.as_ref().is_some_and(|w| w.may_listen(home))))
            })
            .unwrap();
        Open { answer: without_tokens(answer), deps }
    }

    /// Makes a change and gives the queries it wakes, by the client's rule (hub/src/backend/client.ts `invalidate`). A
    /// query it does not wake must have the answer it had.
    fn after(&mut self, what: &str, change: impl FnOnce(&Write) -> anyhow::Result<()>) -> Vec<&'static str> {
        let ((), writes) = self.w.app.store.write_tracked(change).unwrap();
        self.woken(what, &writes)
    }

    /// The same for a call by the owner.
    fn call(&mut self, path: &str, a: Value) -> Vec<&'static str> {
        let Some(Run::Mutation(m)) = find(path, "mutation") else { panic!("{path}") };
        let writes = {
            let ctx = Ctx::new(&self.w.app, &self.w.owner);
            let store = &self.w.app.store;
            store.write_tracked(|w| m(&ctx, w, a.clone()).map_err(anyhow::Error::from)).unwrap().1
        };
        self.woken(&format!("{path} {a}"), &writes)
    }

    fn woken(&mut self, what: &str, writes: &Scopes) -> Vec<&'static str> {
        let app = &self.w.app;
        let writes = app.store.read(|r| app.topics.deps(r, writes, None)).unwrap();
        let hears = |dep: &Value| {
            writes.iter().filter(|w| w["topic"] == dep["topic"]).any(|w| {
                let told = w["tables"].as_array().unwrap();
                dep["tables"].as_array().unwrap().iter().any(|t| told.contains(t))
            })
        };
        let mut woken = Vec::new();
        for (name, path, a) in self.asks.clone() {
            let now = self.ask(path, &a);
            let had = self.open.insert(name, now);
            let Some(had) = had else { continue };
            let wakes = had.deps.iter().any(hears);
            if had.answer != self.open[name].answer {
                self.changed.insert(name);
                assert!(
                    wakes,
                    "{name} shows something else after {what}, and was not woken\nlistens to {:?}",
                    had.deps
                );
            }
            if wakes {
                woken.push(name);
            }
        }
        woken
    }
}

/// A link to a file is signed up to a rounded time, so the clock alone gives it another token now and then.
fn without_tokens(mut answer: Value) -> Value {
    match &mut answer {
        Value::String(text) => text.truncate(text.find("&token=").unwrap_or(text.len())),
        Value::Array(items) => items.iter_mut().for_each(|v| *v = without_tokens(v.take())),
        Value::Object(o) => o.values_mut().for_each(|v| *v = without_tokens(v.take())),
        _ => {}
    }
    answer
}

fn patch(table: Table, id: &str, v: Value) -> impl FnOnce(&Write) -> anyhow::Result<()> + '_ {
    move |w| w.patch(table, id, fields(v)).map(drop)
}

#[tokio::test]
async fn a_window_is_woken_by_all_it_shows_and_not_by_the_rest_of_the_table() {
    let w = World::new("wakes");
    let (priya, priya_id) = w.join("priya");
    let made = |path: &str, a: Value| {
        let v = w.ok(&w.owner, path, a);
        v.as_str().or_else(|| v["id"].as_str()).unwrap().to_owned()
    };
    let vale = made("projects:create", json!({ "workspaceId": w.ws, "name": "Vale" }));
    let ops = made("projects:create", json!({ "workspaceId": w.ws, "name": "Ops" }));
    let folder = made("folders:create", json!({ "projectId": vale, "name": "Plans" }));
    let issue = |project: &str, title: &str| {
        made("issues:create", json!({ "projectId": project, "title": title, "status": "todo", "description": "Why" }))
    };
    let (parent, about, child, other) =
        (issue(&vale, "Parent"), issue(&vale, "About"), issue(&vale, "Child"), issue(&ops, "Other"));
    w.ok(&w.owner, "issues:update", json!({ "issueId": about, "parentId": parent, "description": "Because" }));
    // Sub-issues go one level deep. One of each here has the issue show both a parent and a child.
    w.patch(Table::Issues, &child, json!({ "parentId": about }));
    w.patch(Table::Issues, &about, json!({ "children": { "done": 0, "total": 1 } }));
    let file = upload(&w.app, "issueId", &about, "screen.png", b"png bytes").await;
    let files = json!([{ "storageId": file, "name": "screen.png" }]);
    w.ok(
        &w.owner,
        "issues:comment",
        json!({ "issueId": about, "body": format!("<@{priya_id}> look"), "files": files }),
    );
    let site = w.put(Table::Sites, json!({ "workspaceId": w.ws, "name": "Shop" }));
    w.put(
        Table::Pins,
        json!({ "workspaceId": w.ws, "siteId": site, "issueId": about, "createdBy": w.me, "url": "/",
                                   "target": {}, "page": {} }),
    );
    let link = json!({ "kind": "pull", "number": 7, "url": "https://example.com/7", "title": "Fix", "state": "open", "at": 1 });
    let mut link = fields(link);
    link.extend(fields(json!({ "workspaceId": w.ws, "projectId": vale, "issueId": about, "repo": "a/b" })));
    w.put(Table::GithubLinks, Value::Object(link));
    let finding = json!([{ "title": "Slow", "severity": "low", "issueId": other }]);
    w.put(
        Table::Reviews,
        json!({ "workspaceId": w.ws, "issueId": about, "round": 1, "reviewer": "Codex", "verdict": "approve",
                "findings": finding, "at": 1 }),
    );
    let agent = w.add_agent("codex@mac");
    let run = |issue: Option<&str>, channel: Option<&str>| {
        let mut run = json!({ "workspaceId": w.ws, "agentId": agent, "requestedBy": w.me, "starterId": w.me,
                              "prompt": "Go", "status": "done", "createdAt": 1 });
        for (field, id) in [("issueId", issue), ("channelId", channel)] {
            if let Some(id) = id {
                run[field] = json!(id);
            }
        }
        w.put(Table::Runs, run)
    };
    run(Some(&about), None);
    let chat = made("channels:create", json!({ "workspaceId": w.ws, "projectId": vale, "name": "design" }));
    let elsewhere = made("channels:create", json!({ "workspaceId": w.ws, "projectId": ops, "name": "noise" }));
    let root = made("messages:deliver", json!({ "channelId": chat, "body": format!("<@{priya_id}> hello") }));
    w.ok(&w.owner, "messages:deliver", json!({ "channelId": chat, "parentId": root, "body": "More" }));
    let notice = |field: &str, id: &str| {
        w.put(
            Table::Notifications,
            json!({ "workspaceId": w.ws, "recipientId": priya_id, "kind": "mention", "title": "Notice", field: id }),
        )
    };
    notice("issueId", &other);
    let doc = made("docs:create", json!({ "workspaceId": w.ws, "projectId": vale, "title": "Page" }));
    notice("docId", &doc);

    let of = |id: &str| json!({ "issueId": id });
    let page = json!({ "cursor": null, "numItems": 20 });
    let asks = vec![
        ("issue", "issues:get", of(&about)),
        ("children", "issues:children", of(&about)),
        ("parent choices", "issues:parentChoices", of(&other)),
        ("duplicate choices", "issues:duplicateChoices", of(&other)),
        ("activity", "issues:activity", json!({ "issueId": about, "paginationOpts": page })),
        ("descriptions", "issues:descriptionHistory", of(&about)),
        ("files", "attachments:issueFiles", of(&about)),
        ("pins", "devmode:issuePins", of(&about)),
        ("links", "github:issueLinks", of(&about)),
        ("reviews", "reviews:list", of(&about)),
        ("runs", "runs:list", json!({ "workspaceId": w.ws, "issueId": about })),
        ("list", "issues:list", json!({ "projectId": vale })),
        ("channel", "messages:channel", json!({ "channelId": chat })),
        ("messages", "messages:list", json!({ "channelId": chat, "paginationOpts": page })),
        ("thread", "messages:thread", json!({ "rootId": root })),
        ("page", "docs:get", json!({ "docId": doc })),
        ("pages", "docs:list", json!({ "workspaceId": w.ws, "projectId": vale })),
        ("inbox", "inbox:list", json!({ "workspaceId": w.ws })),
        ("badges", "inbox:badgeCounts", json!({ "workspaceId": w.ws })),
    ];
    let every: Vec<&str> = asks.iter().map(|(name, ..)| *name).collect();
    let mut d = Desk { w, priya, asks, open: BTreeMap::new(), changed: Default::default() };
    d.woken("opening", &Scopes::default());
    for (name, open) in &d.open {
        assert!(
            !open.answer.is_null() && open.answer != json!([]) || name.ends_with("choices"),
            "{name} shows nothing"
        );
    }

    // The gain. Somebody works in another project, or talks in another channel.
    let nobody: [&str; 0] = [];
    let far = d.after("another issue changes", patch(Table::Issues, &other, json!({ "status": "in_progress" })));
    assert_eq!(far, ["parent choices", "duplicate choices"], "both show the issues of its project");
    assert_eq!(d.call("messages:deliver", json!({ "channelId": elsewhere, "body": "Lunch?" })), nobody);
    let ours = d.after("a sibling is worked on", patch(Table::Issues, &parent, json!({ "priority": 1 })));
    assert_eq!(ours, ["issue", "list"], "the page names its parent, and the list shows every issue of the project");
    let said = d.call("messages:deliver", json!({ "channelId": chat, "body": "News" }));
    assert!(said.contains(&"messages") && !said.contains(&"thread") && !said.contains(&"inbox"), "{said:?}");

    // Everything a window shows.
    d.after("its parent moves on", patch(Table::Issues, &parent, json!({ "status": "in_progress" })));
    d.after("its parent is renamed", patch(Table::Issues, &parent, json!({ "title": "Mother" })));
    d.after("it moves on", patch(Table::Issues, &about, json!({ "status": "in_review", "labels": ["web"] })));
    d.after("only its rank moves", patch(Table::Issues, &about, json!({ "rank": 77.5 })));
    d.after("it is renamed", patch(Table::Issues, &about, json!({ "title": "About time" })));
    d.after("it gets another round", patch(Table::Issues, &about, json!({ "extraRounds": 2 })));
    d.after("a child is done", patch(Table::Issues, &child, json!({ "status": "done" })));
    d.after("a finding's issue is renamed", patch(Table::Issues, &other, json!({ "title": "Another" })));
    d.after("a finding's issue takes a new number", patch(Table::Issues, &other, json!({ "number": 90 })));
    d.call("issues:update", json!({ "issueId": about, "description": "Because we can" }));
    d.call("issues:comment", json!({ "issueId": about, "body": "Done?" }));
    d.call("messages:edit", json!({ "id": root, "body": "Hello again" }));
    d.call("messages:deliver", json!({ "channelId": chat, "parentId": root, "body": "And more" }));
    d.after("the channel is renamed", patch(Table::Channels, &chat, json!({ "name": "drawing" })));
    d.after("the channel is archived", patch(Table::Channels, &chat, json!({ "archivedAt": 1 })));
    d.after("the channel is back", patch(Table::Channels, &chat, json!({ "archivedAt": null })));

    // Access lost and given back, each way it can be.
    let shut = |d: &Desk, name: &str| {
        let answer = &d.open[name].answer;
        answer.is_null() || *answer == json!([]) || answer.to_string().len() < 90
    };
    let page_queries = ["issue", "children", "activity", "files", "pins", "links", "reviews", "runs"];
    let project = |perms: Value| json!({ "memberId": priya_id, "projectId": vale, "perms": perms });
    let workspace = |perms: &str| json!({ "memberId": priya_id, "perms": level(perms) });
    let shown: Vec<&str> = page_queries.into_iter().chain(["messages", "thread", "page"]).collect();
    d.call("members:setAccess", project(level("edit")));
    d.call("members:setAccess", workspace("none"));
    assert!(shut(&d, "parent choices"), "the other project is shut: {}", d.open["parent choices"].answer);
    assert!(shown.iter().all(|name| !shut(&d, name)), "she still has this project");
    d.call("members:setAccess", project(Value::Null));
    for name in shown.iter().chain(&["list", "pages"]) {
        assert!(shut(&d, name), "{name} is shut: {}", d.open[name].answer);
    }
    d.call("members:setAccess", workspace("edit"));
    // An issue, a channel and a page in a folder. Then nothing of theirs changes, only who may open the folder.
    d.after("they are filed", |w| {
        for (table, id) in [(Table::Issues, &about), (Table::Channels, &chat), (Table::Docs, &doc)] {
            w.patch(table, id, fields(json!({ "folderId": folder })))?;
        }
        Ok(())
    });
    assert!(shown.iter().all(|name| !shut(&d, name)));
    let notices = |d: &Desk| d.open["inbox"].answer.as_array().map_or(0, Vec::len);
    let had = notices(&d);
    let me = d.w.me.clone();
    d.call("folders:setAccess", json!({ "folderId": folder, "members": [me] }));
    for name in &shown {
        assert!(shut(&d, name), "{name} is shut: {}", d.open[name].answer);
    }
    assert!(notices(&d) < had, "{}", d.open["inbox"].answer);
    d.call("folders:setAccess", json!({ "folderId": folder, "members": null }));
    assert!(shown.iter().all(|name| !shut(&d, name)));
    assert_eq!(notices(&d), had);
    d.after("it moves to another project", |w| {
        w.patch(Table::Issues, &about, fields(json!({ "projectId": ops, "folderId": null, "number": 91 }))).map(drop)
    });

    // Rows that go, and one that comes.
    let space = d.w.ws.clone();
    d.call("messages:remove", json!({ "id": root }));
    let coming = krnl_core::new_id(Table::Issues);
    d.after("an item comes before the issue it is about", |w| {
        let row = json!({ "workspaceId": space, "recipientId": priya_id, "kind": "mention", "title": "Late", "issueId": coming });
        w.insert(Table::Notifications, fields(row)).map(drop)
    });
    d.after("the issue comes", |w| {
        let row = json!({ "workspaceId": space, "projectId": ops, "title": "Late", "status": "todo", "number": 95, "rank": 1 });
        w.insert_fresh(Table::Issues, &coming, 5.0, fields(row))
    });
    let gone = d.after("its parent goes", |w| w.delete(Table::Issues, &parent).map(drop));
    assert!(gone.contains(&"issue"), "{gone:?}");
    d.after("the issue goes", |w| w.delete(Table::Issues, &about).map(drop));
    assert_eq!(d.open["issue"].answer, Value::Null);
    d.after("the finding's issue goes", |w| w.delete(Table::Issues, &other).map(drop));
    d.after("the thread goes", |w| w.delete(Table::Messages, &root).map(drop));
    assert_eq!(d.open["thread"].answer, Value::Null);
    d.after("the channel goes", |w| w.delete(Table::Channels, &chat).map(drop));
    d.call("members:remove", json!({ "memberId": priya_id }));
    assert!(shut(&d, "inbox") && shut(&d, "list"), "she has left");
    let still: Vec<&str> = every.into_iter().filter(|name| !d.changed.contains(name)).collect();
    assert_eq!(still, nobody, "each query's answer changed at least once");
}

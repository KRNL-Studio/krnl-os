//! Folders through the functions the UI calls, each call made as the person it is from: Rohan owns the
//! workspace, Priya and Sam are members, and agents run on a device. Ports of hub/convex/folders.test.ts and
//! hub/convex/folders.security.test.ts, set up as they are: people join as `rooms.enter` makes them (a member
//! row and a grant), agents as an agent's first check-in does (a member on its device's key and a grant), and
//! rows the core cannot make yet (pages) are put in the store as `docs.create` would make them.
//!
//! 14 of the 21 cases are ported; parts of a case that need a module the core does not have yet are left out
//! where they stand, saying so. Skipped:
//! - folders.test.ts "agents list folders and file things into them": the agent API (T5).
//! - folders.security.test.ts "an agent outside a folder is kept out by every route": the agent API, runs and
//!   boards (T4, T5).
//! - "run results land only where the issue could be seen": runs and `reportChannel` (T4).
//! - "someone outside a folder cannot reach it through an agent that is inside": runs and the agent API (T4, T5).
//! - "more active runs than can be read leave an agent reaching nothing restricted": the agent API's reads (T5).
//! - "a queued run is not handed over once its issue is out of sight": runs (T4).
//! - "hidden and missing things are answered alike": the agent API (T5), and channel names, which are channels.ts's.
//!
//! The last three tests are not in folders.test.ts: filing several at once (knowledgeBulk.test.ts, pages only),
//! queue work held in its folder (workQueue.test.ts) and arguments and outsiders.

use krnl_store::test_support::{test_dir, TempDir};
use std::collections::BTreeSet;

use krnl_api::functions::{find, job, Job, Run};
use krnl_api::rpc::{Ctx, Identity};
use krnl_api::App;
use krnl_core::{AppError, Table};
use krnl_store::{Doc, Scopes, Store};
use serde_json::{json, Value};

const ASK_AN_ADMIN: &str = "That would change who can see it, which only an owner or admin can do. Ask an admin.";

fn all_edit() -> Value {
    json!({ "agents": "edit", "boards": "edit", "chat": "edit", "docs": "edit", "issues": "edit" })
}

fn text(v: &Value) -> String {
    v.as_str().unwrap_or_else(|| panic!("not a string: {v}")).to_owned()
}

fn doc(v: Value) -> Doc {
    v.as_object().cloned().unwrap()
}

fn now() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as i64
}

/// Someone signed in by name, as the side-by-side check signs people in.
fn person(name: &str) -> Identity {
    Identity { token_identifier: format!("test|{}", name.to_lowercase()), name: name.into(), email: String::new() }
}

struct Local {
    app: App,
    _dir: TempDir,
}

fn local(name: &str) -> Local {
    let dir = test_dir(&format!("krnl-folders-{name}-"));
    let store = Store::open_for_test(&dir.path().join("krnl.db"), &[6u8; 32]).unwrap();
    let me = Identity { token_identifier: "local|rohan".into(), name: "Rohan".into(), email: String::new() };
    Local { app: App::new(store, me, None), _dir: dir }
}

impl Local {
    /// One call as `who`, with what it read or wrote. A mutation that fails writes nothing, as over `/api/rpc`.
    fn traced(&self, who: &Identity, kind: &str, path: &str, args: Value) -> (Result<Value, AppError>, Scopes) {
        let f = find(path, kind).unwrap_or_else(|| panic!("no {kind} {path}"));
        let ctx = Ctx::new(&self.app, who);
        match f {
            Run::Query(q) => {
                let (out, reads) = self.app.store.read_tracked(|r| Ok(q(&ctx, r, args))).unwrap();
                (out.map(|v| v.into_inner()), reads)
            }
            Run::Mutation(m) => match self.app.store.write_tracked(|w| m(&ctx, w, args).map_err(anyhow::Error::from)) {
                Ok((v, writes)) => (Ok(v), writes),
                Err(e) => (Err(e.downcast::<AppError>().unwrap_or_else(AppError::Internal)), Scopes::default()),
            },
            Run::Action(_) => panic!("{path} is an action, and no folders function is one"),
        }
    }

    fn call(&self, who: &Identity, kind: &str, path: &str, args: Value) -> Result<Value, AppError> {
        self.traced(who, kind, path, args).0
    }

    fn q(&self, who: &Identity, path: &str, args: Value) -> Value {
        self.call(who, "query", path, args).unwrap_or_else(|e| panic!("{path}: {e:?}"))
    }

    fn m(&self, who: &Identity, path: &str, args: Value) -> Value {
        self.call(who, "mutation", path, args).unwrap_or_else(|e| panic!("{path}: {e:?}"))
    }

    /// A change the backend refuses: its message, as the UI shows it.
    fn refused(&self, who: &Identity, path: &str, args: Value) -> String {
        match self.call(who, "mutation", path, args) {
            Err(AppError::App { message, .. }) => message,
            other => panic!("{path} was not refused: {other:?}"),
        }
    }

    fn put(&self, table: Table, v: Value) -> String {
        self.app.store.write(|w| w.insert(table, doc(v))).unwrap()
    }

    fn row(&self, table: Table, id: &str) -> Doc {
        self.app.store.read(|r| r.get(table, id)).unwrap().unwrap()
    }
}

/// Whether a write wakes a read: a scope both name, with a table both name there.
fn wakes(reads: &Scopes, writes: &Scopes) -> bool {
    reads.0.iter().any(|(scope, tables)| writes.0.get(scope).is_some_and(|w| tables.iter().any(|t| w.contains(t))))
}

/// Rohan owns the workspace; Priya and Sam are members; an agent runs on Rohan's device with a full key.
struct World {
    l: Local,
    rohan: Identity,
    priya: Identity,
    sam: Identity,
    ws: String,
    res: String,
    rohan_id: String,
    priya_id: String,
    sam_id: String,
    agent_id: String,
}

fn world(name: &str) -> World {
    let l = local(name);
    let rohan = l.app.identity.clone();
    l.m(&rohan, "users:ensure", json!({}));
    let ws = text(&l.m(&rohan, "workspaces:create", json!({ "name": "KRNL" })));
    let res = text(&l.m(&rohan, "projects:create", json!({ "workspaceId": ws, "name": "ResumeGuru" })));
    let rohan_id = text(&l.q(&rohan, "workspaces:get", json!({ "workspaceId": ws }))["me"]["_id"]);
    let mut w = World {
        l,
        rohan,
        priya: person("Priya"),
        sam: person("Sam"),
        ws,
        res,
        rohan_id,
        priya_id: String::new(),
        sam_id: String::new(),
        agent_id: String::new(),
    };
    w.priya_id = w.join("Priya", "member", None).1;
    w.sam_id = w.join("Sam", "member", None).1;
    w.agent_id = w.device(&w.rohan_id.clone(), "codex@mac").1;
    w
}

impl World {
    /// Someone entering a room code: their account, then the member and grant `rooms.enter` makes.
    fn join(&self, name: &str, role: &str, project: Option<&str>) -> (Identity, String) {
        let who = person(name);
        let user = self.l.m(&who, "users:ensure", json!({}));
        let id = self.l.put(
            Table::Members,
            json!({ "workspaceId": self.ws, "kind": "human", "userId": user, "name": name, "role": role }),
        );
        let mut grant = json!({ "workspaceId": self.ws, "memberId": id, "perms": all_edit() });
        if let Some(p) = project {
            grant["projectId"] = json!(p);
        }
        self.l.put(Table::Grants, grant);
        (who, id)
    }

    /// A device key made by `owner`, and an agent's first check-in on it. Returns the key and the agent.
    fn device(&self, owner: &str, agent: &str) -> (String, String) {
        let key = self.l.put(
            Table::ApiKeys,
            json!({ "workspaceId": self.ws, "label": "MacBook", "tokenHash": agent, "hint": "x", "createdBy": owner,
                    "revoked": false, "perms": all_edit() }),
        );
        (key.clone(), self.agent_on(&key, owner, agent))
    }

    fn agent_on(&self, key: &str, owner: &str, name: &str) -> String {
        let id = self.l.put(
            Table::Members,
            json!({ "workspaceId": self.ws, "kind": "agent", "name": name, "role": "member",
                    "agent": { "runtime": "local", "createdBy": owner, "keyId": key } }),
        );
        self.l.put(Table::Grants, json!({ "workspaceId": self.ws, "memberId": id, "perms": all_edit() }));
        id
    }

    fn make(&self, who: &Identity, project: &str, parent: Option<&str>, name: &str) -> String {
        let mut a = json!({ "projectId": project, "name": name });
        if let Some(p) = parent {
            a["parentId"] = json!(p);
        }
        text(&self.l.m(who, "folders:create", a))
    }

    fn set_access(&self, folder: &str, members: Value) {
        assert_eq!(
            self.l.m(&self.rohan, "folders:setAccess", json!({ "folderId": folder, "members": members })),
            Value::Null
        );
    }

    fn file(&self, who: &Identity, kind: &str, id: &str, folder: Option<&str>) -> Result<Value, AppError> {
        self.l.call(who, "mutation", "folders:file", json!({ "kind": kind, "id": id, "folderId": folder }))
    }

    /// A page as `docs.create` makes one.
    fn page(&self, by: &str, project: &str, parent: Option<&str>, folder: Option<&str>, title: &str) -> String {
        let mut d = json!({ "workspaceId": self.ws, "projectId": project, "title": title, "markdown": "", "createdBy": by,
                            "updatedBy": by, "updatedAt": now(), "archived": false });
        if let Some(p) = parent {
            d["parentId"] = json!(p);
        }
        if let Some(f) = folder {
            d["folderId"] = json!(f);
        }
        self.l.put(Table::Docs, d)
    }

    /// A database as `databases.create` makes one (the core has no databases:create yet).
    fn database(&self, by: &str, project: &str, folder: Option<&str>, name: &str) -> String {
        let mut d = json!({ "workspaceId": self.ws, "projectId": project, "name": name, "description": "",
                            "properties": [{ "id": "title", "name": "Name", "type": "title" }], "rowCount": 0,
                            "nextSequence": 1, "createdBy": by, "archived": false });
        if let Some(f) = folder {
            d["folderId"] = json!(f);
        }
        self.l.put(Table::Databases, d)
    }

    /// A row of a database and its page, as `databases.addRow` makes them.
    fn row_page(&self, by: &str, database: &str, title: &str) -> String {
        let row = self.l.put(
            Table::DatabaseRows,
            json!({ "workspaceId": self.ws, "databaseId": database, "sequence": 1, "values": {}, "createdBy": by,
                    "archived": false }),
        );
        let page = self.l.put(
            Table::Docs,
            json!({ "workspaceId": self.ws, "projectId": self.res, "title": title, "markdown": "", "createdBy": by,
                    "updatedBy": by, "updatedAt": now(), "archived": false, "databaseRowId": row }),
        );
        self.l.app.store.write(|w| w.patch(Table::DatabaseRows, &row, doc(json!({ "pageId": page })))).unwrap();
        page
    }

    fn get(&self, who: &Identity) -> Value {
        self.l.q(who, "workspaces:get", json!({ "workspaceId": self.ws }))
    }

    fn folder_names(&self, who: &Identity) -> Vec<String> {
        self.get(who)["folders"].as_array().unwrap().iter().map(|f| text(&f["name"])).collect()
    }

    fn channel_names(&self, who: &Identity) -> Vec<String> {
        self.get(who)["channels"].as_array().unwrap().iter().map(|c| text(&c["name"])).collect()
    }

    /// The folders a person sees, as "Parent/Child" paths in sidebar order.
    fn tree(&self, who: &Identity) -> Vec<String> {
        fn below(all: &[Value], parent: Option<&str>) -> Vec<String> {
            let mut out = Vec::new();
            for f in all.iter().filter(|f| f.get("parentId").and_then(Value::as_str) == parent) {
                let name = text(&f["name"]);
                out.push(name.clone());
                out.extend(below(all, f["_id"].as_str()).into_iter().map(|x| format!("{name}/{x}")));
            }
            out
        }
        below(self.get(who)["folders"].as_array().unwrap(), None)
    }

    fn issue(&self, who: &Identity, id: &str) -> Value {
        self.l.q(who, "issues:get", json!({ "issueId": id }))
    }

    fn issue_titles(&self, who: &Identity, project: &str) -> Vec<String> {
        let list = self.l.q(who, "issues:list", json!({ "projectId": project }));
        list["rows"].as_array().unwrap().iter().map(|r| text(&r["issue"]["title"])).collect()
    }

    fn new_issue(&self, who: &Identity, project: &str, folder: Option<&str>, title: &str) -> String {
        let mut a = json!({ "projectId": project, "title": title });
        if let Some(f) = folder {
            a["folderId"] = json!(f);
        }
        text(&self.l.m(who, "issues:create", a)["id"])
    }

    fn contents(&self, who: &Identity) -> Value {
        self.l.q(who, "folders:contents", json!({ "projectId": self.res }))
    }

    /// The pages, tables and canvases filed in the project's folders, as the library lists them.
    fn library(&self, who: &Identity) -> Vec<Value> {
        let a = json!({ "workspaceId": self.ws, "projectId": self.res, "kinds": ["page", "table", "canvas"],
                        "paginationOpts": { "numItems": 100, "cursor": null } });
        let list = self.l.q(who, "library:page", a);
        list["page"].as_array().unwrap().iter().filter(|i| i.get("folderId").is_some()).cloned().collect()
    }
}

#[test]
fn folders_are_created_nested_renamed_reordered_and_moved_never_inside_themselves() {
    let w = world("organise");
    let (o, p) = (&w.rohan, &w.priya);
    let marketing = w.make(p, &w.res, None, "  Marketing ");
    let admin = w.make(o, &w.res, None, "Admin");
    let campaigns = w.make(p, &w.res, Some(&marketing), "Campaigns");
    let q4 = w.make(p, &w.res, Some(&campaigns), "Q4");
    w.l.m(p, "folders:rename", json!({ "folderId": admin, "name": "Admin and finance" }));
    assert_eq!(w.tree(p), ["Marketing", "Marketing/Campaigns", "Marketing/Campaigns/Q4", "Admin and finance"]);

    // Admin goes first; Q4 moves up to the top of the project.
    w.l.m(p, "folders:move", json!({ "folderId": admin, "parentId": null, "before": marketing }));
    w.l.m(p, "folders:move", json!({ "folderId": q4, "parentId": null }));
    assert_eq!(w.tree(p), ["Admin and finance", "Marketing", "Marketing/Campaigns", "Q4"]);

    let inside = w.l.refused(p, "folders:move", json!({ "folderId": marketing, "parentId": campaigns }));
    assert_eq!(inside, "A folder cannot go inside itself");
    assert_eq!(
        w.l.refused(p, "folders:create", json!({ "projectId": w.res, "name": "   " })),
        "Give the folder a name"
    );

    // Things are filed by menu, and taken out again.
    let issue = w.l.m(p, "issues:create", json!({ "projectId": w.res, "title": "Launch post", "folderId": campaigns }));
    assert_eq!(issue["key"], "RES-1");
    let brand = w.page(&w.priya_id, &w.res, None, None, "Brand voice");
    let tone = w.page(&w.priya_id, &w.res, Some(&brand), None, "Tone");
    w.file(p, "doc", &brand, Some(&marketing)).unwrap();
    assert_eq!(
        w.l.refused(p, "folders:file", json!({ "kind": "doc", "id": tone, "folderId": admin })),
        "A page goes wherever its parent page is; move the top page"
    );
    // TS also reads the pages back with docs.list, which is not ported yet.
    let general = w.get(p)["channels"].as_array().unwrap().iter().find(|c| c["projectId"] == w.res.as_str()).unwrap()
        ["_id"]
        .clone();
    assert_eq!(
        w.l.refused(p, "folders:file", json!({ "kind": "channel", "id": general, "folderId": marketing })),
        "Every project keeps its general channel at the top"
    );
    w.file(p, "issue", &text(&issue["id"]), None).unwrap();
    assert_eq!(w.issue(p, &text(&issue["id"]))["issue"].get("folderId"), None);

    assert_eq!(w.contents(p), json!([]));
    let listed: BTreeSet<(String, String, String)> =
        w.library(p).iter().map(|i| (text(&i["kind"]), text(&i["title"]), text(&i["folderId"]))).collect();
    // The page under it goes wherever it is.
    let page = |title: &str| ("page".to_owned(), title.to_owned(), marketing.clone());
    assert_eq!(listed, BTreeSet::from([page("Brand voice"), page("Tone")]));
}

#[test]
fn a_restricted_folder_and_everything_in_it_is_invisible_to_anyone_it_does_not_name() {
    let w = world("restricted");
    let (o, p, s) = (&w.rohan, &w.priya, &w.sam);
    let ops = w.make(o, &w.res, None, "Admin");
    w.set_access(&ops, json!([w.priya_id]));
    assert_eq!(
        w.l.refused(p, "folders:setAccess", json!({ "folderId": ops, "members": null })),
        "Only an owner or admin can choose who sees a folder"
    );

    let channel = text(&w.l.m(
        p,
        "channels:create",
        json!({ "workspaceId": w.ws, "projectId": w.res, "folderId": ops, "name": "payroll" }),
    ));
    let issue = w.new_issue(p, &w.res, Some(&ops), "Salary review");
    // TS also files a page and a board here, and searches for them: docs, boards and search are not ported yet.
    w.l.m(p, "messages:send", json!({ "channelId": channel, "body": format!("<@{}> salary bands are in", w.sam_id) }));
    // Assigned to Sam while the folder was open: an issue cannot be given to someone who cannot see it.
    w.set_access(&ops, Value::Null);
    w.l.m(p, "issues:update", json!({ "issueId": issue, "assigneeId": w.sam_id }));
    w.set_access(&ops, json!([w.priya_id]));

    // Priya and the owner see all of it.
    for who in [p, o] {
        assert_eq!(w.folder_names(who), ["Admin"]);
        assert!(w.channel_names(who).contains(&"payroll".to_owned()));
        assert_eq!(w.issue_titles(who, &w.res), ["Salary review"]);
    }

    // Sam sees none of it: lists, direct fetches, the inbox.
    assert_eq!(w.folder_names(s), Vec::<String>::new());
    assert!(!w.channel_names(s).contains(&"payroll".to_owned()));
    assert_eq!(w.issue_titles(s, &w.res), Vec::<String>::new());
    assert_eq!(w.l.q(s, "issues:mine", json!({ "workspaceId": w.ws })), json!([]));
    assert_eq!(w.issue(s, &issue), Value::Null);
    assert_eq!(w.l.q(s, "messages:channel", json!({ "channelId": channel })), Value::Null);
    let page = w.l.q(
        s,
        "messages:list",
        json!({ "channelId": channel, "paginationOpts": { "numItems": 10, "cursor": null } }),
    );
    assert_eq!(page["page"], json!([]));
    assert_eq!(w.contents(s), json!([]));
    assert_eq!(w.l.q(s, "inbox:list", json!({ "workspaceId": w.ws })), json!([]));
    assert_eq!(w.l.q(s, "inbox:unreadCount", json!({ "workspaceId": w.ws })), json!(0));
    assert_eq!(w.l.refused(s, "messages:send", json!({ "channelId": channel, "body": "hi" })), "No such channel");
    assert_eq!(w.l.refused(s, "issues:comment", json!({ "issueId": issue, "body": "hi" })), "No such issue");
    assert_eq!(
        w.l.refused(s, "folders:create", json!({ "projectId": w.res, "parentId": ops, "name": "Mine" })),
        "No such folder"
    );
    // TS goes on to the agent's routes (the agent API, T5).

    // Opening the folder to everyone shows it all again, at once.
    w.set_access(&ops, Value::Null);
    assert_eq!(w.issue_titles(s, &w.res), ["Salary review"]);
    assert_eq!(w.contents(s).as_array().unwrap().len(), 2);
}

#[test]
fn moving_into_or_out_of_a_restricted_folder_takes_effect_at_once_and_only_admins_change_who_sees_what() {
    let w = world("moves");
    let (o, p, s) = (&w.rohan, &w.priya, &w.sam);
    let open = w.make(p, &w.res, None, "Marketing");
    let closed = w.make(o, &w.res, None, "Admin");
    w.set_access(&closed, json!([w.priya_id]));
    let issue = w.new_issue(s, &w.res, Some(&open), "Pricing page");

    // Priya may not narrow it (Sam would lose his own issue), nor widen it; the owner may do both.
    assert_eq!(w.file(p, "issue", &issue, Some(&closed)).unwrap_err().to_string(), ASK_AN_ADMIN);
    assert_ne!(w.issue(s, &issue), Value::Null);
    w.file(o, "issue", &issue, Some(&closed)).unwrap();
    assert_eq!(w.issue(s, &issue), Value::Null);
    assert_eq!(w.file(p, "issue", &issue, Some(&open)).unwrap_err().to_string(), ASK_AN_ADMIN);
    assert_eq!(w.l.refused(p, "folders:remove", json!({ "folderId": closed })), ASK_AN_ADMIN);
    // Moving Admin into Marketing leaves who sees it exactly as it was, so anyone may.
    assert_eq!(w.l.m(p, "folders:move", json!({ "folderId": closed, "parentId": open })), Value::Null);
    w.file(o, "issue", &issue, None).unwrap();
    assert_ne!(w.issue(s, &issue), Value::Null);

    // Sam may not move an open folder into one only he can see: Priya would lose the subfolder kept for her.
    let shared = w.make(s, &w.res, None, "Shared");
    let secret = w.make(o, &w.res, Some(&shared), "Secret");
    w.set_access(&secret, json!([w.priya_id, w.sam_id]));
    let mine = w.make(o, &w.res, None, "Sam only");
    w.set_access(&mine, json!([w.sam_id]));
    assert_eq!(w.l.refused(s, "folders:move", json!({ "folderId": shared, "parentId": mine })), ASK_AN_ADMIN);
    assert!(w.folder_names(p).contains(&"Secret".to_owned()));
    // Nor delete a restricted folder (what is in it would open up), nor one whose contents would narrow.
    assert_eq!(w.l.refused(s, "folders:remove", json!({ "folderId": secret })), ASK_AN_ADMIN);
}

#[test]
fn a_subfolder_is_never_wider_than_its_parent() {
    let w = world("subfolder");
    let o = &w.rohan;
    let parent = w.make(o, &w.res, None, "Leadership");
    let child = w.make(o, &w.res, Some(&parent), "Board pack");
    w.set_access(&parent, json!([w.priya_id, w.agent_id]));
    // Sam cannot be given the child: he cannot see the folder it is in.
    assert_eq!(
        w.l.refused(o, "folders:setAccess", json!({ "folderId": child, "members": [w.sam_id] })),
        "Sam cannot see the folder this one is in"
    );
    w.set_access(&child, json!([w.priya_id]));
    // TS then reads a page in the child as each of them, and as the agent: docs.get and the agent API are not
    // ported yet.

    // Opening the child leaves it as wide as its parent, no wider.
    w.set_access(&child, Value::Null);
    let aud = w.l.q(o, "folders:audience", json!({ "folderId": child }));
    assert_eq!(aud["inherited"], true);
    let mut names: Vec<String> = aud["people"].as_array().unwrap().iter().map(|p| text(&p["name"])).collect();
    names.sort();
    assert_eq!(names, ["Priya", "Rohan", "codex@mac"]);
}

#[test]
fn guests_keep_exactly_the_access_they_had() {
    let w = world("guests");
    let o = &w.rohan;
    let other = text(&w.l.m(o, "projects:create", json!({ "workspaceId": w.ws, "name": "Vale" })));
    w.make(o, &other, None, "Vale stuff");
    let shared = w.make(o, &w.res, None, "Client");
    let closed = w.make(o, &w.res, None, "Internal");
    w.set_access(&closed, json!([w.priya_id]));
    let before = w.new_issue(o, &w.res, None, "Unfiled");
    w.new_issue(o, &w.res, Some(&shared), "Filed for the client");
    w.new_issue(o, &w.res, Some(&closed), "Margins");

    let (guest, _) = w.join("Client", "guest", Some(&w.res));
    let got = w.get(&guest);
    let projects: Vec<String> =
        got["projects"].as_array().unwrap().iter().map(|p| text(&p["project"]["name"])).collect();
    assert_eq!(projects, ["ResumeGuru"]);
    assert_eq!(w.folder_names(&guest), ["Client"]);
    let mut titles = w.issue_titles(&guest, &w.res);
    titles.sort();
    assert_eq!(titles, ["Filed for the client", "Unfiled"]);
    assert_ne!(w.issue(&guest, &before), Value::Null);
    assert_eq!(w.l.q(&guest, "issues:list", json!({ "projectId": other })), Value::Null);
    assert_eq!(
        w.l.refused(&guest, "folders:create", json!({ "projectId": other, "name": "x" })),
        "You need edit access in this project to add folders"
    );
}

// TS: hub/convex/folders.test.ts:245
#[test]
fn deleting_a_folder_moves_what_is_in_it_up_to_its_parent() {
    let w = world("delete");
    let (o, p) = (&w.rohan, &w.priya);
    let marketing = w.make(p, &w.res, None, "Marketing");
    let campaigns = w.make(p, &w.res, Some(&marketing), "Campaigns");
    let q4 = w.make(p, &w.res, Some(&campaigns), "Q4");
    let issue = w.new_issue(p, &w.res, Some(&campaigns), "Ads");
    let page = w.page(&w.priya_id, &w.res, None, Some(&campaigns), "Copy");
    let board = text(&w.l.m(
        p,
        "boards:create",
        json!({ "workspaceId":w.ws,"projectId":w.res,"folderId":campaigns,"name":"Plan" }),
    ));
    let channel = text(&w.l.m(
        p,
        "channels:create",
        json!({ "workspaceId": w.ws, "projectId": w.res, "folderId": campaigns, "name": "ads" }),
    ));

    assert_eq!(w.l.m(p, "folders:remove", json!({ "folderId": campaigns })), json!({ "moved": 5 }));
    let got = w.get(o);
    let folders: Vec<(String, Value)> = got["folders"]
        .as_array()
        .unwrap()
        .iter()
        .map(|f| (text(&f["name"]), f.get("parentId").cloned().unwrap_or(Value::Null)))
        .collect();
    assert_eq!(folders, [("Marketing".to_owned(), Value::Null), ("Q4".to_owned(), json!(marketing))]);
    assert!(got["folders"].as_array().unwrap().iter().any(|f| f["_id"] == q4.as_str()));
    assert_eq!(w.issue(o, &issue)["issue"]["folderId"], marketing.as_str());
    assert_eq!(w.l.row(Table::Docs, &page)["folderId"], marketing.as_str());
    assert_eq!(w.l.row(Table::Boards, &board)["folderId"], marketing.as_str());
    let filed = got["channels"].as_array().unwrap().iter().find(|c| c["_id"] == channel.as_str()).unwrap().clone();
    assert_eq!(filed["folderId"], marketing.as_str());

    // The top folder goes too: everything lands at the top of the project, nothing lost.
    w.l.m(p, "folders:remove", json!({ "folderId": marketing }));
    assert_eq!(w.issue(o, &issue)["issue"].get("folderId"), None);
    assert_eq!(w.issue_titles(o, &w.res), ["Ads"]);
    assert_eq!(w.folder_names(o), ["Q4"]);
}

// TS: hub/convex/folders.test.ts:271
#[test]
fn deleting_a_large_folder_moves_archived_pages_in_batches() {
    let w = world("delete-large");
    let parent = w.make(&w.priya, &w.res, None, "Parent");
    let folder = w.make(&w.priya, &w.res, Some(&parent), "Large");
    let pages =
        w.l.app
            .store
            .write(|tx| {
                (0..1001)
                    .map(|i| {
                        tx.insert(Table::Docs, doc(json!({
            "workspaceId": w.ws, "projectId": w.res, "folderId": folder, "title": format!("Page {i}"),
            "markdown": "", "createdBy": w.priya_id, "updatedBy": w.priya_id, "updatedAt": now(), "archived": true,
        })))
                    })
                    .collect::<anyhow::Result<Vec<_>>>()
            })
            .unwrap();
    let args = json!({ "folderId": folder });
    assert_eq!(w.l.m(&w.priya, "folders:remove", args.clone()), json!({ "moved": 500 }));
    assert_eq!(w.l.row(Table::Folders, &folder)["parentId"], parent);
    let child = w.make(&w.priya, &w.res, Some(&folder), "Late child");
    let Some(Job::Mutation(rest)) = job("folders:removeRest") else { panic!("missing continuation") };
    let step = || {
        w.l.app
            .store
            .write(|tx| {
                let scheduled = tx.first(Table::ScheduledFunctions, &[("name", json!("folders:removeRest"))])?.unwrap();
                tx.delete(Table::ScheduledFunctions, scheduled["_id"].as_str().unwrap())?;
                assert_eq!(scheduled["args"][0], args);
                Ok(rest(&w.l.app, tx, scheduled["args"][0].clone())?)
            })
            .unwrap()
    };
    step();
    assert_eq!(w.l.row(Table::Folders, &folder)["parentId"], parent);
    assert_eq!(w.l.row(Table::Folders, &child)["parentId"], parent);
    step();
    w.l.app
        .store
        .read(|r| {
            assert!(r.get(Table::Folders, &folder)?.is_none());
            for page in &pages {
                assert_eq!(r.get(Table::Docs, page)?.unwrap()["folderId"], parent);
            }
            Ok(())
        })
        .unwrap();
}

#[test]
fn deleting_folders_moves_rows_an_import_kept_aside() {
    let w = world("delete-kept");
    let parent = w.make(&w.priya, &w.res, None, "Parent");
    let folder = w.make(&w.priya, &w.res, Some(&parent), "Child");
    let kept = krnl_core::new_id(Table::Databases);
    w.l.app
        .store
        .write(|tx| {
            tx.conn().execute(
                "insert into importedRows (id, tbl, created, workspaceId, doc) values (?1, 'databases', 1, ?2, ?3)",
                (&kept, &w.ws, json!({ "folderId": folder }).to_string()),
            )?;
            Ok(())
        })
        .unwrap();
    let folder_of_kept = || {
        w.l.app
            .store
            .read(|r| {
                Ok(r.conn().query_row(
                    "select json_extract(doc, '$.folderId') from importedRows where id = ?1",
                    [&kept],
                    |row| row.get::<_, Option<String>>(0),
                )?)
            })
            .unwrap()
    };
    w.l.m(&w.priya, "folders:remove", json!({ "folderId": folder }));
    assert_eq!(folder_of_kept(), Some(parent.clone()));
    w.l.m(&w.priya, "folders:remove", json!({ "folderId": parent }));
    assert_eq!(folder_of_kept(), None);
}

#[test]
fn restricting_a_folder_or_filing_into_one_wakes_the_live_views_that_showed_what_is_in_it() {
    let w = world("wakes");
    let (o, p, s) = (&w.rohan, &w.priya, &w.sam);
    let folder = w.make(o, &w.res, None, "Ops");
    let channel = text(&w.l.m(
        p,
        "channels:create",
        json!({ "workspaceId": w.ws, "projectId": w.res, "folderId": folder, "name": "ops" }),
    ));
    let issue = w.new_issue(p, &w.res, None, "Rota");
    let wake = |path: &str, args: Value, write: (&str, Value)| {
        let (_, reads) = w.l.traced(s, "query", path, args);
        let (done, writes) = w.l.traced(o, "mutation", write.0, write.1);
        done.unwrap();
        wakes(&reads, &writes)
    };
    let list = json!({ "channelId": channel, "paginationOpts": { "numItems": 10, "cursor": null } });
    let restrict = json!({ "folderId": folder, "members": [w.priya_id] });
    assert!(wake("messages:list", list, ("folders:setAccess", restrict)));
    let into = json!({ "kind": "issue", "id": issue, "folderId": folder });
    assert!(wake("issues:list", json!({ "projectId": w.res }), ("folders:file", into)));
    assert_eq!(w.issue_titles(s, &w.res), Vec::<String>::new());
    let open = json!({ "folderId": folder, "members": null });
    assert!(wake("workspaces:get", json!({ "workspaceId": w.ws }), ("folders:setAccess", open)));
}

#[test]
fn a_folder_lists_its_pages_with_their_type_status_and_update_time() {
    let w = world("pages");
    let p = &w.priya;
    let folder = w.make(p, &w.res, None, "Playbooks");
    let page = w.page(&w.priya_id, &w.res, None, Some(&folder), "Bounce handling");
    let database = w.database(&w.priya_id, &w.res, Some(&folder), "Leads");
    let inside: Vec<Value> = w.library(p).into_iter().filter(|i| i["folderId"] == folder.as_str()).collect();
    assert_eq!(inside.len(), 2);
    let listed = |kind: &str| inside.iter().find(|i| i["kind"] == kind).unwrap();
    let (note, table) = (listed("page"), listed("table"));
    assert_eq!(
        (&note["id"], &note["docType"], &note["status"], &note["title"]),
        (&json!(page), &json!("note"), &json!("draft"), &json!("Bounce handling"))
    );
    assert!(note["editedAt"].is_number(), "{note}");
    assert_eq!((&table["id"], &table["title"], &table["count"]), (&json!(database), &json!("Leads"), &json!(0)));
}

/// folders.test.ts "a database filed in a folder is listed there, and moves up with the folder when it is
/// deleted", and a member still reaching a row's page afterwards (KOB-461).
#[test]
fn a_database_filed_in_a_folder_is_listed_there_and_moves_up_with_the_folder_when_it_is_deleted() {
    let w = world("database");
    let p = &w.priya;
    let folder = w.make(p, &w.res, None, "Pipeline");
    let database = w.database(&w.priya_id, &w.res, Some(&folder), "Leads");
    let archived = w.database(&w.priya_id, &w.res, Some(&folder), "Old leads");
    w.l.app.store.write(|tx| tx.patch(Table::Databases, &archived, doc(json!({ "archived": true })))).unwrap();
    let page = w.row_page(&w.priya_id, &database, "Acme");
    let databases_in = || -> Vec<Value> { w.library(p).into_iter().filter(|i| i["kind"] == "table").collect() };
    let listed = databases_in();
    assert_eq!(listed.len(), 1, "an archived database is not listed: {listed:?}");
    assert_eq!(
        (&listed[0]["id"], &listed[0]["folderId"], &listed[0]["title"]),
        (&json!(database), &json!(folder), &json!("Leads"))
    );
    let reads_page = || w.l.q(p, "docs:get", json!({ "docId": page }))["doc"]["_id"] == page.as_str();
    assert!(reads_page());

    // The archived one is filed there too, so it moves up with the other.
    assert_eq!(w.l.m(p, "folders:remove", json!({ "folderId": folder })), json!({ "moved": 2 }));
    assert_eq!(databases_in(), Vec::<Value>::new());
    assert_eq!(w.l.row(Table::Databases, &database).get("folderId"), None);
    assert_eq!(w.l.row(Table::Databases, &archived).get("folderId"), None);
    // A member still reaches the row's page, which is filed where its database is.
    assert!(reads_page());
}

/// fileItem for a database (folders.ts:318): governed by the docs feature like its pages, and its row pages
/// go where it goes. Not a case of its own in folders.test.ts (KOB-463).
#[test]
fn a_database_is_filed_like_a_page_and_its_row_pages_go_with_it() {
    let w = world("file-database");
    let (o, p) = (&w.rohan, &w.priya);
    let open = w.make(o, &w.res, None, "Pipeline");
    let closed = w.make(o, &w.res, None, "Owners only");
    w.set_access(&closed, json!([w.rohan_id]));
    let database = w.database(&w.priya_id, &w.res, None, "Leads");
    let page = w.row_page(&w.priya_id, &database, "Acme");
    let reads_page = || w.l.q(p, "docs:get", json!({ "docId": page })) != Value::Null;

    w.file(p, "database", &database, Some(&open)).unwrap();
    assert_eq!(w.l.row(Table::Databases, &database)["folderId"], open.as_str());
    assert!(reads_page());
    // A member cannot change who sees it, nor file it where she cannot see; an owner can, and its row page
    // goes with it.
    let shared = w.make(o, &w.res, None, "Shared");
    w.set_access(&shared, json!([w.rohan_id, w.priya_id]));
    let refused = |folder: &str| match w.file(p, "database", &database, Some(folder)) {
        Err(AppError::App { message, .. }) => message,
        other => panic!("not refused: {other:?}"),
    };
    assert_eq!(refused(&shared), ASK_AN_ADMIN);
    assert_eq!(refused(&closed), "No such folder");
    w.file(o, "database", &database, Some(&closed)).unwrap();
    assert!(!reads_page());
    w.file(o, "database", &database, None).unwrap();
    assert_eq!(w.l.row(Table::Databases, &database).get("folderId"), None);
    assert!(reads_page());
    // An archived one is not there to file.
    w.l.app.store.write(|tx| tx.patch(Table::Databases, &database, doc(json!({ "archived": true })))).unwrap();
    match w.file(p, "database", &database, Some(&open)) {
        Err(AppError::App { code, message }) => assert_eq!((code, message.as_str()), ("not_found", "No such database")),
        other => panic!("not refused: {other:?}"),
    }
}

#[test]
fn a_workspace_cannot_take_a_folder_past_the_folder_read_cap_where_it_would_be_invisible() {
    let w = world("cap");
    w.l.app
        .store
        .write(|tx| {
            for i in 0..2000 {
                tx.insert(
                    Table::Folders,
                    doc(json!({ "workspaceId": w.ws, "projectId": w.res, "name": format!("Folder {i}"), "order": i + 1 })),
                )?;
            }
            Ok(())
        })
        .unwrap();
    assert_eq!(
        w.l.refused(&w.priya, "folders:create", json!({ "projectId": w.res, "name": "One too many" })),
        "This workspace has too many folders to add another"
    );
}

#[test]
fn a_folder_is_read_by_its_own_id_so_unrelated_pages_and_channels_neither_hide_nor_block_it() {
    let w = world("own-id");
    let p = &w.priya;
    let folder = w.make(p, &w.res, None, "Empty");
    w.l.app
        .store
        .write(|tx| {
            for i in 0..1010 {
                tx.insert(
                    Table::Docs,
                    doc(json!({ "workspaceId": w.ws, "projectId": w.res, "title": format!("Older page {i}"),
                                "markdown": "Older", "createdBy": w.priya_id, "updatedBy": w.priya_id,
                                "updatedAt": now(), "archived": false })),
                )?;
                tx.insert(
                    Table::Channels,
                    doc(json!({ "workspaceId": w.ws, "projectId": w.res, "name": format!("older-{i}") })),
                )?;
            }
            Ok(())
        })
        .unwrap();
    // Deleting the empty folder is not blocked by the project's other content.
    assert_eq!(w.l.m(p, "folders:remove", json!({ "folderId": folder })), json!({ "moved": 0 }));
    // A page and a channel filed now, after 1010 older ones of each, show in their folder. TS also reads docs.list,
    // not ported yet.
    let fresh = w.make(p, &w.res, None, "Fresh");
    let page = w.page(&w.priya_id, &w.res, None, Some(&fresh), "Newest");
    let channel = json!({ "workspaceId": w.ws, "projectId": w.res, "folderId": fresh, "name": "newest" });
    let channel = w.l.put(Table::Channels, channel);
    let filed = |i: &Value, kind: &str, id: &str| i["kind"] == kind && i["id"] == id && i["folderId"] == fresh.as_str();
    assert!(w.library(p).iter().any(|i| filed(i, "page", &page)));
    assert!(w.contents(p).as_array().unwrap().iter().any(|i| filed(i, "channel", &channel)));
}

#[test]
fn the_access_dialog_offers_someone_who_joined_after_500_people_outside_the_project() {
    let w = world("dialog");
    w.l.app
        .store
        .write(|tx| {
            for i in 1..=500 {
                tx.insert(
                    Table::Members,
                    doc(json!({ "workspaceId": w.ws, "kind": "human", "name": format!("Elsewhere {i}"), "role": "guest" })),
                )?;
            }
            Ok(())
        })
        .unwrap();
    w.join("Late", "member", None);
    let folder = w.make(&w.rohan, &w.res, None, "Admin");
    let aud = w.l.q(&w.rohan, "folders:audience", json!({ "folderId": folder }));
    assert!(aud["people"].as_array().unwrap().iter().any(|p| p["name"] == "Late"), "{aud}");
}

#[test]
fn an_agent_reaches_no_more_than_its_device_owner() {
    let w = world("device-owner");
    let o = &w.rohan;
    let scout = w.agent_on(&text(&w.l.row(Table::Members, &w.agent_id)["agent"]["keyId"]), &w.rohan_id, "cursor@mac");
    let admin_f = w.make(o, &w.res, None, "Admin");
    w.set_access(&admin_f, json!([w.priya_id, scout]));
    // Sam connected a device while he was an admin, then stopped being one.
    let (_, bot) = w.device(&w.sam_id, "sam-bot");

    // It cannot be let in without Sam, and the dialog offers it only alongside him.
    assert_eq!(
        w.l.refused(o, "folders:setAccess", json!({ "folderId": admin_f, "members": [w.priya_id, scout, bot] })),
        "Add Sam first, or pick an agent on a device they own"
    );
    let aud = w.l.q(o, "folders:audience", json!({ "folderId": admin_f }));
    let offered = aud["people"].as_array().unwrap().iter().find(|p| p["_id"] == bot.as_str()).unwrap().clone();
    assert_eq!((&offered["ownerId"], &offered["ownerName"]), (&json!(w.sam_id), &json!("Sam")));
    // TS then reads through the agent with it on the list by other means: the agent API and runs (T4, T5).

    // With Sam on the list too, it may.
    w.set_access(&admin_f, json!([w.priya_id, scout, bot, w.sam_id]));
    let listed: Vec<Value> = w.l.row(Table::Folders, &admin_f)["restrictedTo"].as_array().unwrap().clone();
    assert_eq!(listed, [json!(w.priya_id), json!(scout), json!(bot), json!(w.sam_id)]);
}

#[test]
fn what_cannot_be_resolved_counts_as_restricted() {
    let w = world("unresolved");
    let (o, s) = (&w.rohan, &w.sam);
    // A folder past the read limit: its issue is hidden from members, never shown as open.
    let late = w.make(o, &w.res, None, "Late");
    let filed = w.new_issue(o, &w.res, Some(&late), "Past the limit");
    assert!(w.issue_titles(s, &w.res).contains(&"Past the limit".to_owned()));
    w.l.app
        .store
        .write(|tx| {
            for i in 0..2000 {
                tx.insert(
                    Table::Folders,
                    doc(json!({ "workspaceId": w.ws, "projectId": w.res, "name": format!("F{i}"), "order": -1 })),
                )?;
            }
            Ok(())
        })
        .unwrap();
    assert!(!w.issue_titles(s, &w.res).contains(&"Past the limit".to_owned()));
    assert_eq!(w.issue(s, &filed), Value::Null);
    assert_ne!(w.issue(o, &filed), Value::Null);
    // TS also reads a page whose parent is gone through docs.list and docs.get, not ported yet.
}

/// knowledgeBulk.test.ts "file several in a folder", with pages only: a subpage and one in another project are
/// skipped, saying why, and the rest are filed. Boards use the same filing path.
#[test]
fn filing_several_at_once_skips_what_cannot_go_saying_why() {
    let w = world("many");
    let o = &w.rohan;
    let vale = text(&w.l.m(o, "projects:create", json!({ "workspaceId": w.ws, "name": "Vale" })));
    let hr = w.make(o, &vale, None, "HR");
    let plan = w.page(&w.rohan_id, &vale, None, None, "Plan");
    let sub = w.page(&w.rohan_id, &vale, Some(&plan), None, "Plan details");
    let ridge = text(&w.l.m(o, "projects:create", json!({ "workspaceId": w.ws, "name": "Ridge" })));
    let elsewhere = w.page(&w.rohan_id, &ridge, None, None, "Elsewhere");
    let items = json!([{ "kind": "doc", "id": plan }, { "kind": "doc", "id": sub }, { "kind": "doc", "id": elsewhere },
                       { "kind": "doc", "id": plan }]);
    let r = w.l.m(o, "folders:fileMany", json!({ "workspaceId": w.ws, "folderId": hr, "items": items }));
    assert_eq!(
        r,
        json!({ "done": 1, "skipped": [
            { "id": sub, "reason": "A page goes wherever its parent page is; move the top page" },
            { "id": elsewhere, "reason": "No such folder" },
        ] })
    );
    assert_eq!(w.l.row(Table::Docs, &plan)["folderId"], hr.as_str());
    let out = json!({ "workspaceId": w.ws, "folderId": null, "items": [{ "kind": "doc", "id": plan }] });
    assert_eq!(w.l.m(o, "folders:fileMany", out), json!({ "done": 1, "skipped": [] }));
    assert_eq!(w.l.row(Table::Docs, &plan).get("folderId"), None);

    let too_many: Vec<Value> = (0..101).map(|i| json!({ "kind": "issue", "id": format!("x{i}") })).collect();
    assert_eq!(
        w.l.refused(o, "folders:fileMany", json!({ "workspaceId": w.ws, "folderId": null, "items": too_many })),
        "ids: change at most 100 things at once, not 101"
    );
    let board = json!({ "workspaceId": w.ws, "folderId": hr, "items": [{ "kind": "board", "id": plan }] });
    assert_eq!(
        w.l.m(o, "folders:fileMany", board),
        json!({"done":0,"skipped":[{"id":plan,"reason":"No such canvas"}]})
    );
    let board_id = text(&w.l.m(o, "boards:create", json!({"workspaceId":w.ws,"projectId":vale,"name":"Hiring"})));
    let board = json!({"workspaceId":w.ws,"folderId":hr,"items":[{"kind":"board","id":board_id}]});
    assert_eq!(w.l.m(o, "folders:fileMany", board), json!({"done":1,"skipped":[]}));
    assert_eq!(w.l.row(Table::Boards, &board_id)["folderId"], hr.as_str());
}

/// workQueue.test.ts "open queue work stays in its folder": an issue with an open job, or one an open job
/// depends on, stays where it is.
#[test]
fn open_queue_work_stays_in_its_folder() {
    let w = world("queue");
    let o = &w.rohan;
    let folder = w.make(o, &w.res, None, "Elsewhere");
    let first = w.new_issue(o, &w.res, None, "Dependency");
    let second = w.new_issue(o, &w.res, None, "Dependent");
    w.l.app
        .store
        .write(|tx| {
            tx.patch(Table::Issues, &first, doc(json!({ "workQueue": { "state": "canceled", "dependsOn": [] } })))?;
            tx.patch(Table::Issues, &second, doc(json!({ "workQueue": { "state": "queued", "dependsOn": [first] } })))?;
            Ok(())
        })
        .unwrap();
    let held = "This issue is part of open Work queue jobs. Finish or cancel them before moving it";
    assert_eq!(w.file(o, "issue", &second, Some(&folder)).unwrap_err().to_string(), held);
    // The canceled dependency still anchors the open job that names it.
    assert_eq!(w.file(o, "issue", &first, Some(&folder)).unwrap_err().to_string(), held);
    w.l.app
        .store
        .write(|tx| {
            tx.patch(Table::Issues, &second, doc(json!({ "workQueue": { "state": "canceled", "dependsOn": [first] } })))
        })
        .unwrap();
    w.file(o, "issue", &second, Some(&folder)).unwrap();
    assert_eq!(w.issue(o, &second)["issue"]["folderId"], folder.as_str());
}

/// Arguments are checked as their validators check them, and someone in no workspace reaches nothing.
#[test]
fn arguments_and_outsiders() {
    let w = world("args");
    let o = &w.rohan;
    let folder = w.make(o, &w.res, None, "Ops");
    for (path, args) in [
        ("folders:move", json!({ "folderId": folder })),
        ("folders:move", json!({ "folderId": folder, "parentId": w.res })),
        ("folders:setAccess", json!({ "folderId": folder, "members": [w.res] })),
        ("folders:setAccess", json!({ "folderId": folder })),
        ("folders:file", json!({ "kind": "folder", "id": folder, "folderId": null })),
        ("folders:file", json!({ "kind": "issue", "id": folder })),
        ("folders:create", json!({ "projectId": w.res, "name": "x", "extra": 1 })),
        ("folders:rename", json!({ "folderId": w.res, "name": "x" })),
    ] {
        assert!(matches!(w.l.call(o, "mutation", path, args.clone()), Err(AppError::BadArgs(_))), "{path} {args}");
    }

    let out = person("Out");
    w.l.m(&out, "users:ensure", json!({}));
    let not_in = "You are not in this workspace";
    assert_eq!(w.l.refused(&out, "folders:create", json!({ "projectId": w.res, "name": "Mine" })), not_in);
    assert_eq!(w.l.refused(&out, "folders:rename", json!({ "folderId": folder, "name": "Mine" })), not_in);
    assert_eq!(w.l.refused(&out, "folders:remove", json!({ "folderId": folder })), not_in);
    assert_eq!(w.l.q(&out, "folders:contents", json!({ "projectId": w.res })), Value::Null);
    assert_eq!(w.l.q(&out, "folders:audience", json!({ "folderId": folder })), Value::Null);
    // A member who is not an owner or admin is not shown the dialog either.
    assert_eq!(w.l.q(&w.priya, "folders:audience", json!({ "folderId": folder })), Value::Null);
    let names: BTreeSet<String> = w.folder_names(o).into_iter().collect();
    assert_eq!(names, BTreeSet::from(["Ops".to_owned()]));
}

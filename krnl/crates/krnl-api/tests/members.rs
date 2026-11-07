//! People in a workspace through `/api/rpc`, as the UI calls them: who is in it and in each project,
//! their roles and access, removing them and leaving. Ports of hub/convex/projectPeople.test.ts (4
//! of 4), leave.test.ts (4 of 4, without what lives in tables the store does not have yet) and
//! peopleBulk.test.ts (the 2 of its 5 cases that are members.ts's), then the refusals and shapes.
//!
//! The app serves one sign-in. A test binds its token to the person calling, as `signIn` gives
//! today's tests a client per person.

use std::path::PathBuf;
use std::sync::Arc;

use krnl_api::{rpc, App, Identity};
use krnl_core::access::{Viewer, Visible};
use krnl_core::{new_id, Table};
use krnl_store::sign_in::{self, Via};
use krnl_store::{Doc, Index, Order, Store, Write};
use serde_json::{json, Value};

const TOKEN: &str = "local|tester";

struct World {
    app: Arc<App>,
    dir: PathBuf,
}

impl Drop for World {
    fn drop(&mut self) {
        std::fs::remove_dir_all(&self.dir).ok();
    }
}

fn doc(v: Value) -> Doc {
    v.as_object().unwrap().clone()
}

fn text(v: &Value) -> String {
    v.as_str().unwrap_or_else(|| panic!("not a string: {v}")).to_owned()
}

fn world(name: &str) -> World {
    let dir =
        std::env::temp_dir().join(format!("krnl-members-{}-{name}-{:x}", std::process::id(), rand::random::<u64>()));
    std::fs::create_dir_all(&dir).unwrap();
    let store = Store::open(&dir.join("krnl.db"), &[9u8; 32]).unwrap();
    let me = Identity { token_identifier: TOKEN.into(), name: "Tester".into(), email: String::new() };
    World { app: Arc::new(App::new(store, me, None)), dir }
}

impl World {
    fn write<T>(&self, f: impl FnOnce(&Write) -> anyhow::Result<T>) -> T {
        self.app.store.write(f).unwrap()
    }

    fn row(&self, table: Table, id: &str) -> Doc {
        self.app.store.read(|r| r.get(table, id)).unwrap().unwrap()
    }

    /// No binding holds the token, so what follows is called signed out.
    fn sign_out(&self) {
        self.write(|w| {
            if let Some(binding) = w.first(Table::DeviceSignIns, &[("tokenIdentifier", json!(TOKEN))])? {
                w.delete(Table::DeviceSignIns, &text(&binding["_id"]))?;
            }
            Ok(())
        })
    }

    /// Bind `name` to the token, making the account the first time, as today's `signIn` does.
    fn sign_in(&self, name: &str) -> String {
        self.sign_out();
        self.write(|w| {
            let id = match w.first(Table::Users, &[("name", json!(name))])? {
                Some(u) => text(&u["_id"]),
                None => w.insert(
                    Table::Users,
                    doc(json!({
                        "tokenIdentifier": TOKEN, "name": name, "email": format!("{}@example.com", name.to_lowercase())
                    })),
                )?,
            };
            sign_in::bind(w, TOKEN, &id, Via::Ensure)?;
            Ok(id)
        })
    }

    async fn send(&self, kind: &str, path: &str, args: Value) -> Value {
        let out =
            rpc::handle(self.app.clone(), json!({ "calls": [{ "kind": kind, "path": path, "args": args }] })).await;
        out["results"][0].clone()
    }

    async fn call(&self, who: &str, kind: &str, path: &str, args: Value) -> Value {
        self.sign_in(who);
        self.send(kind, path, args).await
    }

    async fn query(&self, who: &str, path: &str, args: Value) -> Value {
        let r = self.call(who, "query", path, args).await;
        assert_eq!(r["status"], "success", "{path} by {who}: {r}");
        r["value"].clone()
    }

    async fn mutation(&self, who: &str, path: &str, args: Value) -> Value {
        let r = self.call(who, "mutation", path, args).await;
        assert_eq!(r["status"], "success", "{path} by {who}: {r}");
        r["value"].clone()
    }

    /// A refusal's `{code, message}`, as the UI reads it.
    async fn refusal(&self, who: &str, kind: &str, path: &str, args: Value) -> Value {
        let r = self.call(who, kind, path, args).await;
        assert_eq!(r["status"], "error", "{path} by {who}: {r}");
        r["errorData"].clone()
    }

    async fn message(&self, who: &str, path: &str, args: Value) -> String {
        text(&self.refusal(who, "mutation", path, args).await["message"])
    }

    /// A call its validator refuses before it runs.
    async fn server_error(&self, who: &str, kind: &str, path: &str, args: Value) {
        let r = self.call(who, kind, path, args).await;
        assert_eq!(r, json!({ "status": "error", "errorMessage": "Server Error" }), "{path}");
    }

    async fn enter(&self, who: &str, code: &str) -> Value {
        self.mutation(who, "rooms:enter", json!({ "code": code })).await
    }

    async fn code(&self, args: Value) -> (String, String) {
        let made = self.mutation("Rohit", "rooms:createCode", args).await;
        (text(&made["id"]), text(&made["display"]))
    }

    async fn get(&self, who: &str, ws: &str) -> Value {
        self.query(who, "workspaces:get", json!({ "workspaceId": ws })).await
    }

    async fn members(&self, who: &str, ws: &str) -> Vec<Value> {
        self.query(who, "members:list", json!({ "workspaceId": ws })).await.as_array().unwrap().clone()
    }

    /// Every grant a member holds, as today's tests read them with `t.run`.
    fn grants_of(&self, member: &str) -> Vec<Doc> {
        let anyone = Viewer { user_id: String::new(), memberships: Default::default() };
        self.app
            .store
            .read(|r| {
                let range = Index::get(Table::Grants, "by_memberId_and_projectId")?.eq("memberId", member);
                let (rows, _) =
                    r.walk(&range, Order::Asc, None)?.visible_page(&anyone, &|_: &Viewer, _: &Doc| true, 500);
                Ok(rows.into_iter().map(Visible::into_inner).collect())
            })
            .unwrap()
    }
}

const ALL_EDIT: &str = r#"{ "agents": "edit", "boards": "edit", "chat": "edit", "docs": "edit", "issues": "edit" }"#;

fn all_edit() -> Value {
    serde_json::from_str(ALL_EDIT).unwrap()
}

fn view_only() -> Value {
    json!({ "agents": "none", "boards": "view", "chat": "view", "docs": "view", "issues": "view" })
}

fn names(rows: &[Value]) -> Vec<String> {
    rows.iter().map(|m| text(&m["member"]["name"])).collect()
}

fn id_of(members: &[Value], name: &str) -> String {
    text(&members.iter().find(|m| m["member"]["name"] == name).unwrap_or_else(|| panic!("no {name}"))["member"]["_id"])
}

impl World {
    /// A device key someone made, and its agent, let in workspace-wide, as the agent API sets one up
    /// when the device first polls. Returns the key and the agent.
    fn device(&self, ws: &str, owner: &str, label: &str, agent: &str) -> (String, String) {
        self.write(|w| {
            let key = w.insert(
                Table::ApiKeys,
                doc(json!({ "workspaceId": ws, "label": label, "tokenHash": format!("hash-{label}"), "hint": "x",
                            "perms": all_edit(), "createdBy": owner, "revoked": false })),
            )?;
            let on = json!({ "runtime": "local", "createdBy": owner, "keyId": key });
            let id = w.insert(
                Table::Members,
                doc(json!({ "workspaceId": ws, "kind": "agent", "name": agent, "role": "member", "agent": on })),
            )?;
            w.insert(Table::Grants, doc(json!({ "workspaceId": ws, "memberId": id, "perms": all_edit() })))?;
            Ok((key, id))
        })
    }

    async fn workspace(&self, who: &str, name: &str) -> String {
        text(&self.mutation(who, "workspaces:create", json!({ "name": name })).await)
    }

    async fn project(&self, who: &str, ws: &str, name: &str) -> String {
        text(&self.mutation(who, "projects:create", json!({ "workspaceId": ws, "name": name })).await)
    }

    async fn of_project(&self, who: &str, project: &str) -> Vec<Value> {
        self.query(who, "members:ofProject", json!({ "projectId": project })).await.as_array().unwrap().clone()
    }
}

/* ------------------------------------------------------------------ projectPeople.test.ts */

/// Rohit's KRNL with Vale and Website; Priya came in with a workspace code, Client with a view-only
/// code for Vale. TS: projectPeople.test.ts `world`
struct Projects {
    w: World,
    ws: String,
    vale: String,
    site: String,
}

async fn projects(name: &str) -> Projects {
    let w = world(name);
    let ws = w.workspace("Rohit", "KRNL").await;
    let vale = w.project("Rohit", &ws, "Vale").await;
    let site = w.project("Rohit", &ws, "Website").await;
    let (_, everyone) = w.code(json!({ "workspaceId": ws })).await;
    w.enter("Priya", &everyone).await;
    let (_, vale_code) = w.code(json!({ "workspaceId": ws, "projectId": vale, "perms": view_only() })).await;
    w.enter("Client", &vale_code).await;
    Projects { w, ws, vale, site }
}

fn by_name(rows: &[Value]) -> std::collections::BTreeMap<String, Value> {
    rows.iter().map(|r| (text(&r["name"]), r.clone())).collect()
}

#[tokio::test(flavor = "multi_thread")]
async fn a_project_lists_everyone_who_can_reach_it_and_how() {
    let Projects { w, vale, site, .. } = projects("of-project").await;
    let people = by_name(&w.of_project("Rohit", &vale).await);
    assert_eq!(people.keys().collect::<Vec<_>>(), ["Client", "Priya", "Rohit"]);
    let rohit = &people["Rohit"];
    assert_eq!((&rohit["via"], &rohit["role"], &rohit["kind"]), (&json!("admin"), &json!("owner"), &json!("human")));
    assert_eq!(rohit["perms"], all_edit());
    assert_eq!((&people["Priya"]["via"], &people["Priya"]["role"]), (&json!("workspace"), &json!("member")));
    let client = &people["Client"];
    assert_eq!((&client["via"], &client["role"], &client["perms"]), (&json!("project"), &json!("guest"), &view_only()));
    let mut keys: Vec<&str> = client.as_object().unwrap().keys().map(String::as_str).collect();
    keys.sort();
    assert_eq!(keys, ["id", "kind", "name", "perms", "role", "via"]);

    // The guest came in through Vale's code, so Website does not list them.
    let website = by_name(&w.of_project("Rohit", &site).await);
    assert_eq!(website.keys().collect::<Vec<_>>(), ["Priya", "Rohit"]);
}

#[tokio::test(flavor = "multi_thread")]
async fn what_each_person_may_do_is_for_admins_only() {
    let Projects { w, vale, .. } = projects("for-admins").await;
    for viewer in ["Priya", "Client"] {
        let rows = w.of_project(viewer, &vale).await;
        assert_eq!(rows.len(), 3, "{viewer}");
        assert!(rows.iter().all(|r| r.get("perms").is_none()), "{viewer}: {rows:?}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn nobody_learns_who_is_in_a_project_they_cannot_see() {
    let Projects { w, site, .. } = projects("cannot-see").await;
    assert!(w.of_project("Client", &site).await.is_empty());
    assert!(w.of_project("Stranger", &site).await.is_empty());
    assert!(w.of_project("Rohit", &new_id(Table::Projects)).await.is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_project_lists_someone_who_joined_after_500_people_who_cannot_reach_it() {
    let Projects { w, ws, vale, .. } = projects("late").await;
    w.write(|wr| {
        for i in 1..=500 {
            wr.insert(
                Table::Members,
                doc(json!({ "workspaceId": ws, "kind": "human", "name": format!("Elsewhere {i}"), "role": "guest" })),
            )?;
        }
        Ok(())
    });
    let (_, code) = w.code(json!({ "workspaceId": ws, "projectId": vale, "perms": view_only() })).await;
    w.enter("Late", &code).await;
    let listed: Vec<String> = w.of_project("Rohit", &vale).await.iter().map(|p| text(&p["name"])).collect();
    assert!(listed.contains(&"Late".to_owned()), "{listed:?}");
}

/* ------------------------------------------------------------------ leave.test.ts */

/// Rohit owns the workspace and his MacBook. Priya is an admin with a laptop of her own; Sam is a
/// member. TS: leave.test.ts `world`, with each device's key and agent as rows (the agent API is not
/// ported yet).
struct Studio {
    w: World,
    ws: String,
    general: String,
    mac: String,
    laptop: String,
    rohit: String,
    priya: String,
    sam: String,
}

async fn studio(name: &str) -> Studio {
    let w = world(name);
    let ws = w.workspace("Rohit", "KRNL").await;
    let res = w.project("Rohit", &ws, "ResumeGuru").await;
    let (_, admins) = w.code(json!({ "workspaceId": ws, "role": "admin" })).await;
    w.enter("Priya", &admins).await;
    let (_, members) = w.code(json!({ "workspaceId": ws })).await;
    w.enter("Sam", &members).await;
    let list = w.members("Rohit", &ws).await;
    let (rohit, priya, sam) = (id_of(&list, "Rohit"), id_of(&list, "Priya"), id_of(&list, "Sam"));
    let (mac, _) = w.device(&ws, &rohit, "mac", "lead@mac");
    let (laptop, _) = w.device(&ws, &priya, "laptop", "claude@laptop");
    let got = w.get("Rohit", &ws).await;
    let general =
        got["channels"].as_array().unwrap().iter().find(|c| c["projectId"] == json!(res) && c["name"] == "general");
    let general = general.unwrap();
    Studio { general: text(&general["_id"]), w, ws, mac, laptop, rohit, priya, sam }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_sole_owner_cannot_leave_and_is_told_what_to_do_instead() {
    let Studio { w, ws, rohit, priya, .. } = studio("sole-owner").await;
    let refused = w.refusal("Rohit", "mutation", "members:leave", json!({ "workspaceId": ws })).await;
    assert_eq!(
        refused,
        json!({ "code": "bad_request", "message": "A workspace needs at least one owner. Make someone else an owner first." })
    );
    // And nothing changed.
    let me = w.members("Rohit", &ws).await.into_iter().find(|m| m["member"]["_id"] == json!(rohit)).unwrap();
    assert_ne!(me["member"]["removed"], true, "{me}");

    // Once there is another owner, the first can go.
    w.mutation("Rohit", "members:setRole", json!({ "memberId": priya, "role": "owner" })).await;
    assert_eq!(w.mutation("Rohit", "members:leave", json!({ "workspaceId": ws })).await, Value::Null);
    assert!(!names(&w.members("Priya", &ws).await).contains(&"Rohit".to_owned()));
}

#[tokio::test(flavor = "multi_thread")]
async fn leaving_stops_everything_that_acted_for_the_person_and_leaves_what_they_wrote() {
    let Studio { w, ws, general, mac, laptop, priya, .. } = studio("leaving").await;
    // What Priya leaves behind: a message and a room code. TS: also a code for a device not set up
    // yet, an MCP client, a dev mode sign-in and two queued runs, which live in tables the store does
    // not have yet or paths not ported (the runs are in a test of their own below).
    let said = text(
        &w.mutation("Priya", "messages:send", json!({ "channelId": general, "body": "The launch note is in the doc" }))
            .await,
    );
    let room = w.mutation("Priya", "rooms:createCode", json!({ "workspaceId": ws })).await;

    assert_eq!(w.mutation("Priya", "members:leave", json!({ "workspaceId": ws })).await, Value::Null);

    // Her laptop's key, and the agent on it.
    assert_eq!(w.row(Table::ApiKeys, &laptop)["revoked"], true);
    let left = names(&w.members("Rohit", &ws).await);
    assert!(!left.contains(&"Priya".to_owned()) && !left.contains(&"claude@laptop".to_owned()), "{left:?}");
    // Nobody gets in with the code she made.
    assert_eq!(w.enter("Newcomer", &text(&room["display"])).await["ok"], false);
    // She reads nothing of the workspace, and it is not one of hers.
    assert_eq!(w.query("Priya", "members:list", json!({ "workspaceId": ws })).await, json!([]));
    let hers = w.query("Priya", "workspaces:mine", json!({})).await;
    assert!(hers.as_array().unwrap().iter().all(|x| x["_id"] != json!(ws)), "{hers}");

    // Rohit's own device carries on, and what Priya wrote is still there, under her name.
    assert_eq!(w.row(Table::ApiKeys, &mac)["revoked"], false);
    assert!(left.contains(&"lead@mac".to_owned()), "{left:?}");
    let message = w.row(Table::Messages, &said);
    assert_eq!((&message["authorId"], &message["body"]), (&json!(priya), &json!("The launch note is in the doc")));
}

#[tokio::test(flavor = "multi_thread")]
async fn someone_let_back_in_with_a_room_code_comes_back_to_none_of_what_they_left() {
    let Studio { w, ws, laptop, priya, .. } = studio("back").await;
    w.mutation("Priya", "members:leave", json!({ "workspaceId": ws })).await;
    let (_, back) = w.code(json!({ "workspaceId": ws })).await;
    assert_eq!(w.enter("Priya", &back).await["ok"], true);
    // A member again, with what the new code gives, and none of her old keys or agents.
    let list = w.members("Rohit", &ws).await;
    let her = list.iter().find(|m| m["member"]["_id"] == json!(priya)).unwrap();
    assert_eq!((&her["member"]["role"], &her["member"]["removed"]), (&json!("member"), &json!(false)));
    assert_eq!(w.row(Table::ApiKeys, &laptop)["revoked"], true);
    assert!(!names(&list).contains(&"claude@laptop".to_owned()));
}

#[tokio::test(flavor = "multi_thread")]
async fn removing_someone_ends_their_membership_the_same_way_as_leaving() {
    let Studio { w, ws, laptop, priya, sam, .. } = studio("removing").await;
    w.mutation("Rohit", "members:remove", json!({ "memberId": priya })).await;
    w.mutation("Rohit", "members:remove", json!({ "memberId": sam })).await;
    assert_eq!(w.row(Table::ApiKeys, &laptop)["revoked"], true);
    assert_eq!(names(&w.members("Rohit", &ws).await), ["Rohit", "lead@mac"]);
}

/// The runs a person asked for that have not started fail when they go, telling no one: whoever
/// asked is the one leaving. A run waiting on one of their device keys ends with the key, and
/// whoever asked for it hears why. TS: hub/convex/members.ts:430, leave.test.ts:188
#[tokio::test(flavor = "multi_thread")]
async fn ending_a_membership_fails_the_runs_they_asked_for() {
    let Studio { w, ws, mac, laptop, rohit, sam, .. } = studio("queued").await;
    let list = w.members("Rohit", &ws).await;
    let (lead, claude) = (id_of(&list, "lead@mac"), id_of(&list, "claude@laptop"));
    let run =
        |by: &str, key: &str, agent: &str| {
            w.write(|wr| {
                wr.insert(
                Table::Runs,
                doc(json!({ "workspaceId": ws, "agentId": agent, "requestedBy": by, "starterId": by, "status": "queued",
                            "deviceKeyId": key, "prompt": "Draft the launch note" })),
            )
            })
        };
    let notices = || w.write(|wr| wr.count(Table::Notifications, &[]));
    // One Sam asked of Rohit's MacBook, and one Rohit asked there, which stays.
    let asked = run(&sam, &mac, &lead);
    let his = run(&rohit, &mac, &lead);
    let before = notices();
    assert_eq!(w.mutation("Rohit", "members:remove", json!({ "memberId": sam })).await, Value::Null);
    let failed = w.row(Table::Runs, &asked);
    let left = "Not started: whoever asked for it left the workspace.";
    assert_eq!((&failed["status"], &failed["tail"]), (&json!("failed"), &json!(left)));
    assert!(failed["endedAt"].is_number());
    assert_eq!(w.row(Table::Runs, &his)["status"], "queued");
    assert_eq!(notices(), before, "nobody is told");
    assert!(!names(&w.members("Rohit", &ws).await).contains(&"Sam".to_owned()));

    // One Rohit asked of Priya's laptop ends with its key when she leaves, and Rohit hears why.
    let on_her_laptop = run(&rohit, &laptop, &claude);
    assert_eq!(w.mutation("Priya", "members:leave", json!({ "workspaceId": ws })).await, Value::Null);
    assert_eq!(w.row(Table::ApiKeys, &laptop)["revoked"], true);
    let ended = w.row(Table::Runs, &on_her_laptop);
    let disconnected = "Not started: its device was disconnected.";
    assert_eq!((&ended["status"], &ended["tail"]), (&json!("failed"), &json!(disconnected)));
    let inbox = w.query("Rohit", "inbox:list", json!({ "workspaceId": ws })).await;
    let titles: Vec<_> = inbox.as_array().unwrap().iter().map(|i| i["n"]["title"].clone()).collect();
    assert!(titles.contains(&json!("claude@laptop did not start")), "{titles:?}");
    assert_eq!(w.row(Table::Runs, &his)["status"], "queued");
    assert!(!names(&w.members("Rohit", &ws).await).contains(&"Priya".to_owned()));
}

/// A row the store cannot load, first in `table`: fields SQLite reads (JSON5, with a trailing
/// comma) but the store does not. Written straight through SQL, as damage would be.
fn damage(w: &World, table: Table, body: Value) -> String {
    let id = new_id(table);
    let text = body.to_string();
    let damaged = format!("{},}}", &text[..text.len() - 1]);
    w.write(|wr| {
        let sql = format!("insert into {} (id, created, doc) values (?1, 1, ?2)", table.name());
        Ok(wr.conn().execute(&sql, krnl_store::rusqlite::params![id, damaged])?)
    });
    id
}

fn repair(w: &World, table: Table, id: &str) {
    w.write(|wr| Ok(wr.conn().execute(&format!("delete from {} where id = ?1", table.name()), [id])?));
}

/// Ending a membership that cannot read every key or queued run in the workspace changes nothing,
/// rather than committing with a key of theirs still live (KOB-411). TS: hub/convex/members.ts:375,
/// where a read that fails throws and the mutation rolls back.
#[tokio::test(flavor = "multi_thread")]
async fn a_removal_that_cannot_read_a_row_it_walks_changes_nothing() {
    let Studio { w, ws, mac, laptop, rohit, priya, sam, .. } = studio("damaged").await;
    let server_error = json!({ "status": "error", "errorMessage": "Server Error" });

    // A key it cannot read, before Priya's laptop's in the workspace's keys.
    let key = damage(&w, Table::ApiKeys, json!({ "workspaceId": ws, "label": "damaged", "createdBy": priya }));
    let r = w.call("Rohit", "mutation", "members:remove", json!({ "memberId": priya })).await;
    assert_eq!(r, server_error);
    assert_eq!(w.row(Table::Members, &priya).get("removed"), None);
    assert_eq!(w.row(Table::ApiKeys, &laptop)["revoked"], false);
    let agent = w.row(Table::Members, &id_of(&w.members("Rohit", &ws).await, "claude@laptop"));
    assert_eq!(agent.get("removed"), None);
    repair(&w, Table::ApiKeys, &key);
    w.mutation("Rohit", "members:remove", json!({ "memberId": priya })).await;
    assert_eq!(w.row(Table::ApiKeys, &laptop)["revoked"], true);

    // A queued run it cannot read, before the one Sam asked for.
    let list = w.members("Rohit", &ws).await;
    let lead = id_of(&list, "lead@mac");
    let asked = w.write(|wr| {
        wr.insert(
            Table::Runs,
            doc(json!({ "workspaceId": ws, "agentId": lead, "requestedBy": sam, "starterId": sam,
                        "status": "queued", "deviceKeyId": mac, "prompt": "Draft the launch note" })),
        )
    });
    let run = damage(&w, Table::Runs, json!({ "workspaceId": ws, "status": "queued", "requestedBy": rohit }));
    let r = w.call("Rohit", "mutation", "members:remove", json!({ "memberId": sam })).await;
    assert_eq!(r, server_error);
    assert_eq!(w.row(Table::Members, &sam).get("removed"), None);
    assert_eq!(w.row(Table::Runs, &asked)["status"], "queued");
    repair(&w, Table::Runs, &run);
    w.mutation("Rohit", "members:remove", json!({ "memberId": sam })).await;
    assert_eq!(w.row(Table::Runs, &asked)["status"], "failed");
}

/* ------------------------------------------------------------------ peopleBulk.test.ts */

/// Rohit's KRNL, which Priya, Jev and Sam joined with a workspace code. TS: peopleBulk.test.ts `world`
async fn crew(name: &str) -> (World, String) {
    let w = world(name);
    let ws = w.workspace("Rohit", "KRNL").await;
    let (_, display) = w.code(json!({ "workspaceId": ws })).await;
    for who in ["Priya", "Jev", "Sam"] {
        w.enter(who, &display).await;
    }
    (w, ws)
}

#[tokio::test(flavor = "multi_thread")]
async fn roles_an_owner_changes_several_at_once_and_those_that_cannot_change_are_skipped_saying_why() {
    let (w, ws) = crew("roles").await;
    let list = w.members("Rohit", &ws).await;
    let [me, p, j, s] = ["Rohit", "Priya", "Jev", "Sam"].map(|n| id_of(&list, n));
    let (_, codex) = w.device(&ws, &me, "MacBook", "codex@mac");
    w.mutation("Rohit", "members:setRole", json!({ "memberId": s, "role": "admin" })).await;

    let r = w
        .mutation(
            "Rohit",
            "members:setRoleMany",
            json!({ "workspaceId": ws, "memberIds": [p, j, s, codex, me, p], "role": "admin" }),
        )
        .await;
    assert_eq!(
        r,
        json!({ "done": 2, "skipped": [
            { "id": s, "reason": "already admin" },
            { "id": codex, "reason": "Agents get access per room, not an admin role" },
            { "id": me, "reason": "that’s you" },
        ] })
    );
    let roles: std::collections::HashMap<String, Value> = w
        .members("Rohit", &ws)
        .await
        .iter()
        .map(|m| (text(&m["member"]["_id"]), m["member"]["role"].clone()))
        .collect();
    assert_eq!((&roles[&p], &roles[&j]), (&json!("admin"), &json!("admin")));
    assert_ne!(roles[&codex], "admin");

    // An admin cannot make owners, and a member changes nobody.
    let as_admin = w
        .mutation("Priya", "members:setRoleMany", json!({ "workspaceId": ws, "memberIds": [j], "role": "owner" }))
        .await;
    assert_eq!(
        as_admin,
        json!({ "done": 0, "skipped": [{ "id": j, "reason": "Only an owner can make or unmake owners" }] })
    );
    w.mutation("Rohit", "members:setRole", json!({ "memberId": p, "role": "member" })).await;
    let member = w
        .message("Priya", "members:setRoleMany", json!({ "workspaceId": ws, "memberIds": [j], "role": "guest" }))
        .await;
    assert!(member.contains("Only an owner or admin"), "{member}");
    let too_many = vec![j.clone(); 101];
    let refused = w
        .message("Rohit", "members:setRoleMany", json!({ "workspaceId": ws, "memberIds": too_many, "role": "guest" }))
        .await;
    assert!(refused.contains("ids: change at most 100 members"), "{refused}");
}

#[tokio::test(flavor = "multi_thread")]
async fn remove_an_owner_removes_several_at_once_and_yourself_an_owner_for_an_admin_and_someone_gone_are_skipped() {
    let (w, ws) = crew("remove-many").await;
    let list = w.members("Rohit", &ws).await;
    let [me, p, j, s] = ["Rohit", "Priya", "Jev", "Sam"].map(|n| id_of(&list, n));
    w.mutation("Rohit", "members:setRole", json!({ "memberId": p, "role": "admin" })).await;

    // An admin may not remove an owner; the others go.
    w.mutation("Rohit", "members:setRole", json!({ "memberId": j, "role": "owner" })).await;
    let by_admin =
        w.mutation("Priya", "members:removeMany", json!({ "workspaceId": ws, "memberIds": [j, s, p] })).await;
    assert_eq!(
        by_admin,
        json!({ "done": 1, "skipped": [
            { "id": j, "reason": "Only an owner can remove an owner" },
            { "id": p, "reason": "that’s you: leave in General instead" },
        ] })
    );
    assert!(w.members("Rohit", &ws).await.iter().all(|m| m["member"]["_id"] != json!(s)));

    let r = w.mutation("Rohit", "members:removeMany", json!({ "workspaceId": ws, "memberIds": [j, p, s, me] })).await;
    assert_eq!(
        r,
        json!({ "done": 2, "skipped": [
            { "id": s, "reason": "gone" },
            { "id": me, "reason": "that’s you: leave in General instead" },
        ] })
    );
    assert_eq!(names(&w.members("Rohit", &ws).await), ["Rohit"]);
}

/* ------------------------------------------------------------------ beyond today's tests */

#[tokio::test(flavor = "multi_thread")]
async fn the_list_shows_grants_and_emails_to_admins_and_a_guest_only_their_projects_people() {
    let Projects { w, ws, vale, .. } = projects("list").await;
    let list = w.members("Rohit", &ws).await;
    let [rohit, priya, client] = ["Rohit", "Priya", "Client"].map(|n| id_of(&list, n));
    // An agent let into Vale by name, and one only let in workspace-wide.
    let (_, scout) = w.device(&ws, &rohit, "mac", "scout@mac");
    w.write(|wr| {
        wr.insert(
            Table::Grants,
            doc(json!({ "workspaceId": ws, "memberId": scout, "projectId": vale, "perms": view_only() })),
        )
    });
    w.device(&ws, &rohit, "rog", "hidden@rog");

    let list = w.members("Rohit", &ws).await;
    assert_eq!(names(&list), ["Rohit", "Priya", "Client", "scout@mac", "hidden@rog"]);
    let priya_row = &list[1];
    let mut keys: Vec<&str> = priya_row.as_object().unwrap().keys().map(String::as_str).collect();
    keys.sort();
    assert_eq!(keys, ["email", "grants", "member"]);
    assert_eq!(priya_row["email"], "priya@example.com");
    let grants = priya_row["grants"].as_array().unwrap();
    assert_eq!(grants.len(), 1);
    assert_eq!(grants[0]["perms"], all_edit());
    assert!(grants[0].get("projectId").is_none(), "{grants:?}");
    assert_eq!((&list[2]["grants"][0]["projectId"], &list[2]["grants"][0]["perms"]), (&json!(vale), &view_only()));
    assert_eq!(list[3]["grants"].as_array().unwrap().len(), 2);
    assert!(list[3]["member"]["agent"]["keyId"].is_string(), "{}", list[3]);

    // A member sees everyone, without grants or emails.
    let seen = w.members("Priya", &ws).await;
    assert_eq!(names(&seen), ["Rohit", "Priya", "Client", "scout@mac", "hidden@rog"]);
    assert!(seen.iter().all(|m| m.get("email").is_none() && m["grants"] == json!([])), "{seen:?}");

    // A guest sees the people who reach Vale and the agents let into it by name, and never how an
    // agent is set up.
    let guest = w.members("Client", &ws).await;
    assert_eq!(names(&guest), ["Rohit", "Priya", "Client", "scout@mac"]);
    assert_eq!(guest[3]["member"]["agent"], json!({ "createdBy": rohit, "runtime": "local" }));
    let mentionable = w.query("Client", "members:mentionable", json!({ "workspaceId": ws })).await;
    let offered: Vec<String> = mentionable.as_array().unwrap().iter().map(|m| text(&m["name"])).collect();
    assert_eq!(offered, ["Rohit", "Priya", "Client", "scout@mac"]);
    assert_eq!(mentionable[3], json!({ "id": scout, "kind": "agent", "name": "scout@mac" }));
    let _ = (priya, client);
}

#[tokio::test(flavor = "multi_thread")]
async fn access_is_set_per_room_and_cleared_by_an_owner_or_admin_only() {
    let Projects { w, ws, vale, site } = projects("access").await;
    let list = w.members("Rohit", &ws).await;
    let [priya, client] = ["Priya", "Client"].map(|n| id_of(&list, n));
    let grants =
        |list: &[Value], id: &str| list.iter().find(|m| m["member"]["_id"] == json!(id)).unwrap()["grants"].clone();

    // Client is let into Website too, then given more in Vale; Priya loses her workspace grant.
    w.mutation("Rohit", "members:setAccess", json!({ "memberId": client, "projectId": site, "perms": view_only() }))
        .await;
    w.mutation("Rohit", "members:setAccess", json!({ "memberId": client, "projectId": vale, "perms": all_edit() }))
        .await;
    w.mutation("Rohit", "members:setAccess", json!({ "memberId": priya, "perms": null })).await;
    let list = w.members("Rohit", &ws).await;
    let theirs = grants(&list, &client);
    assert_eq!(theirs.as_array().unwrap().len(), 2);
    assert!(theirs.as_array().unwrap().iter().any(|g| g["projectId"] == json!(vale) && g["perms"] == all_edit()));
    assert_eq!(grants(&list, &priya), json!([]));
    assert!(w.grants_of(&priya).is_empty());
    // Clearing what is not there changes nothing.
    w.mutation("Rohit", "members:setAccess", json!({ "memberId": priya, "projectId": vale, "perms": null })).await;
    assert!(w.of_project("Rohit", &vale).await.iter().all(|p| p["name"] != "Priya"));

    let refused = |code: &str, message: &str| json!({ "code": code, "message": message });
    assert_eq!(
        w.refusal("Client", "mutation", "members:setAccess", json!({ "memberId": priya, "perms": all_edit() })).await,
        refused("forbidden", "Only an owner or admin can change access")
    );
    let nobody = new_id(Table::Members);
    for (path, args) in [
        ("members:setAccess", json!({ "memberId": nobody, "perms": null })),
        ("members:setRole", json!({ "memberId": nobody, "role": "guest" })),
        ("members:remove", json!({ "memberId": nobody })),
    ] {
        assert_eq!(w.refusal("Rohit", "mutation", path, args).await, refused("not_found", "No such member"), "{path}");
    }
    // Someone outside is told so before anything else.
    w.sign_in("Stranger");
    for (path, args) in [
        ("members:setAccess", json!({ "memberId": priya, "perms": null })),
        ("members:setRole", json!({ "memberId": priya, "role": "guest" })),
        ("members:remove", json!({ "memberId": priya })),
        ("members:setRoleMany", json!({ "workspaceId": ws, "memberIds": [priya], "role": "guest" })),
        ("members:removeMany", json!({ "workspaceId": ws, "memberIds": [priya] })),
        ("members:leave", json!({ "workspaceId": ws })),
    ] {
        assert_eq!(
            w.refusal("Stranger", "mutation", path, args).await,
            refused("forbidden", "You are not in this workspace"),
            "{path}"
        );
    }
    assert_eq!(w.query("Stranger", "members:list", json!({ "workspaceId": ws })).await, json!([]));
    assert_eq!(w.query("Stranger", "members:mentionable", json!({ "workspaceId": ws })).await, json!([]));
    // An admin makes and unmakes no owner, and removes none.
    w.mutation("Rohit", "members:setRole", json!({ "memberId": priya, "role": "admin" })).await;
    let rohit = id_of(&list, "Rohit");
    assert_eq!(
        w.refusal("Priya", "mutation", "members:setRole", json!({ "memberId": rohit, "role": "admin" })).await,
        refused("forbidden", "Only an owner can make or unmake owners")
    );
    assert_eq!(
        w.refusal("Priya", "mutation", "members:remove", json!({ "memberId": rohit })).await,
        refused("forbidden", "Only an owner can remove an owner")
    );
    assert_eq!(
        w.refusal("Client", "mutation", "members:remove", json!({ "memberId": priya })).await,
        refused("forbidden", "Only an owner or admin can remove people")
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn member_calls_check_their_arguments() {
    let Projects { w, ws, vale, .. } = projects("args").await;
    let priya = id_of(&w.members("Rohit", &ws).await, "Priya");
    let mut extra = all_edit();
    extra["extra"] = json!("edit");
    for (kind, path, args) in [
        ("query", "members:list", json!({ "workspaceId": vale })),
        ("query", "members:ofProject", json!({ "projectId": ws })),
        ("query", "members:ofProject", json!({ "projectId": vale, "extra": 1 })),
        ("mutation", "members:setRole", json!({ "memberId": priya, "role": "boss" })),
        ("mutation", "members:setRole", json!({ "memberId": ws, "role": "guest" })),
        ("mutation", "members:setAccess", json!({ "memberId": priya })),
        ("mutation", "members:setAccess", json!({ "memberId": priya, "perms": extra })),
        ("mutation", "members:setAccess", json!({ "memberId": priya, "perms": { "chat": "edit" } })),
        ("mutation", "members:setAccess", json!({ "memberId": priya, "projectId": null, "perms": null })),
        ("mutation", "members:setAccess", json!({ "memberId": priya, "projectId": ws, "perms": null })),
        ("mutation", "members:remove", json!({ "memberId": priya, "extra": 1 })),
        ("mutation", "members:setRoleMany", json!({ "workspaceId": ws, "memberIds": [vale], "role": "guest" })),
        ("mutation", "members:setRoleMany", json!({ "workspaceId": ws, "memberIds": priya, "role": "guest" })),
        ("mutation", "members:removeMany", json!({ "workspaceId": ws, "memberIds": [null] })),
        ("mutation", "members:leave", json!({ "workspaceId": priya })),
    ] {
        w.server_error("Rohit", kind, path, args).await;
    }
    // None of them ran.
    assert_eq!(w.members("Rohit", &ws).await.len(), 3);
}

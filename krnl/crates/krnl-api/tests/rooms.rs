//! Room codes through `/api/rpc`, as the UI calls them: making, listing and revoking codes, and
//! people entering a workspace or a project with one. Ports of hub/convex/rooms.test.ts (all 11
//! cases), then the refusals and the answers' shapes.
//!
//! The app serves one sign-in. Whoever's users row holds its token is the one calling, so a test
//! signs people in by moving the token from row to row, as `signIn` gives today's tests a client
//! per person.

use std::path::PathBuf;
use std::sync::Arc;

use krnl_api::{rpc, App, Identity};
use krnl_core::access::{Viewer, Visible};
use krnl_core::{new_id, Table};
use krnl_store::{Doc, Index, Order, Store, Write};
use serde_json::{json, Value};

const TOKEN: &str = "local|tester";
const BAD: &str = "That code does not open anything. Check it and try again.";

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
        std::env::temp_dir().join(format!("krnl-rooms-{}-{name}-{:x}", std::process::id(), rand::random::<u64>()));
    std::fs::create_dir_all(&dir).unwrap();
    let store = Store::open(&dir.join("krnl.db"), &[8u8; 32]).unwrap();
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

    /// Nobody holds the token, so what follows is called signed out.
    fn sign_out(&self) {
        self.write(|w| {
            if let Some(holder) = w.first(Table::Users, &[("tokenIdentifier", json!(TOKEN))])? {
                let id = text(&holder["_id"]);
                w.patch(Table::Users, &id, doc(json!({ "tokenIdentifier": format!("away|{id}") })))?;
            }
            Ok(())
        })
    }

    /// `name` holds the token, with an account made the first time, as today's `signIn` makes one.
    fn sign_in(&self, name: &str) -> String {
        self.sign_out();
        self.write(|w| match w.first(Table::Users, &[("name", json!(name))])? {
            Some(u) => {
                let id = text(&u["_id"]);
                w.patch(Table::Users, &id, doc(json!({ "tokenIdentifier": TOKEN })))?;
                Ok(id)
            }
            None => w.insert(
                Table::Users,
                doc(json!({ "tokenIdentifier": TOKEN, "name": name, "email": format!("{}@example.com", name.to_lowercase()) })),
            ),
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

/// Rohit's workspace KRNL, with Vale by ResumeGuru and Website. TS: rooms.test.ts `world`
struct Krnl {
    w: World,
    ws: String,
    vale: String,
    site: String,
}

async fn krnl(name: &str) -> Krnl {
    let w = world(name);
    let ws = text(&w.mutation("Rohit", "workspaces:create", json!({ "name": "KRNL" })).await);
    let vale =
        text(&w.mutation("Rohit", "projects:create", json!({ "workspaceId": ws, "name": "Vale by ResumeGuru" })).await);
    let site = text(&w.mutation("Rohit", "projects:create", json!({ "workspaceId": ws, "name": "Website" })).await);
    Krnl { w, ws, vale, site }
}

fn project_ids(got: &Value) -> Vec<String> {
    got["projects"].as_array().unwrap().iter().map(|p| text(&p["project"]["_id"])).collect()
}

fn id_of(members: &[Value], name: &str) -> String {
    text(&members.iter().find(|m| m["member"]["name"] == name).unwrap_or_else(|| panic!("no {name}"))["member"]["_id"])
}

#[tokio::test(flavor = "multi_thread")]
async fn creating_a_workspace_makes_you_its_owner_with_a_general_channel() {
    let Krnl { w, ws, .. } = krnl("owner").await;
    let got = w.get("Rohit", &ws).await;
    assert_eq!(got["me"]["role"], "owner");
    let keys: Vec<String> = got["projects"].as_array().unwrap().iter().map(|p| text(&p["project"]["key"])).collect();
    assert_eq!(keys, ["VBR", "WEB"]);
    let channels: Vec<String> = got["channels"].as_array().unwrap().iter().map(|c| text(&c["name"])).collect();
    assert_eq!(channels, ["general", "general", "general"]);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_project_code_lets_a_guest_into_that_project_only() {
    let Krnl { w, ws, vale, .. } = krnl("guest").await;
    let (_, display) = w.code(json!({ "workspaceId": ws, "projectId": vale })).await;
    assert_eq!(w.get("Manmeet", &ws).await, Value::Null);

    let entered = w.enter("Manmeet", &display.to_lowercase()).await;
    assert_eq!(
        entered,
        json!({ "name": "KRNL / Vale by ResumeGuru", "ok": true, "projectId": vale, "workspaceId": ws })
    );

    let got = w.get("Manmeet", &ws).await;
    assert_eq!(got["me"]["role"], "guest");
    assert_eq!(project_ids(&got), [vale.as_str()]);
    // The workspace #general is out of reach; the project's channel is in.
    assert!(got["channels"].as_array().unwrap().iter().all(|c| c["projectId"] == json!(vale)), "{got}");
    let mine = w.message("Manmeet", "projects:create", json!({ "workspaceId": ws, "name": "Mine" })).await;
    assert!(mine.contains("Guests cannot"), "{mine}");
    let code = w.message("Manmeet", "rooms:createCode", json!({ "workspaceId": ws })).await;
    assert!(code.contains("owner or admin"), "{code}");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_workspace_code_makes_a_member_who_sees_every_project() {
    let Krnl { w, ws, .. } = krnl("member").await;
    let (_, display) = w.code(json!({ "workspaceId": ws })).await;
    assert_eq!(w.enter("Priya", &display).await, json!({ "name": "KRNL", "ok": true, "workspaceId": ws }));
    let got = w.get("Priya", &ws).await;
    assert_eq!(got["me"]["role"], "member");
    assert_eq!(got["projects"].as_array().unwrap().len(), 2);
}

#[tokio::test(flavor = "multi_thread")]
async fn the_access_a_code_carries_is_what_the_joiner_gets() {
    let Krnl { w, ws, vale, .. } = krnl("carries").await;
    let perms = json!({ "chat": "edit", "issues": "comment", "docs": "view", "boards": "none", "agents": "none" });
    let (_, display) = w.code(json!({ "workspaceId": ws, "projectId": vale, "perms": perms })).await;
    w.enter("Client", &display).await;
    let got = w.get("Client", &ws).await;
    assert_eq!(got["projects"][0]["perms"], perms);
}

#[tokio::test(flavor = "multi_thread")]
async fn dead_codes_all_fail_the_same_way() {
    let Krnl { w, ws, .. } = krnl("dead").await;
    let (_, once) = w.code(json!({ "workspaceId": ws, "maxUses": 1 })).await;
    let (revoked, revoked_display) = w.code(json!({ "workspaceId": ws })).await;
    assert_eq!(w.mutation("Rohit", "rooms:revokeCode", json!({ "codeId": revoked })).await, Value::Null);
    w.enter("A", &once).await;
    for code in [once.as_str(), revoked_display.as_str(), "ZZZZ-ZZZZ"] {
        assert_eq!(w.enter("B", code).await, json!({ "error": BAD, "ok": false }), "{code}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_code_whose_expiry_overflows_is_as_dead_or_as_open_as_ts_makes_it() {
    let Krnl { w, ws, .. } = krnl("overflow").await;
    // -1e308 days is minus infinity in TS, so long past; 1e308 days is infinity, so never.
    let (_, past) = w.code(json!({ "workspaceId": ws, "expiresInDays": -1e308 })).await;
    let (_, never) = w.code(json!({ "workspaceId": ws, "expiresInDays": 1e308 })).await;
    assert_eq!(w.enter("A", &past).await, json!({ "error": BAD, "ok": false }));
    assert_eq!(w.enter("B", &never).await["ok"], json!(true));
}

#[tokio::test(flavor = "multi_thread")]
async fn guessing_codes_is_rate_limited() {
    let Krnl { w, .. } = krnl("guessing").await;
    for i in 0..10 {
        assert_eq!(w.enter("Guesser", &format!("AAAA-AAA{i}")).await, json!({ "error": BAD, "ok": false }));
    }
    let limited = w.enter("Guesser", "AAAA-AAAB").await;
    assert_eq!(limited["ok"], false);
    let error = text(&limited["error"]);
    assert!(error.starts_with("Too many tries. Wait ") && error.ends_with("s and try again."), "{error}");
    // Someone else still has their own tries.
    assert_eq!(w.enter("Other", "AAAA-AAAC").await, json!({ "error": BAD, "ok": false }));
}

#[tokio::test(flavor = "multi_thread")]
async fn admins_can_narrow_access_and_remove_people_and_the_last_owner_stays() {
    let Krnl { w, ws, vale, .. } = krnl("narrow").await;
    let (_, display) = w.code(json!({ "workspaceId": ws })).await;
    w.enter("Priya", &display).await;
    let members = w.members("Rohit", &ws).await;
    let p = id_of(&members, "Priya");
    let me = id_of(&members, "Rohit");

    // Take away the workspace grant and give her Vale only.
    w.mutation("Rohit", "members:setAccess", json!({ "memberId": p, "perms": null })).await;
    let all = json!({ "chat": "edit", "issues": "edit", "docs": "edit", "boards": "edit", "agents": "view" });
    w.mutation("Rohit", "members:setAccess", json!({ "memberId": p, "projectId": vale, "perms": all })).await;
    assert_eq!(project_ids(&w.get("Priya", &ws).await), [vale.as_str()]);

    let refused = w.message("Priya", "members:setRole", json!({ "memberId": p, "role": "admin" })).await;
    assert!(refused.contains("owner or admin"), "{refused}");
    let demoted = w.message("Rohit", "members:setRole", json!({ "memberId": me, "role": "member" })).await;
    assert!(demoted.contains("at least one owner"), "{demoted}");
    let removed = w.message("Rohit", "members:remove", json!({ "memberId": me })).await;
    assert!(removed.contains("at least one owner"), "{removed}");

    w.mutation("Rohit", "members:remove", json!({ "memberId": p })).await;
    assert_eq!(w.get("Priya", &ws).await, Value::Null);
}

#[tokio::test(flavor = "multi_thread")]
async fn signed_out_callers_get_nothing() {
    let Krnl { w, ws, .. } = krnl("signed-out").await;
    w.sign_out();
    let get = w.send("query", "workspaces:get", json!({ "workspaceId": ws })).await;
    assert_eq!((&get["status"], &get["value"]), (&json!("success"), &Value::Null));
    let mine = w.send("query", "workspaces:mine", json!({})).await;
    assert_eq!(mine["value"], json!([]));
    let enter = w.send("mutation", "rooms:enter", json!({ "code": "AAAA-AAAA" })).await;
    assert_eq!(enter["errorData"], json!({ "code": "unauthenticated", "message": "Sign in first" }));
}

#[tokio::test(flavor = "multi_thread")]
async fn entering_a_code_you_already_hold_does_not_use_it_up() {
    let Krnl { w, ws, vale, .. } = krnl("hold").await;
    let (_, once) = w.code(json!({ "workspaceId": ws, "projectId": vale, "maxUses": 1 })).await;
    // The owner re-entering their own code changes nothing.
    assert_eq!(w.enter("Rohit", &once).await["ok"], true);
    assert_eq!(w.enter("Manmeet", &once).await["ok"], true);
    // The guest took the one use; a second try is refused as spent.
    assert_eq!(w.enter("Manmeet", &once).await, json!({ "error": BAD, "ok": false }));
}

#[tokio::test(flavor = "multi_thread")]
async fn removing_a_member_clears_all_their_grants_so_rejoining_gets_only_the_new_codes_access() {
    let Krnl { w, ws, vale, .. } = krnl("sec7").await;
    let (_, display) = w.code(json!({ "workspaceId": ws })).await;
    w.enter("Priya", &display).await;
    let priya = id_of(&w.members("Rohit", &ws).await, "Priya");

    // 201 project grants: more than one removal batch.
    w.write(|wr| {
        for i in 0..201 {
            let project = wr.insert(
                Table::Projects,
                doc(
                    json!({ "workspaceId": ws, "name": format!("Extra {i}"), "key": format!("X{i}"), "color": "#000000",
                            "status": "active", "nextIssueNumber": 1, "order": 100 + i }),
                ),
            )?;
            let all = json!({ "chat": "edit", "issues": "edit", "docs": "edit", "boards": "edit", "agents": "edit" });
            wr.insert(
                Table::Grants,
                doc(json!({ "workspaceId": ws, "memberId": priya, "projectId": project, "perms": all })),
            )?;
        }
        Ok(())
    });
    assert_eq!(w.grants_of(&priya).len(), 202);
    // A device code she made and never used goes with her (TS members.ts:393); a used one stays.
    let (unused, used) = w.write(|wr| {
        let p = |extra: serde_json::Value| {
            let mut d = json!({ "workspaceId": ws, "createdBy": priya, "codeHash": format!("h{extra}"),
                                "label": "Mac", "expiresAt": 1.0e13 });
            d.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
            d
        };
        Ok((
            wr.insert(Table::Pairings, doc(p(json!({}))))?,
            wr.insert(Table::Pairings, doc(p(json!({ "keyId": "k1" }))))?,
        ))
    });

    w.mutation("Rohit", "members:remove", json!({ "memberId": priya })).await;
    assert!(w.grants_of(&priya).is_empty());
    let left = w
        .app
        .store
        .read(|r| Ok((r.get(Table::Pairings, &unused)?.is_some(), r.get(Table::Pairings, &used)?.is_some())));
    assert_eq!(left.unwrap(), (false, true));

    // Back in with a view-only code for Vale: that is all she has.
    let view = json!({ "chat": "view", "issues": "view", "docs": "view", "boards": "view", "agents": "none" });
    let (_, vale_code) = w.code(json!({ "workspaceId": ws, "projectId": vale, "perms": view })).await;
    assert_eq!(w.enter("Priya", &vale_code).await["ok"], true);
    let after = w.grants_of(&priya);
    assert_eq!(after.len(), 1);
    assert_eq!((&after[0]["projectId"], &after[0]["perms"]), (&json!(vale), &view));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_code_joins_however_it_was_copied() {
    let Krnl { w, ws, vale, .. } = krnl("copied").await;
    let (_, display) = w.code(json!({ "workspaceId": ws, "projectId": vale })).await;
    assert!(display.len() == 9 && display.as_bytes()[4] == b'-', "{display}");
    let (a, b) = (&display[..4], &display[5..]);
    let forms = [
        display.clone(),
        display.to_lowercase(),
        format!("{a}{b}"),
        format!("  {display}  "),
        format!("{a} {b}"),
        format!("{a} - {b}"),
        format!("{a}\u{2011}{b}"),
        format!("{a}\u{2013}{b}"),
        format!("{a}\u{200b}-{b}"),
        format!("{display}\n"),
    ];
    for (i, code) in forms.iter().enumerate() {
        let joined = w.enter(&format!("Joiner {i}"), code).await;
        assert_eq!(
            (&joined["ok"], &joined["workspaceId"], &joined["projectId"]),
            (&json!(true), &json!(ws), &json!(vale)),
            "{code:?}"
        );
    }
    // Each joined once, so the code counted every one of them.
    let listed = w.query("Rohit", "rooms:listCodes", json!({ "workspaceId": ws })).await;
    assert_eq!(listed[0]["uses"], json!(forms.len()));
}

/* ------------------------------------------------------------------ beyond today's tests */

#[tokio::test(flavor = "multi_thread")]
async fn codes_are_listed_newest_first_for_owners_and_admins_only() {
    let Krnl { w, ws, vale, site } = krnl("listed").await;
    let (first, first_display) = w.code(json!({ "workspaceId": ws })).await;
    let view = json!({ "agents": "none", "boards": "view", "chat": "view", "docs": "view", "issues": "view" });
    let (second, _) =
        w.code(json!({ "workspaceId": ws, "projectId": vale, "perms": view, "maxUses": 3, "expiresInDays": 7 })).await;
    let (admins, admins_display) =
        w.code(json!({ "workspaceId": ws, "projectId": site, "role": "admin", "expiresInDays": 0 })).await;
    let listed = w.query("Rohit", "rooms:listCodes", json!({ "workspaceId": ws })).await;
    let ids: Vec<String> = listed.as_array().unwrap().iter().map(|c| text(&c["_id"])).collect();
    assert_eq!(ids, [admins.clone(), second.clone(), first.clone()]);
    let mut keys: Vec<&str> = listed[1].as_object().unwrap().keys().map(String::as_str).collect();
    keys.sort();
    assert_eq!(
        keys,
        [
            "_id",
            "createdAt",
            "display",
            "expiresAt",
            "maxUses",
            "perms",
            "projectId",
            "projectName",
            "revoked",
            "role",
            "uses"
        ]
    );
    assert_eq!(listed[1]["projectName"], "Vale by ResumeGuru");
    assert_eq!((&listed[1]["role"], &listed[1]["perms"], &listed[1]["maxUses"]), (&json!("guest"), &view, &json!(3)));
    let made = w.row(Table::RoomCodes, &second);
    let expires = made["expiresAt"].as_f64().unwrap() - made["_creationTime"].as_f64().unwrap();
    assert!((expires - 7.0 * 86_400_000.0).abs() < 60_000.0, "{expires}");
    assert_eq!(listed[1]["createdAt"], made["_creationTime"]);
    // Seven days is a time; no days is none.
    assert!(listed[0].get("expiresAt").is_none(), "{}", listed[0]);
    assert_eq!((&listed[0]["role"], &listed[0]["perms"]["agents"]), (&json!("admin"), &json!("edit")));
    assert_eq!(listed[2]["role"], "member");
    assert_eq!(w.row(Table::RoomCodes, &first)["code"], json!(first_display.replace('-', "")));

    // A member is listed nothing; an admin all of them; someone outside is refused.
    w.enter("Priya", &first_display).await;
    assert_eq!(w.query("Priya", "rooms:listCodes", json!({ "workspaceId": ws })).await, json!([]));
    w.enter("Jev", &admins_display).await;
    assert_eq!(w.query("Jev", "rooms:listCodes", json!({ "workspaceId": ws })).await.as_array().unwrap().len(), 3);
    w.sign_in("Stranger");
    let outside = w.refusal("Stranger", "query", "rooms:listCodes", json!({ "workspaceId": ws })).await;
    assert_eq!(outside, json!({ "code": "forbidden", "message": "You are not in this workspace" }));
}

#[tokio::test(flavor = "multi_thread")]
async fn making_and_revoking_codes_is_refused_as_today() {
    let Krnl { w, ws, vale, .. } = krnl("refused").await;
    let (code, display) = w.code(json!({ "workspaceId": ws })).await;
    let refused = |code: &str, message: &str| json!({ "code": code, "message": message });
    assert_eq!(
        w.refusal("Rohit", "mutation", "rooms:createCode", json!({ "workspaceId": ws, "role": "owner" })).await,
        refused("bad_request", "A code cannot make someone an owner")
    );
    let nowhere = new_id(Table::Projects);
    assert_eq!(
        w.refusal("Rohit", "mutation", "rooms:createCode", json!({ "workspaceId": ws, "projectId": nowhere })).await,
        refused("not_found", "No such project")
    );
    let other = text(&w.mutation("Bea", "workspaces:create", json!({ "name": "Bea's" })).await);
    let theirs = text(&w.mutation("Bea", "projects:create", json!({ "workspaceId": other, "name": "Theirs" })).await);
    assert_eq!(
        w.refusal("Rohit", "mutation", "rooms:createCode", json!({ "workspaceId": ws, "projectId": theirs })).await,
        refused("not_found", "No such project")
    );
    assert_eq!(
        w.refusal("Rohit", "mutation", "rooms:revokeCode", json!({ "codeId": new_id(Table::RoomCodes) })).await,
        refused("not_found", "No such code")
    );
    // A member makes and revokes none; someone outside is not in the workspace.
    w.enter("Priya", &display).await;
    assert_eq!(
        w.refusal("Priya", "mutation", "rooms:createCode", json!({ "workspaceId": ws })).await,
        refused("forbidden", "Only an owner or admin can make room codes")
    );
    assert_eq!(
        w.refusal("Priya", "mutation", "rooms:revokeCode", json!({ "codeId": code })).await,
        refused("forbidden", "Only an owner or admin can revoke codes")
    );
    for (path, args) in
        [("rooms:createCode", json!({ "workspaceId": ws })), ("rooms:revokeCode", json!({ "codeId": code }))]
    {
        assert_eq!(
            w.refusal("Bea", "mutation", path, args).await,
            refused("forbidden", "You are not in this workspace")
        );
    }
    // A workspace waiting to be deleted makes no codes, and nobody joins it.
    let (_, vale_code) = w.code(json!({ "workspaceId": ws, "projectId": vale })).await;
    w.write(|wr| {
        wr.patch(Table::Workspaces, &ws, doc(json!({ "deletion": { "at": 1_893_456_000_000i64 } }))).map(|_| ())
    });
    assert_eq!(
        w.refusal("Rohit", "mutation", "rooms:createCode", json!({ "workspaceId": ws })).await["code"],
        "read_only"
    );
    assert_eq!(w.enter("Late", &vale_code).await, json!({ "error": "That workspace is being deleted.", "ok": false }));
}

#[tokio::test(flavor = "multi_thread")]
async fn entering_as_someone_already_in_widens_and_counts_a_use_only_when_it_gives_more() {
    let Krnl { w, ws, vale, .. } = krnl("widen").await;
    let view = json!({ "agents": "none", "boards": "view", "chat": "view", "docs": "view", "issues": "view" });
    let comment = json!({ "agents": "none", "boards": "none", "chat": "comment", "docs": "none", "issues": "view" });
    let (view_id, view_code) = w.code(json!({ "workspaceId": ws, "projectId": vale, "perms": view })).await;
    let (comment_id, comment_code) = w.code(json!({ "workspaceId": ws, "projectId": vale, "perms": comment })).await;
    w.enter("Client", &view_code).await;
    w.enter("Client", &comment_code).await;
    let client = id_of(&w.members("Rohit", &ws).await, "Client");
    let grants = w.grants_of(&client);
    assert_eq!(grants.len(), 1);
    let widened = json!({ "agents": "none", "boards": "view", "chat": "comment", "docs": "view", "issues": "view" });
    assert_eq!(grants[0]["perms"], widened);
    assert_eq!(w.row(Table::RoomCodes, &comment_id)["uses"], json!(1));
    // Again, it gives nothing more and takes no use.
    w.enter("Client", &comment_code).await;
    assert_eq!(w.row(Table::RoomCodes, &comment_id)["uses"], json!(1));
    assert_eq!(w.row(Table::RoomCodes, &view_id)["uses"], json!(1));
    // An expired code opens nothing.
    w.write(|wr| wr.patch(Table::RoomCodes, &view_id, doc(json!({ "expiresAt": 1 }))).map(|_| ()));
    assert_eq!(w.enter("Newcomer", &view_code).await, json!({ "error": BAD, "ok": false }));
    // Entering remembers the workspace as the last one visited.
    assert_eq!(w.row(Table::Users, &w.sign_in("Client"))["lastWorkspaceId"], json!(ws));
}

#[tokio::test(flavor = "multi_thread")]
async fn room_calls_check_their_arguments() {
    let Krnl { w, ws, vale, .. } = krnl("args").await;
    let (code, _) = w.code(json!({ "workspaceId": ws })).await;
    let mut extra = json!({ "chat": "edit", "issues": "edit", "docs": "edit", "boards": "edit", "agents": "edit" });
    extra["extra"] = json!("edit");
    for (kind, path, args) in [
        ("mutation", "rooms:createCode", json!({ "workspaceId": vale })),
        ("mutation", "rooms:createCode", json!({ "workspaceId": ws, "role": "boss" })),
        ("mutation", "rooms:createCode", json!({ "workspaceId": ws, "projectId": ws })),
        ("mutation", "rooms:createCode", json!({ "workspaceId": ws, "perms": { "chat": "edit" } })),
        ("mutation", "rooms:createCode", json!({ "workspaceId": ws, "perms": extra })),
        ("mutation", "rooms:createCode", json!({ "workspaceId": ws, "maxUses": null })),
        ("mutation", "rooms:createCode", json!({ "workspaceId": ws, "maxUses": "2" })),
        ("mutation", "rooms:createCode", json!({ "workspaceId": ws, "extra": 1 })),
        ("mutation", "rooms:revokeCode", json!({ "codeId": ws })),
        ("mutation", "rooms:revokeCode", json!({})),
        ("mutation", "rooms:enter", json!({ "code": 1234 })),
        ("mutation", "rooms:enter", json!({})),
        ("query", "rooms:listCodes", json!({ "workspaceId": code })),
    ] {
        w.server_error("Rohit", kind, path, args).await;
    }
    // None of them made a code, and a mutation is not a query.
    assert_eq!(w.query("Rohit", "rooms:listCodes", json!({ "workspaceId": ws })).await.as_array().unwrap().len(), 1);
    assert_eq!(w.call("Rohit", "query", "rooms:enter", json!({ "code": "AAAA-AAAA" })).await["status"], "error");
}

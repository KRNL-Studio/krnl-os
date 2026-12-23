//! One AI connection in all of a person's spaces: where a call goes, who it is there, and every way it
//! ends. All of it goes through the MCP route, as an AI's calls do.

use super::*;
use crate::functions::keys::sha256;
use crate::functions::world::{person, World};
use crate::Identity;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use sha2::{Digest, Sha256};
use std::collections::BTreeSet;

const ORIGIN: &str = "http://127.0.0.1:5173";
const REDIRECT: &str = "http://127.0.0.1:45678/callback";
const VERIFIER: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

/// the owner's own workspace, one he shares with Bea, and Bea's, where he is a guest of one project.
struct Three {
    w: World,
    rohan: Identity,
    bea: Identity,
    own: String,
    team: String,
    team_project: String,
    /// Rohan's member row in Bea's workspace.
    guest: String,
    shared: String,
    shared_project: String,
    hidden_project: String,
}

fn text(v: &Value) -> String {
    v.as_str().unwrap_or_else(|| panic!("{v}")).to_owned()
}

impl Three {
    fn new(name: &str) -> Three {
        let w = World::new(name);
        w.app.set_mcp_origin(ORIGIN);
        let (rohan, bea) = (w.owner.clone(), person("bea"));
        let own = w.ws.clone();
        w.ok(&bea, "users:ensure", json!({}));
        let made = |who: &Identity, name: &str| text(&w.ok(who, "workspaces:create", json!({ "name": name })));
        let (team, shared) = (made(&rohan, "Vale"), made(&bea, "Acme"));
        let project = |who: &Identity, ws: &str, name: &str| {
            w.ok(who, "projects:create", json!({ "workspaceId": ws, "name": name }));
            let all = w.ok(who, "workspaces:get", json!({ "workspaceId": ws }));
            let found = all["projects"].as_array().unwrap().iter().find(|p| p["project"]["name"] == name);
            text(&found.unwrap_or_else(|| panic!("{name}: {all}"))["project"]["_id"])
        };
        let team_project = project(&rohan, &team, "Website");
        let (shared_project, hidden_project) = (project(&bea, &shared, "Launch"), project(&bea, &shared, "Payroll"));
        let user = |who: &Identity| text(&w.ok(who, "users:me", json!({}))["_id"]);
        let member = |ws: &str, who: &Identity, role: &str| {
            w.put(
                Table::Members,
                json!({ "workspaceId": ws, "kind": "human", "userId": user(who), "name": who.name, "role": role }),
            )
        };
        let edit = json!({ "chat": "edit", "issues": "edit", "docs": "edit", "boards": "edit", "agents": "view" });
        let in_team = member(&team, &bea, "member");
        w.put(Table::Grants, json!({ "workspaceId": team, "memberId": in_team, "perms": edit }));
        let guest = member(&shared, &rohan, "guest");
        let view = json!({ "chat": "view", "issues": "view", "docs": "view", "boards": "view", "agents": "none" });
        w.put(
            Table::Grants,
            json!({ "workspaceId": shared, "memberId": guest, "projectId": shared_project, "perms": view }),
        );
        Three { rohan, bea, own, team, team_project, guest, shared, shared_project, hidden_project, w }
    }

    /// What an OAuth endpoint answers.
    async fn post(&self, path: &str, kind: &str, body: String) -> Value {
        let req = axum::extract::Request::post(path).header("content-type", kind).body(body.into()).unwrap();
        let res = crate::functions::agent_dispatch::serve_mcp(self.w.app.clone(), req).await;
        let body = axum::body::to_bytes(res.into_body(), 1 << 16).await.unwrap();
        serde_json::from_slice(&body).unwrap()
    }

    /// Connect an AI as an MCP client does, with what the person agreed to.
    async fn connect(&self, who: &Identity, name: &str, consent: Value) -> Tokens {
        let client = json!({ "client_name": name, "redirect_uris": [REDIRECT] }).to_string();
        let client = text(&self.post("/api/mcp/register", "application/json", client).await["client_id"]);
        let mut request = json!({
            "clientId": client, "redirectUri": REDIRECT, "resource": format!("{ORIGIN}/api/mcp"),
            "challenge": URL_SAFE_NO_PAD.encode(Sha256::digest(VERIFIER)), "responseType": "code",
            "challengeMethod": "S256", "requestedScope": "read write",
        });
        request.as_object_mut().unwrap().extend(consent.as_object().unwrap().clone());
        let code = text(&self.w.ok(who, "mcpOAuth:consent", request)["code"]);
        let form = [("grant_type", "authorization_code"), ("code", &code), ("code_verifier", VERIFIER)];
        self.exchange(&client, &form).await.unwrap()
    }

    async fn exchange(&self, client: &str, fields: &[(&str, &str)]) -> Result<Tokens, String> {
        let resource = format!("{ORIGIN}/api/mcp");
        let mut form = url::form_urlencoded::Serializer::new(String::new());
        form.append_pair("client_id", client).append_pair("resource", &resource).append_pair("redirect_uri", REDIRECT);
        form.extend_pairs(fields);
        let got = self.post("/api/mcp/token", "application/x-www-form-urlencoded", form.finish()).await;
        if let Some(e) = got["error"].as_str() {
            return Err(e.to_owned());
        }
        Ok(Tokens {
            client: client.to_owned(),
            access: text(&got["access_token"]),
            refresh: text(&got["refresh_token"]),
        })
    }

    async fn everywhere(&self, who: &Identity, name: &str) -> Tokens {
        let first = self.w.ok(who, "workspaces:mine", json!({}))[0]["_id"].clone();
        self.connect(who, name, json!({ "workspaceId": first, "scope": "write", "everywhere": true })).await
    }

    async fn call(&self, ai: &Tokens, tool: &str, args: Value) -> Result<Value, String> {
        self.w.tool(&ai.access, tool, args).await
    }

    fn connection(&self, who: &Identity, name: &str) -> Value {
        let all = self.w.ok(who, "mcpOAuth:list", json!({ "paginationOpts": { "numItems": 50, "cursor": null } }));
        let mut found = all["page"].as_array().unwrap().iter().filter(|c| c["name"] == name && c["revoked"] == false);
        let one = found.next().unwrap_or_else(|| panic!("{name}: {all}")).clone();
        assert!(found.next().is_none(), "{all}");
        one
    }

    fn switch(&self, connection: &Value, ws: &str, on: bool) {
        self.w.ok(
            &self.rohan,
            "spaces:switch",
            json!({ "connectionId": connection["id"], "workspaceId": ws, "on": on }),
        );
    }

    fn issue(&self, title: &str) -> Doc {
        let read = |r: &Read| Ok(take(r.scan(Table::Issues, &[], Order::Asc, None)?, 100, |_| true));
        let all: Vec<Doc> = self.w.app.store.read(read).unwrap();
        all.into_iter().find(|i| i["title"] == title).unwrap()
    }

    fn count(&self, table: Table, eq: &[(&str, Value)]) -> usize {
        let read = |r: &Read| Ok(take(r.scan(table, eq, Order::Asc, None)?, 1000, |_| true).len());
        self.w.app.store.read(read).unwrap()
    }
}

struct Tokens {
    client: String,
    access: String,
    refresh: String,
}

#[tokio::test]
async fn one_connection_writes_where_it_is_told_and_asks_when_it_is_not() {
    let t = Three::new("spaces-where");
    let ai = t.everywhere(&t.rohan, "Claude").await;

    let asked = t.call(&ai, "issue_add", json!({ "project": "Website", "title": "Lost" })).await.unwrap_err();
    for space in ["\"KRNL\" (personal)", "\"Vale\" (team)", "\"Acme\" (shared with them)"] {
        assert!(asked.contains("Which space") && asked.contains(space), "{asked}");
    }
    assert_eq!(t.count(Table::Issues, &[]), 0, "a question writes nothing");

    t.call(&ai, "issue_add", json!({ "space": "vale", "project": "Website", "title": "Fix it" })).await.unwrap();
    let issue = text(&t.issue("Fix it")["_id"]);
    // By its id or its address it needs no space, and another space is refused.
    let link = format!("{ORIGIN}/w/{}/p/{}/issues/{issue}", t.team, t.team_project);
    for id in [&issue, &link] {
        let got = t.call(&ai, "issue", json!({ "id": id })).await.unwrap();
        assert_eq!(got["title"], "Fix it", "{got}");
    }
    let wrong = t.call(&ai, "issue", json!({ "id": link, "space": "KRNL" })).await.unwrap_err();
    assert!(wrong.contains("in \"Vale\", not in \"KRNL\""), "{wrong}");
    t.call(&ai, "issue", json!({ "id": issue, "space": "KRNL" })).await.unwrap_err();

    // What it changed names the AI and the person, in the space it changed.
    let row = t.w.app.store.read(|r| r.get(Table::Issues, &issue)).unwrap().unwrap();
    assert_eq!((row["workspaceId"].as_str(), row["mcpClient"].as_str()), (Some(t.team.as_str()), Some("Claude")));
}

#[tokio::test]
async fn the_brief_says_about_me_once_then_the_spaces_and_search_looks_in_each() {
    let t = Three::new("spaces-brief");
    let ai = t.everywhere(&t.rohan, "Claude").await;
    let saved = json!({ "change": "add", "text": "Prefers short answers" });
    t.call(&ai, "about_me_write", saved).await.unwrap();

    let first = text(&t.call(&ai, "brief", json!({})).await.unwrap());
    assert!(first.contains("Prefers short answers") && first.contains("\"Vale\" (team)"), "{first}");
    assert!(first.contains("Call brief again with space"), "{first}");
    let vale = text(&t.call(&ai, "brief", json!({ "space": "Vale" })).await.unwrap());
    assert!(vale.contains("in the workspace \"Vale\"") && vale.contains("Their other spaces: \"KRNL\""), "{vale}");
    assert_eq!(vale.matches("Prefers short answers").count(), 1);

    for (ws, project) in [(&t.own, None), (&t.team, Some(&t.team_project))] {
        let mut doc = json!({ "workspaceId": ws, "title": "Aardvark plan" });
        if let Some(project) = project {
            doc["projectId"] = json!(project);
        }
        t.w.ok(&t.rohan, "docs:create", doc);
    }
    let found = t.call(&ai, "search", json!({ "query": "Aardvark" })).await.unwrap();
    let mut spaces: Vec<_> = found["results"].as_array().unwrap().iter().map(|r| text(&r["space"])).collect();
    spaces.sort();
    assert_eq!(spaces, ["KRNL", "Vale"], "{found}");
    // What search gave goes back to fetch as it is.
    for hit in found["results"].as_array().unwrap() {
        assert_eq!(t.call(&ai, "fetch", json!({ "id": hit["id"] })).await.unwrap()["title"], "Aardvark plan");
    }
}

#[tokio::test]
async fn a_guests_ai_reaches_the_projects_they_were_given_at_their_level_and_learns_of_no_other() {
    let t = Three::new("spaces-guest");
    let ai = t.everywhere(&t.rohan, "Claude").await;
    let made = |project: &str, title: &str| {
        text(&t.w.ok(&t.bea, "issues:create", json!({ "projectId": project, "title": title }))["id"])
    };
    let (open, hidden) = (made(&t.shared_project, "Launch day"), made(&t.hidden_project, "Salaries"));
    assert_eq!(t.call(&ai, "issue", json!({ "id": open })).await.unwrap()["title"], "Launch day");

    // One they cannot see is answered like one that is nowhere.
    let nowhere = krnl_core::new_id(Table::Issues);
    let (secret, nothing) = (
        t.call(&ai, "issue", json!({ "id": hidden })).await.unwrap_err(),
        t.call(&ai, "issue", json!({ "id": nowhere })).await.unwrap_err(),
    );
    assert_eq!(secret, nothing);
    let projects = t.call(&ai, "projects", json!({ "space": "Acme" })).await.unwrap().to_string();
    assert!(projects.contains("Launch") && !projects.contains("Payroll"), "{projects}");

    // They may only look, so it may only look, though it was given edit access.
    let before = t.count(Table::Issues, &[]);
    let refused = json!({ "space": "Acme", "project": "Launch", "title": "Mine" });
    t.call(&ai, "issue_add", refused).await.unwrap_err();
    t.call(&ai, "issue_comment", json!({ "id": open, "text": "Hello" })).await.unwrap_err();
    assert_eq!(t.count(Table::Issues, &[]), before);
}

#[tokio::test]
async fn each_space_keeps_its_own_settings_and_a_yes_in_one_is_not_a_yes_in_another() {
    let t = Three::new("spaces-settings");
    let ai = t.everywhere(&t.rohan, "Claude").await;
    let all = t.connection(&t.rohan, "Claude");
    let set = |ws: &str, group: &str, setting: &str| {
        let args = json!({ "connectionId": all["id"], "workspaceId": ws, "group": group, "setting": setting });
        t.w.ok(&t.rohan, "permissions:set", args);
    };
    set(&t.team, "issues", "off");
    let add = |space: &str| json!({ "space": space, "title": "A", "project": "Website" });
    let off = t.call(&ai, "issue_add", add("Vale")).await.unwrap_err();
    assert!(off.contains("turned off"), "{off}");
    t.w.ok(&t.rohan, "projects:create", json!({ "workspaceId": t.own, "name": "Website" }));
    t.call(&ai, "issue_add", add("KRNL")).await.unwrap();
    let kept = t.call(&ai, "issue", json!({ "id": t.issue("A")["_id"] })).await.unwrap();

    // Deleting asks in each space, and the question waits in the Inbox of the space it is about.
    let delete = json!({ "kind": "issue", "id": t.issue("A")["_id"], "confirm": kept["key"] });
    let held = t.call(&ai, "delete_forever", delete.clone()).await.unwrap();
    assert_eq!(held["status"], "waiting", "{held}");
    let asked = |ws: &str| t.w.ok(&t.rohan, "approvals:list", json!({ "workspaceId": ws }));
    assert_eq!((asked(&t.own).as_array().unwrap().len(), asked(&t.team)), (1, json!([])));
    let request = asked(&t.own)[0]["_id"].clone();
    let done = t.w.ok(&t.rohan, "approvals:decide", json!({ "requestId": request, "decision": "always" }));
    assert_eq!(done["status"], "done", "{done}");
    let answer = t.call(&ai, "approval", json!({ "id": held["request"], "seconds": 0 })).await.unwrap();
    assert_eq!((&answer["status"], &answer["result"]["done"]), (&json!("allowed"), &json!(true)), "{answer}");
    let other = json!({ "connectionId": all["id"], "workspaceId": t.team });
    let groups = t.w.ok(&t.rohan, "permissions:get", other);
    let delete = groups["groups"].as_array().unwrap().iter().find(|g| g["group"] == "delete").unwrap();
    assert_eq!(delete["setting"], "ask");
    // Settings that name no space are refused, and so are somebody else's.
    let no_space = t.w.refused(&t.rohan, "permissions:get", json!({ "connectionId": all["id"] }));
    assert!(no_space.contains("which space"), "{no_space}");
    let others = json!({ "connectionId": all["id"], "workspaceId": t.team, "group": "delete", "setting": "allow" });
    assert!(t.w.refused(&t.bea, "permissions:set", others).contains("Not your connection"));
}

#[tokio::test]
async fn a_space_turned_off_is_not_offered_and_says_so_and_can_be_turned_on_again() {
    let t = Three::new("spaces-switch");
    let ai = t.everywhere(&t.rohan, "Claude").await;
    t.call(&ai, "issue_add", json!({ "space": "Vale", "project": "Website", "title": "Plan" })).await.unwrap();
    let read = json!({ "id": t.issue("Plan")["_id"] });
    t.call(&ai, "issue", read.clone()).await.unwrap();
    let all = t.connection(&t.rohan, "Claude");
    t.switch(&all, &t.team, false);
    let told = t.call(&ai, "docs", json!({ "space": "Vale" })).await.unwrap_err();
    assert!(told.contains("turned this AI off in \"Vale\""), "{told}");
    assert!(t.call(&ai, "issue", read.clone()).await.unwrap_err().contains("No space says"));
    let brief = text(&t.call(&ai, "brief", json!({})).await.unwrap());
    assert!(!brief.contains("Vale") && brief.contains("Acme"), "{brief}");
    let page = t.w.ok(&t.rohan, "spaces:connection", json!({ "connectionId": all["id"] }));
    let on: Vec<_> = page["spaces"].as_array().unwrap().iter().map(|s| (text(&s["name"]), s["on"] == true)).collect();
    assert_eq!(on, [("KRNL".into(), true), ("Vale".into(), false), ("Acme".into(), true)]);
    assert_eq!((&all["off"], &t.connection(&t.rohan, "Claude")["off"]), (&json!([]), &json!([t.team])));
    t.switch(&all, &t.team, true);
    t.call(&ai, "issue", read).await.unwrap();
    // Nobody else turns it on or off.
    let args = json!({ "connectionId": all["id"], "workspaceId": t.team, "on": false });
    assert!(t.w.refused(&t.bea, "spaces:switch", args).contains("Not your connection"));
}

/// An app that was agreed to is on the page as soon as it has signed in, and a switch shows in every window.
#[tokio::test]
async fn a_connection_to_all_spaces_is_live_for_its_person_and_for_nobody_else() {
    let t = Three::new("spaces-live");
    let ai = t.everywhere(&t.rohan, "Claude").await;
    let id = t.connection(&t.rohan, "Claude")["id"].clone();
    // What a read listens for, and what a write says: each a topic with one table, as the app matches them.
    let pairs = |scopes: &Value| {
        let tables = |s: &Value| s["tables"].as_array().into_iter().flatten().map(text).collect::<Vec<_>>();
        let scopes = scopes.as_array().into_iter().flatten();
        scopes.flat_map(|s| tables(s).into_iter().map(|t| (text(&s["topic"]), t))).collect::<BTreeSet<_>>()
    };
    let rpc = async |who: &Identity, kind: &str, path: &str, args: Value| {
        let calls = json!({ "calls": [{ "kind": kind, "path": path, "args": args }] });
        let answer = crate::rpc::handle_as(t.w.app.clone(), who.clone(), calls).await["results"][0].take();
        assert_eq!(answer["status"], "success", "{answer}");
        pairs(&answer["deps"])
    };
    let first = json!({ "paginationOpts": { "numItems": 20, "cursor": null } });
    let list = rpc(&t.rohan, "query", "mcpOAuth:list", first.clone()).await;
    let page = rpc(&t.rohan, "query", "spaces:connection", json!({ "connectionId": id })).await;
    let beas = rpc(&t.bea, "query", "mcpOAuth:list", first).await;

    let mut notices = t.w.app.hub.subscribe();
    let mut told = |table: &str| {
        let all = std::iter::from_fn(|| notices.try_recv().ok());
        let all = pairs(&all.map(|n| json!({ "topic": n.topic, "tables": n.payload["tables"] })).collect());
        all.into_iter().filter(|(_, of)| of == table).collect::<BTreeSet<_>>()
    };
    t.exchange(&ai.client, &[("grant_type", "refresh_token"), ("refresh_token", &ai.refresh)]).await.unwrap();
    let signed_in = told("mcpTokens");
    assert!(!signed_in.is_disjoint(&list), "{signed_in:?} {list:?}");
    assert!(signed_in.is_disjoint(&beas), "{signed_in:?}");
    let off = json!({ "connectionId": id, "workspaceId": t.team, "on": false });
    rpc(&t.rohan, "mutation", "spaces:switch", off).await;
    let switched = told("mcpGrants");
    assert!(!switched.is_disjoint(&page), "{switched:?} {page:?}");
}

#[tokio::test]
async fn a_team_can_keep_members_own_ais_out_and_let_them_in_again() {
    let t = Three::new("spaces-team");
    let (rohans, beas) = (t.everywhere(&t.rohan, "Claude").await, t.everywhere(&t.bea, "Codex").await);
    let single = t.connect(&t.bea, "Cursor", json!({ "workspaceId": t.team, "scope": "write" })).await;
    let set = |who: &Identity, allow: bool| {
        t.w.call(who, "spaces:setOwnAis", json!({ "workspaceId": t.team, "allow": allow })).map_err(|e| e.to_string())
    };
    assert!(set(&t.bea, false).unwrap_err().contains("Only an owner or admin"));
    set(&t.rohan, false).unwrap();
    // The connection to all her spaces, and the one made for this workspace before there were any.
    for (ai, args) in [(&beas, json!({ "space": "Vale" })), (&single, json!({}))] {
        let told = t.call(ai, "projects", args).await.unwrap_err();
        assert!(told.contains("\"Vale\" keeps members’ own AIs out"), "{told}");
    }
    t.call(&beas, "projects", json!({ "space": "Acme" })).await.unwrap();
    t.call(&rohans, "projects", json!({ "space": "Vale" })).await.unwrap();
    set(&t.rohan, true).unwrap();
    t.call(&beas, "projects", json!({ "space": "Vale" })).await.unwrap();
    t.call(&single, "projects", json!({})).await.unwrap();
}

#[tokio::test]
async fn use_it_in_all_my_spaces_keeps_the_sign_in_and_what_it_may_do() {
    let t = Three::new("spaces-widen");
    let ai = t.connect(&t.rohan, "Claude", json!({ "workspaceId": t.team, "scope": "write" })).await;
    let before = t.connection(&t.rohan, "Claude");
    let set = |group: &str, setting: &str| {
        t.w.ok(
            &t.rohan,
            "permissions:set",
            json!({ "connectionId": before["id"], "group": group, "setting": setting }),
        );
    };
    set("docs", "off");
    set("delete", "allow");
    // Until it is asked to, it stays in its one workspace and is never asked which.
    let here = t.call(&ai, "projects", json!({})).await.unwrap().to_string();
    assert!(here.contains("Website"), "{here}");
    t.call(&ai, "projects", json!({ "space": "KRNL" })).await.unwrap_err();

    let page = t.w.ok(&t.rohan, "spaces:connection", json!({ "connectionId": before["id"] }));
    assert_eq!((&page["everywhere"], &page["canWiden"]), (&json!(false), &json!(true)));
    let widen = |who: &Identity| t.w.call(who, "spaces:everywhere", json!({ "connectionId": before["id"] }));
    assert!(widen(&t.bea).unwrap_err().to_string().contains("Not your connection"));
    let all = widen(&t.rohan).unwrap();
    assert_eq!(widen(&t.rohan).unwrap(), all, "pressing it twice changes nothing more");
    assert_eq!(t.connection(&t.rohan, "Claude")["id"], all["connectionId"]);

    // The same token, and the one it is traded for.
    assert!(t.call(&ai, "projects", json!({})).await.unwrap_err().contains("Which space"));
    let next =
        t.exchange(&ai.client, &[("grant_type", "refresh_token"), ("refresh_token", &ai.refresh)]).await.unwrap();
    for ai in [&ai, &next] {
        t.call(ai, "projects", json!({ "space": "KRNL" })).await.unwrap();
    }
    // Where it was, its settings are as they were. Elsewhere only what was stricter came along.
    let setting = |ws: &str, group: &str| {
        let got =
            t.w.ok(&t.rohan, "permissions:get", json!({ "connectionId": all["connectionId"], "workspaceId": ws }));
        text(&got["groups"].as_array().unwrap().iter().find(|g| g["group"] == group).unwrap()["setting"])
    };
    assert_eq!((setting(&t.team, "docs"), setting(&t.team, "delete")), ("off".into(), "allow".into()));
    assert_eq!((setting(&t.own, "docs"), setting(&t.own, "delete")), ("off".into(), "ask".into()));

    // A refresh token used twice was stolen, so the connection ends everywhere.
    let twice = t.exchange(&ai.client, &[("grant_type", "refresh_token"), ("refresh_token", &ai.refresh)]).await;
    assert_eq!(twice.err().as_deref(), Some("invalid_grant"));
    let (status, _) =
        crate::functions::agent_dispatch::tests::mcp_tool(&t.w.app, &next.access, None, "projects", json!({})).await;
    assert_eq!(status, 401);
}

#[tokio::test]
async fn someone_who_leaves_loses_a_space_at_once_and_a_wait_under_way_ends() {
    let t = Three::new("spaces-leave");
    let ai = t.everywhere(&t.rohan, "Claude").await;
    let channel = t.w.ok(&t.bea, "workspaces:get", json!({ "workspaceId": t.shared }))["channels"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["projectId"] == json!(t.shared_project))
        .map(|c| text(&c["_id"]))
        .unwrap();
    let say = |body: &str| t.w.ok(&t.bea, "messages:send", json!({ "channelId": channel, "body": body }));
    let first = say("Hello");
    let thread = text(first.get("id").or(first.get("_id")).unwrap_or(&first));
    let waiting = t.call(&ai, "wait", json!({ "thread": thread, "seconds": 25 }));
    let leave = async {
        while !t.w.app.hub.has_subscribers() {
            tokio::task::yield_now().await;
        }
        // Bea takes them out, and the server says what changed, as it does after every call.
        t.w.ok(&t.bea, "members:remove", json!({ "memberId": t.guest }));
        t.w.app.hub.changed(&[json!({ "topic": "acme", "tables": ["members"] })]);
        t.w.ok(&t.bea, "messages:send", json!({ "channelId": channel, "body": "Secret", "parentId": thread }));
    };
    let (waited, ()) = tokio::join!(waiting, leave);
    let told = waited.unwrap_err();
    assert!(!told.contains("Secret"), "{told}");
    assert!(t.call(&ai, "projects", json!({ "space": "Acme" })).await.unwrap_err().contains("no such space"));
    t.call(&ai, "projects", json!({ "space": "Vale" })).await.unwrap();
}

#[tokio::test]
async fn two_first_calls_at_once_make_one_connection_in_the_space() {
    let t = Three::new("spaces-race");
    let (one, two) = (t.everywhere(&t.rohan, "Claude").await, t.everywhere(&t.rohan, "Codex").await);
    let vale = || json!({ "space": "Vale" });
    let got = tokio::join!(
        t.call(&one, "projects", vale()),
        t.call(&one, "members", vale()),
        t.call(&two, "projects", vale()),
        t.call(&two, "folders", vale()),
    );
    assert!(got.0.is_ok() && got.1.is_ok() && got.2.is_ok() && got.3.is_ok(), "{got:?}");
    assert_eq!(t.count(Table::McpGrants, &[("workspaceId", json!(t.team))]), 2, "one for each AI");
    // Ending one leaves the other.
    let claude = t.connection(&t.rohan, "Claude");
    t.w.ok(&t.rohan, "mcpOAuth:revoke", json!({ "grantId": claude["id"] }));
    let (status, _) =
        crate::functions::agent_dispatch::tests::mcp_tool(&t.w.app, &one.access, None, "projects", vale()).await;
    assert_eq!(status, 401);
    t.call(&two, "projects", vale()).await.unwrap();
}

#[tokio::test]
async fn a_pass_cannot_be_made_up_kept_or_used_for_a_connection_with_tokens_of_its_own() {
    let t = Three::new("spaces-pass");
    let ai = t.everywhere(&t.rohan, "Claude").await;
    t.call(&ai, "projects", json!({ "space": "Vale" })).await.unwrap();
    let all = text(&t.connection(&t.rohan, "Claude")["id"]);
    let live = |token_hash: &str| {
        t.w.app.store.read(|r| Ok(mcp_oauth::principal_for(&t.w.app, r, token_hash)?.map(|p| p.workspace_id))).unwrap()
    };
    let part = t.w.app.store.read(|r| Ok(part_in(r, &all, &t.team)?.unwrap())).unwrap();
    let part = str_of(&part, "_id").to_owned();
    let good = pass(&part, now_ms());
    assert_eq!(live(&good), Some(t.team.clone()));
    // Another grant under the same seal, a later end, no seal, an old pass, and the pass as a token.
    let body = good.strip_prefix(PASS).unwrap();
    let (rest, tag) = body.rsplit_once('.').unwrap();
    let until = rest.split_once('.').unwrap().1;
    for forged in [
        format!("{PASS}{}.{until}.{tag}", krnl_core::new_id(Table::McpGrants)),
        format!("{PASS}{part}.{}.{tag}", now_ms() * 2.0),
        format!("{PASS}{part}.{until}."),
        format!("{PASS}{part}.{until}"),
        pass(&part, now_ms() - 3.0 * WINDOW),
        pass(&all, now_ms()),
        sha256(&good),
    ] {
        assert_eq!(live(&forged), None, "{forged}");
    }
    let single = t.connect(&t.rohan, "Cursor", json!({ "workspaceId": t.team, "scope": "read" })).await;
    t.call(&single, "projects", json!({})).await.unwrap();
    assert_eq!(live(&pass(t.connection(&t.rohan, "Cursor")["id"].as_str().unwrap(), now_ms())), None);
}

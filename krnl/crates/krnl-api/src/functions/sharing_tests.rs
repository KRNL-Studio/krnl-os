//! Sharing a project with a person: the levels, who may share, invitations, the link, stopping, and
//! what an open window hears once it stops.
use std::time::Duration;

use krnl_core::Table;
use serde_json::{json, Value};

use super::world::{bearer, hosted_person, person, World};
use crate::agent_keys_tests::Socket;
use crate::rpc::Identity;

struct Studio {
    w: World,
    shown: Value,
    hidden: Value,
}

fn studio(name: &str) -> Studio {
    let w = World::new(name);
    let project = |name: &str| w.ok(&w.owner, "projects:create", json!({ "workspaceId": w.ws, "name": name }));
    let (shown, hidden) = (project("Launch"), project("Payroll"));
    Studio { w, shown, hidden }
}

fn with_email(letters: &str) -> Identity {
    Identity { email: format!("{letters}@example.com"), ..person(letters) }
}

impl Studio {
    fn owner(&self, path: &str, args: Value) -> Value {
        self.w.ok(&self.w.owner, path, args)
    }

    fn share(&self, email: &str, more: Value) -> Value {
        let mut args = json!({ "projectId": self.shown, "email": email });
        args.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
        self.owner("sharing:share", args)
    }

    fn enter(&self, who: &Identity, code: &Value) -> bool {
        self.w.ok(who, "users:ensure", json!({}));
        self.w.ok(who, "rooms:enter", json!({ "code": code }))["ok"] == true
    }

    /// Someone let into the shared project by an invitation to their address.
    fn guest(&self, letters: &str, level: &str) -> (Identity, Value) {
        let who = with_email(letters);
        let sent = self.share(&who.email, json!({ "level": level }));
        assert!(self.enter(&who, &sent["code"]));
        let me = self.w.ok(&who, "workspaces:get", json!({ "workspaceId": self.w.ws }))["me"].clone();
        assert_eq!(me["role"], "guest");
        (who, me["_id"].clone())
    }

    fn window(&self, who: &Identity, project: &Value) -> Value {
        self.w.ok(who, "sharing:project", json!({ "projectId": project }))
    }

    /// A person's level and agents setting in the shared project, as the owner's window shows them.
    fn at(&self, member: &Value) -> Value {
        let window = self.window(&self.w.owner, &self.shown);
        let row = window["people"].as_array().unwrap().iter().find(|p| p["memberId"] == *member).cloned();
        row.map_or(Value::Null, |p| json!([p["level"], p["agents"]]))
    }

    fn may_post(&self, who: &Identity) -> bool {
        let shell = self.w.ok(who, "workspaces:get", json!({ "workspaceId": self.w.ws }));
        let channel = shell["channels"].as_array().unwrap().iter().find(|c| c["projectId"] == self.shown).unwrap();
        self.w.call(who, "messages:send", json!({ "channelId": channel["_id"], "body": "Hello" })).is_ok()
    }
}

#[test]
fn a_share_starts_at_view_and_each_level_is_one_change() {
    let s = studio("share-levels");
    let sent = s.share(" Bea@Example.com ", json!({}));
    assert_eq!((&sent["status"], &sent["level"], &sent["agents"]), (&json!("invited"), &json!("view"), &json!("view")));
    let bea = with_email("bea");
    assert!(s.enter(&bea, &sent["code"]));
    let id = s.w.ok(&bea, "workspaces:get", json!({ "workspaceId": s.w.ws }))["me"]["_id"].clone();
    assert_eq!(s.at(&id), json!(["view", "view"]));
    assert!(!s.may_post(&bea));

    let set = |more: Value| {
        let mut args = json!({ "projectId": s.shown, "memberId": id });
        args.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
        s.owner("sharing:setLevel", args);
        s.at(&id)
    };
    assert_eq!(set(json!({ "level": "edit" })), json!(["edit", "view"]));
    assert!(s.may_post(&bea));
    // Starting agents is its own choice. It lasts through a change of level, and ends at View.
    assert_eq!(set(json!({ "level": "edit", "startAgents": true })), json!(["edit", "start"]));
    assert_eq!(set(json!({ "level": "comment" })), json!(["comment", "start"]));
    assert_eq!(set(json!({ "level": "view" })), json!(["view", "view"]));

    // The finer settings still work, and a mixed set says so.
    let perms = json!({ "chat": "edit", "issues": "view", "docs": "view", "boards": "none", "agents": "none" });
    s.owner("members:setAccess", json!({ "memberId": id, "projectId": s.shown, "perms": perms }));
    assert_eq!(s.at(&id), json!(["custom", "none"]));
    // Sharing again adds what was missing and never lowers what they had.
    assert_eq!(s.share("bea@example.com", json!({}))["status"], "shared");
    assert_eq!(s.at(&id), json!(["custom", "view"]));
    assert!(s.may_post(&bea));
    assert_eq!(s.share("bea@example.com", json!({ "level": "edit" }))["level"], "edit");
    assert_eq!(s.share("bea@example.com", json!({ "level": "view" }))["status"], "already");
    assert_eq!(s.at(&id), json!(["edit", "view"]));

    // Their own window says what they have, not what others have, and offers nothing.
    let window = s.window(&bea, &s.shown);
    assert_eq!((&window["canShare"], &window["levels"], &window["guests"]), (&json!(false), &json!([]), &Value::Null));
    for p in window["people"].as_array().unwrap() {
        assert_eq!(p.get("level").is_some(), p["you"] == true, "{p}");
        assert!(p.get("email").is_none() && p["canChange"] == false, "{p}");
    }
    assert_eq!(s.window(&bea, &s.hidden), Value::Null);
}

#[test]
fn an_invitation_is_for_one_address_works_once_and_can_be_changed_or_cancelled() {
    let s = studio("share-invite");
    let sent = s.share("bea@example.com", json!({}));
    let again = s.share("bea@example.com", json!({ "level": "comment" }));
    assert_eq!((&sent["code"], &again["level"]), (&again["code"], &json!("comment")));
    let open = s.window(&s.w.owner, &s.shown)["invitations"].clone();
    assert_eq!(open.as_array().unwrap().len(), 1);
    assert_eq!((&open[0]["email"], &open[0]["level"]), (&json!("bea@example.com"), &json!("comment")));

    assert!(!s.enter(&with_email("cat"), &sent["code"]));
    assert!(s.enter(&with_email("bea"), &sent["code"]));
    assert_eq!(s.window(&s.w.owner, &s.shown)["invitations"], json!([]));
    // An account with no address on file cannot be told apart, but the code works only once.
    assert!(!s.enter(&person("dan"), &sent["code"]));

    let sent = s.share("cat@example.com", json!({}));
    s.owner("sharing:cancelInvitation", json!({ "codeId": sent["codeId"] }));
    assert!(!s.enter(&with_email("cat"), &sent["code"]));
    for wrong in ["", "bea", "bea@", "bea@example", "a b@example.com", "a@b@example.com"] {
        let args = json!({ "projectId": s.shown, "email": wrong });
        assert!(s.w.refused(&s.w.owner, "sharing:share", args).contains("whole email address"), "{wrong}");
    }
}

#[test]
fn a_guest_cannot_let_anyone_in_or_change_a_level_by_any_route() {
    let s = studio("share-guest");
    let (bea, id) = s.guest("bea", "edit");
    let (_, cat) = s.guest("cat", "view");
    let link = s.owner("sharing:setLink", json!({ "projectId": s.shown, "level": "view" }));
    // Even where members may share, a guest may not.
    s.owner("sharing:setMembersCanShare", json!({ "workspaceId": s.w.ws, "on": true }));
    assert_eq!(s.window(&bea, &s.shown)["reason"], "Guests cannot share projects");
    let (ws, shown, code) = (&s.w.ws, &s.shown, &link["codeId"]);
    let perms = json!({ "chat": "edit", "issues": "edit", "docs": "edit", "boards": "edit", "agents": "edit" });
    let before = s.window(&s.w.owner, &s.shown);
    for (path, args) in [
        ("sharing:share", json!({ "projectId": shown, "email": "dan@example.com" })),
        ("sharing:setLevel", json!({ "projectId": shown, "memberId": cat, "level": "edit" })),
        ("sharing:setLevel", json!({ "projectId": shown, "memberId": id, "level": "edit", "startAgents": true })),
        ("sharing:setProjects", json!({ "memberId": id, "projects": [{ "projectId": s.hidden }] })),
        ("sharing:stop", json!({ "projectId": shown, "memberId": cat })),
        ("sharing:setLink", json!({ "projectId": shown, "level": "edit" })),
        ("sharing:setLink", json!({ "projectId": shown, "level": null })),
        ("sharing:cancelInvitation", json!({ "codeId": code })),
        ("sharing:setMembersCanShare", json!({ "workspaceId": ws, "on": false })),
        ("rooms:createCode", json!({ "workspaceId": ws, "projectId": shown })),
        ("rooms:revokeCode", json!({ "codeId": code })),
        ("members:setAccess", json!({ "memberId": id, "projectId": s.hidden, "perms": perms })),
        ("members:setAccess", json!({ "memberId": id, "perms": perms })),
        ("members:setRole", json!({ "memberId": id, "role": "member" })),
        ("members:setRoleMany", json!({ "memberIds": [id], "role": "member" })),
        ("members:remove", json!({ "memberId": cat })),
    ] {
        s.w.refused(&bea, path, args);
    }
    assert_eq!(s.window(&s.w.owner, &s.shown), before);
}

#[test]
fn members_share_what_they_can_edit_only_while_the_setting_is_on() {
    let s = studio("share-members");
    let (mia, mia_id) = s.w.join("mia");
    let (_, cat) = s.guest("cat", "view");
    let shell = |who| s.w.ok(who, "workspaces:get", json!({ "workspaceId": s.w.ws }))["workspace"].clone();
    let turn = |on: bool| s.owner("sharing:setMembersCanShare", json!({ "workspaceId": s.w.ws, "on": on }));
    let args = |email: &str| json!({ "projectId": s.shown, "email": email });
    assert_ne!(shell(&mia)["membersCanShare"], true);
    assert_eq!(s.window(&mia, &s.shown)["canShare"], false);
    s.w.refused(&mia, "sharing:share", args("dan@example.com"));
    s.w.refused(&mia, "sharing:setMembersCanShare", json!({ "workspaceId": s.w.ws, "on": true }));

    turn(true);
    assert_eq!(shell(&mia)["membersCanShare"], true);
    let window = s.window(&mia, &s.shown);
    assert_eq!((&window["canShare"], &window["canStartAgents"]), (&json!(true), &json!(false)));
    let sent = s.w.ok(&mia, "sharing:share", args("dan@example.com"));
    let level = |member: &Value, level: &str| json!({ "projectId": s.shown, "memberId": member, "level": level });
    s.w.ok(&mia, "sharing:setLevel", level(&cat, "comment"));
    // Not a person who is not a guest, not agents, and not the settings of the workspace.
    let (_, noa) = s.w.join("noa");
    s.w.refused(&mia, "sharing:setLevel", level(&json!(noa), "view"));
    s.w.refused(&mia, "sharing:stop", json!({ "projectId": s.shown, "memberId": s.w.me }));
    let mut start = level(&cat, "edit");
    start["startAgents"] = json!(true);
    assert!(s.w.refused(&mia, "sharing:setLevel", start).contains("start agents"));
    s.w.refused(&mia, "rooms:createCode", json!({ "workspaceId": s.w.ws }));

    // What they sent stops working once they may no longer share.
    turn(false);
    assert!(!s.enter(&with_email("dan"), &sent["code"]));
    turn(true);
    let less = json!({ "chat": "edit", "issues": "edit", "docs": "view", "boards": "edit", "agents": "edit" });
    s.owner("members:setAccess", json!({ "memberId": mia_id, "perms": less }));
    assert_eq!(s.window(&mia, &s.shown)["reason"], "You can share only projects you can edit");
    assert!(!s.enter(&with_email("dan"), &sent["code"]));
    let all = json!({ "chat": "edit", "issues": "edit", "docs": "edit", "boards": "edit", "agents": "edit" });
    s.owner("members:setAccess", json!({ "memberId": mia_id, "perms": all }));
    assert!(s.enter(&with_email("dan"), &sent["code"]));
}

#[test]
fn the_link_lets_people_in_at_its_level_until_it_is_turned_off() {
    let s = studio("share-link");
    let set = |level: Value| s.owner("sharing:setLink", json!({ "projectId": s.shown, "level": level }));
    let link = set(json!("view"));
    assert_eq!(set(json!("comment"))["code"], link["code"]);
    let window = s.window(&s.w.owner, &s.shown);
    assert_eq!((&window["link"]["code"], &window["link"]["level"]), (&link["code"], &json!("comment")));
    assert!(s.enter(&with_email("bea"), &link["code"]) && s.enter(&with_email("cat"), &link["code"]));
    let window = s.window(&s.w.owner, &s.shown);
    let guests: Vec<_> = window["people"].as_array().unwrap().iter().filter(|p| p["role"] == "guest").collect();
    assert_eq!(guests.len(), 2);
    assert!(guests.iter().all(|g| g["level"] == "comment" && g["agents"] == "view"));
    assert_eq!(window["guests"], json!({ "limit": null, "used": 2, "left": null }));
    set(Value::Null);
    assert!(!s.enter(&with_email("dan"), &link["code"]));
    assert_eq!(s.window(&s.w.owner, &s.shown)["link"], Value::Null);
    assert_eq!(s.window(&s.w.owner, &s.shown)["guests"]["used"], 2);
}

#[test]
fn stopping_the_last_project_ends_the_membership_and_all_that_acted_for_it() {
    let s = studio("share-stop");
    let (bea, id) = s.guest("bea", "edit");
    let both = json!([{ "projectId": s.shown }, { "projectId": s.hidden, "level": "comment" }]);
    s.owner("sharing:setProjects", json!({ "memberId": id, "projects": both }));
    assert_eq!(s.at(&id), json!(["edit", "view"]), "an unnamed level is kept");
    let user = s.w.app.store.read(|r| r.get(Table::Members, id.as_str().unwrap())).unwrap().unwrap()["userId"].clone();
    let connection = s.w.put(
        Table::McpGrants,
        json!({ "clientId": "c", "memberId": id, "userId": user, "workspaceId": s.w.ws, "scope": "write" }),
    );
    let kept = |w: &krnl_store::Write| {
        w.conn().execute("insert into receipts values (?1, 'k', 'p', '1', '[]', 0)", [&bea.token_identifier])?;
        Ok(())
    };
    s.w.app.store.write(kept).unwrap();
    let receipts = || {
        let count = |r: &krnl_store::Read| {
            Ok(r.conn().query_row("select count(*) from receipts", [], |row| row.get::<_, i64>(0))?)
        };
        s.w.app.store.read(count).unwrap()
    };
    let ended = || {
        let row = s.w.app.store.read(|r| r.get(Table::McpGrants, &connection)).unwrap().unwrap();
        row.contains_key("revokedAt")
    };
    assert_eq!(receipts(), 1);

    let stop = |project: &Value| s.owner("sharing:stop", json!({ "projectId": project, "memberId": id }));
    assert_eq!(stop(&s.shown)["leftWorkspace"], false);
    assert_eq!((receipts(), ended()), (0, false), "an answer kept from before may hold what they lost");
    assert_eq!(s.window(&bea, &s.shown), Value::Null);
    assert_eq!(stop(&s.hidden)["leftWorkspace"], true);
    assert!(ended());
    assert_eq!(s.w.ok(&bea, "workspaces:mine", json!({})), json!([]));
    // Asked again, as after a lost reply, it says the same. A level sent late lets nobody back in.
    assert_eq!(stop(&s.hidden)["leftWorkspace"], true);
    let late = json!({ "projectId": s.hidden, "memberId": id, "level": "edit" });
    assert!(s.w.refused(&s.w.owner, "sharing:setLevel", late).contains("not in this project"));
    assert_eq!(s.w.ok(&bea, "workspaces:mine", json!({})), json!([]));
}

#[test]
fn two_people_sharing_and_stopping_at_once_end_in_one_state() {
    let s = studio("share-race");
    s.w.join("amy");
    let amy = person("amy");
    let amy_id = s.w.ok(&amy, "workspaces:get", json!({ "workspaceId": s.w.ws }))["me"]["_id"].clone();
    s.owner("members:setRole", json!({ "memberId": amy_id, "role": "admin" }));
    let admins = [&s.w.owner, &amy];
    let share = json!({ "projectId": s.shown, "email": "bea@example.com" });
    let codes: Vec<Value> = std::thread::scope(|t| {
        let sent: Vec<_> = admins.iter().map(|who| t.spawn(|| s.w.ok(who, "sharing:share", share.clone()))).collect();
        sent.into_iter().map(|h| h.join().unwrap()["code"].clone()).collect()
    });
    assert_eq!(codes[0], codes[1]);
    let bea = with_email("bea");
    assert!(s.enter(&bea, &codes[0]));
    let id = s.w.ok(&bea, "workspaces:get", json!({ "workspaceId": s.w.ws }))["me"]["_id"].clone();
    // One raises the level while the other stops: whichever is first, they end up out.
    std::thread::scope(|t| {
        t.spawn(|| {
            s.w.call(&s.w.owner, "sharing:setLevel", json!({ "projectId": s.shown, "memberId": id, "level": "edit" }))
        });
        t.spawn(|| s.w.ok(&amy, "sharing:stop", json!({ "projectId": s.shown, "memberId": id })));
    });
    assert_eq!(s.at(&id), Value::Null);
    assert_eq!(s.w.ok(&bea, "workspaces:mine", json!({})), json!([]));
}

#[test]
fn making_someone_a_guest_takes_their_workspace_access_and_says_what_went() {
    let s = studio("share-demote");
    let (mia, id) = s.w.join("mia");
    let perms = json!({ "chat": "view", "issues": "view", "docs": "view", "boards": "view", "agents": "none" });
    s.owner("members:setAccess", json!({ "memberId": id, "projectId": s.shown, "perms": perms }));
    let made = s.owner("members:setRole", json!({ "memberId": id, "role": "guest" }));
    assert_eq!(made, json!({ "lost": { "access": "edit", "codes": 0, "projects": 1 } }));
    assert_eq!(s.at(&json!(id)), json!(["view", "none"]));
    assert_eq!(s.window(&mia, &s.hidden), Value::Null);
    // Nor can the whole workspace be given back to a guest, or to a new one.
    let wide = json!({ "memberId": id, "perms": perms });
    assert!(s.w.refused(&s.w.owner, "members:setAccess", wide).contains("projects, not the whole workspace"));
    let code = json!({ "workspaceId": s.w.ws, "role": "guest" });
    assert!(s.w.refused(&s.w.owner, "rooms:createCode", code).contains("projects, not the whole workspace"));
    // Made a guest again, there is nothing more to lose.
    assert_eq!(s.owner("members:setRole", json!({ "memberId": id, "role": "guest" })), Value::Null);
}

/* ------------------------------------------------------------------ an open window */

/// A guest's window hears who is here only of the people in their projects, and goes quiet at once when
/// sharing stops.
#[tokio::test]
async fn a_guests_window_hears_only_the_people_of_their_projects_and_ends_with_the_sharing() {
    let mut s = studio("share-live");
    s.w.hosted(&["rohan", "bea", "cat", "dan"]);
    let who = hosted_person;
    let join = |letters: &str, project: &Value| {
        let args = json!({ "projectId": project, "email": format!("{letters}@example.com"), "level": "edit" });
        let sent = s.w.ok(&s.w.owner, "sharing:share", args);
        assert!(s.enter(&who(letters), &sent["code"]));
        s.w.ok(&who(letters), "workspaces:get", json!({ "workspaceId": s.w.ws }))["me"]["_id"].clone()
    };
    let bea = join("bea", &s.shown);
    join("cat", &s.shown);
    join("dan", &s.hidden);

    let (port, task) = crate::serve(s.w.app.clone(), 0).await.unwrap();
    let pass = async |letters: &str| {
        let app = &s.w.app;
        let (_, body) = crate::functions::github_management::tests::post(
            app,
            "/api/realtime-token",
            Some(&bearer(letters)),
            json!({}),
        )
        .await;
        body["pass"]["token"].as_str().unwrap().to_owned()
    };
    let room = s.w.ok(&who("bea"), "presence:room", json!({ "roomId": s.w.ws }))["topic"].as_str().unwrap().to_owned();
    let mut windows = Vec::new();
    for letters in ["bea", "cat", "dan"] {
        let pass = pass(letters).await;
        let mut socket = Socket::open(port, "1.0.0").await;
        assert!(socket.join(&room, &pass, 1).await, "{letters}");
        windows.push(socket);
    }
    let [mut hers, mut cats, mut dans] = <[Socket; 3]>::try_from(windows).ok().unwrap();
    let say = |name: &str| {
        json!({ "topic": format!("realtime:{room}"), "event": "broadcast", "ref": "9",
                "payload": { "event": "here", "payload": { "name": name } } })
    };
    // Dan is in the other project. His beat is sent first, so it would be heard first.
    dans.send(say("Dan")).await;
    assert_eq!(dans.next(Duration::from_secs(5)).await.unwrap()["event"], "phx_reply");
    cats.send(say("Cat")).await;
    let heard = hers.next(Duration::from_secs(5)).await.unwrap();
    assert_eq!(heard["payload"]["payload"]["name"], "Cat", "{heard}");

    let old = pass("bea").await;
    s.w.ok(&s.w.owner, "sharing:stop", json!({ "projectId": s.shown, "memberId": bea }));
    assert!(hers.next(Duration::from_secs(5)).await.is_none(), "the open window was still heard from");
    // The pass from before is no good for a new window, and a new pass names no workspace.
    for pass in [old, pass("bea").await] {
        let mut socket = Socket::open(port, "1.0.0").await;
        assert!(!socket.join(&room, &pass, 1).await);
    }
    task.abort();
}

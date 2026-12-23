//! Guests end to end: the dashboard, the gateway, the ledger and a real core. The level is the core's.
//! Cloud owns who may sign in and the places.
use super::*;
use sha2::{Digest as _, Sha256};

const REDIRECT: &str = "https://client.test/cb";
const VERIFIER: &str = "0123456789012345678901234567890123456789012";

/// The owner, signed in here and at the workspace.
struct Owner {
    cookie: String,
    token: String,
    ws: Value,
}

impl Team {
    async fn owner(&self) -> Owner {
        let dashboard = self.h.signin_as(ALICE, profile(ALICE)).await;
        let cookie = self.open(ALICE, &dashboard).await;
        let token = self.token(ALICE).await;
        let mine = self.rpc(&token, "query", "workspaces:mine", json!({})).await;
        Owner { cookie, token, ws: mine["value"][0]["_id"].clone() }
    }

    async fn token(&self, user: &str) -> String {
        self.refresh(user);
        device_tests::team_token(&self.h, self.gateway.address, user, &WS.to_string()).await
    }

    async fn say(&self, cookie: &str, action: Value) -> (StatusCode, String) {
        let mut request = json_post(ALPHA, people::PATH, TENANT, action);
        request.headers_mut().insert(header::COOKIE, cookie.parse().unwrap());
        request.headers_mut().insert("x-krnl-people", HeaderValue::from_static("1"));
        status_and_text(self, request).await
    }

    async fn people(&self, cookie: &str, query: &str) -> (StatusCode, Value) {
        let path = format!("{}{query}", people::PATH);
        let (status, text) = status_and_text(self, bare(Method::GET, &path, None, Some(cookie), "")).await;
        (status, serde_json::from_str(&text).unwrap_or_default())
    }

    async fn window(&self, cookie: &str, project: &str) -> (StatusCode, Value) {
        self.people(cookie, &format!("?project={project}")).await
    }

    fn link(&self, name: &str) -> String {
        invite_link(&self.mail.lock().unwrap()[&format!("{name}@example.test")])
    }

    /// Invite somebody to a project and let them in. Returns their session here.
    async fn let_in(&self, by: &str, name: &str, project: &str, level: &str) -> String {
        assert_eq!(self.say(by, share(name, project, level)).await, (StatusCode::NO_CONTENT, String::new()));
        let accepted = self.accept(&self.link(name), &format!("user_{name}"), true).await;
        assert_eq!(accepted.status(), StatusCode::SEE_OTHER);
        issued_cookie(&accepted, SESSION_COOKIE)
    }

    /// Whom a project is shared with, as the core has it: the start of each address to a level.
    async fn levels(&self, owner: &Owner, project: &str) -> Value {
        let shared = self.shared_with(owner, project).await;
        Value::Object(shared.into_iter().map(|(name, row)| (name, row["level"].clone())).collect())
    }

    async fn member(&self, owner: &Owner, project: &str, name: &str) -> Value {
        self.shared_with(owner, project).await[name]["memberId"].clone()
    }

    async fn shared_with(&self, owner: &Owner, project: &str) -> serde_json::Map<String, Value> {
        let window = self.rpc(&owner.token, "query", "sharing:project", json!({"projectId":project})).await;
        let people = window["value"]["people"].as_array().unwrap().iter().filter(|p| p["via"] == "project");
        // The fixture's own former guest has no address.
        let named =
            people.filter_map(|p| Some((p["email"].as_str()?.trim_end_matches("@example.test").into(), p.clone())));
        named.collect()
    }

    async fn core(&self, owner: &Owner, path: &str, args: Value) -> Value {
        let reply = self.rpc(&owner.token, "mutation", path, args).await;
        assert_eq!(reply["status"], "success", "{path}: {reply}");
        reply["value"].clone()
    }

    fn admissions(&self) -> i64 {
        self.h.conn().query_row("SELECT count(*) FROM cloud_people", [], |r| r.get(0)).unwrap()
    }

    fn id(&self, name: &str) -> String {
        let email = format!("{name}@example.test");
        self.h.conn().query_row("SELECT id FROM cloud_people WHERE email=?", [email], |r| r.get(0)).unwrap()
    }

    /// Time enough for the same address to be written to again.
    fn cooled(&self) {
        self.h.conn().execute("DELETE FROM cloud_invitation_sends", []).unwrap();
    }
}

fn share(name: &str, project: &str, level: &str) -> Value {
    json!({"action":"invite","role":"guest","email":format!("{name}@example.test"),"projects":[project],"level":level})
}

#[tokio::test]
async fn a_solo_workspace_gets_its_first_guests_at_every_level_with_no_manual_step() {
    let solo = Team::solo().await;
    let owner = solo.owner().await;
    let (status, people) = solo.people(&owner.cookie, "").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(people["guests"], json!({"limit":5,"used":0,"left":5}));
    assert_eq!((&people["levels"], &people["seats"]), (&json!(["view", "comment", "edit"]), &json!(1)));
    // Solo still has one member.
    let member = json!({"action":"invite","role":"member","email":EMAIL});
    let (status, text) = solo.say(&owner.cookie, member).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert!(text.contains("Solo has one member"), "{text}");

    let issue = json!({"projectId":solo.launch,"title":"Poster"});
    let issue = solo.core(&owner, "issues:create", issue).await["id"].clone();
    for (n, (name, level)) in [("vera", "view"), ("cole", "comment"), ("edie", "edit")].into_iter().enumerate() {
        // The Share window asks the core first. It says this address is Cloud's to invite.
        let args = json!({"projectId":solo.launch,"email":format!("{name}@example.test"),"level":level});
        assert_eq!(solo.core(&owner, "sharing:share", args).await["status"], "cloud");
        let session = solo.let_in(&owner.cookie, name, &solo.launch, level).await;
        let user = format!("user_{name}");
        let cookie = solo.open(&user, &session).await;
        let token = solo.token(&user).await;
        let home = solo.rpc(&token, "query", "workspaces:get", json!({"workspaceId":owner.ws})).await["value"].clone();
        assert_eq!(home["me"]["role"], "guest");
        assert_eq!(home["projects"].as_array().unwrap().len(), 1);
        assert!(!home.to_string().contains(&solo.research));
        let comment = json!({"issueId":issue,"body":"Nice"});
        let said = solo.rpc(&token, "mutation", "issues:comment", comment).await;
        assert_eq!(said["status"] == "success", level != "view", "{said}");
        let create = json!({"projectId":solo.launch,"title":"More"});
        let made = solo.rpc(&token, "mutation", "issues:create", create).await;
        assert_eq!(made["status"] == "success", level == "edit", "{made}");
        // A guest invites nobody, here or in the core, and sees neither list.
        assert_eq!(solo.people(&cookie, "").await.0, StatusCode::FORBIDDEN);
        assert_eq!(solo.window(&cookie, &solo.launch).await.0, StatusCode::FORBIDDEN);
        assert_eq!(solo.say(&cookie, share("friend", &solo.launch, "view")).await.0, StatusCode::FORBIDDEN);
        let args = json!({"projectId":solo.launch,"email":"friend@example.test"});
        assert_ne!(solo.rpc(&token, "mutation", "sharing:share", args).await["status"], "success");
        let (_, window) = solo.window(&owner.cookie, &solo.launch).await;
        assert_eq!(window["guests"], json!({"limit":5,"used":n + 1,"left":4 - n}));
        assert_eq!(window["invitations"], json!([]));
    }
    let levels = json!({"vera":"view","cole":"comment","edie":"edit"});
    assert_eq!(solo.levels(&owner, &solo.launch).await, levels);
    // The owner's session was recorded when it was made, so it still opens.
    assert_eq!(access_token(&solo, &owner.cookie).await.0, StatusCode::OK);
}

#[tokio::test]
async fn a_session_the_gateway_does_not_know_has_to_sign_in_again() {
    let solo = Team::solo().await;
    let owner = solo.owner().await;
    solo.h.conn().execute("DELETE FROM cloud_browsers", []).unwrap();
    assert_eq!(access_token(&solo, &owner.cookie).await.0, StatusCode::UNAUTHORIZED);
    assert_eq!(solo.people(&owner.cookie, "").await.0, StatusCode::UNAUTHORIZED);
    let again = solo.owner().await;
    assert_eq!(solo.say(&again.cookie, share("vera", &solo.launch, "view")).await.0, StatusCode::NO_CONTENT);
    assert_eq!(access_token(&solo, &again.cookie).await.0, StatusCode::OK);
}

#[tokio::test]
async fn a_level_set_in_the_workspace_is_never_undone_from_cloud() {
    let team = Team::start(None).await;
    let owner = team.owner().await;
    team.let_in(&owner.cookie, "vera", &team.launch, "view").await;
    let vera = team.member(&owner, &team.launch, "vera").await;
    let args = json!({"projectId":team.launch,"memberId":vera,"level":"edit"});
    team.core(&owner, "sharing:setLevel", args).await;
    let args =
        json!({"memberId":vera,"projects":[{"projectId":team.launch},{"projectId":team.research,"level":"comment"}]});
    team.core(&owner, "sharing:setProjects", args).await;
    let held = async |when: &str| {
        assert_eq!(team.levels(&owner, &team.launch).await, json!({"vera":"edit"}), "{when}");
        assert_eq!(team.levels(&owner, &team.research).await["vera"], "comment", "{when}");
    };
    for _ in 0..2 {
        people::reconcile(&team.h.state, team.id("vera")).await.unwrap();
    }
    held("after the regular check").await;
    // A retry of the first admission, late.
    let sql = "UPDATE cloud_people SET state='applying',projects=json_array(?1)";
    team.h.conn().execute(sql, [&team.launch]).unwrap();
    people::reconcile(&team.h.state, team.id("vera")).await.unwrap();
    held("after a late retry").await;
    // Cloud no longer sets the projects of somebody who is a guest already.
    let action = json!({"action":"role","role":"guest","id":team.id("vera"),"projects":[team.launch],"level":"view"});
    let (status, text) = team.say(&owner.cookie, action).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert!(text.contains("in the workspace"), "{text}");
    held("after Cloud was asked").await;
}

#[tokio::test]
async fn sharing_that_stops_in_the_workspace_ends_the_admission_and_frees_the_place() {
    for solo in [true, false] {
        let team = if solo { Team::solo().await } else { Team::start(None).await };
        let owner = team.owner().await;
        let session = team.let_in(&owner.cookie, "vera", &team.launch, "edit").await;
        let cookie = team.open("user_vera", &session).await;
        let token = team.token("user_vera").await;
        assert_eq!(access_token(&team, &cookie).await.0, StatusCode::OK);
        let vera = team.member(&owner, &team.launch, "vera").await;
        let left = team.core(&owner, "sharing:stop", json!({"projectId":team.launch,"memberId":vera})).await;
        assert_eq!(left["leftWorkspace"], true);
        // The core refuses them before Cloud has heard.
        assert_eq!(access_token(&team, &cookie).await.0, StatusCode::UNAUTHORIZED);
        let home = bare(
            Method::POST,
            "/api/rpc",
            Some(&token),
            None,
            r#"{"calls":[{"kind":"query","path":"workspaces:mine","args":{}}]}"#,
        );
        let (status, text) = status_and_text(&team, home).await;
        assert!(status == StatusCode::UNAUTHORIZED || !text.contains(owner.ws.as_str().unwrap()), "{status} {text}");
        let (_, window) = team.window(&owner.cookie, &team.launch).await;
        assert_eq!(window["guests"]["used"], 0);
        assert_eq!(team.admissions(), 0);
        assert!(!team.h.dashboard(&session).await.contains(&format!("/workspaces/{WS}/open")));
        // Nothing brings them back but a new invitation, at the level it names.
        team.cooled();
        team.let_in(&owner.cookie, "vera", &team.launch, "comment").await;
        assert_eq!(team.levels(&owner, &team.launch).await, json!({"vera":"comment"}));
        assert_eq!(team.member(&owner, &team.launch, "vera").await, vera, "the same person as before");
        // And taken away in Cloud, they are gone from the core.
        assert_eq!(
            team.change(&owner.cookie, json!({"action":"remove","id":team.id("vera")})).await,
            StatusCode::NO_CONTENT
        );
        assert_eq!(team.levels(&owner, &team.launch).await, json!({}));
        assert_eq!(team.admissions(), 0);
    }
}

#[tokio::test]
async fn a_lost_reply_and_two_admins_at_once_leave_one_guest_with_one_level() {
    let team = Team::start(None).await;
    let owner = team.owner().await;
    // Two tabs share with the same address at once, at two levels. One invitation is made.
    let (a, b) = tokio::join!(
        team.say(&owner.cookie, share("vera", &team.launch, "view")),
        team.say(&owner.cookie, share("vera", &team.launch, "edit"))
    );
    let mut said = [a.0, b.0];
    said.sort();
    assert_eq!(said, [StatusCode::OK, StatusCode::NO_CONTENT]);
    assert_eq!((team.admissions(), team.mail.lock().unwrap().len()), (1, 1));
    let level = team.window(&owner.cookie, &team.launch).await.1["invitations"][0]["level"].clone();
    // The core lets them in and the reply is lost. The next try finds them there.
    team.lose_reply.store(true, Ordering::SeqCst);
    let accepted = team.accept(&team.link("vera"), "user_vera", true).await;
    assert_eq!(accepted.status(), StatusCode::SERVICE_UNAVAILABLE);
    let vera = team.member(&owner, &team.launch, "vera").await;
    // The owner changes the level before that try.
    let next = if level == "view" { "comment" } else { "view" };
    let args = json!({"projectId":team.launch,"memberId":vera,"level":next});
    team.core(&owner, "sharing:setLevel", args).await;
    people::reconcile(&team.h.state, team.id("vera")).await.unwrap();
    assert_eq!(team.levels(&owner, &team.launch).await, json!({"vera":next}));
    let state: String = team.h.conn().query_row("SELECT state FROM cloud_people", [], |r| r.get(0)).unwrap();
    assert_eq!(state, "active");
}

#[tokio::test]
async fn an_open_invitation_holds_one_place_for_every_project_it_names() {
    let solo = Team::solo().await;
    let owner = solo.owner().await;
    assert_eq!(solo.say(&owner.cookie, share("vera", &solo.launch, "comment")).await.0, StatusCode::NO_CONTENT);
    let link = solo.link("vera");
    // A second project, then a new level for the first. No second message goes out.
    for (project, level) in [(&solo.research, "view"), (&solo.launch, "edit")] {
        let (status, text) = solo.say(&owner.cookie, share("vera", project, level)).await;
        assert_eq!((status, text.as_str()), (StatusCode::OK, r#"{"mailed":false}"#));
    }
    assert_eq!(solo.link("vera"), link);
    let (_, window) = solo.window(&owner.cookie, &solo.launch).await;
    assert_eq!(window["guests"], json!({"limit":5,"used":1,"left":4}));
    let open = &window["invitations"][0];
    assert_eq!(
        (&open["level"], &open["email"], &open["canCancel"]),
        (&json!("edit"), &json!("vera@example.test"), &json!(true))
    );
    assert_eq!(solo.window(&owner.cookie, "missing").await.0, StatusCode::NOT_FOUND);
    assert_eq!(solo.people(&owner.cookie, "?project=a%20b").await.0, StatusCode::BAD_REQUEST);
    solo.accept(&link, "user_vera", true).await;
    assert_eq!(solo.levels(&owner, &solo.launch).await["vera"], "edit");
    assert_eq!(solo.levels(&owner, &solo.research).await["vera"], "view");
    assert_eq!(solo.window(&owner.cookie, &solo.launch).await.1["guests"]["used"], 1);
}

#[tokio::test]
async fn members_share_only_while_the_workspace_lets_them() {
    let team = Team::start(None).await;
    let owner = team.owner().await;
    let action = json!({"action":"invite","role":"member","email":"mia@example.test"});
    assert_eq!(team.say(&owner.cookie, action).await.0, StatusCode::NO_CONTENT);
    let accepted = team.accept(&team.link("mia"), "user_mia", true).await;
    let member = team.open("user_mia", &issued_cookie(&accepted, SESSION_COOKIE)).await;
    let invite = |name: &str| share(name, &team.launch, "comment");
    assert_eq!(team.say(&member, invite("vera")).await.0, StatusCode::FORBIDDEN);
    assert_eq!(team.window(&member, &team.launch).await.0, StatusCode::FORBIDDEN);
    let switch = |on: bool| json!({"workspaceId":owner.ws,"on":on});
    team.core(&owner, "sharing:setMembersCanShare", switch(true)).await;
    // The owner has an invitation open. A member sees that a place is held, and not for whom.
    assert_eq!(team.say(&owner.cookie, invite("olga")).await.0, StatusCode::NO_CONTENT);
    assert_eq!(team.say(&member, invite("vera")).await.0, StatusCode::NO_CONTENT);
    let (status, window) = team.window(&member, &team.launch).await;
    assert_eq!((status, &window["guests"]["used"]), (StatusCode::OK, &json!(2)));
    assert!(window.to_string().contains("vera@example.test"));
    assert!(!window.to_string().contains("olga"));
    // They still see no list of people, invite no member, and take back only their own.
    assert_eq!(team.people(&member, "").await.0, StatusCode::FORBIDDEN);
    let action = json!({"action":"invite","role":"member","email":"max@example.test"});
    assert_eq!(team.say(&member, action).await.0, StatusCode::FORBIDDEN);
    assert_eq!(team.say(&member, share("olga", &team.research, "view")).await.0, StatusCode::FORBIDDEN);
    assert_eq!(team.change(&member, json!({"action":"remove","id":team.id("olga")})).await, StatusCode::FORBIDDEN);
    assert_eq!(team.say(&member, invite("cole")).await.0, StatusCode::NO_CONTENT);
    assert_eq!(team.change(&member, json!({"action":"remove","id":team.id("cole")})).await, StatusCode::NO_CONTENT);
    // Turned off again, what the member sent no longer works. What the owner sent does.
    team.core(&owner, "sharing:setMembersCanShare", switch(false)).await;
    assert_eq!(team.accept(&team.link("vera"), "user_vera", true).await.status(), StatusCode::FORBIDDEN);
    assert_eq!(team.accept(&team.link("olga"), "user_olga", true).await.status(), StatusCode::SEE_OTHER);
    assert_eq!(team.levels(&owner, &team.launch).await, json!({"olga":"comment"}));
}

#[tokio::test]
async fn a_core_from_before_levels_takes_team_guests_at_view_and_no_solo_ones() {
    let team = Team::start(None).await;
    let owner = team.owner().await;
    team.old_core.store(true, Ordering::SeqCst);
    assert_eq!(team.window(&owner.cookie, &team.launch).await.1["levels"], json!(["view"]));
    let (status, text) = team.say(&owner.cookie, share("vera", &team.launch, "edit")).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert!(text.contains("until it is updated"), "{text}");
    team.let_in(&owner.cookie, "vera", &team.launch, "view").await;
    assert_eq!(team.levels(&owner, &team.launch).await, json!({"vera":"view"}));

    let solo = Team::solo().await;
    let owner = solo.owner().await;
    solo.old_core.store(true, Ordering::SeqCst);
    assert_eq!(solo.window(&owner.cookie, &solo.launch).await.1["levels"], json!([]));
    let (status, text) = solo.say(&owner.cookie, share("vera", &solo.launch, "view")).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert!(text.contains("needs an update"), "{text}");
    assert_eq!((solo.admissions(), solo.mail.lock().unwrap().len()), (0, 0));
}

#[tokio::test]
async fn a_guests_own_ai_reaches_their_project_and_stops_with_the_sharing() {
    let solo = Team::solo().await;
    let owner = solo.owner().await;
    for (project, title) in [(&solo.launch, "Saffron poster"), (&solo.research, "Saffron payroll")] {
        solo.core(&owner, "issues:create", json!({"projectId":project,"title":title})).await;
    }
    solo.let_in(&owner.cookie, "vera", &solo.launch, "view").await;
    let token = solo.token("user_vera").await;
    let public = |path: &str, kind: &str, body: String, bearer: Option<&str>| {
        let mut request = bare(Method::POST, path, bearer, None, body);
        request.headers_mut().insert(header::CONTENT_TYPE, kind.parse().unwrap());
        request.headers_mut().insert(header::ACCEPT, "application/json, text/event-stream".parse().unwrap());
        request
    };
    let register = json!({"client_name":"Vera's AI","redirect_uris":[REDIRECT]}).to_string();
    let (status, client) =
        status_and_text(&solo, public("/api/mcp/register", "application/json", register, None)).await;
    assert_eq!(status, StatusCode::CREATED, "{client}");
    let client = serde_json::from_str::<Value>(&client).unwrap()["client_id"].as_str().unwrap().to_owned();
    let challenge = base64::Engine::encode(&base64::engine::general_purpose::URL_SAFE_NO_PAD, Sha256::digest(VERIFIER));
    let resource = format!("{TENANT}/api/mcp");
    let consent = json!({"clientId":client,"redirectUri":REDIRECT,"resource":resource,"challenge":challenge,
        "responseType":"code","challengeMethod":"S256","requestedScope":"read","workspaceId":owner.ws,"scope":"read"});
    let agreed = solo.rpc(&token, "mutation", "mcpOAuth:consent", consent).await;
    let code = agreed["value"]["code"].as_str().unwrap_or_else(|| panic!("{agreed}")).to_owned();
    let form = format!(
        "grant_type=authorization_code&client_id={client}&code={code}&redirect_uri={REDIRECT}&resource={resource}&code_verifier={VERIFIER}"
    );
    let form = public("/api/mcp/token", "application/x-www-form-urlencoded", form, None);
    let (status, tokens) = status_and_text(&solo, form).await;
    assert_eq!(status, StatusCode::OK, "{tokens}");
    let ai = serde_json::from_str::<Value>(&tokens).unwrap()["access_token"].as_str().unwrap().to_owned();
    let search = || {
        let call = json!({"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"search","arguments":{"query":"Saffron"}}});
        public("/api/mcp", "application/json", call.to_string(), Some(&ai))
    };
    let (status, found) = status_and_text(&solo, search()).await;
    assert_eq!(status, StatusCode::OK, "{found}");
    assert!(found.contains("Saffron poster") && !found.contains("payroll"), "{found}");
    let vera = solo.member(&owner, &solo.launch, "vera").await;
    solo.core(&owner, "sharing:stop", json!({"projectId":solo.launch,"memberId":vera})).await;
    let (status, found) = status_and_text(&solo, search()).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED, "{found}");
}

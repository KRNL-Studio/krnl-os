//! What an AI, and the app, reach in each space, and what cuts them off.
use super::*;

fn inbox(kind: &str, path: &str, args: Value) -> Value {
    json!({ "calls": [{ "kind": kind, "path": path, "args": args }] })
}

fn rpc_path(place: &Place) -> String {
    format!("/api/spaces/{}/rpc", place.id)
}

#[tokio::test]
async fn one_ai_works_in_three_spaces_with_what_its_person_has_in_each() {
    let s = Spaces::start().await;
    let ai = s.connect(ALICE, "write").await;
    // Nothing is written on a guess.
    let asked = s.tool(&ai, "issue_add", json!({ "title": "Where?" })).await.unwrap_err();
    for name in ["Alice's own", "Studio", "Client"] {
        assert!(asked.contains(name), "{asked}");
    }
    for (place, project) in [(&s.home, "Launch"), (&s.studio, "Research"), (&s.client, "Launch")] {
        let name = s.one::<String>(&format!("SELECT display_name FROM workspaces WHERE id = '{}'", place.id));
        let args = json!({ "space": name, "project": project, "title": format!("Saffron for {name}") });
        let made = s.tool(&ai, "issue_add", args).await;
        assert!(made.is_ok(), "{name}: {made:?}");
    }
    // A guest's AI has the project the guest was given, at the guest's level, and nothing else.
    let hidden = json!({ "space": "Client", "project": "Research", "title": "No" });
    let refused = s.tool(&ai, "issue_add", hidden).await.unwrap_err();
    assert!(!refused.contains(&s.client.research), "{refused}");
    let seen = s.tool(&ai, "projects", json!({ "space": "Client" })).await.unwrap();
    assert!(seen.contains("Launch") && !seen.contains("Research"), "{seen}");

    // An issue named by its id is in its own space. A list gives its key, which says nothing of the space.
    let list: Value =
        serde_json::from_str(&s.tool(&ai, "issues", json!({ "space": "Studio" })).await.unwrap()).unwrap();
    let key = &list["issues"][0]["key"];
    let asked = s.tool(&ai, "issue_comment", json!({ "id": key, "text": "Where?" })).await.unwrap_err();
    assert!(asked.contains("Which space is this for? Nothing has run."), "{asked}");
    let read = s.tool(&ai, "issue", json!({ "id": key, "space": "Studio" })).await.unwrap();
    assert!(!read.contains("Where?"), "{read}");
    let read: Value = serde_json::from_str(&read).unwrap();
    let id = &read["id"];
    let found = s.tool(&ai, "issue", json!({ "id": id })).await.unwrap();
    assert!(found.contains("Saffron for Studio"), "{found}");
    let args = json!({ "id": id, "text": "Not there", "space": "Client" });
    assert!(s.tool(&ai, "issue_comment", args).await.is_err());

    // One search looks everywhere, and one brief names every space.
    let found = s.tool(&ai, "search", json!({ "query": "Saffron" })).await.unwrap();
    assert!(found.contains("Saffron for Studio") && found.contains("Saffron for Client"), "{found}");
    let brief = s.tool(&ai, "brief", json!({})).await.unwrap();
    assert!(brief.contains("Studio") && brief.contains("Client"), "{brief}");

    // Bob's own AI has nothing of Alice's.
    let bobs = s.connect(BOB, "write").await;
    let refused = s.tool(&bobs, "projects", json!({ "space": HOME })).await.unwrap_err();
    assert!(refused.contains("no such space") && !refused.contains("Alice"), "{refused}");
}

#[tokio::test]
async fn an_ai_that_may_only_read_changes_nothing_anywhere() {
    let s = Spaces::start().await;
    let ai = s.connect(ALICE, "read").await;
    let args = json!({ "space": "Studio", "project": "Launch", "title": "No" });
    assert!(s.tool(&ai, "issue_add", args).await.is_err());
    assert!(!s.tool(&ai, "issues", json!({ "space": "Studio" })).await.unwrap().contains("\"No\""));
}

#[tokio::test]
async fn switching_a_space_off_ends_a_call_under_way_and_tells_the_core() {
    let s = Spaces::start().await;
    let ai = s.connect(ALICE, "write").await;
    let connection = s.connection();
    assert!(s.tool(&ai, "projects", json!({ "space": "Studio" })).await.is_ok());

    let cut = async {
        let (status, ais) = s.switch(&connection, &s.studio, false).await;
        assert_eq!(status, StatusCode::OK, "{ais}");
        assert_eq!(ais["ais"][0]["off"], json!([STUDIO]));
    };
    let ended = s.studio.under_way(s.tool(&ai, "projects", json!({ "space": "Studio" })), cut).await;
    assert!(ended.is_err());

    // It is off there, and only there.
    let refused = s.tool(&ai, "projects", json!({ "space": "Studio" })).await.unwrap_err();
    assert!(refused.contains("turned this AI off"), "{refused}");
    assert!(s.tool(&ai, "projects", json!({ "space": "Client" })).await.is_ok());
    // The core hears of it. The first try was held, so this is the next round.
    settle_now(&s.h.state).await.unwrap();
    assert_eq!(s.one::<i64>("SELECT told FROM ai_spaces WHERE off_at IS NOT NULL"), 1);
    // A second round has nothing to say.
    s.studio.asked();
    settle_now(&s.h.state).await.unwrap();
    assert!(s.studio.asked().is_empty());

    // On again works at once, with a new turn.
    assert_eq!(s.switch(&connection, &s.studio, true).await.1["ais"][0]["off"], json!([]));
    assert!(s.tool(&ai, "projects", json!({ "space": "Studio" })).await.is_ok());
    // Only its person can switch it, and only in a space they are in.
    let cookie = s.app_cookie(BOB, &s.studio);
    let change = json!({ "action": "switch", "ai": connection, "space": STUDIO, "on": false });
    assert_eq!(s.app(&s.studio, &cookie, "/api/spaces/ais", Some(change)).await.0, StatusCode::NOT_FOUND);
    let change = json!({ "action": "end", "ai": connection });
    assert_eq!(s.app(&s.studio, &cookie, "/api/spaces/ais", Some(change)).await.0, StatusCode::NOT_FOUND);
    assert!(s.tool(&ai, "projects", json!({ "space": "Studio" })).await.is_ok());
}

#[tokio::test]
async fn someone_removed_in_the_middle_of_a_call_loses_it_there_and_then() {
    let s = Spaces::start().await;
    let ai = s.connect(ALICE, "write").await;
    assert!(s.tool(&ai, "projects", json!({ "space": "Client" })).await.is_ok());
    let bob = s.app_cookie(BOB, &s.client);
    let remove = async {
        let body = json!({ "action": "remove", "id": "p-guest" });
        let mut request = json_post(&s.client.host, people::PATH, &format!("https://{}", s.client.host), body);
        request.headers_mut().insert(header::COOKIE, bob.parse().unwrap());
        request.headers_mut().insert("x-krnl-people", HeaderValue::from_static("1"));
        let (status, _, body) = s.send(request).await;
        assert_eq!(status, StatusCode::NO_CONTENT, "{body}");
    };
    let ended = s.client.under_way(s.tool(&ai, "projects", json!({ "space": "Client" })), remove).await;
    assert!(ended.is_err());
    // The space is gone for them, by name and by id, and the others are as they were.
    for space in [json!("Client"), json!(CLIENT_SPACE)] {
        let refused = s.tool(&ai, "projects", json!({ "space": space })).await.unwrap_err();
        assert!(refused.contains("no such space") && !refused.contains("Client"), "{refused}");
    }
    assert!(s.tool(&ai, "projects", json!({ "space": "Studio" })).await.is_ok());
    let cookie = s.app_cookie(ALICE, &s.home);
    let list = inbox("query", "inbox:list", json!({ "workspaceId": "$space" }));
    let (_, gone) = s.app(&s.home, &cookie, &rpc_path(&s.client), Some(list)).await;
    assert_eq!(gone["state"], "gone");
}

#[tokio::test]
async fn ending_an_ai_ends_it_in_every_space() {
    let s = Spaces::start().await;
    let (ai, other) = (s.connect(ALICE, "write").await, s.connect(ALICE, "write").await);
    for space in ["Studio", "Client"] {
        assert!(s.tool(&ai, "projects", json!({ "space": space })).await.is_ok());
    }
    let first: String = s.one("SELECT connection FROM ai_spaces LIMIT 1");
    let cookie = s.app_cookie(ALICE, &s.studio);
    let (_, ais) = s.app(&s.studio, &cookie, "/api/spaces/ais", None).await;
    assert_eq!(ais["address"], format!("{ORIGIN}/api/mcp"));
    assert_eq!(ais["ais"].as_array().unwrap().len(), 2);
    let end = json!({ "action": "end", "ai": first });
    let (status, ais) = s.app(&s.studio, &cookie, "/api/spaces/ais", Some(end)).await;
    assert_eq!(status, StatusCode::OK);
    // It stays on the list as one that has ended, after those that work.
    assert_eq!(ais["ais"].as_array().unwrap().iter().map(|a| &a["ended"]).collect::<Vec<_>>(), [false, true]);
    assert_eq!(ais["ais"][1]["id"], first);
    assert_eq!(s.tool(&ai, "projects", json!({ "space": "Studio" })).await, Err("401".into()));
    assert_eq!(s.refresh(HOST, &ai).await.0, StatusCode::BAD_REQUEST);
    assert!(s.tool(&other, "projects", json!({ "space": "Studio" })).await.is_ok());
    settle_now(&s.h.state).await.unwrap();
    assert_eq!(s.one::<i64>("SELECT count(*) FROM ai_spaces WHERE told = 1"), 2);
}

#[tokio::test]
async fn a_statement_opens_nothing_anywhere_else_and_the_gateway_passes_none_on() {
    let s = Spaces::start().await;
    let ai = s.connect(ALICE, "write").await;
    s.studio.asked();
    let args = json!({ "space": "Studio", "project": "Launch", "title": "Once" });
    s.tool(&ai, "issue_add", args).await.unwrap();
    let (path, sealed, body) = s.studio.asked().pop().unwrap();
    assert_eq!(path, CALL_PATH);
    // What passes through is not kept or written down here.
    let page = s.one::<i64>("SELECT count(*) FROM ai_connections WHERE settings LIKE '%Once%'");
    assert_eq!(page, 0);
    let replay = |place: &Place, host: &str, body: &str| {
        let request = Request::post(CALL_PATH)
            .header(header::HOST, host)
            .header(header::CONTENT_TYPE, "application/json")
            .header(STATEMENT, &sealed)
            .body(Body::from(body.to_owned()))
            .unwrap();
        (place.core.address, request)
    };
    let private = krnl_api::hosted::provisioning::HOST;
    // At another core, at the same one again, and with other words.
    for (address, request) in [
        replay(&s.client, private, &body),
        replay(&s.studio, private, &body),
        replay(&s.studio, private, &body.replace("Once", "Twice")),
    ] {
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let (parts, body) = request.into_parts();
        let body = to_bytes(body, 1 << 20).await.unwrap();
        let reply = client.post(format!("http://{address}{CALL_PATH}")).headers(parts.headers).body(body).send().await;
        assert_eq!(reply.unwrap().status(), StatusCode::UNAUTHORIZED);
    }
    // From outside, neither the path nor the header gets through.
    let (_, outside) = replay(&s.studio, &s.studio.host, &body);
    assert_eq!(s.send(outside).await.0, StatusCode::NOT_FOUND);
    s.studio.asked();
    let mut request =
        Request::builder().uri("/healthz").header(header::HOST, &s.studio.host).body(Body::empty()).unwrap();
    request.headers_mut().insert(STATEMENT, sealed.parse().unwrap());
    assert_eq!(s.send(request).await.0, StatusCode::OK);
    assert!(s.studio.asked().is_empty());
    let list = s.tool(&ai, "issues", json!({ "space": "Studio" })).await.unwrap();
    assert_eq!((list.matches("Once").count(), list.matches("Twice").count()), (1, 0), "{list}");
}

#[tokio::test]
async fn one_space_that_is_asleep_paused_old_or_silent_never_breaks_the_others() {
    let s = Spaces::start().await;
    let ai = s.connect(ALICE, "write").await;
    let cookie = s.app_cookie(ALICE, &s.home);
    let studio = format!("workspace_id = '{STUDIO}'");
    let counted = format!(
        "UPDATE workspaces SET billing_state = 'open_trial' WHERE id = '{STUDIO}';
         INSERT INTO space_counts VALUES ('{STUDIO}', '{}', 4, 2, 77);",
        s.account(ALICE)
    );
    s.sql(&format!("UPDATE resources SET sleep_step = 'asleep' WHERE {studio}; {counted}"));
    let list = || inbox("query", "inbox:list", json!({ "workspaceId": "$space" }));
    let state = |spaces: &Value, id: Uuid| {
        spaces["spaces"].as_array().unwrap().iter().find(|p| p["id"] == json!(id)).unwrap().clone()
    };

    // Looking never wakes it, and its last count is all that is said.
    s.studio.asked();
    let (_, spaces) = s.app(&s.home, &cookie, "/api/spaces", None).await;
    let row = state(&spaces, STUDIO);
    assert_eq!((&row["state"], &row["kind"]), (&json!("asleep"), &json!("team")));
    assert_eq!(row["count"], json!({ "unread": 4, "waiting": 2, "at": 77 }));
    assert_eq!(state(&spaces, HOME)["here"], true);
    assert_eq!(state(&spaces, CLIENT_SPACE)["kind"], "shared");
    let (_, asleep) = s.app(&s.home, &cookie, &rpc_path(&s.studio), Some(list())).await;
    assert_eq!(asleep, json!({ "state": "asleep", "sent": false }));
    let found = s.tool(&ai, "search", json!({ "query": "anything" })).await.unwrap();
    assert!(found.contains("Studio"), "{found}");
    assert_eq!(s.one::<String>(&format!("SELECT sleep_step FROM resources WHERE {studio}")), "asleep");
    assert!(s.studio.asked().is_empty());
    let (_, other) = s.app(&s.home, &cookie, &rpc_path(&s.client), Some(list())).await;
    assert_eq!((&other["state"], &other["results"][0]["status"]), (&json!("ready"), &json!("success")));

    // Work for it does wake it. This machine is made up, so it does not get up in time.
    let waking = s.tool(&ai, "projects", json!({ "space": "Studio" })).await.unwrap_err();
    assert!(waking.contains("is waking"), "{waking}");
    assert_eq!(s.one::<String>(&format!("SELECT sleep_step FROM resources WHERE {studio}")), "moving");
    s.sql(&format!("UPDATE resources SET sleep_step = NULL WHERE {studio}"));

    s.sql(&format!("UPDATE workspaces SET access_state = 'suspended' WHERE id = '{STUDIO}'"));
    let paused = s.tool(&ai, "projects", json!({ "space": "Studio" })).await.unwrap_err();
    assert!(paused.contains("paused"), "{paused}");
    assert_eq!(state(&s.app(&s.home, &cookie, "/api/spaces", None).await.1, STUDIO)["state"], "suspended");
    s.sql(&format!("UPDATE workspaces SET access_state = 'active' WHERE id = '{STUDIO}'"));

    s.studio.tap.old.store(true, Ordering::SeqCst);
    let old = s.tool(&ai, "projects", json!({ "space": "Studio" })).await.unwrap_err();
    assert!(old.contains("needs an update"), "{old}");
    let (_, old) = s.app(&s.home, &cookie, &rpc_path(&s.studio), Some(list())).await;
    assert_eq!(old["state"], "update");
    s.studio.tap.old.store(false, Ordering::SeqCst);

    s.sql(&format!("UPDATE resources SET upstream_addr = '127.0.0.1:1' WHERE {studio}"));
    let silent = s.tool(&ai, "projects", json!({ "space": "Studio" })).await.unwrap_err();
    assert!(silent.contains("not answering") && silent.contains("Nothing has run"), "{silent}");
    let (_, slow) = s.app(&s.home, &cookie, &rpc_path(&s.studio), Some(list())).await;
    assert_eq!(slow, json!({ "state": "slow", "sent": false }));
    for space in ["Client", "Alice's own"] {
        assert!(s.tool(&ai, "projects", json!({ "space": space })).await.is_ok());
    }
}

#[tokio::test]
async fn a_sleeping_space_shows_each_person_their_own_two_numbers() {
    let s = Spaces::start().await;
    let count = async |user: &str, from: &Place| {
        let cookie = s.app_cookie(user, from);
        let (_, spaces) = s.app(from, &cookie, "/api/spaces", None).await;
        let studio = spaces["spaces"].as_array().unwrap().iter().find(|p| p["id"] == json!(STUDIO)).unwrap().clone();
        studio["count"].clone()
    };
    let waits = [krnl_api::hosted::provisioning::Waiting { sub: ALICE.into(), unread: 3, waiting: 1 }];
    crate::ais::keep_counts(&s.h.conn(), &STUDIO.to_string(), Some(&waits), 50).unwrap();
    // It is awake, so its own answer is the one to show.
    assert_eq!(count(ALICE, &s.home).await, Value::Null);
    s.sql(&format!("UPDATE resources SET sleep_step = 'asleep' WHERE workspace_id = '{STUDIO}'"));
    assert_eq!(count(ALICE, &s.home).await, json!({ "unread": 3, "waiting": 1, "at": 50 }));
    // Nothing waits for Bob, which is known too.
    assert_eq!(count(BOB, &s.client).await, json!({ "unread": 0, "waiting": 0, "at": 50 }));
    // A core that does not say leaves nothing from before.
    crate::ais::keep_counts(&s.h.conn(), &STUDIO.to_string(), None, 60).unwrap();
    assert_eq!(count(ALICE, &s.home).await, Value::Null);
}

/// What the way through adds to a call, next to the core's own time. The limit is 30 ms (docs/spaces.md).
#[tokio::test]
#[ignore = "a measurement, not a check"]
async fn how_long_the_way_through_takes() {
    let s = Spaces::start().await;
    let ai = s.connect(ALICE, "write").await;
    let made = json!({ "space": "Studio", "project": "Launch", "title": "Measured" });
    s.tool(&ai, "issue_add", made).await.unwrap();
    let list = s.tool(&ai, "issues", json!({ "space": "Studio" })).await.unwrap();
    let id = list.split('"').find(|part| part.len() == 32).unwrap().to_owned();
    for (what, tool, args) in [
        ("a space by name", "projects", json!({ "space": "Studio" })),
        ("a thing by its id, with every space asked", "issue", json!({ "id": id })),
    ] {
        let mut added = vec![];
        for _ in 0..200 {
            *s.studio.tap.spent.lock().unwrap() = Duration::ZERO;
            let began = Instant::now();
            s.tool(&ai, tool, args.clone()).await.unwrap();
            added.push(began.elapsed().saturating_sub(*s.studio.tap.spent.lock().unwrap()));
        }
        added.sort();
        println!("{what}: median {:?}, 95th percentile {:?}, worst {:?}", added[100], added[190], added[199]);
    }
}

#[tokio::test]
async fn the_joined_inbox_takes_its_own_page_only_and_nothing_but_the_inbox() {
    let s = Spaces::start().await;
    let cookie = s.app_cookie(ALICE, &s.home);
    let path = rpc_path(&s.studio);
    let list = inbox("query", "inbox:list", json!({ "workspaceId": "$space" }));
    assert_eq!(s.app(&s.home, &cookie, &path, Some(list.clone())).await.1["state"], "ready");
    // Nobody signed in, another page, or a form.
    let ask = |origin: &str, kind: &'static str, cookie: Option<&str>| {
        let mut request = json_post(&s.home.host, &path, origin, list.clone());
        request.headers_mut().insert(header::CONTENT_TYPE, HeaderValue::from_static(kind));
        if let Some(cookie) = cookie {
            request.headers_mut().insert(header::COOKIE, cookie.parse().unwrap());
        }
        request
    };
    let own = format!("https://{}", s.home.host);
    let json = "application/json";
    for (request, status) in [
        (ask(&own, json, None), StatusCode::UNAUTHORIZED),
        (ask(&format!("https://{}", s.studio.host), json, Some(&cookie)), StatusCode::FORBIDDEN),
        (ask("https://evil.example.test", json, Some(&cookie)), StatusCode::FORBIDDEN),
        (ask(&own, "text/plain", Some(&cookie)), StatusCode::FORBIDDEN),
    ] {
        assert_eq!(s.send(request).await.0, status);
    }
    // The core holds the list of what may be asked from elsewhere. It refuses the others one by one, and says of them what it
    // says of a name that is not there.
    for (kind, name) in [("query", "issues:list"), ("mutation", "issues:create"), ("query", "members:list")] {
        let mut asked = inbox(kind, name, json!({ "workspaceId": "$space" }));
        asked["calls"].as_array_mut().unwrap().push(list["calls"][0].clone());
        let (status, answer) = s.app(&s.home, &cookie, &path, Some(asked)).await;
        assert_eq!((status, &answer["state"]), (StatusCode::OK, &json!("ready")), "{answer}");
        let why = format!("Could not find public function for '{name}'");
        assert_eq!(answer["results"][0], json!({ "status": "error", "errorMessage": why }));
        assert_eq!(answer["results"][1]["status"], "success", "{answer}");
    }
    // Bob has no Personal space here to look into Alice's.
    let bob = s.app_cookie(BOB, &s.studio);
    let (_, gone) = s.app(&s.studio, &bob, &rpc_path(&s.home), Some(list.clone())).await;
    assert_eq!(gone["state"], "gone");
    let (_, spaces) = s.app(&s.studio, &bob, "/api/spaces", None).await;
    assert!(!spaces.to_string().contains("Alice"), "{spaces}");
}

#[tokio::test]
async fn looking_at_the_inbox_again_writes_nothing() {
    let s = Spaces::start().await;
    let cookie = s.app_cookie(ALICE, &s.home);
    let look = async || {
        let list = inbox("query", "inbox:list", json!({ "workspaceId": "$space" }));
        assert_eq!(s.app(&s.home, &cookie, &rpc_path(&s.studio), Some(list)).await.1["state"], "ready");
        let changes = "SELECT total_changes()";
        let count = |conn: &mut Connection| Ok(conn.query_row(changes, [], |r| r.get::<_, i64>(0))?);
        s.h.state.db.run(count).await.unwrap()
    };
    let called = format!("SELECT name_now FROM workspaces WHERE id = '{STUDIO}'");
    let first = look().await;
    assert_eq!(s.one::<String>(&called), "Studio");
    assert_eq!(look().await, first);
    // A new name is kept once.
    s.sql(&format!("UPDATE workspaces SET name_now = 'Old name' WHERE id = '{STUDIO}'"));
    assert_eq!(look().await, first + 1);
    assert_eq!(s.one::<String>(&called), "Studio");
}

/// Connect at one workspace's own address, as before there were spaces.
pub(super) async fn at_its_own_address(s: &Spaces, place: &Place) -> (Ai, String) {
    let ai = s.connect(ALICE, "write").await;
    let hash = |secret: &str| hex::encode(Sha256::digest(secret));
    // The core made it: this control plane knows nothing of it.
    let client = random_token();
    let grant = place
        .app
        .store
        .write(|w| {
            use krnl_core::Table;
            let fields = |v: Value| v.as_object().unwrap().clone();
            let row = |sql: &str| w.conn().query_row(sql, [], |r| r.get::<_, String>(0));
            let ws = row("SELECT value FROM meta WHERE key = 'cloud_workspace_row'")
                .or_else(|_| row("SELECT id FROM workspaces LIMIT 1"))?;
            let member = row("SELECT id FROM members WHERE doc ->> '$.role' = 'owner'")?;
            let user = row("SELECT doc ->> '$.userId' FROM members WHERE doc ->> '$.role' = 'owner'")?;
            w.insert(
                Table::McpClients,
                fields(json!({ "clientId": client, "name": "Old one", "redirectUris": [CLAUDE], "createdAt": 1.0 })),
            )?;
            let grant = w.insert(
                Table::McpGrants,
                fields(json!({ "clientId": client, "userId": user, "scope": "write", "memberId": member,
                    "resource": format!("https://{}/api/mcp", place.host), "workspaceId": ws, "createdAt": 1.0 })),
            )?;
            for (kind, secret) in [("access", &ai.access), ("refresh", &ai.refresh)] {
                let far = ACCESS_UNTIL as f64 * 1000.0;
                w.insert(
                    Table::McpTokens,
                    fields(json!({ "tokenHash": hash(secret), "grantId": grant, "kind": kind, "expiresAt": far })),
                )?;
            }
            Ok(grant)
        })
        .unwrap();
    s.sql("DELETE FROM ai_connections; DELETE FROM ai_clients;");
    (Ai { client, ..ai }, grant)
}

#[tokio::test]
async fn an_older_connection_stays_where_it_is_until_its_person_says_otherwise() {
    let s = Spaces::start().await;
    let (ai, grant) = at_its_own_address(&s, &s.home).await;
    let here = &s.home.host;
    // It works as before, in its one workspace, and at no other address.
    assert!(s.tool_at(here, &ai, "projects", json!({})).await.unwrap().contains("Launch"));
    assert_eq!(s.tool(&ai, "projects", json!({})).await, Err("401".into()));
    assert!(s.tool_at(here, &ai, "projects", json!({ "space": "Studio" })).await.is_err());

    // Someone else cannot move it, from its own space or from one of theirs.
    let bob = s.h.signin_as(BOB, person(BOB)).await;
    assert_eq!(s.widen(&bob, &s.home, &grant).await.0, StatusCode::NOT_FOUND);
    assert_eq!(s.widen(&bob, &s.studio, &grant).await.0, StatusCode::CONFLICT);

    let alice = s.h.signin_as(ALICE, person(ALICE)).await;
    let (status, html) = s.widen(&alice, &s.home, &grant).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    assert!(html.contains(&format!("https://{here}/connections")), "{html}");
    let cookie = s.app_cookie(ALICE, &s.home);
    let (_, ais) = s.app(&s.home, &cookie, "/api/spaces/ais", None).await;
    assert_eq!(ais["ais"][0]["name"], "Old one");
    // The same token, at the same address, now reaches every space. Nobody signed in again.
    assert!(s.tool_at(here, &ai, "projects", json!({ "space": "Studio" })).await.is_ok());
    let asked = s.tool_at(here, &ai, "issue_add", json!({ "title": "Where?" })).await.unwrap_err();
    assert!(asked.contains("Which space"), "{asked}");
    let (status, tokens) = s.refresh(here, &ai).await;
    assert_eq!(status, StatusCode::OK, "{tokens}");
    let next = Ai::from(ai.client.clone(), &tokens);
    assert!(s.tool_at(here, &next, "projects", json!({ "space": "Client" })).await.is_ok());
    // Its address is still the one it was made at.
    assert_eq!(s.tool(&next, "projects", json!({ "space": "Client" })).await, Err("401".into()));
    // Pressing it twice changes nothing.
    assert_eq!(s.widen(&alice, &s.home, &grant).await.0, StatusCode::OK);
    assert_eq!(s.one::<i64>("SELECT count(*) FROM ai_connections"), 1);
}

/// Whatever runs in one workspace's page could let an AI in there. It must not be able to give it the rest.
#[tokio::test]
async fn only_the_accounts_own_page_gives_an_older_connection_every_space() {
    let s = Spaces::start().await;
    let (ai, grant) = at_its_own_address(&s, &s.home).await;
    let cookie = s.app_cookie(ALICE, &s.home);
    let asked = json!({ "action": "everywhere", "grant": grant });
    assert_eq!(s.app(&s.home, &cookie, "/api/spaces/ais", Some(asked)).await.0, StatusCode::BAD_REQUEST);

    let (_, ais) = s.app(&s.home, &cookie, "/api/spaces/ais", None).await;
    let page = format!("{}&connection={grant}", ais["widen"].as_str().unwrap());
    let path = page.strip_prefix(ORIGIN).unwrap();
    let alice = s.h.signin_as(ALICE, person(ALICE)).await;
    let (status, headers, html) = s.send(get_request(path, Some(&alice))).await;
    assert_eq!(status, StatusCode::OK, "{html}");
    ui_tests::check_shell(&html, headers[header::CONTENT_SECURITY_POLICY].to_str().unwrap());
    for words in ["claude.ai", "Verified as Claude", "Old one", "Alice's own", "Studio", "Client"] {
        assert!(html.contains(words), "{words}");
    }
    let id = s.home.id.to_string();
    let press = |origin: &str, token: Option<&str>, decision: &str| {
        let fields = [("space", &*id), ("connection", &*grant), ("decision", decision)];
        form_request("/connect/mcp", &alice, origin, token, &fields)
    };
    let own = format!("https://{}", s.home.host);
    let token = Some(csrf(&html));
    let mut none = press(ORIGIN, token, "all");
    none.headers_mut().remove(header::ORIGIN);
    for (request, status) in [
        (press(&own, token, "all"), StatusCode::FORBIDDEN),
        (press(ORIGIN, None, "all"), StatusCode::FORBIDDEN),
        (none, StatusCode::FORBIDDEN),
        (press(ORIGIN, token, "write"), StatusCode::BAD_REQUEST),
    ] {
        assert_eq!(s.h.request(request).await.status(), status);
    }
    assert_eq!(s.one::<i64>("SELECT count(*) FROM ai_connections"), 0);
    assert!(s.tool_at(&s.home.host, &ai, "projects", json!({ "space": "Studio" })).await.is_err());

    // Signed out, the same page is where a sign-in ends.
    let reply = s.h.request(get_request(path, None)).await;
    let flow = Harness::read_flow(&reply, reply.headers()[header::LOCATION].to_str().unwrap(), false);
    let code = s.h.workos.code_for_profile(&flow, ALICE, person(ALICE), |_| {});
    assert_eq!(s.h.request(flow.callback(&code)).await.headers()[header::LOCATION], path);
}

#[tokio::test]
async fn a_move_that_stops_half_way_is_finished_without_a_new_sign_in() {
    let s = Spaces::start().await;
    let (ai, grant) = at_its_own_address(&s, &s.home).await;
    let alice = s.h.signin_as(ALICE, person(ALICE)).await;
    assert_eq!(s.widen(&alice, &s.home, &grant).await.0, StatusCode::OK);
    // As if this control plane stopped before it heard that the core let go.
    s.sql("UPDATE ai_connections SET ready_at = NULL, created_at = 1");
    let here = &s.home.host;
    assert_eq!(s.tool_at(here, &ai, "projects", json!({})).await, Err("503".into()));
    assert_eq!(s.refresh(here, &ai).await.0, StatusCode::SERVICE_UNAVAILABLE);
    settle_now(&s.h.state).await.unwrap();
    assert!(s.tool_at(here, &ai, "projects", json!({ "space": "Studio" })).await.is_ok());
}

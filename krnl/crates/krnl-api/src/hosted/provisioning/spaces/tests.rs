//! What a signed statement opens at one core, and all it does not. Every call goes through the router, as the
//! control plane's do.
use axum::body::Body;
use krnl_store::test_support::{test_dir, TempDir};
use tower::ServiceExt;

use super::super::people::{apply, PersonChange};
use super::*;
use crate::functions::fields;
use crate::remote_auth::{RemoteAuth, WorkosConfig};

const ADMIN: &str = "test-workspace-admin-token-00000";
const OTHER_ADMIN: &str = "test-workspace-admin-token-11111";
const ID: Uuid = Uuid::from_u128(1);
const OWNER: &str = "user_owner";
const BEA: &str = "user_bea";
const GUEST: &str = "user_guest";

struct Core {
    app: Arc<App>,
    key: StatementKey,
    project: String,
    hidden: String,
    _dir: TempDir,
}

fn who(subject: &str) -> Identity {
    Identity { token_identifier: format!("workos|{subject}"), name: String::new(), email: String::new() }
}

fn change(subject: &str, role: Option<&str>, projects: Vec<String>, revision: i64) -> PersonChange {
    PersonChange {
        account: None,
        workspace: ID,
        organisation: Some("org_team".into()),
        levels: Default::default(),
        subject: subject.into(),
        email: format!("{subject}@example.test"),
        member: None,
        projects,
        role: role.map(String::from),
        revision,
    }
}

impl Core {
    /// A Team workspace: its owner, Bea who is a member, and a guest of one of its two projects.
    fn new(admin: &str) -> Core {
        let dir = test_dir("cloud-statement-");
        let store = Store::open(&dir.path().join("core.db"), &[7; 32]).unwrap();
        bind_workspace(&store, Some(ID), true).unwrap();
        let mut app = App::new(store, who(OWNER), None);
        let mut config = WorkosConfig::new("https://keys.example.test".parse().unwrap(), "https://issuer.example.test");
        config.org_id = Some("org_team".into());
        app.install_remote_auth(RemoteAuth::workos(config, Some(admin)).unwrap());
        app.set_provisioned_workspace(Some(ID));
        app.set_mcp_origin("http://127.0.0.1:5173");
        let start = WorkspaceBootstrap {
            workspace_id: ID,
            owner_subject: OWNER.into(),
            organisation: Some("org_team".into()),
            name: "Vale".into(),
            seed: None,
            verification: None,
        };
        bootstrap(&app, start).unwrap();
        let project = |name: &str| {
            let row = |w: &krnl_store::Write| -> Result<String> {
                Ok(w.conn().query_row("SELECT value FROM meta WHERE key=?1", [WORKSPACE_ROW], |r| r.get(0))?)
            };
            let args = json!({ "workspaceId": app.store.write(row).unwrap(), "name": name });
            run(&app, OWNER, "projects:create", args);
            let id = |w: &krnl_store::Write| -> Result<String> {
                let sql = "SELECT id FROM projects WHERE doc ->> '$.name' = ?1";
                Ok(w.conn().query_row(sql, [name], |r| r.get(0))?)
            };
            app.store.write(id).unwrap()
        };
        let (project, hidden) = (project("Website"), project("Payroll"));
        apply(&app, change(BEA, Some("member"), vec![], 1)).unwrap();
        apply(&app, change(GUEST, Some("guest"), vec![project.clone()], 1)).unwrap();
        Core { app: Arc::new(app), key: StatementKey::of(admin), project, hidden, _dir: dir }
    }

    async fn send(&self, path: &str, body: &str, sealed: &str) -> (StatusCode, Value) {
        send(&self.app, HOST, path, body, &[sealed]).await
    }

    /// Sign for exactly this request and send it.
    async fn ask(&self, path: &str, body: Value, statement: Statement) -> (StatusCode, Value) {
        let body = body.to_string();
        let sealed = self.key.sign(&Statement { dig: request_digest(path, body.as_bytes()), ..statement });
        self.send(path, &body, &sealed).await
    }

    /// One tool call, as the answer or the code of the refusal.
    async fn call(&self, statement: Statement, action: &str, args: Value) -> std::result::Result<Value, String> {
        value(self.ask(CALL_PATH, json!({ "action": action, "args": args }), statement).await)
    }

    async fn rpc(&self, statement: Statement, kind: &str, path: &str, args: Value) -> Value {
        let calls = json!({ "calls": [{ "kind": kind, "path": path, "args": args }] });
        value(self.ask(RPC_PATH, calls, statement).await).unwrap()[0].clone()
    }

    fn issues(&self) -> i64 {
        self.app.store.read(|r| Ok(r.conn().query_row("SELECT count(*) FROM issues", [], |r| r.get(0))?)).unwrap()
    }
}

fn run(app: &App, subject: &str, path: &str, args: Value) -> Value {
    let me = who(subject);
    let ctx = Ctx::new(app, &me);
    match crate::functions::find(path, "mutation") {
        Some(crate::functions::Run::Mutation(f)) => app.store.write(|w| Ok(f(&ctx, w, args)?)).unwrap(),
        _ => panic!("{path}"),
    }
}

async fn send(app: &Arc<App>, host: &str, path: &str, body: &str, sealed: &[&str]) -> (StatusCode, Value) {
    let mut request = Request::post(path).header(header::HOST, host).header(header::CONTENT_TYPE, "application/json");
    for one in sealed {
        request = request.header(STATEMENT, *one);
    }
    let reply = crate::router(app.clone()).oneshot(request.body(Body::from(body.to_owned())).unwrap()).await.unwrap();
    let status = reply.status();
    let body = axum::body::to_bytes(reply.into_body(), 1 << 20).await.unwrap();
    (status, serde_json::from_slice(&body).unwrap_or_default())
}

fn value((status, mut body): (StatusCode, Value)) -> std::result::Result<Value, String> {
    assert_eq!(status, StatusCode::OK, "{body}");
    match body.get("error") {
        Some(e) => Err(format!("{}: {}", e["code"].as_str().unwrap_or("-"), e["message"].as_str().unwrap())),
        None => Ok(body["value"].take()),
    }
}

fn ai(id: &str, turn: i64) -> StatedAi {
    let client = format!("atlas_client_{id}");
    StatedAi { id: id.into(), turn, client, name: "Claude".into(), write: true, settings: None }
}

fn stated(subject: &str, ai: Option<StatedAi>) -> Statement {
    let now = seconds();
    Statement {
        aud: ID,
        sub: subject.into(),
        rev: 1,
        ai,
        about: None,
        iat: now,
        exp: now + STATEMENT_LIFE,
        jti: Uuid::new_v4().to_string(),
        dig: String::new(),
    }
}

fn about(subject: &str, ai: StatedAi) -> Statement {
    Statement { about: Some(ai), ..stated(subject, None) }
}

#[tokio::test]
async fn a_statement_is_good_once_for_one_request_at_one_core() {
    let (here, there) = (Core::new(ADMIN), Core::new(OTHER_ADMIN));
    let body = json!({ "action": "issue_add", "args": { "project": "Website", "title": "Once" } }).to_string();
    let signed = |s: Statement, path: &str, body: &str| {
        here.key.sign(&Statement { dig: request_digest(path, body.as_bytes()), ..s })
    };
    let good = signed(stated(BEA, Some(ai("one", 1))), CALL_PATH, &body);
    let refused = StatusCode::UNAUTHORIZED;

    // Another core has another key, whatever workspace it is for.
    assert_eq!(there.send(CALL_PATH, &body, &good).await.0, refused);
    let elsewhere = Statement { aud: Uuid::from_u128(2), ..stated(BEA, Some(ai("one", 1))) };
    assert_eq!(here.send(CALL_PATH, &body, &signed(elsewhere, CALL_PATH, &body)).await.0, refused);
    // Another request, or another path.
    assert_eq!(here.send(CALL_PATH, &body.replace("Once", "Mine"), &good).await.0, refused);
    assert_eq!(here.send(END_PATH, &body, &good).await.0, refused);
    // Another AI or another person, under the tag of this one.
    let (payload, tag) = good.split_once('.').unwrap();
    let said = String::from_utf8(URL_SAFE_NO_PAD.decode(payload).unwrap()).unwrap();
    for (from, to) in [("\"one\"", "\"two\""), (BEA, OWNER), ("\"write\":true", "\"write\":false")] {
        assert!(said.contains(from), "{said}");
        let forged = format!("{}.{tag}", URL_SAFE_NO_PAD.encode(said.replace(from, to)));
        assert_eq!(here.send(CALL_PATH, &body, &forged).await.0, refused, "{to}");
    }
    // Two at once, none, the admin token in its place, and what is not one.
    assert_eq!(send(&here.app, HOST, CALL_PATH, &body, &[&good, &good]).await.0, refused);
    assert_eq!(send(&here.app, HOST, CALL_PATH, &body, &[]).await.0, refused);
    for nonsense in [ADMIN, "", ".", "a.b"] {
        assert_eq!(here.send(CALL_PATH, &body, nonsense).await.0, refused, "{nonsense}");
    }
    // A visitor to the public address, and a query that would change what the path means.
    let outside = send(&here.app, "vale.krnl.test", CALL_PATH, &body, &[&good]).await.0;
    assert!(outside == StatusCode::NOT_FOUND || outside == StatusCode::FORBIDDEN, "{outside}");
    assert_eq!(here.send(&format!("{CALL_PATH}?a=1"), &body, &good).await.0, StatusCode::NOT_FOUND);
    assert_eq!(here.issues() + there.issues(), 0);

    // None of that spent it. The first proper use does.
    let (status, answer) = here.send(CALL_PATH, &body, &good).await;
    assert_eq!((status, &answer["name"], answer.get("error")), (StatusCode::OK, &json!("Vale"), None), "{answer}");
    assert_eq!(here.send(CALL_PATH, &body, &good).await.0, refused);
    assert_eq!(here.issues(), 1);
}

#[test]
fn a_statement_is_good_for_half_a_minute_and_never_from_before_the_core_started() {
    let core = Core::new(ADMIN);
    let start = core.app.statements.since;
    let take = |iat: i64, exp: i64, now: i64| {
        let dig = request_digest(CALL_PATH, b"{}");
        let sealed = core.key.sign(&Statement { iat, exp, dig, ..stated(BEA, None) });
        accepted(&core.app, &sealed, CALL_PATH, b"{}", now).is_some()
    };
    assert!(take(start, start + 30, start));
    assert!(take(start, start + 30, start + 29));
    assert!(take(start + 5, start + 35, start), "the clocks may differ a little");
    assert!(!take(start, start + 30, start + 30), "it is over");
    assert!(!take(start + 6, start + 36, start), "it is from the future");
    assert!(!take(start, start + 31, start), "it asks for too long");
    assert!(!take(start, start, start - 1), "it was never good");
    assert!(!take(i64::MIN, i64::MAX, start));
    assert!(!take(start - 1, start + 29, start), "it may have been used before the restart");
}

#[tokio::test]
async fn an_ai_can_do_what_its_person_and_its_settings_allow_and_its_changes_name_both() {
    let core = Core::new(ADMIN);
    let by = |subject: &str| stated(subject, Some(ai(&format!("ai-{subject}"), 1)));
    let add = |project: &str| json!({ "project": project, "title": "Fix it" });
    core.call(by(BEA), "issue_add", add("Website")).await.unwrap();
    let issue: Value = core
        .app
        .store
        .read(|r| Ok(r.conn().query_row("SELECT doc FROM issues", [], |r| r.get::<_, String>(0))?))
        .map(|doc| serde_json::from_str(&doc).unwrap())
        .unwrap();
    assert_eq!(issue["mcpClient"], "Claude");
    let member = core.app.store.read(|r| r.get(Table::Members, issue["creatorId"].as_str().unwrap())).unwrap();
    assert_eq!(member.unwrap()["role"], "member", "it is Bea's, not the owner's");

    // One that may only read, whatever its person may do.
    let reads = Statement { ai: Some(StatedAi { write: false, ..ai("reads", 1) }), ..stated(OWNER, None) };
    let refused = core.call(reads, "issue_add", add("Website")).await.unwrap_err();
    assert!(refused.starts_with("forbidden"), "{refused}");
    // A guest's reaches their project at their level, and learns of no other.
    let seen = core.call(by(GUEST), "projects", json!({})).await.unwrap().to_string();
    assert!(seen.contains("Website") && !seen.contains("Payroll"), "{seen}");
    core.call(by(GUEST), "issue_add", add("Website")).await.unwrap_err();
    let ids = |id: &str| json!({ "ids": [id] });
    assert_eq!(value(core.ask(HOLDS_PATH, ids(&core.project), by(GUEST)).await), Ok(json!(true)));
    assert_eq!(value(core.ask(HOLDS_PATH, ids(&core.hidden), by(GUEST)).await), Ok(json!(false)));
    assert_eq!(value(core.ask(HOLDS_PATH, ids(&core.hidden), by(BEA)).await), Ok(json!(true)));
    // Someone who was never let in.
    let stranger = core.call(by("user_stranger"), "projects", json!({})).await.unwrap_err();
    assert!(stranger.starts_with("gone"), "{stranger}");
    assert_eq!(core.issues(), 1);
}

#[tokio::test]
async fn one_that_was_turned_off_or_whose_person_left_comes_back_only_when_let_in_again() {
    let core = Core::new(ADMIN);
    let at = |turn: i64, rev: i64| Statement { rev, ..stated(BEA, Some(ai("one", turn))) };
    let projects = |s: Statement| core.call(s, "projects", json!({}));
    projects(at(1, 1)).await.unwrap();

    value(core.ask(END_PATH, json!(null), about(BEA, ai("one", 1))).await).unwrap();
    // A statement signed before it was turned off arrives after.
    assert!(projects(at(1, 1)).await.unwrap_err().starts_with("off"));
    projects(at(2, 1)).await.unwrap();
    assert!(projects(at(1, 1)).await.unwrap_err().starts_with("off"), "an older turn stays off");
    // The end of the first turn, told late, does not end the second.
    value(core.ask(END_PATH, json!(null), about(BEA, ai("one", 1))).await).unwrap();
    projects(at(2, 1)).await.unwrap();

    apply(&core.app, change(BEA, None, vec![], 2)).unwrap();
    for old in [at(2, 1), at(3, 1), at(3, 2)] {
        assert!(projects(old).await.unwrap_err().starts_with("gone"));
    }
    apply(&core.app, change(BEA, Some("member"), vec![], 3)).unwrap();
    assert!(projects(at(2, 1)).await.unwrap_err().starts_with("gone"), "from before they left");
    projects(at(2, 3)).await.unwrap();
}

#[tokio::test]
async fn a_call_under_way_ends_when_its_person_is_removed() {
    let core = Core::new(ADMIN);
    let started = core.call(stated(BEA, Some(ai("one", 1))), "wait", json!({ "seconds": 50 }));
    let removed = async {
        // The wait is listening before anyone is removed.
        while !core.app.hub.has_subscribers() {
            tokio::task::yield_now().await;
        }
        apply(&core.app, change(BEA, None, vec![], 2)).unwrap();
    };
    let clock = std::time::Instant::now();
    let (answer, ()) = tokio::join!(started, removed);
    answer.unwrap_err();
    assert!(clock.elapsed() < std::time::Duration::from_secs(20), "it did not wait for its time to be up");
}

#[tokio::test]
async fn a_team_can_keep_members_ais_out_and_their_owner_is_told_why() {
    let core = Core::new(ADMIN);
    let one = |subject: &str| stated(subject, Some(ai(subject, 1)));
    core.call(one(BEA), "projects", json!({})).await.unwrap();
    let ws = core.rpc(stated(OWNER, None), "query", "inbox:badgeCounts", json!({ "workspaceId": "$space" })).await;
    assert_eq!(ws["status"], "success", "{ws}");
    core.app
        .store
        .write(|w| {
            let ws: String =
                w.conn().query_row("SELECT value FROM meta WHERE key=?1", [WORKSPACE_ROW], |r| r.get(0))?;
            w.patch(Table::Workspaces, &ws, fields(json!({ "ownAis": false })))
        })
        .unwrap();
    for subject in [BEA, GUEST] {
        let told = core.call(one(subject), "projects", json!({})).await.unwrap_err();
        assert!(told.starts_with("space: \"Vale\" keeps members"), "{told}");
        let holds = core.ask(HOLDS_PATH, json!({ "ids": [core.project] }), one(subject)).await;
        assert_eq!(value(holds), Ok(json!(false)));
    }
    core.call(one(OWNER), "projects", json!({})).await.unwrap();
}

#[tokio::test]
async fn the_app_reads_and_answers_the_inbox_from_elsewhere_and_nothing_else() {
    let core = Core::new(ADMIN);
    let here = json!({ "workspaceId": "$space" });
    let one = |kind: &str, path: &str| json!({ "calls": [{ "kind": kind, "path": path, "args": here }] });
    let rows = core.rpc(stated(BEA, None), "query", "inbox:list", here.clone()).await;
    assert_eq!((&rows["status"], &rows["value"], rows.get("deps")), (&json!("success"), &json!([]), None), "{rows}");

    for (kind, path) in [
        ("query", "docs:list"),
        ("query", "members:list"),
        ("query", "messages:list"),
        ("mutation", "inbox:list"),
        ("mutation", "messages:send"),
        ("mutation", "spaces:setOwnAis"),
    ] {
        // A name that is not offered does nothing, and is an answer of its own beside the others.
        let both = json!({ "calls": [one(kind, path)["calls"][0], one("query", "inbox:list")["calls"][0]] });
        let ran = value(core.ask(RPC_PATH, both, stated(OWNER, None)).await).unwrap();
        let unknown = format!("Could not find public function for '{path}'");
        assert_eq!((&ran[0]["errorMessage"], &ran[1]["status"]), (&json!(unknown), &json!("success")), "{ran}");
    }
    // An AI's statement does not open what is for the person.
    let forbidden = StatusCode::FORBIDDEN;
    let (status, _) = core.ask(RPC_PATH, one("query", "inbox:list"), stated(BEA, Some(ai("one", 1)))).await;
    assert_eq!(status, forbidden);
    let many = json!({ "calls": vec![one("query", "inbox:list")["calls"][0].clone(); AT_ONCE + 1] });
    assert_eq!(core.ask(RPC_PATH, many, stated(BEA, None)).await.0, forbidden);
    let gone = core.ask(RPC_PATH, one("query", "inbox:list"), stated("user_stranger", None)).await;
    assert!(value(gone).unwrap_err().starts_with("gone"));
}

#[tokio::test]
async fn from_elsewhere_only_what_is_in_the_inbox_can_be_read_or_answered() {
    let core = Core::new(ADMIN);
    let here = json!({ "workspaceId": "$space" });
    let space = core.rpc(stated(BEA, None), "query", "workspaces:get", here.clone()).await["value"].clone();
    let (ws, bea) = (space["workspace"]["_id"].clone(), space["me"]["_id"].as_str().unwrap());
    let general =
        space["channels"].as_array().unwrap().iter().find(|c| c.get("projectId").is_none()).unwrap()["_id"].clone();
    let id = |made: Value| made.get("id").cloned().unwrap_or(made);
    let post = |body: String| id(run(&core.app, OWNER, "messages:send", json!({ "channelId": general, "body": body })));
    let issue = |title: &str, to: Option<&str>| {
        let mut args = json!({ "projectId": core.project, "title": title });
        if let Some(to) = to {
            args["assigneeId"] = json!(to);
        }
        id(run(&core.app, OWNER, "issues:create", args))
    };
    let id = |made: Value| made.get("id").cloned().unwrap_or(made);
    let (asked, other) = (post(format!("<@{bea}> which date?")), post("Lunch is here".into()));
    let (hers, theirs) = (issue("Pick a date", Some(bea)), issue("Order lunch", None));
    let board = |name: &str, body: String| {
        let args = json!({ "workspaceId": ws, "projectId": core.project, "name": name });
        let board = id(run(&core.app, OWNER, "boards:create", args));
        let args = json!({ "boardId": board, "cardId": "a", "body": body });
        (board, run(&core.app, OWNER, "boardComments:add", args))
    };
    let (plan, plan_thread) = board("Plan", format!("<@{bea}> here?"));
    let (secret, secret_thread) = board("Order", "Here?".into());

    let reply = |to: &Value| json!({ "channelId": general, "parentId": to, "body": "Friday" });
    for (kind, path, mine, not) in [
        ("query", "messages:thread", json!({ "rootId": asked }), json!({ "rootId": other })),
        ("mutation", "messages:deliver", reply(&asked), reply(&other)),
        // A new message in the channel is not an answer.
        ("mutation", "messages:deliver", reply(&asked), json!({ "channelId": general, "body": "Friday" })),
        ("query", "messages:channel", json!({ "channelId": general }), json!({ "channelId": core.project })),
        ("query", "issues:get", json!({ "issueId": hers }), json!({ "issueId": theirs })),
        (
            "mutation",
            "issues:comment",
            json!({ "issueId": hers, "body": "On it" }),
            json!({ "issueId": theirs, "body": "On it" }),
        ),
        ("query", "boardComments:list", json!({ "boardId": plan }), json!({ "boardId": secret })),
        (
            "mutation",
            "boardComments:reply",
            json!({ "threadId": plan_thread, "body": "Yes" }),
            json!({ "threadId": secret_thread, "body": "Yes" }),
        ),
    ] {
        // Bea may see all of these when she opens the space.
        let both = json!({ "calls": [{ "kind": kind, "path": path, "args": not }, { "kind": kind, "path": path, "args": mine }] });
        let ran = value(core.ask(RPC_PATH, both, stated(BEA, None)).await).unwrap();
        assert_eq!(
            (&ran[0]["status"], &ran[0]["errorMessage"]),
            (&json!("error"), &json!(NOT_IN_INBOX)),
            "{path} {ran}"
        );
        assert_eq!(ran[1]["status"], json!("success"), "{path} {ran}");
        // The same names are no way in for someone it did not ask.
        let guest = core.rpc(stated(GUEST, None), kind, path, mine).await;
        assert_eq!(guest["errorMessage"], json!(NOT_IN_INBOX), "{path}");
    }
}

#[tokio::test]
async fn what_is_said_as_it_goes_to_sleep_is_each_persons_two_numbers_and_no_words() {
    let core = Core::new(ADMIN);
    assert!(super::super::sleep::waiting(&core.app).unwrap().unwrap().is_empty());
    let here = json!({ "workspaceId": "$space" });
    let space = core.rpc(stated(BEA, None), "query", "workspaces:get", here.clone()).await["value"].clone();
    let bea = &space["me"]["_id"];
    run(&core.app, OWNER, "issues:create", json!({ "projectId": core.project, "title": "Thyme" }));
    run(&core.app, OWNER, "issues:create", json!({ "projectId": core.project, "title": "Saffron", "assigneeId": bea }));
    let said = super::super::sleep::waiting(&core.app).unwrap().unwrap();
    let badge = core.rpc(stated(BEA, None), "query", "inbox:badgeCounts", here).await["value"].clone();
    let [one] = said.as_slice() else { panic!("{badge}") };
    assert_eq!(one.sub, BEA);
    assert!(one.unread + one.waiting > 0);
    assert_eq!((json!(one.unread), json!(one.waiting)), (badge["unreadOther"].clone(), badge["waiting"].clone()));
    let said = serde_json::to_string(&said).unwrap();
    assert!(!said.contains("Saffron") && !said.contains("Thyme"));
}

#[tokio::test]
async fn a_person_sets_what_an_ai_may_do_here_before_it_has_come_and_it_starts_with_that() {
    let core = Core::new(ADMIN);
    let strict = StatedAi { settings: Some(json!({ "docs": "off", "delete": "allow" })), ..ai("one", 1) };
    let settings = |s: Value| {
        let find = |group: &str| {
            let all = s["value"]["groups"].as_array().unwrap_or_else(|| panic!("{s}"));
            all.iter().find(|g| g["group"] == group).unwrap()["setting"].as_str().unwrap().to_owned()
        };
        (find("docs"), find("issues"), find("delete"))
    };
    let this = json!({ "connectionId": "$ai" });
    let got = core.rpc(about(BEA, strict.clone()), "query", "permissions:get", this.clone()).await;
    // What is stricter elsewhere comes along. What is looser does not.
    assert_eq!(settings(got), ("off".into(), "allow".into(), "ask".into()));
    let set = json!({ "connectionId": "$ai", "group": "issues", "setting": "off" });
    let done = core.rpc(about(BEA, strict.clone()), "mutation", "permissions:set", set).await;
    assert_eq!(done["status"], "success", "{done}");

    let calls = || Statement { ai: Some(strict.clone()), ..stated(BEA, None) };
    let off = core.call(calls(), "issue_add", json!({ "project": "Website", "title": "A" })).await.unwrap_err();
    assert!(off.contains("turned off"), "{off}");
    core.call(calls(), "projects", json!({})).await.unwrap();
    // Nobody else's statement about the same id finds Bea's row.
    let theirs = core.rpc(about(OWNER, strict.clone()), "query", "permissions:get", this.clone()).await;
    assert_eq!(settings(theirs).1, "allow");
    assert_eq!(core.issues(), 0);

    // From another space only the AI in the statement can be named, and not even the person's own row by its id.
    let find = "SELECT id FROM mcpgrants WHERE doc ->> '$.cloudId' = 'one' LIMIT 1";
    let row: String = core.app.store.read(|r| Ok(r.conn().query_row(find, [], |r| r.get(0))?)).unwrap();
    for args in [json!({ "connectionId": row }), json!({ "connectionId": "$space" }), json!({})] {
        let mut set = args.clone();
        set["group"] = json!("issues");
        set["setting"] = json!("allow");
        for (kind, path, args) in [("query", "permissions:get", args), ("mutation", "permissions:set", set)] {
            for from in [about(BEA, strict.clone()), stated(BEA, None)] {
                let refused = core.rpc(from, kind, path, args.clone()).await;
                assert_eq!(refused["errorMessage"], json!(NOT_THIS_AI), "{path} {args}");
            }
        }
    }
    let kept = core.rpc(about(BEA, strict), "query", "permissions:get", this).await;
    assert_eq!(settings(kept).1, "off");
}

#[tokio::test]
async fn a_connection_made_here_is_handed_over_once_and_keeps_its_settings() {
    let core = Core::new(ADMIN);
    let member = |r: &krnl_store::Read| -> Result<String> {
        let sql = "SELECT m.id FROM members m JOIN users u ON u.id = m.doc ->> '$.userId'
                    WHERE u.doc ->> '$.tokenIdentifier' = ?1";
        Ok(r.conn().query_row(sql, [format!("workos|{BEA}")], |r| r.get(0))?)
    };
    let me = core.app.store.read(member).unwrap();
    let access = "atlas_mcp_test-access-of-bea";
    let (grant, row) = core
        .app
        .store
        .write(|w| {
            let m = w.get(Table::Members, &me)?.unwrap();
            let now = core.app.now_ms();
            let client = json!({ "clientId": "atlas_client_bea", "name": "ChatGPT", "redirectUris": ["https://a.test/cb"], "createdAt": now });
            w.insert(Table::McpClients, fields(client))?;
            let grant = w.insert(
                Table::McpGrants,
                fields(json!({
                    "clientId": "atlas_client_bea", "memberId": me, "workspaceId": m["workspaceId"], "userId": m["userId"],
                    "scope": "write", "resource": "http://127.0.0.1:5173/api/mcp", "createdAt": now,
                    "permissions": { "issues": "off" },
                })),
            )?;
            for (kind, token, life) in [("access", access, 9e5), ("refresh", "atlas_refresh_test-of-bea", 9e8), ("access", "old", -1.0)] {
                let hash = crate::functions::sha256_hex(token);
                let row = json!({ "tokenHash": hash, "grantId": grant, "kind": kind, "createdAt": now, "expiresAt": now + life });
                w.insert(Table::McpTokens, fields(row))?;
            }
            Ok((grant, m["workspaceId"].clone()))
        })
        .unwrap();
    let tool = || crate::functions::agent_dispatch::tests::mcp_tool(&core.app, access, None, "projects", json!({}));
    assert_eq!(tool().await.0, 200);

    let ask = |step: HandStep, s: Statement| core.ask(MOVE_PATH, json!(HandOver { grant: grant.clone(), step }), s);
    for step in [HandStep::Look, HandStep::Take] {
        let theirs = value(ask(step, stated(OWNER, None)).await).unwrap_err();
        assert!(theirs.starts_with("forbidden"), "{theirs}");
    }
    let looked = value(ask(HandStep::Look, stated(BEA, None)).await).unwrap();
    assert_eq!(looked, json!({ "name": "ChatGPT", "redirectUris": ["https://a.test/cb"], "moved": false }));
    let took = value(ask(HandStep::Take, stated(BEA, None)).await).unwrap();
    assert_eq!((&took["name"], &took["scope"]), (&json!("ChatGPT"), &json!("write")));
    assert_eq!(took["settings"]["issues"], "off", "{took}");
    let kinds: Vec<_> = took["tokens"].as_array().unwrap().iter().map(|t| t["kind"].as_str().unwrap()).collect();
    assert_eq!(kinds, ["access", "refresh"], "one that is over stays behind");
    assert!(!took.to_string().contains("atlas_mcp_"), "only hashes leave: {took}");
    // It is still this core's until the control plane says it has it.
    assert_eq!(tool().await.0, 200);

    value(ask(HandStep::Done, about(BEA, ai("moved", 1))).await).unwrap();
    assert_eq!(tool().await.0, 401);
    assert_eq!(value(ask(HandStep::Take, stated(BEA, None)).await), Ok(json!({ "cloudId": "moved" })), "pressed twice");
    let calls = || stated(BEA, Some(ai("moved", 1)));
    core.call(calls(), "projects", json!({})).await.unwrap();
    let off = core.call(calls(), "issue_add", json!({ "project": "Website", "title": "A" })).await.unwrap_err();
    assert!(off.contains("turned off"), "{off}");
    let count = |r: &krnl_store::Read| -> Result<i64> {
        Ok(r.conn().query_row(
            "SELECT count(*) FROM mcpGrants WHERE doc ->> '$.workspaceId' = ?1",
            [row.as_str()],
            |r| r.get(0),
        )?)
    };
    assert_eq!(core.app.store.read(count).unwrap(), 1, "it is the same connection");
}

use super::{visitor::*, *};
use crate::functions::world::World;
use std::sync::Arc;
use uuid::Uuid;

pub(super) fn cloud() -> World {
    let mut w = World::new("support");
    let cloud = Uuid::from_u128(42);
    Arc::get_mut(&mut w.app).unwrap().set_provisioned_workspace(Some(cloud));
    w.app
        .store
        .write(|tx| {
            tx.conn().execute(
                "INSERT INTO meta VALUES ('cloud_workspace_id',?1),('cloud_workspace_row',?2)",
                [cloud.to_string(), w.ws.clone()],
            )?;
            Ok(())
        })
        .unwrap();
    w
}
fn project(w: &World, name: &str) -> Value {
    w.ok(&w.owner, "projects:create", json!({"workspaceId":w.ws,"name":name}))
}
fn choice(w: &World, p: &Value, edit: bool) -> Value {
    json!({"workspaceId":w.ws,"days":1,"edit":edit,"all":false,"projects":[p]})
}
fn link(w: &World, now: f64) -> String {
    write(&w.app, |tx| begin(tx, &w.ws, "  Check the board  ", now)).unwrap()["code"].as_str().unwrap().to_owned()
}
fn open(w: &World) -> String {
    dispatch(&w.app, Command::Open { code: link(w, now_ms()) }).unwrap()["session"].as_str().unwrap().to_owned()
}
fn call(w: &World, s: &str, mut a: Value) -> AppResult<Value> {
    a["session"] = json!(s);
    dispatch(&w.app, serde_json::from_value(a)?)
}
#[test]
fn only_cloud_admins_can_choose_live_projects_for_one_three_or_seven_days() {
    let w = cloud();
    let p = project(&w, "Plan");
    let (member, mid) = w.join("member");
    let ws = json!({"workspaceId":w.ws});
    assert!(w.ok(&member, "support:status", ws.clone())["permission"].is_null());
    assert!(write(&w.app, |tx| begin(tx, &w.ws, "Help", now_ms())).is_err());
    assert!(w.call(&member, "support:allow", choice(&w, &p, false)).is_err());
    w.ok(&w.owner, "support:allow", choice(&w, &p, false));
    assert!(w.call(&member, "support:stop", ws.clone()).is_err());
    assert_eq!(w.ok(&member, "support:status", ws.clone())["permission"]["edit"], false);
    w.ok(&w.owner, "support:stop", ws.clone());
    w.patch(Table::Members, &mid, json!({"role":"admin"}));
    for days in [0, 1, 2, 3, 7, 8] {
        let mut a = choice(&w, &p, false);
        a["days"] = json!(days);
        let result = w.call(&member, "support:allow", a);
        assert_eq!(result.is_ok(), matches!(days, 1 | 3 | 7));
        if result.is_ok() {
            let g = w.app.store.read(|r| Ok(latest(r, &w.ws)?.unwrap())).unwrap();
            assert_eq!(g["until"].as_f64().unwrap() - g["when"].as_f64().unwrap(), DAY * f64::from(days));
            w.ok(&member, "support:stop", ws.clone());
        }
    }
    let empty = json!({"workspaceId":w.ws,"days":1,"edit":false,"all":false,"projects":[]});
    assert!(w.call(&member, "support:allow", empty.clone()).is_err());
    let mut all = empty;
    all["all"] = json!(true);
    w.ok(&member, "support:allow", all);
    assert_eq!(w.ok(&member, "support:status", ws)["permission"]["projects"], json!([p]));
    let local = World::new("no-support");
    assert!(local.call(&local.owner, "support:status", json!({"workspaceId":local.ws})).is_err());
}
#[test]
fn one_use_link_expires_at_five_minutes_and_the_open_session_ends_immediately() {
    let w = cloud();
    let p = project(&w, "Plan");
    let (admin, mid) = w.join("admin");
    w.patch(Table::Members, &mid, json!({"role":"admin"}));
    w.ok(&w.owner, "support:allow", choice(&w, &p, true));
    let now = now_ms();
    for why in [" ".into(), "x".repeat(201)] {
        assert!(write(&w.app, |tx| begin(tx, &w.ws, &why, now)).is_err())
    }
    let code = link(&w, now);
    assert!(write(&w.app, |tx| redeem(tx, &code, now + 300_000.0)).is_err());
    let code = link(&w, now);
    let s = write(&w.app, |tx| redeem(tx, &code, now + 299_999.0)).unwrap();
    assert!(write(&w.app, |tx| redeem(tx, &code, now + 299_999.0)).is_err());
    let session = s["session"].as_str().unwrap();
    let ws = json!({"workspaceId":w.ws});
    for who in [&admin, &w.owner] {
        let inbox = w.ok(who, "inbox:list", ws.clone());
        assert_eq!(inbox.as_array().unwrap().len(), 2);
    }
    let issue = w.ok(&w.owner, "issues:create", json!({"projectId":p,"title":"Before"}))["id"].clone();
    let change = json!({"action":"change","kind":"issue","id":issue,"title":"After"});
    call(&w, session, change.clone()).unwrap();
    let read = json!({"action":"read","kind":"issue","id":issue});
    assert_eq!(call(&w, session, read.clone()).unwrap()["title"], "After");
    let pending = link(&w, now);
    w.ok(&w.owner, "support:stop", ws.clone());
    assert!(call(&w, session, read.clone()).is_err());
    assert!(call(&w, session, change.clone()).is_err());
    let status = w.ok(&w.owner, "support:status", ws);
    assert_eq!(status["visits"][1]["reason"], "  Check the board  ");
    assert_eq!(status["visits"][1]["changes"][0]["id"], issue);
    w.ok(&w.owner, "support:allow", choice(&w, &p, true));
    assert!(dispatch(&w.app, Command::Open { code: pending }).is_err());
    assert!(call(&w, session, read.clone()).is_err());
    let s = open(&w);
    let g = w.app.store.read(|r| Ok(latest(r, &w.ws)?.unwrap())).unwrap();
    w.patch(TABLE, id(&g), json!({"until":now-1000.0}));
    assert!(call(&w, &s, read).is_err());
    assert!(call(&w, &s, change).is_err());
    assert!(write(&w.app, |tx| begin(tx, &w.ws, "Help", now)).is_err());
}
#[test]
fn a_guest_grant_never_widens_a_visit() {
    let w = cloud();
    let p = project(&w, "Allowed");
    let other = project(&w, "Outside");
    let issue = |p: &Value| w.ok(&w.owner, "issues:create", json!({"projectId":p,"title":"Before"}))["id"].clone();
    let shown = issue(&p);
    let hidden = issue(&other);
    let dm = w.ok(&w.owner, "channels:create", json!({"workspaceId":w.ws,"projectId":p,"name":"direct"}));
    w.patch(Table::Channels, dm.as_str().unwrap(), json!({"dm":true}));
    let folder = w.ok(&w.owner, "folders:create", json!({"projectId":p,"name":"Private"}));
    let channel = w.ok(&w.owner, "channels:create", json!({"workspaceId":w.ws,"projectId":p,"name":"restricted"}));
    w.patch(Table::Channels, channel.as_str().unwrap(), json!({"private":true}));
    w.ok(&w.owner, "support:allow", choice(&w, &p, false));
    let s = open(&w);
    let g = w.app.store.read(|r| Ok(latest(r, &w.ws)?.unwrap())).unwrap();
    let mid = &g["member"];
    let (admin, aid) = w.join("admin");
    w.patch(Table::Members, &aid, json!({"role":"admin"}));
    for (path, a) in [
        ("folders:setAccess", json!({"folderId":folder,"members":[mid]})),
        ("members:setAccess", json!({"memberId":mid,"projectId":other,"perms":Perms::ALL_EDIT})),
        ("members:setRole", json!({"memberId":mid,"role":"member"})),
        ("members:remove", json!({"memberId":mid})),
        ("sharing:setLevel", json!({"memberId":mid,"projectId":p,"level":"edit"})),
        ("sharing:stop", json!({"memberId":mid,"projectId":p})),
        ("sharing:setProjects", json!({"memberId":mid,"projects":[{"projectId":other}]})),
    ] {
        assert!(w.refused(&admin, path, a).contains("Help from KRNL Studio"), "{path}")
    }
    for (path, a) in [
        ("members:setRoleMany", json!({"workspaceId":w.ws,"memberIds":[mid],"role":"admin"})),
        ("members:removeMany", json!({"workspaceId":w.ws,"memberIds":[mid]})),
    ] {
        let result = w.ok(&admin, path, a);
        assert_eq!(result["done"], 0);
        assert!(result["skipped"][0]["reason"].as_str().unwrap().contains("Help from KRNL Studio"));
    }
    w.put(Table::Grants, json!({"memberId":mid,"projectId":other,"workspaceId":w.ws,"perms":Perms::ALL_EDIT}));
    let grant = w
        .app
        .store
        .read(|r| r.first(Table::Grants, &[("memberId", mid.clone()), ("projectId", p.clone())]))
        .unwrap()
        .unwrap();
    w.patch(Table::Grants, id(&grant), json!({"perms":Perms::ALL_EDIT}));
    let data = call(&w, &s, json!({"action":"workspace"})).unwrap();
    assert_eq!(data["projects"].as_array().unwrap().len(), 1);
    assert_eq!(data["projects"][0]["id"], p);
    let list = call(&w, &s, json!({"action":"project","project":p})).unwrap();
    assert!(!list.to_string().contains("restricted"));
    assert!(call(&w, &s, json!({"action":"change","kind":"issue","id":shown,"title":"No"})).is_err());
    assert!(call(&w, &s, json!({"action":"project","project":other})).is_err());
    assert!(call(&w, &s, json!({"action":"read","kind":"issue","id":hidden})).is_err());
    for id in [&channel, &dm, &json!(w.general)] {
        assert!(call(&w, &s, json!({"action":"read","kind":"channel","id":id})).is_err())
    }
    w.ok(&admin, "support:stop", json!({"workspaceId":w.ws}));
    w.ok(&admin, "support:allow", choice(&w, &p, true));
    let s = open(&w);
    assert!(call(&w, &s, json!({"action":"change","kind":"issue","id":hidden,"title":"No"})).is_err());
    for id in [channel, dm, json!(w.general)] {
        assert!(call(&w, &s, json!({"action":"read","kind":"channel","id":id})).is_err());
        assert!(call(&w, &s, json!({"action":"change","kind":"channel","id":id,"title":"No"})).is_err());
    }
    for path in crate::functions::paths() {
        assert!(serde_json::from_value::<Command>(json!({"action":path,"session":s})).is_err());
        for action in ["read", "change"] {
            let mut a = json!({"action":action,"kind":path,"id":shown});
            if action == "change" {
                a["title"] = json!("No")
            }
            assert!(call(&w, &s, a).is_err(), "{path}");
        }
    }
    let g = w.app.store.read(|r| Ok(latest(r, &w.ws)?.unwrap())).unwrap();
    let grant = w
        .app
        .store
        .read(|r| r.first(Table::Grants, &[("memberId", g["member"].clone()), ("projectId", p.clone())]))
        .unwrap()
        .unwrap();
    w.patch(Table::Grants, id(&grant), json!({"perms":Perms::all(Level::View)}));
    assert!(call(&w, &s, json!({"action":"change","kind":"issue","id":shown,"title":"No"})).is_err());
    assert!(call(&w, &s, json!({"action":"read","kind":"issue","id":shown})).is_ok());
}

#[test]
fn public_project_content_uses_the_guest_handlers_and_audits_each_edit() {
    let w = cloud();
    let p = project(&w, "Allowed");
    let named = json!({"workspaceId":w.ws,"projectId":p,"name":"Example"});
    let board = w.ok(&w.owner, "boards:create", named.clone());
    let db = w.ok(&w.owner, "databases:create", named.clone());
    let doc = w.ok(&w.owner, "docs:create", json!({"workspaceId":w.ws,"projectId":p,"title":"Example"}));
    let chan = w.ok(&w.owner, "channels:create", json!({"workspaceId":w.ws,"projectId":p,"name":"public"}));
    w.ok(&w.owner, "messages:send", json!({"channelId":chan,"body":"Shared"}));
    w.ok(&w.owner, "support:allow", choice(&w, &p, true));
    let s = open(&w);
    let list = call(&w, &s, json!({"action":"project","project":p})).unwrap();
    for (kind, id) in [("board", board), ("database", db), ("doc", doc), ("channel", chan)] {
        assert!(list.as_array().unwrap().iter().any(|v| v["id"] == id), "Missing {kind}");
        let read = json!({"action":"read","kind":kind,"id":id});
        let before = call(&w, &s, read.clone()).unwrap();
        if kind == "channel" {
            assert_eq!(before["body"], "Shared");
            continue;
        }
        assert_eq!(before["title"], "Example");
        call(&w, &s, json!({"action":"change","kind":kind,"id":id,"title":"New title"})).unwrap();
        assert_eq!(call(&w, &s, read).unwrap()["title"], "New title");
    }
    let ws = json!({"workspaceId":w.ws});
    let status = w.ok(&w.owner, "support:status", ws);
    assert_eq!(status["visits"][0]["changes"].as_array().unwrap().len(), 3);
    assert!(!status.to_string().contains("session"));
}

#[test]
fn a_visitor_reads_the_words_of_a_page() {
    let w = cloud();
    let p = project(&w, "Allowed");
    let page = |project: &Value| {
        let doc = w.ok(&w.owner, "docs:create", json!({"workspaceId":w.ws,"projectId":project,"title":"Plan"}));
        w.patch(Table::Docs, doc.as_str().unwrap(), json!({"markdown":"Doors open at nine.\n"}));
        json!({"action":"read","kind":"doc","id":doc})
    };
    let (shown, hidden) = (page(&p), page(&project(&w, "Outside")));
    w.ok(&w.owner, "support:allow", choice(&w, &p, false));
    let s = open(&w);
    assert_eq!(call(&w, &s, shown).unwrap(), json!({"title":"Plan","body":"Doors open at nine.\n"}));
    assert!(call(&w, &s, hidden).is_err());
}

#[tokio::test]
async fn private_issuance_and_public_redemption_share_no_sign_in() {
    use crate::hosted::provisioning::{HOST, VISIT_PATH};
    use axum::{
        body::{to_bytes, Body},
        http::{Request, StatusCode},
    };
    use tower::ServiceExt;
    let mut w = cloud();
    let p = project(&w, "Plan");
    let admin = Uuid::new_v4().to_string();
    let app = Arc::get_mut(&mut w.app).unwrap();
    app.install_remote_auth(crate::remote_auth::RemoteAuth::tokens("[]", Some(&admin)).unwrap());
    let public = "workspace.cloud.test";
    app.set_allowed_hosts(vec![public.into()]);
    let post = |host: &str, path: &str, auth: Option<&str>, data: Value| {
        let mut request = Request::post(path).header("host", host).header("content-type", "application/json");
        if let Some(token) = auth {
            request = request.header("authorization", format!("Bearer {token}"));
        }
        let router = crate::router(w.app.clone());
        async move {
            let reply = router.oneshot(request.body(Body::from(data.to_string())).unwrap()).await.unwrap();
            let status = reply.status();
            let body = to_bytes(reply.into_body(), 65536).await.unwrap();
            (status, serde_json::from_slice::<Value>(&body).unwrap_or(Value::Null))
        }
    };
    let ask = json!({"workspace":Uuid::from_u128(42),"reason":"Check a page"});
    assert_eq!(post(public, VISIT_PATH, Some(&admin), ask.clone()).await.0, StatusCode::NOT_FOUND);
    assert_eq!(post(HOST, VISIT_PATH, None, ask.clone()).await.0, StatusCode::UNAUTHORIZED);
    assert_eq!(post(HOST, VISIT_PATH, Some(&admin), ask.clone()).await.0, StatusCode::CONFLICT);
    w.ok(&w.owner, "support:allow", choice(&w, &p, false));
    let (status, link) = post(HOST, VISIT_PATH, Some(&admin), ask).await;
    assert_eq!(status, StatusCode::OK);
    let redeem = json!({"action":"open","code":link["code"]});
    let (status, opened) = post(public, "/api/support", None, redeem.clone()).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(post(public, "/api/support", None, redeem).await.0, StatusCode::FORBIDDEN);
    let session = opened["session"].as_str().unwrap();
    let overview = json!({"action":"workspace","session":session});
    assert_eq!(post(public, "/api/support", None, overview.clone()).await.1["visitor"], NAME);
    let rpc = json!({"path":"members:list","kind":"query","args":{"workspaceId":w.ws}});
    assert!(!post(public, "/api/rpc", Some(session), rpc).await.0.is_success());
    w.ok(&w.owner, "support:stop", json!({"workspaceId":w.ws}));
    assert_eq!(post(public, "/api/support", None, overview).await.0, StatusCode::FORBIDDEN);
}

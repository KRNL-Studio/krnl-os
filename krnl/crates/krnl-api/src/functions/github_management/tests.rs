//! github.test.ts:842-852 in full; :904-906 only the no-repository assertions.
//! Repository connection, automation, import, unlink and network assertions are excluded.
use super::*;
use crate::functions::world::{person, World};
use crate::{App, Identity};
use axum::body::{to_bytes, Body};
use axum::http::Request;
use krnl_core::id::{new_id, new_id_numbered};
use krnl_store::rusqlite::params;
use tower::ServiceExt;

pub(crate) const PATH: &str = "github:setNoRepository";
const REFUSAL: &str = "Only an owner or admin can connect GitHub";

pub(crate) fn world(name: &str) -> (World, String) {
    let w = World::new(name);
    let p = w.ok(&w.owner, "projects:create", json!({ "workspaceId": w.ws, "name": "Atlas" }));
    seed_kept(&w.app, &w.ws, p.as_str().unwrap());
    (w, p.as_str().unwrap().into())
}

// Representative inert GitHub/feed metadata, including queue-shaped rows which are not valid
// exports. They are synthetic preservation controls, never proof of operational imported work.
pub(crate) fn seed_kept(app: &App, ws: &str, project: &str) {
    app.store.write(|w| {
        for (table, number) in [
            ("githubInstallations", 10180), ("githubRepos", 10181), ("githubLinks", 10182),
            ("changelogEntries", 10184), ("releaseFeeds", 10260), ("releaseFeedQueue", 10261),
            ("releaseSends", 10262),
        ] {
            let doc = json!({ "workspaceId": ws, "projectId": project, "marker": table, "extra": [null, true] });
            w.conn().execute(
                "insert into importedRows (id, tbl, created, doc, workspaceId) values (?1, ?2, 1, ?3, ?4)",
                params![new_id_numbered(number), table, doc.to_string(), ws],
            )?;
        }
        w.conn().execute(
            "insert into importedFiles (id, workspaceId, contentType, size, sha256, content) values ('flag-file', ?1, 'text/plain', 3, 'fixture', X'616263')",
            [ws],
        )?;
        Ok(())
    }).unwrap();
}

// Preserve raw JSON and bytes, not parsed equivalence. ops is the store's actual change log.
pub(crate) fn snapshot(app: &App) -> Value {
    app.store.read(|r| {
        let mut out = serde_json::Map::new();
        for (name, sql) in [
            ("kept", "select json_array(id, tbl, created, doc, workspaceId) from importedRows order by id"),
            ("files", "select json_array(id, workspaceId, contentType, size, sha256, hex(content)) from importedFiles order by id"),
            ("jobs", "select json_array(id, created, doc) from _scheduled_functions order by id"),
            ("issues", "select json_array(id, created, doc) from issues order by id"),
            ("activity", "select json_array(id, created, doc) from issueActivity order by id"),
            ("notifications", "select json_array(id, created, doc) from notifications order by id"),
            ("projects", "select json_array(id, created, doc) from projects order by id"),
            ("ops", "select json_array(seq, hlc, tbl, id, field, value) from ops order by seq"),
        ] {
            let mut stmt = r.conn().prepare(sql)?;
            let rows = stmt.query_map([], |row| row.get::<_, String>(0))?.collect::<Result<Vec<_>, _>>()?;
            out.insert(name.into(), json!(rows));
        }
        Ok(Value::Object(out))
    }).unwrap()
}

pub(crate) fn unchanged_except_flag(before: &Value, after: &Value) {
    for key in ["kept", "files", "jobs", "issues", "activity", "notifications"] {
        assert_eq!(before[key], after[key], "{key}");
    }
    let without_flag = |saved: &Value| {
        saved
            .as_array()
            .unwrap()
            .iter()
            .map(|row| {
                let mut row: Value = serde_json::from_str(row.as_str().unwrap()).unwrap();
                let mut doc: Value = serde_json::from_str(row[2].as_str().unwrap()).unwrap();
                doc.as_object_mut().unwrap().remove("noRepository");
                row[2] = doc;
                row
            })
            .collect::<Vec<_>>()
    };
    assert_eq!(without_flag(&before["projects"]), without_flag(&after["projects"]));
    for row in after["ops"].as_array().unwrap().iter().skip(before["ops"].as_array().unwrap().len()) {
        let op: Value = serde_json::from_str(row.as_str().unwrap()).unwrap();
        if op[2] == Table::Projects.number() {
            assert_eq!(op[4], "noRepository", "no other project field may change");
        }
    }
}

pub(crate) async fn post(app: &std::sync::Arc<App>, path: &str, bearer: Option<&str>, body: Value) -> (u16, Value) {
    let port = app.port.get_or_init(|| 12345);
    let mut req = Request::builder()
        .method("POST")
        .uri(path)
        .header("host", format!("127.0.0.1:{port}"))
        .header("content-type", "application/json");
    if let Some(token) = bearer {
        req = req.header("authorization", format!("Bearer {token}"));
    }
    let response = crate::router(app.clone()).oneshot(req.body(Body::from(body.to_string())).unwrap()).await.unwrap();
    let status = response.status().as_u16();
    let bytes = to_bytes(response.into_body(), usize::MAX).await.unwrap();
    let value = serde_json::from_slice(&bytes).unwrap_or_else(|error| {
        // The launch-token guard's unauthorised response is plain text, before RPC JSON.
        assert_eq!(status, 401, "expected a JSON response: {error}");
        Value::Null
    });
    (status, value)
}

async fn app_call(w: &mut World, who: &Identity, path: &str, a: Value) -> Value {
    // Switch the test profile identity, so all callers use the real HTTP route even without
    // test-identities. No production identity header or access helper is bypassed.
    std::sync::Arc::get_mut(&mut w.app).unwrap().identity = who.clone();
    let (status, reply) = post(
        &w.app,
        "/api/rpc",
        Some(&w.app.token),
        json!({ "calls": [{ "kind": if path == PATH { "mutation" } else { "query" }, "path": path, "args": a }] }),
    )
    .await;
    assert_eq!(status, 200, "{reply}");
    reply["results"][0].clone()
}

fn refused(reply: &Value, code: &str, message: &str) {
    assert_eq!(reply["status"], "error", "{reply}");
    assert_eq!(reply["errorData"], json!({ "code": code, "message": message }));
}

#[tokio::test]
async fn owner_admin_and_member_no_code_test_through_public_http() {
    let (mut w, p) = world("github-flag-roles");
    assert!(matches!(crate::functions::find(PATH, "mutation"), Some(Run::Mutation(_))));
    assert!(crate::functions::find(PATH, "query").is_none());
    assert!(crate::functions::find(PATH, "action").is_none());
    let owner = w.owner.clone();
    let (member, mid) = w.join("priya");
    let mut before = snapshot(&w.app);
    for flag in [true, true, false, false] {
        let result = app_call(&mut w, &owner, PATH, json!({ "projectId": p, "noRepository": flag })).await;
        assert_eq!(result["status"], "success", "{result}");
        assert_eq!(result["value"], Value::Null);
        let after = snapshot(&w.app);
        unchanged_except_flag(&before, &after);
        let stored = w.app.store.read(|r| r.get(Table::Projects, &p)).unwrap().unwrap();
        assert_eq!(stored.get("noRepository"), flag.then_some(&Value::Bool(true)));
        let view = app_call(&mut w, &owner, "github:forProject", json!({ "projectId": p })).await;
        assert_eq!(view["value"]["noRepository"], flag);
        if before["projects"] == after["projects"] {
            assert_eq!(before["ops"], after["ops"]);
        }
        before = after;
    }
    // Exact TS no-code sequence: true, member cannot clear it, owner clears it.
    assert_eq!(
        app_call(&mut w, &owner, PATH, json!({ "projectId": p, "noRepository": true })).await["status"],
        "success"
    );
    before = snapshot(&w.app);
    refused(
        &app_call(&mut w, &member, PATH, json!({ "projectId": p, "noRepository": false })).await,
        "forbidden",
        REFUSAL,
    );
    assert_eq!(before, snapshot(&w.app));
    assert_eq!(
        app_call(&mut w, &owner, PATH, json!({ "projectId": p, "noRepository": false })).await["status"],
        "success"
    );
    assert_eq!(
        app_call(&mut w, &owner, "github:forProject", json!({ "projectId": p })).await["value"]["noRepository"],
        false
    );
    w.patch(Table::Members, &mid, json!({ "role": "admin" }));
    assert_eq!(
        app_call(&mut w, &member, PATH, json!({ "projectId": p, "noRepository": true })).await["status"],
        "success"
    );
}

#[tokio::test]
async fn public_validators_preserve_server_error_and_precede_project_access() {
    let (mut w, p) = world("github-flag-validation");
    let nobody = person("unknown");
    for a in [
        json!({}),
        json!({ "projectId": null, "noRepository": true }),
        json!({ "projectId": w.ws, "noRepository": true }),
        json!({ "projectId": p }),
        json!({ "projectId": p, "noRepository": null }),
        json!({ "projectId": p, "noRepository": "true" }),
        json!({ "projectId": p, "noRepository": 1 }),
        json!({ "projectId": p, "noRepository": true, "extra": 1 }),
        json!([]),
        json!(null),
    ] {
        let before = snapshot(&w.app);
        let reply = app_call(&mut w, &nobody, PATH, a).await;
        assert_eq!(reply["status"], "error");
        assert_eq!(reply["errorMessage"], "Server Error");
        assert!(reply.get("errorData").is_none(), "{reply}");
        // The HTTP handler may record a validator diagnostic. No project/kept/job/issue write is allowed.
        let after = snapshot(&w.app);
        unchanged_except_flag(&before, &after);
        assert_eq!(before["projects"], after["projects"]);
    }
}

#[tokio::test]
async fn public_live_project_and_membership_refusals_write_nothing() {
    let (mut w, p) = world("github-flag-denials");
    let owner = w.owner.clone();
    let outsider = person("outsider");
    w.ok(&outsider, "users:ensure", json!({}));
    let (member, mid) = w.join("member");
    let foreign_ws = w.ok(&outsider, "workspaces:create", json!({ "name": "Foreign" }));
    let foreign = w.ok(&outsider, "projects:create", json!({ "workspaceId": foreign_ws, "name": "Foreign" }));
    for (who, project, code, message) in [
        (&outsider, p.clone(), "forbidden", "You are not in this workspace"),
        (&person("unsigned"), p.clone(), "forbidden", "You are not in this workspace"),
        (&owner, foreign.as_str().unwrap().into(), "forbidden", "You are not in this workspace"),
        (&member, p.clone(), "forbidden", REFUSAL),
        (&person("unsigned"), new_id(Table::Projects), "not_found", "No such project"),
    ] {
        let before = snapshot(&w.app);
        refused(
            &app_call(&mut w, who, PATH, json!({ "projectId": project, "noRepository": true })).await,
            code,
            message,
        );
        assert_eq!(before, snapshot(&w.app));
    }
    // A human admin needs no issues-view grant, but a removed member never borrows that role.
    w.patch(Table::Members, &mid, json!({ "role": "admin", "removed": true }));
    let before = snapshot(&w.app);
    refused(
        &app_call(&mut w, &member, PATH, json!({ "projectId": p, "noRepository": true })).await,
        "forbidden",
        "You are not in this workspace",
    );
    assert_eq!(before, snapshot(&w.app));
    w.patch(Table::Projects, &p, json!({ "deletingAt": 1 }));
    for who in [&owner, &outsider] {
        let before = snapshot(&w.app);
        refused(
            &app_call(&mut w, who, PATH, json!({ "projectId": p, "noRepository": true })).await,
            "not_found",
            "No such project",
        );
        assert_eq!(before, snapshot(&w.app));
    }
    let before = snapshot(&w.app);
    let (status, _) = post(
        &w.app,
        "/api/rpc",
        None,
        json!({ "calls": [{ "kind": "mutation", "path": PATH,
        "args": { "projectId": p, "noRepository": true } }] }),
    )
    .await;
    assert_eq!(status, 401);
    assert_eq!(before, snapshot(&w.app));
}

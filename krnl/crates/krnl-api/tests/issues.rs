//! The issue pages end to end, called as the UI calls them (`POST /api/rpc`): one owner makes a workspace and a
//! project, then files, moves and comments on issues. Answers are compared with what today's TypeScript backend gave
//! for the same steps (captured traffic), with ids and times put aside as they differ from run to run.

use krnl_store::test_support::{test_dir, TempDir};
use std::collections::HashMap;
use std::sync::Arc;

use krnl_api::rpc::{self, Identity};
use krnl_api::App;
use krnl_core::Table;
use krnl_store::{Doc, Store};
use serde_json::{json, Value};

// Captured from today's backend: the same steps, made by "Verify Owner" in a project called Launch.
const CREATE: &str = r#"{"id":"k1746zerxxp42ry0atypxk53j3nz99ms","key":"LAU-2"}"#;
const LIST_AFTER_CREATE: &str = r#"{"canComment":true,"canEdit":true,"columns":{"canceled":{"shown":0,"total":0},"done":{"shown":0,"total":0}},"labels":[],"reviewRounds":2,"rows":[{"issue":{"_creationTime":1793892337880,"_id":"k17fnzcp53v1ngh3aq3nt2qbqdeh0bw1","creatorId":"k57eddnr09tpvfyds66h4qrb65xaqprx","labels":[],"number":1,"priority":2,"projectId":"kh71ghr15d8y1v8f626pp8hqsdzetr1b","rank":1024,"status":"todo","title":"Write the launch checklist","workspaceId":"m57ap789pmya6wv3f3h92ha8bvk5agxf"},"key":"LAU-1"},{"issue":{"_creationTime":1793892384874,"_id":"k1746zerxxp42ry0atypxk53j3nz99ms","creatorId":"k57eddnr09tpvfyds66h4qrb65xaqprx","labels":[],"number":2,"priority":0,"projectId":"kh71ghr15d8y1v8f626pp8hqsdzetr1b","rank":2048,"status":"todo","title":"Capture issue","workspaceId":"m57ap789pmya6wv3f3h92ha8bvk5agxf"},"key":"LAU-2"}],"triage":0,"truncated":false}"#;
const LIST_AFTER_PRIORITY: &str = r#"{"canComment":true,"canEdit":true,"columns":{"canceled":{"shown":0,"total":0},"done":{"shown":0,"total":0}},"labels":[],"reviewRounds":2,"rows":[{"issue":{"_creationTime":1793892337880,"_id":"k17fnzcp53v1ngh3aq3nt2qbqdeh0bw1","creatorId":"k57eddnr09tpvfyds66h4qrb65xaqprx","labels":[],"number":1,"priority":2,"projectId":"kh71ghr15d8y1v8f626pp8hqsdzetr1b","rank":1024,"status":"todo","title":"Write the launch checklist","workspaceId":"m57ap789pmya6wv3f3h92ha8bvk5agxf"},"key":"LAU-1"},{"issue":{"_creationTime":1793892384874,"_id":"k1746zerxxp42ry0atypxk53j3nz99ms","creatorId":"k57eddnr09tpvfyds66h4qrb65xaqprx","labels":[],"number":2,"priority":1,"projectId":"kh71ghr15d8y1v8f626pp8hqsdzetr1b","rank":1024,"revision":3,"status":"in_progress","statusAt":1793892392211,"title":"Capture issue","updatedAt":1793892420303,"workspaceId":"m57ap789pmya6wv3f3h92ha8bvk5agxf"},"key":"LAU-2"}],"triage":0,"truncated":false}"#;
const GET_OPEN: &str = r#"{"canComment":true,"canEdit":true,"creator":{"_id":"k57eddnr09tpvfyds66h4qrb65xaqprx","kind":"human","name":"Verify Owner"},"issue":{"_creationTime":1793892384874,"_id":"k1746zerxxp42ry0atypxk53j3nz99ms","creatorId":"k57eddnr09tpvfyds66h4qrb65xaqprx","labels":[],"number":2,"priority":0,"projectId":"kh71ghr15d8y1v8f626pp8hqsdzetr1b","rank":2048,"status":"todo","title":"Capture issue","workspaceId":"m57ap789pmya6wv3f3h92ha8bvk5agxf"},"key":"LAU-2","tickers":{}}"#;
const GET_STATUS: &str = r#"{"canComment":true,"canEdit":true,"creator":{"_id":"k57eddnr09tpvfyds66h4qrb65xaqprx","kind":"human","name":"Verify Owner"},"issue":{"_creationTime":1793892384874,"_id":"k1746zerxxp42ry0atypxk53j3nz99ms","creatorId":"k57eddnr09tpvfyds66h4qrb65xaqprx","labels":[],"number":2,"priority":0,"projectId":"kh71ghr15d8y1v8f626pp8hqsdzetr1b","rank":1024,"revision":1,"status":"in_progress","statusAt":1793892392211,"title":"Capture issue","updatedAt":1793892392251,"workspaceId":"m57ap789pmya6wv3f3h92ha8bvk5agxf"},"key":"LAU-2","tickers":{}}"#;
const GET_COMMENT: &str = r#"{"canComment":true,"canEdit":true,"creator":{"_id":"k57eddnr09tpvfyds66h4qrb65xaqprx","kind":"human","name":"Verify Owner"},"issue":{"_creationTime":1793892384874,"_id":"k1746zerxxp42ry0atypxk53j3nz99ms","creatorId":"k57eddnr09tpvfyds66h4qrb65xaqprx","labels":[],"number":2,"priority":0,"projectId":"kh71ghr15d8y1v8f626pp8hqsdzetr1b","rank":1024,"revision":2,"status":"in_progress","statusAt":1793892392211,"title":"Capture issue","updatedAt":1793892394186,"workspaceId":"m57ap789pmya6wv3f3h92ha8bvk5agxf"},"key":"LAU-2","tickers":{}}"#;
const GET_PRIORITY: &str = r#"{"canComment":true,"canEdit":true,"creator":{"_id":"k57eddnr09tpvfyds66h4qrb65xaqprx","kind":"human","name":"Verify Owner"},"issue":{"_creationTime":1793892384874,"_id":"k1746zerxxp42ry0atypxk53j3nz99ms","creatorId":"k57eddnr09tpvfyds66h4qrb65xaqprx","labels":[],"number":2,"priority":1,"projectId":"kh71ghr15d8y1v8f626pp8hqsdzetr1b","rank":1024,"revision":3,"status":"in_progress","statusAt":1793892392211,"title":"Capture issue","updatedAt":1793892420303,"workspaceId":"m57ap789pmya6wv3f3h92ha8bvk5agxf"},"key":"LAU-2","tickers":{}}"#;
const ACTIVITY_OPEN: &str =
    r#"{"continueCursor":"_end_cursor","isDone":true,"page":[],"pageStatus":null,"splitCursor":null}"#;
const ACTIVITY_STATUS: &str = r#"{"continueCursor":"_end_cursor","isDone":true,"page":[{"author":{"_id":"k57eddnr09tpvfyds66h4qrb65xaqprx","kind":"human","name":"Verify Owner"},"entry":{"_creationTime":1793892392238,"_id":"jx738172aexafrksq07qpz8qe5vqymxw","authorId":"k57eddnr09tpvfyds66h4qrb65xaqprx","body":"moved it from Todo to In progress","issueId":"k1746zerxxp42ry0atypxk53j3nz99ms","kind":"change"},"names":{}}],"pageStatus":null,"splitCursor":null}"#;
const ACTIVITY_COMMENT: &str = r#"{"continueCursor":"_end_cursor","isDone":true,"page":[{"author":{"_id":"k57eddnr09tpvfyds66h4qrb65xaqprx","kind":"human","name":"Verify Owner"},"entry":{"_creationTime":1793892394175,"_id":"jx7cer0cb0esm0j10pkxr9tb8nkh4a0h","authorId":"k57eddnr09tpvfyds66h4qrb65xaqprx","body":"comment from capture","issueId":"k1746zerxxp42ry0atypxk53j3nz99ms","kind":"comment"},"names":{}},{"author":{"_id":"k57eddnr09tpvfyds66h4qrb65xaqprx","kind":"human","name":"Verify Owner"},"entry":{"_creationTime":1793892392238,"_id":"jx738172aexafrksq07qpz8qe5vqymxw","authorId":"k57eddnr09tpvfyds66h4qrb65xaqprx","body":"moved it from Todo to In progress","issueId":"k1746zerxxp42ry0atypxk53j3nz99ms","kind":"change"},"names":{}}],"pageStatus":null,"splitCursor":null}"#;
const ACTIVITY_PRIORITY: &str = r#"{"continueCursor":"_end_cursor","isDone":true,"page":[{"author":{"_id":"k57eddnr09tpvfyds66h4qrb65xaqprx","kind":"human","name":"Verify Owner"},"entry":{"_creationTime":1793892420290,"_id":"jx74prx60at9tm46wgs9cgacb08h273r","authorId":"k57eddnr09tpvfyds66h4qrb65xaqprx","body":"set priority to Urgent","issueId":"k1746zerxxp42ry0atypxk53j3nz99ms","kind":"change"},"names":{}},{"author":{"_id":"k57eddnr09tpvfyds66h4qrb65xaqprx","kind":"human","name":"Verify Owner"},"entry":{"_creationTime":1793892394175,"_id":"jx7cer0cb0esm0j10pkxr9tb8nkh4a0h","authorId":"k57eddnr09tpvfyds66h4qrb65xaqprx","body":"comment from capture","issueId":"k1746zerxxp42ry0atypxk53j3nz99ms","kind":"comment"},"names":{}},{"author":{"_id":"k57eddnr09tpvfyds66h4qrb65xaqprx","kind":"human","name":"Verify Owner"},"entry":{"_creationTime":1793892392238,"_id":"jx738172aexafrksq07qpz8qe5vqymxw","authorId":"k57eddnr09tpvfyds66h4qrb65xaqprx","body":"moved it from Todo to In progress","issueId":"k1746zerxxp42ry0atypxk53j3nz99ms","kind":"change"},"names":{}}],"pageStatus":null,"splitCursor":null}"#;
const GITHUB_FOR_PROJECT: &str = r#"{"canManage":true,"configured":false,"installations":[],"installed":false,"noRepository":false,"repos":[],"strays":[]}"#;
const GITHUB_PROPOSALS: &str = r#"{"canAccept":true,"rows":[]}"#;
const GITHUB_ISSUE_LINKS: &str = r#"[]"#;
const REVIEWS: &str = r#"{"blocking":["data loss","access leaked to someone who should not have it","one issue's work running twice"],"canDecide":true,"canRecord":true,"extraRounds":0,"maxRounds":2,"rounds":[]}"#;
const PINS: &str = r#"{"pins":[],"shots":[]}"#;

/// A value with what differs between runs put aside: each id becomes `<id N>`, numbered as first met with keys in
/// sorted order, so which fields name the same row still has to match; times become `<time>`.
fn shape(v: &Value) -> Value {
    fn walk(v: &Value, ids: &mut HashMap<String, usize>) -> Value {
        match v {
            Value::Object(m) => {
                let mut keys: Vec<&String> = m.keys().collect();
                keys.sort();
                let mut out = serde_json::Map::new();
                for k in keys {
                    let shaped = match k.as_str() {
                        "_creationTime" | "updatedAt" | "statusAt" | "completedAt" => json!("<time>"),
                        _ => walk(&m[k.as_str()], ids),
                    };
                    out.insert(k.clone(), shaped);
                }
                Value::Object(out)
            }
            Value::Array(a) => Value::Array(a.iter().map(|x| walk(x, ids)).collect()),
            Value::String(s) if s.len() == 32 && s.chars().all(|c| "0123456789abcdefghjkmnpqrstvwxyz".contains(c)) => {
                let n = ids.len();
                json!(format!("<id {}>", ids.entry(s.clone()).or_insert(n)))
            }
            other => other.clone(),
        }
    }
    walk(v, &mut HashMap::new())
}

fn captured(s: &str) -> Value {
    shape(&serde_json::from_str(s).unwrap())
}

fn text(v: &Value) -> String {
    v.as_str().unwrap_or_else(|| panic!("not a string: {v}")).to_owned()
}

/// One person's device: its store in a folder of its own, removed afterwards.
struct Local {
    app: Arc<App>,
    _dir: TempDir,
}

fn local() -> Local {
    let dir = test_dir("krnl-api-issues-");
    let store = Store::open_for_test(&dir.path().join("krnl.db"), &[7u8; 32]).unwrap();
    let me = Identity {
        token_identifier: "local|verify-owner".into(),
        name: "Verify Owner".into(),
        email: "owner@example.com".into(),
    };
    Local { app: Arc::new(App::new(store, me, None)), _dir: dir }
}

impl Local {
    async fn call(&self, kind: &str, path: &str, args: Value) -> Value {
        let out =
            rpc::handle(self.app.clone(), json!({ "calls": [{ "kind": kind, "path": path, "args": args }] })).await;
        out["results"][0].clone()
    }

    async fn query(&self, path: &str, args: Value) -> Value {
        let r = self.call("query", path, args).await;
        assert_eq!(r["status"], "success", "{path}: {r}");
        r["value"].clone()
    }

    async fn mutation(&self, path: &str, args: Value) -> Value {
        let r = self.call("mutation", path, args).await;
        assert_eq!(r["status"], "success", "{path}: {r}");
        r["value"].clone()
    }

    /// A change the backend refuses: its code and message, as the UI reads them.
    async fn refusal(&self, path: &str, args: Value) -> Value {
        let r = self.call("mutation", path, args).await;
        assert_eq!(r["status"], "error", "{path}: {r}");
        r["errorData"].clone()
    }

    /// Signed in, with a workspace and its Launch project, as the UI makes them. Returns the project and my member id.
    async fn launch(&self) -> (String, String, String) {
        self.mutation("users:ensure", json!({})).await;
        let ws = self.mutation("workspaces:create", json!({ "name": "Studio" })).await;
        let project = self.mutation("projects:create", json!({ "workspaceId": ws, "name": "Launch" })).await;
        let me = self.query("workspaces:get", json!({ "workspaceId": ws })).await["me"]["_id"].clone();
        (text(&ws), text(&project), text(&me))
    }

    async fn file(&self, project: &str, title: &str, more: Value) -> (String, String) {
        let mut a = json!({ "projectId": project, "title": title });
        a.as_object_mut().unwrap().extend(more.as_object().cloned().unwrap_or_default());
        let made = self.mutation("issues:create", a).await;
        (text(&made["id"]), text(&made["key"]))
    }

    async fn issue(&self, id: &str) -> Value {
        self.query("issues:get", json!({ "issueId": id })).await
    }

    async fn activity(&self, id: &str) -> Value {
        self.query("issues:activity", json!({ "issueId": id, "paginationOpts": { "cursor": null, "numItems": 50 } }))
            .await
    }

    /// An issue's activity lines, newest first.
    async fn lines(&self, id: &str) -> Vec<String> {
        self.activity(id).await["page"].as_array().unwrap().iter().map(|i| text(&i["entry"]["body"])).collect()
    }

    async fn list(&self, project: &str, more: Value) -> Value {
        let mut a = json!({ "closedLimit": 200, "projectId": project });
        a.as_object_mut().unwrap().extend(more.as_object().cloned().unwrap_or_default());
        self.query("issues:list", a).await
    }

    /// A drag on the board: the call's result, whether it succeeded or not.
    async fn drag(&self, id: &str, status: &str, place: Value) -> Value {
        let mut a = json!({ "issueId": id, "status": status });
        a.as_object_mut().unwrap().extend(place.as_object().cloned().unwrap_or_default());
        self.call("mutation", "issues:move", a).await
    }

    /// A board column as the list gives it: each card's key, rank and revision.
    async fn column(&self, project: &str, status: &str) -> Vec<String> {
        let list = self.list(project, json!({})).await;
        let rows = list["rows"].as_array().unwrap().iter().filter(|r| r["issue"]["status"] == status);
        rows.map(|r| {
            format!(
                "{}@{}/r{}",
                text(&r["key"]),
                r["issue"]["rank"],
                r["issue"].get("revision").cloned().unwrap_or(json!(0))
            )
        })
        .collect()
    }
}

/// A call that succeeded and answered null.
fn done(r: &Value) {
    assert_eq!((&r["status"], &r["value"]), (&json!("success"), &Value::Null), "{r}");
}

fn keys(list: &Value) -> Vec<String> {
    list["rows"].as_array().unwrap().iter().map(|r| text(&r["key"])).collect()
}

/// The captured session, step by step: file two issues, open one, move it, comment, change its priority.
#[tokio::test(flavor = "multi_thread")]
async fn answers_match_todays_backend() {
    let l = local();
    let (workspace, project, me) = l.launch().await;
    l.file(&project, "Write the launch checklist", json!({ "priority": 2, "status": "todo" })).await;
    let made = l
        .mutation(
            "issues:create",
            json!({ "priority": 0, "projectId": project, "status": "todo", "title": "Capture issue" }),
        )
        .await;
    assert_eq!(shape(&made), captured(CREATE));
    let id = text(&made["id"]);
    assert_eq!(shape(&l.list(&project, json!({})).await), captured(LIST_AFTER_CREATE));

    // Opening it: the page asks for the issue, its activity, and what GitHub, reviews and dev mode have on it.
    let opened = l.issue(&id).await;
    assert_eq!(shape(&opened), captured(GET_OPEN));
    assert_eq!(opened["creator"]["_id"], json!(me));
    assert_eq!(opened["issue"]["projectId"], json!(project));
    assert_eq!(shape(&l.activity(&id).await), captured(ACTIVITY_OPEN));
    assert_eq!(
        shape(&l.query("github:forProject", json!({ "projectId": project })).await),
        captured(GITHUB_FOR_PROJECT)
    );
    assert_eq!(shape(&l.query("github:proposals", json!({ "projectId": project })).await), captured(GITHUB_PROPOSALS));
    assert_eq!(shape(&l.query("github:issueLinks", json!({ "issueId": id })).await), captured(GITHUB_ISSUE_LINKS));
    assert_eq!(shape(&l.query("reviews:list", json!({ "issueId": id })).await), captured(REVIEWS));
    assert_eq!(shape(&l.query("devmode:issuePins", json!({ "issueId": id })).await), captured(PINS));
    // A pin left on the issue shows on its page, with the site it was left on.
    l.app.store.write(|w| {
        let site = w.insert(Table::Sites, obj(json!({ "workspaceId": workspace, "projectId": project, "name": "App", "origins": ["https://a.test"], "createdBy": me })))?;
        w.insert(Table::Pins, obj(json!({ "workspaceId": workspace, "projectId": project, "siteId": site, "issueId": id, "createdBy": me,
            "url": "https://a.test/", "route": "/", "target": { "tag": "button", "name": "Save", "css": [] },
            "page": { "userAgent": "Chrome/141" }, "evidence": { "console": [], "network": [], "steps": [] } })))?;
        Ok(())
    }).unwrap();
    let pinned = l.query("devmode:issuePins", json!({ "issueId": id })).await;
    assert_eq!(pinned["pins"][0]["site"], "App");
    assert_eq!(pinned["pins"][0]["label"], "button \"Save\"");
    assert_eq!(pinned["pins"][0]["browser"], "Chrome 141");
    assert_eq!(pinned["shots"], json!([]));

    assert_eq!(l.mutation("issues:update", json!({ "issueId": id, "status": "in_progress" })).await, Value::Null);
    let moved = l.issue(&id).await;
    assert_eq!(shape(&moved), captured(GET_STATUS));
    assert_eq!(shape(&l.activity(&id).await), captured(ACTIVITY_STATUS));
    assert!(moved["issue"]["updatedAt"].as_f64() >= moved["issue"]["statusAt"].as_f64());

    assert_eq!(
        l.mutation("issues:comment", json!({ "body": "comment from capture", "issueId": id })).await,
        Value::Null
    );
    let commented = l.issue(&id).await;
    assert_eq!(shape(&commented), captured(GET_COMMENT));
    assert_eq!(shape(&l.activity(&id).await), captured(ACTIVITY_COMMENT));
    // A comment stamps the issue as updated; it does not move it.
    assert!(commented["issue"]["updatedAt"].as_f64() >= moved["issue"]["updatedAt"].as_f64());
    assert_eq!(commented["issue"]["statusAt"], moved["issue"]["statusAt"]);

    l.mutation("issues:update", json!({ "issueId": id, "priority": 1 })).await;
    assert_eq!(shape(&l.issue(&id).await), captured(GET_PRIORITY));
    assert_eq!(shape(&l.activity(&id).await), captured(ACTIVITY_PRIORITY));
    assert_eq!(shape(&l.list(&project, json!({})).await), captured(LIST_AFTER_PRIORITY));

    // The captured empty page still holds before a round exists. Now read saved rules and a real round too.
    l.mutation(
        "workingRules:saveReview",
        json!({
            "workspaceId": workspace, "projectId": project, "maxRounds": 3, "blocking": ["data loss"],
            "expectedRevision": 0
        }),
    )
    .await;
    l.mutation(
        "reviews:add",
        json!({
            "issueId": id, "reviewer": "Sol", "verdict": "approve",
            "findings": [{ "text": "Name the helper better", "blocking": false }]
        }),
    )
    .await;
    let reviews = l.query("reviews:list", json!({ "issueId": id })).await;
    assert_eq!(reviews["maxRounds"].as_f64(), Some(3.0));
    assert_eq!(reviews["rounds"].as_array().unwrap().len(), 1);
    assert_eq!(reviews["rounds"][0]["reviewer"], "Sol");
    assert_eq!(reviews["rounds"][0]["verdict"], "approve");
    assert_eq!(l.list(&project, json!({})).await["reviewRounds"].as_f64(), Some(3.0));
}

/// Each change writes the line today's backend writes, raises the revision once per line, and a change that changes
/// nothing writes nothing.
#[tokio::test(flavor = "multi_thread")]
async fn changes_write_their_activity_lines() {
    let l = local();
    let (_, project, me) = l.launch().await;
    let (id, _) = l.file(&project, "Draft", json!({})).await;
    let update = |a: Value| {
        let mut a = a;
        a["issueId"] = json!(id);
        a
    };
    l.mutation("issues:update", update(json!({ "title": "  Ship the beta  " }))).await;
    l.mutation("issues:update", update(json!({ "description": "What and why" }))).await;
    l.mutation("issues:update", update(json!({ "assigneeId": me }))).await;
    let got = l.issue(&id).await;
    assert_eq!(got["assignee"], json!({ "_id": me, "kind": "human", "name": "Verify Owner" }));
    assert_eq!(got["issue"]["descriptionRevision"], json!(1));
    assert_eq!(got["issue"]["descriptionBy"], json!(me));
    l.mutation("issues:update", update(json!({ "assigneeId": null }))).await;
    l.mutation("issues:update", update(json!({ "dueDate": "2026-12-01" }))).await;
    l.mutation("issues:update", update(json!({ "dueDate": null }))).await;
    l.mutation("issues:update", update(json!({ "labels": [" SEO ", "seo", "Bug"] }))).await;
    assert_eq!(l.issue(&id).await["issue"]["labels"], json!(["seo", "bug"]));
    l.mutation("issues:update", update(json!({ "labels": [] }))).await;
    l.mutation("issues:update", update(json!({ "status": "backlog", "priority": 3 }))).await;
    let before = l.issue(&id).await["issue"].clone();
    // The same values again: nothing to say, nothing changed.
    l.mutation(
        "issues:update",
        update(json!({ "status": "backlog", "priority": 3, "title": "Ship the beta", "labels": [] })),
    )
    .await;
    assert_eq!(l.issue(&id).await["issue"], before);

    let mut lines = l.lines(&id).await;
    lines.reverse();
    assert_eq!(
        lines,
        vec![
            "renamed it to “Ship the beta”",
            "edited the description",
            "assigned it to Verify Owner",
            "unassigned it",
            "set the due date to 2026-12-01",
            "removed the due date",
            "set labels to seo, bug",
            "removed the labels",
            "moved it from Todo to Backlog",
            "set priority to Medium",
        ]
    );
    let issue = l.issue(&id).await;
    assert_eq!(issue["issue"]["revision"], json!(10));
    assert!(issue.get("assignee").is_none(), "an unassigned issue has no assignee: {issue}");
    assert!(issue["issue"].get("assigneeId").is_none() && issue["issue"].get("dueDate").is_none());

    // The description changed since an editor opened it at revision 0.
    let stale = l.refusal("issues:update", update(json!({ "description": "Mine", "descriptionRevision": 0 }))).await;
    assert_eq!(
        stale,
        json!({ "code": "conflict", "message": "The description changed since you opened it. Copy your text, reload, and add it to the new version." })
    );

    // Refusals, with today's codes and messages.
    let refused = |m: &str| json!({ "code": "bad_request", "message": m });
    assert_eq!(l.refusal("issues:update", update(json!({ "title": "   " }))).await, refused("An issue needs a title"));
    assert_eq!(
        l.refusal("issues:update", update(json!({ "dueDate": "1/12/2026" }))).await,
        refused("Dates are YYYY-MM-DD")
    );
    assert_eq!(
        l.refusal("issues:update", update(json!({ "priority": 9 }))).await,
        refused("priority must be a whole number from 0 to 4 (0 none, 1 urgent, 2 high, 3 medium, 4 low); got 9")
    );
    assert_eq!(
        l.refusal("issues:create", json!({ "projectId": project, "title": "x", "priority": 2.5 })).await,
        refused("priority must be a whole number from 0 to 4 (0 none, 1 urgent, 2 high, 3 medium, 4 low); got 2.5")
    );
    assert_eq!(
        l.refusal("issues:create", json!({ "projectId": project, "title": " " })).await,
        refused("Give the issue a title")
    );
    let many: Vec<String> = (0..11).map(|i| format!("l{i}")).collect();
    assert_eq!(
        l.refusal("issues:update", update(json!({ "labels": many }))).await,
        refused("An issue can have at most 10 labels, not 11")
    );
    let long = "x".repeat(31);
    assert_eq!(
        l.refusal("issues:update", update(json!({ "labels": [long] }))).await,
        refused(&format!("Labels can be at most 30 characters: \"{long}\" has 31"))
    );
    assert_eq!(
        l.refusal("issues:comment", json!({ "issueId": id, "body": " \n " })).await,
        refused("Write something first")
    );
    // A member, but of another workspace.
    let stranger = l
        .app
        .store
        .write(|w| {
            let other = w.insert(Table::Workspaces, obj(json!({ "name": "Elsewhere" })))?;
            w.insert(
                Table::Members,
                obj(json!({ "workspaceId": other, "kind": "human", "name": "Stranger", "role": "owner" })),
            )
        })
        .unwrap();
    assert_eq!(
        l.refusal("issues:update", update(json!({ "assigneeId": stranger }))).await,
        refused("That person is not in this workspace")
    );
    assert_eq!(
        l.refusal("issues:create", json!({ "projectId": project, "title": "x", "assigneeId": stranger })).await,
        refused("That person is not in this workspace")
    );
}

/// A call its validator refuses never reaches the function: an id of another table, null for an optional argument, a
/// field the validator does not name, or a status that is not one. Today's backend logs an ArgumentValidationError and
/// answers "Server Error" with no `errorData`, as the core does.
#[tokio::test(flavor = "multi_thread")]
async fn arguments_are_checked_as_the_validators_check_them() {
    let l = local();
    let (ws, project, me) = l.launch().await;
    let (id, _) = l.file(&project, "Checked", json!({})).await;
    let bad = |kind: &'static str, path: &'static str, args: Value| {
        let l = &l;
        async move {
            let r = l.call(kind, path, args.clone()).await;
            assert_eq!(r, json!({ "status": "error", "errorMessage": "Server Error" }), "{path} {args}");
        }
    };
    // Ids of the wrong table.
    bad("mutation", "issues:update", json!({ "issueId": id, "assigneeId": ws })).await;
    bad("mutation", "issues:update", json!({ "issueId": id, "parentId": project })).await;
    bad("mutation", "issues:update", json!({ "issueId": project, "title": "x" })).await;
    bad("mutation", "issues:create", json!({ "projectId": id, "title": "x" })).await;
    bad("mutation", "issues:create", json!({ "projectId": project, "title": "x", "folderId": project })).await;
    bad("mutation", "issues:comment", json!({ "issueId": me, "body": "x" })).await;
    bad("query", "issues:get", json!({ "issueId": project })).await;
    bad("query", "issues:activity", json!({ "issueId": project, "paginationOpts": { "cursor": null, "numItems": 5 } }))
        .await;
    bad("query", "issues:list", json!({ "projectId": id })).await;
    bad("query", "github:forProject", json!({ "projectId": id })).await;
    bad("query", "reviews:list", json!({ "issueId": project })).await;
    // Null where the validator takes only a value or nothing; null where it takes null is a change.
    bad("mutation", "issues:update", json!({ "issueId": id, "title": null })).await;
    bad("mutation", "issues:update", json!({ "issueId": id, "labels": null })).await;
    bad("mutation", "issues:create", json!({ "projectId": project, "title": "x", "description": null })).await;
    bad("query", "issues:list", json!({ "projectId": project, "closedLimit": null })).await;
    bad("query", "issues:list", json!({ "projectId": project, "filter": { "labels": null } })).await;
    assert_eq!(
        l.mutation("issues:update", json!({ "issueId": id, "dueDate": null, "assigneeId": null, "parentId": null }))
            .await,
        Value::Null
    );
    // Fields the validator does not name, and statuses that are not one.
    bad("mutation", "issues:update", json!({ "issueId": id, "sessionId": "s" })).await;
    bad("mutation", "issues:comment", json!({ "issueId": id, "body": "x", "kind": "comment" })).await;
    bad("query", "issues:list", json!({ "projectId": project, "filter": { "folder": "all" } })).await;
    bad("query", "issues:list", json!({ "projectId": project, "filter": { "statuses": ["todo", "later"] } })).await;
    bad("mutation", "issues:update", json!({ "issueId": id, "status": "later" })).await;
    // The board, ticks, triage and the pickers, refused as today's backend refused them.
    bad("mutation", "issues:move", json!({ "issueId": id, "status": "later" })).await;
    bad("mutation", "issues:move", json!({ "issueId": id, "status": "todo", "before": project })).await;
    bad("mutation", "issues:move", json!({ "issueId": id, "status": "todo", "after": null })).await;
    bad("mutation", "issues:check", json!({ "issueId": id, "index": "0", "text": "x", "done": true })).await;
    bad("mutation", "issues:check", json!({ "issueId": id, "index": 0, "text": "x", "done": true, "ref": null })).await;
    bad("mutation", "issues:check", json!({ "issueId": id, "index": 0, "text": "x" })).await;
    bad("mutation", "issues:triage", json!({ "issueId": id, "decision": "accept", "status": null })).await;
    bad("mutation", "issues:triage", json!({ "issueId": id, "decision": "accept", "status": "in_progress" })).await;
    bad("mutation", "issues:triage", json!({ "issueId": id, "decision": "maybe" })).await;
    bad("mutation", "issues:triage", json!({ "issueId": id, "decision": "duplicate", "duplicateOf": project })).await;
    bad("query", "issues:assignable", json!({ "projectId": project, "folderId": null })).await;
    bad("query", "issues:assignable", json!({ "projectId": project, "folderId": project })).await;
    bad("query", "issues:children", json!({ "issueId": project })).await;
    bad("query", "issues:parentChoices", json!({ "issueId": id, "extra": 1 })).await;
    bad("query", "issues:descriptionHistory", json!({})).await;
    bad("query", "issues:keys", json!({ "workspaceId": project, "keys": ["LAU-1"] })).await;
    bad("query", "issues:keys", json!({ "workspaceId": ws, "keys": "LAU-1" })).await;
    bad("query", "issues:keys", json!({ "workspaceId": ws, "keys": [], "extra": 1 })).await;
    // Nothing above changed the issue.
    assert!(l.lines(&id).await.is_empty());
}

/// `trim()` as JavaScript does it: U+0085 is not whitespace there, and the byte order mark is.
#[tokio::test(flavor = "multi_thread")]
async fn titles_are_trimmed_as_javascript_trims_them() {
    let l = local();
    let (_, project, _) = l.launch().await;
    let (id, _) = l.file(&project, "\u{feff} Spaced \u{85}", json!({})).await;
    assert_eq!(l.issue(&id).await["issue"]["title"], json!("Spaced \u{85}"));
}

/// Open issues by status and rank, closed ones latest first up to `closedLimit`, labels in use counted whatever the
/// filter, and Triage left out unless asked for by name.
#[tokio::test(flavor = "multi_thread")]
async fn the_list_orders_counts_and_filters() {
    let l = local();
    let (ws, project, _) = l.launch().await;
    let (a, _) = l.file(&project, "A", json!({})).await;
    let (b, _) = l.file(&project, "B", json!({ "labels": ["seo"] })).await;
    l.file(&project, "C", json!({ "labels": ["SEO", "ui"], "priority": 2 })).await;
    let (d, _) = l.file(&project, "D", json!({ "status": "backlog" })).await;
    l.mutation("issues:update", json!({ "issueId": b, "status": "done" })).await;
    l.mutation("issues:update", json!({ "issueId": d, "status": "done" })).await;
    l.mutation("issues:update", json!({ "issueId": a, "status": "canceled" })).await;

    let all = l.list(&project, json!({})).await;
    assert_eq!(keys(&all), vec!["LAU-3", "LAU-4", "LAU-2", "LAU-1"]);
    assert_eq!(all["columns"], json!({ "canceled": { "shown": 1, "total": 1 }, "done": { "shown": 2, "total": 2 } }));
    assert_eq!(all["labels"], json!([{ "count": 2, "label": "seo" }, { "count": 1, "label": "ui" }]));
    let done = &all["rows"][1]["issue"];
    assert_eq!(done["rank"], json!(2048));
    assert!(done["completedAt"].is_number() && done["statusAt"].is_number());

    let fewer = l.list(&project, json!({ "closedLimit": 1 })).await;
    assert_eq!(keys(&fewer), vec!["LAU-3", "LAU-4", "LAU-1"]);
    assert_eq!(fewer["columns"]["done"], json!({ "shown": 1, "total": 2 }));

    // Back to Todo: to the end of that column, and no longer completed.
    l.mutation("issues:update", json!({ "issueId": b, "status": "todo" })).await;
    let reopened = l.issue(&b).await["issue"].clone();
    assert_eq!(reopened["rank"], json!(4096));
    assert!(reopened.get("completedAt").is_none());
    assert_eq!(keys(&l.list(&project, json!({})).await), vec!["LAU-3", "LAU-2", "LAU-4", "LAU-1"]);

    let seo = l.list(&project, json!({ "filter": { "labels": [" SEO"] } })).await;
    assert_eq!(keys(&seo), vec!["LAU-3", "LAU-2"]);
    assert_eq!(seo["labels"], all["labels"]);
    assert_eq!(seo["columns"]["done"], json!({ "shown": 0, "total": 0 }));
    assert_eq!(keys(&l.list(&project, json!({ "filter": { "priorities": [2] } })).await), vec!["LAU-3"]);
    let closed = l.list(&project, json!({ "filter": { "statuses": ["done", "canceled"] } })).await;
    assert_eq!(keys(&closed), vec!["LAU-4", "LAU-1"]);
    assert_eq!(closed["labels"], json!([]));

    // Triage waits apart once an owner or admin turns it on (a workspace starts with it off, KOB-174); a
    // parent in Triage stands for the findings under it, which wait there with it.
    l.app.store.write(|w| w.patch(Table::Workspaces, &ws, obj(json!({ "agentTriage": true })))).unwrap();
    let (t, _) = l.file(&project, "Finding", json!({ "status": "triage" })).await;
    let (under, _) = l.file(&project, "Under it", json!({ "parentId": t })).await;
    assert_eq!(l.issue(&under).await["issue"]["status"], "triage");
    let listed = l.list(&project, json!({})).await;
    assert_eq!(listed["triage"], json!(1));
    assert!(!keys(&listed).contains(&"LAU-5".to_owned()));
    let triage = l.list(&project, json!({ "filter": { "statuses": ["triage"] } })).await;
    assert_eq!(keys(&triage), vec!["LAU-5"]);
    assert_eq!(triage["triage"], json!(0));

    // With Triage turned off in Settings, nothing waits there.
    l.app.store.write(|w| w.patch(Table::Workspaces, &ws, obj(json!({ "agentTriage": false })))).unwrap();
    let (plain, _) = l.file(&project, "Plain", json!({ "parentId": t })).await;
    assert_eq!(l.issue(&plain).await["issue"]["status"], "todo");
}

/// Sub-issues: one level deep, counted on the parent, and a parent with open ones is not closed by accident.
#[tokio::test(flavor = "multi_thread")]
async fn sub_issues_are_counted_and_guard_their_parent() {
    let l = local();
    let (_, project, _) = l.launch().await;
    let (parent, _) = l.file(&project, "Parent", json!({})).await;
    let (child, child_key) = l.file(&project, "Child", json!({ "parentId": parent })).await;
    assert_eq!(child_key, "LAU-2");
    let got = l.issue(&parent).await;
    assert_eq!(got["issue"]["children"], json!({ "done": 0, "total": 1 }));
    assert_eq!(got["issue"]["revision"], json!(1));
    assert_eq!(l.lines(&parent).await, vec!["added sub-issue LAU-2"]);
    assert_eq!(
        l.issue(&child).await["parent"],
        json!({ "_id": parent, "key": "LAU-1", "status": "todo", "title": "Parent" })
    );

    assert_eq!(
        l.refusal("issues:update", json!({ "issueId": parent, "status": "done" })).await,
        json!({ "code": "conflict", "message": "LAU-1 has 1 open sub-issue (LAU-2). Close them first, or confirm closing it with them open." })
    );
    assert_eq!(
        l.refusal("issues:create", json!({ "projectId": project, "title": "Grandchild", "parentId": child })).await,
        json!({ "code": "bad_request", "message": "LAU-2 is a sub-issue itself. Sub-issues go one level deep" })
    );
    assert_eq!(
        l.refusal("issues:update", json!({ "issueId": parent, "parentId": parent })).await,
        json!({ "code": "bad_request", "message": "An issue cannot be its own sub-issue" })
    );

    l.mutation("issues:update", json!({ "issueId": child, "status": "done" })).await;
    assert_eq!(l.issue(&parent).await["issue"]["children"], json!({ "done": 1, "total": 1 }));

    let (other, _) = l.file(&project, "Other", json!({})).await;
    l.mutation("issues:update", json!({ "issueId": other, "parentId": parent })).await;
    assert_eq!(l.issue(&parent).await["issue"]["children"], json!({ "done": 1, "total": 2 }));
    assert_eq!(l.lines(&other).await, vec!["made it a sub-issue of LAU-1"]);
    l.mutation("issues:update", json!({ "issueId": parent, "status": "done", "closeWithOpenChildren": true })).await;
    l.mutation("issues:update", json!({ "issueId": other, "parentId": null })).await;
    assert_eq!(l.lines(&other).await[0], "took it out of LAU-1");
    assert_eq!(l.lines(&parent).await[0], "removed sub-issue LAU-3");
    assert_eq!(l.issue(&parent).await["issue"]["children"], json!({ "done": 1, "total": 1 }));
}

/// Activity a page at a time, newest first, with endCursor holding a page's end as new lines arrive (wire notes 4.8);
/// mentions come with the names they point at.
#[tokio::test(flavor = "multi_thread")]
async fn activity_pages_hold_together() {
    let l = local();
    let (_, project, me) = l.launch().await;
    let (id, _) = l.file(&project, "Talk", json!({})).await;
    for n in 1..=5 {
        l.mutation("issues:comment", json!({ "issueId": id, "body": format!("c{n}") })).await;
    }
    let page = |cursor: Value, end: Option<&Value>| {
        let mut opts = json!({ "cursor": cursor, "numItems": 2 });
        if let Some(e) = end {
            opts["endCursor"] = e.clone();
        }
        json!({ "issueId": id, "paginationOpts": opts })
    };
    let bodies =
        |v: &Value| v["page"].as_array().unwrap().iter().map(|i| text(&i["entry"]["body"])).collect::<Vec<_>>();
    let first = l.query("issues:activity", page(Value::Null, None)).await;
    assert_eq!(bodies(&first), vec!["c5", "c4"]);
    assert_eq!(first["isDone"], json!(false));
    let second = l.query("issues:activity", page(first["continueCursor"].clone(), None)).await;
    assert_eq!(bodies(&second), vec!["c3", "c2"]);
    let third = l.query("issues:activity", page(second["continueCursor"].clone(), None)).await;
    assert_eq!(bodies(&third), vec!["c1"]);
    assert_eq!((third["isDone"].clone(), third["continueCursor"].clone()), (json!(true), json!("_end_cursor")));

    l.mutation("issues:comment", json!({ "issueId": id, "body": format!("over to <@{me}>") })).await;
    let held = l.query("issues:activity", page(Value::Null, Some(&first["continueCursor"]))).await;
    assert_eq!(bodies(&held), vec![format!("over to <@{me}>"), "c5".into(), "c4".into()]);
    assert_eq!(held["continueCursor"], first["continueCursor"]);
    assert_eq!(held["page"][0]["names"], json!({ me.clone(): "Verify Owner" }));
    assert_eq!(l.issue(&id).await["issue"]["revision"], json!(6));
}

/// Keys come from the project's key and a number this device may give; the project still says what comes next.
#[tokio::test(flavor = "multi_thread")]
async fn numbers_and_keys() {
    let l = local();
    let (ws, project, _) = l.launch().await;
    let mut made = Vec::new();
    for t in ["One", "Two", "Three"] {
        made.push(l.file(&project, t, json!({})).await.1);
    }
    assert_eq!(made, vec!["LAU-1", "LAU-2", "LAU-3"]);
    let shell = l.query("workspaces:get", json!({ "workspaceId": ws })).await;
    assert_eq!(shell["projects"][0]["project"]["nextIssueNumber"], json!(4));
}

fn obj(v: Value) -> Doc {
    v.as_object().cloned().unwrap()
}

/// Someone else's workspace, synced to this device: none of it is shown, and none of it can be changed.
#[tokio::test(flavor = "multi_thread")]
async fn a_stranger_sees_and_changes_nothing() {
    let l = local();
    l.launch().await;
    let (project, issue) = l
        .app
        .store
        .write(|w| {
            let ws = w.insert(Table::Workspaces, obj(json!({ "name": "Elsewhere" })))?;
            let p = w.insert(Table::Projects, obj(json!({ "workspaceId": ws, "name": "Other", "key": "OTH", "nextIssueNumber": 2 })))?;
            let i = w.insert(
                Table::Issues,
                obj(json!({ "workspaceId": ws, "projectId": p, "number": 1, "title": "Secret", "status": "todo", "priority": 0, "labels": [], "rank": 1024 })),
            )?;
            Ok((p, i))
        })
        .unwrap();
    assert_eq!(l.query("issues:list", json!({ "projectId": project })).await, Value::Null);
    assert_eq!(l.issue(&issue).await, Value::Null);
    assert_eq!(l.activity(&issue).await, json!({ "continueCursor": "", "isDone": true, "page": [] }));
    assert_eq!(l.query("github:forProject", json!({ "projectId": project })).await, Value::Null);
    assert_eq!(l.query("github:proposals", json!({ "projectId": project })).await, Value::Null);
    assert_eq!(l.query("github:issueLinks", json!({ "issueId": issue })).await, json!([]));
    assert_eq!(l.query("reviews:list", json!({ "issueId": issue })).await, Value::Null);
    l.app
        .store
        .write(|w| {
            w.insert(Table::Pins, obj(json!({ "issueId": issue })))?;
            Ok(())
        })
        .unwrap();
    assert_eq!(l.query("devmode:issuePins", json!({ "issueId": issue })).await, json!({ "pins": [], "shots": [] }));
    for path in ["issues:children", "issues:parentChoices", "issues:descriptionHistory"] {
        assert_eq!(l.query(path, json!({ "issueId": issue })).await, json!([]), "{path}");
    }
    assert_eq!(l.query("issues:assignable", json!({ "projectId": project })).await, json!([]));

    let outside = json!({ "code": "forbidden", "message": "You are not in this workspace" });
    assert_eq!(l.refusal("issues:update", json!({ "issueId": issue, "title": "Mine" })).await, outside);
    assert_eq!(l.refusal("issues:comment", json!({ "issueId": issue, "body": "hello" })).await, outside);
    assert_eq!(l.refusal("issues:create", json!({ "projectId": project, "title": "Mine" })).await, outside);
    assert_eq!(l.refusal("issues:move", json!({ "issueId": issue, "status": "done" })).await, outside);
    assert_eq!(
        l.refusal("issues:check", json!({ "issueId": issue, "index": 0, "text": "x", "done": true })).await,
        outside
    );
    assert_eq!(l.refusal("issues:triage", json!({ "issueId": issue, "decision": "accept" })).await, outside);
    let unchanged = l.app.store.read(|r| r.get(Table::Issues, &issue)).unwrap().unwrap();
    assert_eq!(unchanged["title"], "Secret");
}

/// One call that changes several fields writes a line for each, in today's order, raises the revision once per line,
/// and the page of activity that holds them all says it is done.
#[tokio::test(flavor = "multi_thread")]
async fn one_change_of_many_fields() {
    let l = local();
    let (_, project, _) = l.launch().await;
    let (id, _) = l.file(&project, "Many", json!({})).await;
    l.mutation(
        "issues:update",
        json!({ "issueId": id, "status": "done", "priority": 1, "labels": ["Launch", "launch", " web "] }),
    )
    .await;
    let got = l.issue(&id).await["issue"].clone();
    assert_eq!(got["labels"], json!(["launch", "web"]));
    assert_eq!(got["revision"], json!(3));
    assert!(got["completedAt"].is_number());
    let page =
        l.query("issues:activity", json!({ "issueId": id, "paginationOpts": { "cursor": null, "numItems": 3 } })).await;
    let bodies: Vec<String> = page["page"].as_array().unwrap().iter().map(|i| text(&i["entry"]["body"])).collect();
    assert_eq!(bodies, vec!["set labels to launch, web", "set priority to Urgent", "moved it from Todo to Done"]);
    assert_eq!((page["isDone"].clone(), page["continueCursor"].clone()), (json!(true), json!("_end_cursor")));

    // Reopened: no longer completed, and moved again.
    l.mutation("issues:update", json!({ "issueId": id, "status": "in_review" })).await;
    let reopened = l.issue(&id).await["issue"].clone();
    assert!(reopened.get("completedAt").is_none());
    assert!(reopened["statusAt"].as_f64() >= got["statusAt"].as_f64());
    assert_eq!(l.lines(&id).await[0], "moved it from Done to In review");
}

/// A parent whose only sub-issue is canceled counts none of them, and closing that sub-issue needs no confirmation.
#[tokio::test(flavor = "multi_thread")]
async fn canceled_sub_issues_do_not_count() {
    let l = local();
    let (_, project, _) = l.launch().await;
    let (parent, _) = l.file(&project, "Parent", json!({})).await;
    let (child, _) = l.file(&project, "Child", json!({ "parentId": parent })).await;
    l.mutation("issues:update", json!({ "issueId": child, "status": "canceled" })).await;
    assert_eq!(l.issue(&parent).await["issue"]["children"], json!({ "done": 0, "total": 0 }));
    l.mutation("issues:update", json!({ "issueId": parent, "status": "done" })).await;
    assert_eq!(l.issue(&parent).await["issue"]["status"], "done");
}

/// Sub-issues, the issues one could sit under, and whom an issue can be given to, as today's backend answered the
/// same steps.
#[tokio::test(flavor = "multi_thread")]
async fn family_choices_and_assignees() {
    let l = local();
    let (ws, project, me) = l.launch().await;
    let (p, _) = l.file(&project, "Parent", json!({})).await;
    let (c1, _) = l.file(&project, "Child one", json!({ "parentId": p, "assigneeId": me })).await;
    let (c2, _) = l.file(&project, "Child two", json!({ "parentId": p, "status": "done" })).await;
    assert_eq!(
        l.query("issues:children", json!({ "issueId": p })).await,
        json!([
            { "_id": c1, "assignee": { "_id": me, "kind": "human", "name": "Verify Owner" }, "key": "LAU-2", "status": "todo", "title": "Child one" },
            { "_id": c2, "key": "LAU-3", "status": "done", "title": "Child two" },
        ])
    );
    assert_eq!(l.query("issues:children", json!({ "issueId": c1 })).await, json!([]));
    let parent = json!({ "_id": p, "key": "LAU-1", "status": "todo", "title": "Parent" });
    assert_eq!(l.query("issues:parentChoices", json!({ "issueId": c1 })).await, json!([parent]));
    assert_eq!(l.query("issues:parentChoices", json!({ "issueId": p })).await, json!([]));
    // Newest first, leaving out closed issues, sub-issues and the issue itself.
    let (four, _) = l.file(&project, "Four", json!({})).await;
    l.file(&project, "Five", json!({ "status": "canceled" })).await;
    let (six, _) = l.file(&project, "Six", json!({ "status": "in_review" })).await;
    let keys = |v: Value| v.as_array().unwrap().iter().map(|c| text(&c["key"])).collect::<Vec<_>>();
    assert_eq!(keys(l.query("issues:parentChoices", json!({ "issueId": c1 })).await), vec!["LAU-6", "LAU-4", "LAU-1"]);
    assert_eq!(keys(l.query("issues:parentChoices", json!({ "issueId": four })).await), vec!["LAU-6", "LAU-1"]);
    assert_eq!(l.query("issues:parentChoices", json!({ "issueId": six })).await[0]["status"], json!("todo"));

    assert_eq!(l.query("issues:assignable", json!({ "projectId": project })).await, json!([me]));
    // People before agents, and nobody removed or archived. Each may view issues across the workspace, as a member
    // with no grant may not.
    let (agent, second) = l
        .app
        .store
        .write(|w| {
            let member = |w: &krnl_store::Write, m: Value, grant: bool| -> anyhow::Result<String> {
                let id = w.insert(Table::Members, obj(m))?;
                if grant {
                    let perms =
                        json!({ "agents": "view", "boards": "view", "chat": "view", "docs": "view", "issues": "view" });
                    w.insert(Table::Grants, obj(json!({ "workspaceId": ws, "memberId": id, "perms": perms })))?;
                }
                Ok(id)
            };
            // An agent reaches no further than the owner of the device it runs on.
            let key = w.insert(
                Table::ApiKeys,
                obj(json!({ "workspaceId": ws, "label": "mac", "tokenHash": "h", "hint": "x", "createdBy": me,
                            "revoked": false, "perms": { "agents": "edit", "boards": "edit", "chat": "edit",
                            "docs": "edit", "issues": "edit" } })),
            )?;
            let on_device = json!({ "runtime": "local", "createdBy": me, "keyId": key });
            let agent = member(
                w,
                json!({ "workspaceId": ws, "kind": "agent", "name": "Scout", "role": "member", "agent": on_device }),
                true,
            )?;
            member(
                w,
                json!({ "workspaceId": ws, "kind": "agent", "name": "Retired", "role": "member", "archivedAt": 1,
                        "agent": on_device }),
                true,
            )?;
            member(
                w,
                json!({ "workspaceId": ws, "kind": "human", "name": "Gone", "role": "member", "removed": true }),
                true,
            )?;
            member(w, json!({ "workspaceId": ws, "kind": "human", "name": "Unseeing", "role": "member" }), false)?;
            let second =
                member(w, json!({ "workspaceId": ws, "kind": "human", "name": "Second", "role": "member" }), true)?;
            Ok((agent, second))
        })
        .unwrap();
    assert_eq!(l.query("issues:assignable", json!({ "projectId": project })).await, json!([me, second, agent]));
    // A folder open to the project lets everyone in; one that cannot be found lets in only owners and admins.
    let open = l
        .app
        .store
        .write(|w| {
            w.insert(
                Table::Folders,
                obj(json!({ "workspaceId": ws, "projectId": project, "name": "Open", "order": 1 })),
            )
        })
        .unwrap();
    assert_eq!(
        l.query("issues:assignable", json!({ "projectId": project, "folderId": open })).await,
        json!([me, second, agent])
    );
    let missing = krnl_core::new_id(Table::Folders);
    assert_eq!(l.query("issues:assignable", json!({ "projectId": project, "folderId": missing })).await, json!([me]));
}

/// The steps a person took on today's backend's board, and the ranks and revisions it gave each card after each.
#[tokio::test(flavor = "multi_thread")]
async fn the_board_moves_cards_as_todays_backend_does() {
    let l = local();
    let (ws, _, _) = l.launch().await;
    let project = text(&l.mutation("projects:create", json!({ "workspaceId": ws, "name": "Board" })).await);
    let mut ids = Vec::new();
    for t in ["A", "B", "C", "D"] {
        ids.push(l.file(&project, t, json!({})).await.0);
    }
    let [a, b, c, d] = [&ids[0], &ids[1], &ids[2], &ids[3]];
    let start = vec!["BOA-1@1024/r0", "BOA-2@2048/r0", "BOA-3@3072/r0", "BOA-4@4096/r0"];
    assert_eq!(l.column(&project, "todo").await, start);
    assert_eq!(
        l.drag(a, "todo", json!({ "before": a })).await["errorData"],
        json!({ "code": "bad_request", "message": "A card cannot be placed beside itself" })
    );
    let moved = json!({ "code": "conflict", "message": "That card has moved. Refresh the board and try again" });
    assert_eq!(l.drag(a, "backlog", json!({ "before": b })).await["errorData"], moved);
    // Nowhere in particular, or back where it was: nothing changes.
    done(&l.drag(a, "todo", json!({})).await);
    done(&l.drag(b, "todo", json!({ "before": a })).await);
    assert_eq!(l.column(&project, "todo").await, start);

    done(&l.drag(d, "todo", json!({ "before": a })).await);
    assert_eq!(
        l.column(&project, "todo").await,
        vec!["BOA-1@1024/r0", "BOA-4@1536/r1", "BOA-2@2048/r0", "BOA-3@3072/r0"]
    );
    done(&l.drag(a, "todo", json!({ "after": b })).await);
    assert_eq!(
        l.column(&project, "todo").await,
        vec!["BOA-4@1536/r1", "BOA-1@1792/r1", "BOA-2@2048/r0", "BOA-3@3072/r0"]
    );
    done(&l.drag(c, "todo", json!({ "after": a })).await);
    assert_eq!(
        l.column(&project, "todo").await,
        vec!["BOA-4@1536/r1", "BOA-3@1664/r1", "BOA-1@1792/r1", "BOA-2@2048/r0"]
    );
    done(&l.drag(b, "todo", json!({ "before": d })).await);
    assert_eq!(
        l.column(&project, "todo").await,
        vec!["BOA-4@1536/r1", "BOA-2@1600/r1", "BOA-3@1664/r1", "BOA-1@1792/r1"]
    );
    // Into another column: a status change, to its end.
    done(&l.drag(d, "backlog", json!({})).await);
    assert_eq!(l.column(&project, "todo").await, vec!["BOA-2@1600/r1", "BOA-3@1664/r1", "BOA-1@1792/r1"]);
    assert_eq!(l.column(&project, "backlog").await, vec!["BOA-4@1024/r2"]);
    let (e, _) = l.file(&project, "E", json!({ "status": "backlog" })).await;
    done(&l.drag(&e, "todo", json!({ "before": c })).await);
    assert_eq!(
        l.column(&project, "todo").await,
        vec!["BOA-2@1600/r1", "BOA-3@1664/r1", "BOA-5@1728/r2", "BOA-1@1792/r1"]
    );
    assert_eq!(l.lines(&e).await, vec!["moved it from Backlog to Todo"]);
    assert!(l.lines(b).await.is_empty());
    // Sixty drops into one gap exhaust the precision. TS issues.ts reorders the neighbouring ranks only.
    for i in 0..60 {
        done(&l.drag(if i % 2 == 1 { a } else { &e }, "todo", json!({ "before": c })).await);
    }
    assert_eq!(
        l.column(&project, "todo").await,
        vec!["BOA-2@1600/r1", "BOA-3@1664/r1", "BOA-1@1664.0000000000002/r31", "BOA-5@2688/r31"]
    );
}

/// Ticking a "Done when" list, as today's backend took the same calls, and what an edit of the description keeps.
#[tokio::test(flavor = "multi_thread")]
async fn ticking_done_when_items_and_earlier_descriptions() {
    let l = local();
    let (_, project, me) = l.launch().await;
    let desc = "Intro\n\n## Done when:\n- **First** thing\n  carried on\n- [x] Second `code`\n\n  1. Nested one\nAfter";
    let (p, _) = l.file(&project, "Parent", json!({ "description": desc })).await;
    let (plain, _) = l.file(&project, "Plain", json!({})).await;
    let tick = |index: Value, t: &str, done: bool| json!({ "issueId": p, "index": index, "text": t, "done": done });
    let changed = json!({ "code": "conflict", "message": "The \"Done when\" list changed since you read it. It has 3 items now; read the issue again." });
    assert_eq!(l.refusal("issues:check", tick(json!(5), "x", true)).await, changed);
    assert_eq!(l.refusal("issues:check", tick(json!(0), "First", true)).await, changed);
    assert_eq!(l.refusal("issues:check", tick(json!(0.5), "**First** thing carried on", true)).await, changed);
    l.mutation("issues:check", tick(json!(0), "  **First**   thing carried on ", true)).await;
    // Ticked again with nothing new: no change.
    l.mutation("issues:check", tick(json!(0), "**First** thing carried on", true)).await;
    let mut proved = tick(json!(0), "**First** thing carried on", true);
    proved["ref"] = json!("  #12 ");
    l.mutation("issues:check", proved).await;
    // Ticked again with no proof, or a blank one: the proof it has stays, and nothing is written.
    l.mutation("issues:check", tick(json!(0), "**First** thing carried on", true)).await;
    let mut blank = tick(json!(0), "**First** thing carried on", true);
    blank["ref"] = json!("   ");
    l.mutation("issues:check", blank).await;
    l.mutation("issues:check", tick(json!(1), "Second `code`", true)).await;
    l.mutation("issues:check", tick(json!(2), "Nested one", true)).await;
    l.mutation("issues:check", tick(json!(1), "Second `code`", false)).await;
    l.mutation("issues:check", tick(json!(1), "Second `code`", false)).await;
    let none = json!({ "code": "bad_request", "message": "This issue has no \"Done when\" list to tick" });
    assert_eq!(
        l.refusal("issues:check", json!({ "issueId": plain, "index": 0, "text": "x", "done": true })).await,
        none
    );
    assert_eq!(
        l.lines(&p).await,
        vec![
            "unticked “Second code”",
            "ticked “Nested one”",
            "ticked “Second code”",
            "ticked “First thing carried on” (#12)",
            "ticked “First thing carried on”"
        ]
    );
    let got = l.issue(&p).await;
    assert_eq!(got["tickers"], json!({ me.clone(): "Verify Owner" }));
    assert_eq!(got["issue"]["revision"], json!(5));
    let ticks = got["issue"]["ticks"].as_array().unwrap();
    assert!(ticks.iter().all(|t| t["at"].is_u64()));
    let without_times: Vec<Value> =
        ticks.iter().map(|t| json!({ "by": t["by"], "ref": t.get("ref"), "text": t["text"] })).collect();
    assert_eq!(
        without_times,
        vec![
            json!({ "by": me, "ref": "#12", "text": "**First** thing carried on" }),
            json!({ "by": me, "ref": null, "text": "Nested one" })
        ]
    );

    // A tick stays with its item's words, and goes when an edit takes the item away.
    let no_second = desc.replace("- [x] Second `code`\n", "");
    l.mutation("issues:update", json!({ "issueId": p, "description": no_second })).await;
    assert_eq!(l.issue(&p).await["issue"]["ticks"].as_array().unwrap().len(), 2);
    let no_nested = no_second.replace("\n  1. Nested one", "");
    l.mutation("issues:update", json!({ "issueId": p, "description": no_nested })).await;
    assert_eq!(l.issue(&p).await["issue"]["ticks"][0]["text"], json!("**First** thing carried on"));
    assert_eq!(l.issue(&p).await["issue"]["ticks"].as_array().unwrap().len(), 1);
    l.mutation("issues:update", json!({ "issueId": p, "description": "Plain" })).await;
    let edited = l.issue(&p).await["issue"].clone();
    assert!(edited.get("ticks").is_none(), "{edited}");
    assert_eq!(edited["descriptionRevision"], json!(3));

    // What each edit replaced, newest first, by whoever wrote it.
    let history = l.query("issues:descriptionHistory", json!({ "issueId": p })).await;
    let author = json!({ "_id": me, "kind": "human", "name": "Verify Owner" });
    let rows = history.as_array().unwrap();
    assert!(rows.iter().all(|h| h["savedAt"].is_number()));
    let without_times: Vec<Value> = rows
        .iter()
        .map(|h| json!({ "author": h["author"], "description": h["description"], "revision": h["revision"] }))
        .collect();
    assert_eq!(
        without_times,
        vec![
            json!({ "author": author, "description": no_nested, "revision": 2 }),
            json!({ "author": author, "description": no_second, "revision": 1 }),
            json!({ "author": author, "description": desc, "revision": 0 }),
        ]
    );
    let mut keys: Vec<&String> = rows[0].as_object().unwrap().keys().collect();
    keys.sort();
    assert_eq!(keys, vec!["author", "description", "revision", "savedAt"]);
    // An issue that had no description keeps nothing when it gets one.
    l.mutation("issues:update", json!({ "issueId": plain, "description": "First words" })).await;
    assert_eq!(l.query("issues:descriptionHistory", json!({ "issueId": plain })).await, json!([]));

    // A long item is cut in its line, as today's backend cut it.
    let long = "w".repeat(130);
    let (z, _) = l.file(&project, "Long", json!({ "description": format!("# DONE WHEN :\n* {long}") })).await;
    l.mutation("issues:check", json!({ "issueId": z, "index": 0, "text": long, "done": true })).await;
    assert_eq!(l.lines(&z).await, vec![format!("ticked “{}…”", "w".repeat(119))]);
}

/// Only the latest fifty earlier descriptions are kept; older ones are deleted.
#[tokio::test(flavor = "multi_thread")]
async fn fifty_earlier_descriptions_are_kept() {
    let l = local();
    let (_, project, _) = l.launch().await;
    let (id, _) = l.file(&project, "Rewritten", json!({ "description": "v0" })).await;
    for n in 1..=53 {
        l.mutation("issues:update", json!({ "issueId": id, "description": format!("v{n}") })).await;
    }
    let history = l.query("issues:descriptionHistory", json!({ "issueId": id })).await;
    let revisions: Vec<u64> = history.as_array().unwrap().iter().map(|h| h["revision"].as_u64().unwrap()).collect();
    assert_eq!(revisions, (3..=52).rev().collect::<Vec<u64>>());
    assert_eq!(history[0]["description"], json!("v52"));
    let stored = l.app.store.read(|r| r.count(Table::IssueDescriptions, &[("issueId", json!(id))])).unwrap();
    assert_eq!(stored, 50);
}

/// A workspace starts with Triage off (KOB-174): what is filed under a parent waiting in Triage lands where it
/// asks, and the switch is not set until someone sets it.
// TS: hub/convex/triage.test.ts ("a workspace starts with Triage off ...")
#[tokio::test(flavor = "multi_thread")]
async fn a_workspace_starts_with_triage_off() {
    let l = local();
    let (ws, project, _) = l.launch().await;
    assert_eq!(l.query("workspaces:get", json!({ "workspaceId": ws })).await["workspace"].get("agentTriage"), None);
    let (t, _) = l.file(&project, "Finding", json!({ "status": "triage" })).await;
    assert_eq!(l.issue(&t).await["issue"]["status"], "triage");
    let (under, _) = l.file(&project, "Under it", json!({ "parentId": t })).await;
    assert_eq!(l.issue(&under).await["issue"]["status"], "todo");
}

/// Each triage decision, its refusals and its lines, as today's backend gave them for the same steps.
#[tokio::test(flavor = "multi_thread")]
async fn triage_decisions_as_todays_backend_makes_them() {
    let l = local();
    let (ws, project, _) = l.launch().await;
    l.app.store.write(|w| w.patch(Table::Workspaces, &ws, obj(json!({ "agentTriage": true })))).unwrap();
    let (t, _) = l.file(&project, "Finding", json!({ "status": "triage" })).await;
    let (u1, _) = l.file(&project, "Under one", json!({ "parentId": t })).await;
    let (u2, _) = l.file(&project, "Under two", json!({ "parentId": t, "status": "in_progress" })).await;
    let decide = |id: &str, more: Value| {
        let mut a = json!({ "issueId": id });
        a.as_object_mut().unwrap().extend(more.as_object().cloned().unwrap_or_default());
        a
    };
    let refused = |code: &str, m: &str| json!({ "code": code, "message": m });
    assert_eq!(
        l.refusal("issues:triage", decide(&t, json!({ "decision": "duplicate" }))).await,
        refused("bad_request", "Name the issue it duplicates")
    );
    assert_eq!(
        l.refusal("issues:triage", decide(&t, json!({ "decision": "duplicate", "duplicateOf": t }))).await,
        refused("bad_request", "An issue cannot be a duplicate of itself")
    );
    assert_eq!(
        l.refusal("issues:triage", decide(&t, json!({ "decision": "duplicate", "duplicateOf": u2 }))).await,
        refused("conflict", "LAU-1 has findings of its own waiting for triage. Decline it, or triage them first.")
    );
    let why = refused("bad_request", "Say why it is declined, so whoever filed it knows");
    assert_eq!(l.refusal("issues:triage", decide(&t, json!({ "decision": "decline", "reason": "   " }))).await, why);
    assert_eq!(l.refusal("issues:triage", decide(&t, json!({ "decision": "decline" }))).await, why);
    assert_eq!(
        l.call("mutation", "issues:triage", decide(&t, json!({ "decision": "accept", "status": "done" }))).await,
        json!({ "status": "error", "errorMessage": "Server Error" })
    );
    assert_eq!(
        l.refusal("issues:triage", decide(&u2, json!({ "decision": "accept" }))).await,
        refused("conflict", "LAU-3 is not waiting for triage. It is In progress.")
    );

    // Accepted, with the finding still waiting under it.
    l.mutation("issues:triage", decide(&t, json!({ "decision": "accept", "status": "backlog" }))).await;
    assert_eq!(l.lines(&t).await, vec!["accepted it into Backlog", "added sub-issue LAU-3", "added sub-issue LAU-2"]);
    assert_eq!(l.lines(&u1).await, vec!["accepted it into Backlog with LAU-1"]);
    assert!(l.lines(&u2).await.is_empty());
    let accepted = l.issue(&t).await["issue"].clone();
    assert_eq!(
        (&accepted["status"], &accepted["rank"], &accepted["revision"], &accepted["children"]),
        (&json!("backlog"), &json!(2048), &json!(3), &json!({ "done": 0, "total": 2 }))
    );
    let child = l.issue(&u1).await["issue"].clone();
    assert_eq!((&child["status"], &child["rank"], &child["revision"]), (&json!("backlog"), &json!(1024), &json!(1)));

    // Declined, and its waiting finding with it.
    let (d, _) = l.file(&project, "Decline me", json!({ "status": "triage" })).await;
    let (d1, _) = l.file(&project, "Decline child", json!({ "parentId": d })).await;
    l.mutation("issues:triage", decide(&d, json!({ "decision": "decline", "reason": "  Not now  " }))).await;
    assert_eq!(l.lines(&d).await, vec!["declined it: Not now", "added sub-issue LAU-5"]);
    assert_eq!(l.lines(&d1).await, vec!["declined it with LAU-4: Not now"]);
    let declined = l.issue(&d).await["issue"].clone();
    assert_eq!(
        (&declined["status"], &declined["revision"], &declined["children"]),
        (&json!("canceled"), &json!(2), &json!({ "done": 0, "total": 0 }))
    );

    // Closed as a duplicate: both sides say so.
    let (x, _) = l.file(&project, "Dup me", json!({ "status": "triage" })).await;
    l.mutation("issues:triage", decide(&x, json!({ "decision": "duplicate", "duplicateOf": t }))).await;
    assert_eq!(l.lines(&x).await, vec!["closed it as a duplicate of LAU-1"]);
    assert_eq!(l.lines(&t).await[0], "closed LAU-6 as a duplicate of this");
    let dup = l.issue(&x).await["issue"].clone();
    assert_eq!((&dup["status"], &dup["duplicateOf"], &dup["revision"]), (&json!("canceled"), &json!(t), &json!(1)));
    assert_eq!(
        l.refusal("issues:triage", decide(&x, json!({ "decision": "accept" }))).await,
        refused("conflict", "LAU-6 is not waiting for triage. It is Canceled.")
    );

    // An issue in another workspace is no issue to be a duplicate of.
    let far = l
        .app
        .store
        .write(|w| {
            let ws = w.insert(Table::Workspaces, obj(json!({ "name": "Elsewhere" })))?;
            w.insert(Table::Issues, obj(json!({ "workspaceId": ws, "projectId": project, "number": 1, "title": "Far", "status": "todo", "priority": 0, "labels": [], "rank": 1024 })))
        })
        .unwrap();
    let (y, _) = l.file(&project, "Dup elsewhere", json!({ "status": "triage" })).await;
    assert_eq!(
        l.refusal("issues:triage", decide(&y, json!({ "decision": "duplicate", "duplicateOf": far }))).await,
        refused("not_found", "No such issue to close it as a duplicate of")
    );
    assert_eq!(l.issue(&y).await["issue"]["status"], json!("triage"));

    // Work under a finding that is not waiting for triage stops neither a decline nor a duplicate, and stays open.
    let brief = |i: &Value| json!([i["status"], i["rank"], i.get("revision"), i.get("children"), i.get("duplicateOf")]);
    let (e, _) = l.file(&project, "Declined with work under it", json!({ "status": "triage" })).await;
    let (e1, _) = l.file(&project, "Started under it", json!({ "parentId": e, "status": "in_progress" })).await;
    l.mutation("issues:triage", decide(&e, json!({ "decision": "decline", "reason": "Elsewhere" }))).await;
    assert_eq!(brief(&l.issue(&e).await["issue"]), json!(["canceled", 4096, 2, { "done": 0, "total": 1 }, null]));
    assert_eq!(l.lines(&e).await, vec!["declined it: Elsewhere", "added sub-issue LAU-9"]);
    assert_eq!(brief(&l.issue(&e1).await["issue"]), json!(["in_progress", 2048, null, null, null]));
    assert!(l.lines(&e1).await.is_empty());
    let (f, _) = l.file(&project, "Duplicate with work under it", json!({ "status": "triage" })).await;
    let (f1, _) = l.file(&project, "Started under that", json!({ "parentId": f, "status": "in_progress" })).await;
    l.mutation("issues:triage", decide(&f, json!({ "decision": "duplicate", "duplicateOf": t }))).await;
    assert_eq!(brief(&l.issue(&f).await["issue"]), json!(["canceled", 5120, 2, { "done": 0, "total": 1 }, t]));
    assert_eq!(l.lines(&f).await, vec!["closed it as a duplicate of LAU-1", "added sub-issue LAU-11"]);
    assert_eq!(brief(&l.issue(&f1).await["issue"]), json!(["in_progress", 3072, null, null, null]));
    assert_eq!(l.lines(&t).await[0], "closed LAU-10 as a duplicate of this");
    assert_eq!(l.issue(&t).await["issue"]["revision"], json!(5));
}

/// A column is walked in rank order and read as far as today's backend reads it: open columns stop after the first
/// row past 1,000, closed ones count to 5,000, and no column reads more than 5,000 rows. Labels are counted on exactly
/// the rows read, so a filter that matches nothing in the first 5,000 finds nothing.
#[tokio::test(flavor = "multi_thread")]
async fn the_list_reads_as_far_as_todays_backend_reads() {
    let l = local();
    let (ws, project, me) = l.launch().await;
    l.app
        .store
        .write(|w| {
            let mut number = 0;
            let mut file = |status: &str, rank: usize, label: &str| {
                number += 1;
                let issue = json!({ "creatorId": me, "labels": [label], "number": number, "priority": 0, "projectId": project, "rank": rank, "status": status, "title": format!("{status} {rank}"), "workspaceId": ws });
                w.insert(Table::Issues, obj(issue))
            };
            // Made in the reverse of rank order, so creation order is not the order shown.
            for rank in (1..=1001).rev() {
                file("todo", rank, if rank == 1001 { "last" } else { "common" })?;
            }
            for rank in (1..=5001).rev() {
                file("done", rank, if rank == 1 { "rare" } else { "shipped" })?;
            }
            for rank in 1..=1001 {
                file("triage", rank, "waiting")?;
            }
            Ok(())
        })
        .unwrap();
    let ranks = |list: &Value, status: &str| {
        list["rows"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|r| r["issue"]["status"] == status)
            .map(|r| r["issue"]["rank"].as_u64().unwrap())
            .collect::<Vec<u64>>()
    };
    let all = l.list(&project, json!({})).await;
    assert_eq!(ranks(&all, "todo"), (1..=1000).collect::<Vec<u64>>());
    assert_eq!(ranks(&all, "done"), (4802..=5001).rev().collect::<Vec<u64>>());
    assert_eq!(all["truncated"], json!(true));
    assert_eq!(
        all["columns"],
        json!({ "canceled": { "shown": 0, "total": 0 }, "done": { "capped": true, "shown": 200, "total": 5000 } })
    );
    let labels = json!([{ "count": 5000, "label": "shipped" }, { "count": 1000, "label": "common" }, { "count": 1, "label": "last" }]);
    assert_eq!(all["labels"], labels);
    assert_eq!(all["triage"], json!(1000));

    // The one rare issue is the 5,001st read of its column, so it is never reached.
    let rare = l.list(&project, json!({ "filter": { "labels": ["rare"] } })).await;
    assert_eq!(rare["rows"], json!([]));
    assert_eq!(rare["truncated"], json!(false));
    assert_eq!(rare["columns"]["done"], json!({ "capped": true, "shown": 0, "total": 0 }));
    assert_eq!(rare["labels"], labels);

    let waiting = l.list(&project, json!({ "filter": { "statuses": ["triage"] } })).await;
    assert_eq!(ranks(&waiting, "triage"), (1..=1000).collect::<Vec<u64>>());
    assert_eq!((&waiting["truncated"], &waiting["triage"]), (&json!(true), &json!(0)));
    assert_eq!(waiting["labels"], json!([{ "count": 1001, "label": "waiting" }]));
    assert_eq!(
        l.list(&project, json!({ "closedLimit": 1 })).await["columns"]["done"],
        json!({ "capped": true, "shown": 1, "total": 5000 })
    );
}

/// My issues: the open issues given to me, oldest first, in every project I may read, and nothing for a stranger.
#[tokio::test(flavor = "multi_thread")]
async fn my_issues_are_the_open_ones_given_to_me() {
    let l = local();
    let (ws, launch, me) = l.launch().await;
    let other = text(&l.mutation("projects:create", json!({ "workspaceId": ws, "name": "Board" })).await);
    let (a, _) = l.file(&launch, "Mine", json!({ "assigneeId": me })).await;
    l.file(&launch, "Mine and done", json!({ "assigneeId": me, "status": "done" })).await;
    l.file(&launch, "Nobody's", json!({})).await;
    let (b, _) = l.file(&other, "Mine elsewhere", json!({ "assigneeId": me, "status": "in_review" })).await;
    let going = text(&l.mutation("projects:create", json!({ "workspaceId": ws, "name": "Going" })).await);
    l.file(&going, "Mine in a project being deleted", json!({ "assigneeId": me })).await;
    l.app.store.write(|w| w.patch(Table::Projects, &going, obj(json!({ "deletingAt": 1 })))).unwrap();

    let mine = l.query("issues:mine", json!({ "workspaceId": ws })).await;
    let rows = mine.as_array().unwrap();
    let ids: Vec<String> = rows.iter().map(|r| text(&r["issue"]["_id"])).collect();
    assert_eq!(ids, vec![a.clone(), b.clone()]);
    assert_eq!(text(&rows[0]["key"]), "LAU-1");
    assert_eq!(rows[1]["key"], json!("BOA-1"));
    let board = l.query("workspaces:get", json!({ "workspaceId": ws })).await["projects"]
        .as_array()
        .unwrap()
        .iter()
        .find(|p| p["project"]["_id"] == json!(other))
        .unwrap()["project"]
        .clone();
    assert_eq!(rows[1]["project"], json!({ "_id": other, "name": "Board", "color": board["color"] }));

    // Closing one takes it off; a stranger's workspace and bad arguments answer as today.
    l.mutation("issues:update", json!({ "issueId": a, "status": "canceled" })).await;
    assert_eq!(l.query("issues:mine", json!({ "workspaceId": ws })).await.as_array().unwrap().len(), 1);
    let elsewhere = krnl_core::new_id(Table::Workspaces);
    assert_eq!(l.query("issues:mine", json!({ "workspaceId": elsewhere })).await, json!([]));
    let bad = l.call("query", "issues:mine", json!({ "workspaceId": launch })).await;
    assert_eq!(bad["errorMessage"], json!("Server Error"));
}

//! What's true?'s events through the route, as whatsTrue.test.ts:298-396 sends them: Rohit (asha there) owns the
//! workspace and linked the docs, bea is an admin, eli can edit the project and ben cannot see it. The link is the
//! row Enable docs leaves (`enabled`), and the configuration is whatsTrue.test.ts's `env()`.

use std::sync::Arc;

use axum::body::Body;
use axum::http::Request as HttpRequest;
use hmac::{Hmac, Mac};
use sha2::Sha256;
use tower::ServiceExt;

use super::*;
use crate::functions::world::{person, World};

const TRUE: &str = "https://true.krnl.studio";
const OS: &str = "https://os.krnl.studio";
const S1: &str = "1111111111111111111111111111111111111111111111111111111111111111";
const S2: &str = "2222222222222222222222222222222222222222222222222222222222222222";

struct Fx {
    w: World,
    project: String,
    link: String,
    eli: String,
    ben: String,
}

/// A member with the project's issues and knowledge at `level`, and the email `name@example.com`.
fn member(w: &World, project: &str, name: &str, role: &str, level: &str) -> String {
    let who = person(name);
    let user = w.ok(&who, "users:ensure", json!({}));
    w.patch(Table::Users, user.as_str().unwrap(), json!({ "email": format!("{name}@example.com") }));
    let id = w.put(
        Table::Members,
        json!({ "workspaceId": w.ws, "userId": user, "name": who.name, "kind": "human", "role": role }),
    );
    w.put(
        Table::Grants,
        json!({ "workspaceId": w.ws, "memberId": id, "projectId": project, "perms": { "chat": "none",
            "issues": level, "docs": level, "boards": "none", "agents": "none" } }),
    );
    id
}

impl Fx {
    fn new(name: &str, secret: &str) -> Fx {
        let w = World::new(name);
        w.app.outbound.set_env(&[("ATLAS_PUBLIC_URL", OS), ("WHATS_TRUE_ORIGIN", TRUE), ("WHATS_TRUE_SECRET", secret)]);
        let project = w.ok(&w.owner, "projects:create", json!({ "workspaceId": w.ws, "name": "Cube Arena" }));
        let project = project.as_str().unwrap().to_owned();
        member(&w, &project, "bea", "admin", "edit");
        let eli = member(&w, &project, "eli", "member", "edit");
        let ben = member(&w, &project, "ben", "member", "none");
        let link = w.put(
            Table::WhatsTrueLinks,
            json!({ "workspaceId": w.ws, "projectId": project, "origin": TRUE, "productId": "prd_1",
                "remoteWorkspaceId": "ws_acme", "tokenId": "tok_1", "credential": "aXY.dGFn.Ym9keQ", "name": "Cube Arena",
                "slug": "cube-arena", "enabledBy": w.me }),
        );
        Fx { w, project, link, eli, ben }
    }

    /// whatsTrue.test.ts:312 event.
    fn event(&self, product: &str, kind: &str, record: Value) -> Value {
        let id = record["id"].as_str().unwrap().to_owned();
        let mut r = json!({ "url": format!("{TRUE}/app/p/cube-arena/stale/{id}"), "docId": "refunds",
            "docTitle": "Refunds", "tier": "support", "prs": [12] });
        r.as_object_mut().unwrap().extend(record.as_object().unwrap().clone());
        json!({ "id": format!("{kind}:{id}"), "type": kind, "at": now_ms(), "project": { "id": self.project },
            "product": { "id": product, "name": "Cube Arena", "slug": "cube-arena", "url": format!("{TRUE}/app/p/cube-arena") },
            "record": r })
    }

    async fn send(&self, event: &Value) -> (u16, Value) {
        self.signed(S1, now_ms(), &serde_json::to_string(event).unwrap()).await
    }

    /// whatsTrue.test.ts:300 signer: signed with `secret` at `at`, over `body`.
    async fn signed(&self, secret: &str, at: f64, body: &str) -> (u16, Value) {
        answer(&self.w.app, signed_request(secret, at, body)).await
    }

    fn issues(&self) -> Vec<Doc> {
        let eq = [("projectId", json!(self.project))];
        self.w.app.store.read(|r| Ok(take(r.scan(Table::Issues, &eq, Order::Asc, None)?, 100, |_| true))).unwrap()
    }

    fn issue(&self, id: &str) -> Doc {
        self.w.app.store.read(|r| r.get(Table::Issues, id)).unwrap().unwrap()
    }

    fn activity(&self, issue: &str) -> Vec<Doc> {
        let eq = [("issueId", json!(issue))];
        self.w
            .app
            .store
            .read(|r| Ok(take(r.scan(Table::IssueActivity, &eq, Order::Asc, None)?, 100, |_| true)))
            .unwrap()
    }
}

fn signed_request(secret: &str, at: f64, body: &str) -> HttpRequest<Body> {
    let ts = ((at / 1000.0).floor() as i64).to_string();
    let mut mac = Hmac::<Sha256>::new_from_slice(secret.as_bytes()).unwrap();
    mac.update(format!("{ts}.{body}").as_bytes());
    let signature = format!("sha256={}", hex::encode(mac.finalize().into_bytes()));
    HttpRequest::builder()
        .method("POST")
        .uri(EVENTS_PATH)
        .header("content-type", "application/json")
        .header("x-whats-true-timestamp", ts)
        .header("x-whats-true-signature", signature)
        .body(Body::from(body.to_owned()))
        .unwrap()
}

async fn answer(app: &Arc<App>, req: HttpRequest<Body>) -> (u16, Value) {
    let res = router().with_state(app.clone()).oneshot(req).await.unwrap();
    let status = res.status().as_u16();
    let bytes = axum::body::to_bytes(res.into_body(), usize::MAX).await.unwrap();
    (status, serde_json::from_slice(&bytes).unwrap_or(Value::Null))
}

// TS: hub/convex/http.ts:402-403. Fetch joins repeats, so even an identical signing header is refused.
#[tokio::test]
async fn events_reject_duplicate_signing_headers() {
    let f = Fx::new("wt-events-duplicate-headers", S1);
    let event = f.event("prd_1", "stale.opened", json!({ "id": "stl_1", "title": "Update Refunds" }));
    let body = event.to_string();
    for name in ["x-whats-true-timestamp", "x-whats-true-signature"] {
        let mut req = signed_request(S1, now_ms(), &body);
        let extra = req.headers()[name].clone();
        req.headers_mut().append(name, extra);
        assert_eq!(answer(&f.w.app, req).await, refuse(401, "unauthorized", "Bad signature"));
    }
    assert!(f.issues().is_empty());
    assert_eq!(f.send(&event).await.0, 200);
}

// TS: hub/convex/whatsTrue.test.ts:324-346.
#[tokio::test]
async fn a_stale_support_doc_opens_one_docs_issue_a_repeat_is_answered_the_same_and_approving_the_fix_closes_it() {
    let f = Fx::new("wt-events-support", S1);
    let opened = f.event(
        "prd_1",
        "stale.opened",
        json!({ "id": "stl_1", "title": "Update Refunds for Change refund window",
            "body": "Refunds may no longer be true.", "approvers": ["rohit@example.com"] }),
    );
    let first = f.send(&opened).await;
    assert_eq!(first.0, 200);
    let issue = &first.1["data"]["issue"];
    assert_eq!(first.1["ok"], true);
    assert_eq!(issue.as_object().unwrap().len(), 2);
    let key = issue["key"].as_str().unwrap();
    assert!(key.ends_with("-1") && key[..key.len() - 2].bytes().all(|b| b.is_ascii_uppercase()), "{key}");
    let url = issue["url"].as_str().unwrap();
    assert!(url.starts_with(&format!("{OS}/w/{}/p/{}/issues/", f.w.ws, f.project)), "{url}");
    assert_eq!(f.send(&opened).await, first);
    let issues = f.issues();
    assert_eq!(issues.len(), 1);
    let issue = &issues[0];
    assert_eq!(issue["title"], "Update Refunds for Change refund window");
    assert_eq!(issue["description"], "Refunds may no longer be true.");
    assert_eq!(issue["status"], "todo");
    assert_eq!(issue["labels"], json!(["docs"]));
    assert_eq!(issue["creatorId"], json!(f.w.me));
    assert!(issue.get("assigneeId").is_none());
    let id = str_of(issue, "_id");
    let lines: Vec<(Value, Value)> =
        f.activity(id).iter().map(|a| (a["source"]["name"].clone(), a["body"].clone())).collect();
    assert_eq!(lines, [(json!("what's true?"), json!("opened it: a doc may no longer be true"))]);

    let cleared = f.send(&f.event("prd_1", "stale.cleared", json!({ "id": "stl_1", "reason": "approved" }))).await;
    assert_eq!(cleared, (200, json!({ "ok": true, "data": { "moved": true } })));
    assert_eq!(f.issue(id)["status"], "done");
    let last = f.activity(id).pop().unwrap();
    assert_eq!(
        last["source"],
        json!({ "name": "what's true?", "url": format!("{TRUE}/app/p/cube-arena/stale/stl_1") })
    );
    assert_eq!(last["body"], "moved it from Todo to Done: the doc is true again");
    // A close for a record whose issue is already finished, or that never opened one, moves nothing.
    let moved_nothing = json!({ "ok": true, "data": { "moved": false } });
    assert_eq!(f.send(&f.event("prd_1", "stale.dismissed", json!({ "id": "stl_1" }))).await.1, moved_nothing);
    assert_eq!(f.send(&f.event("prd_1", "stale.cleared", json!({ "id": "stl_9" }))).await.1, moved_nothing);
}

// TS: hub/convex/whatsTrue.ts:642-645, issues.ts:597, hub/server/engine/runtime.ts:100-104.
#[tokio::test]
async fn an_event_description_is_truncated_before_nuls_are_removed() {
    let f = Fx::new("wt-events-description", S1);
    let prefix = "x".repeat(49_998);
    let event = f.event(
        "prd_1",
        "stale.opened",
        json!({ "id": "stl_1", "title": "Update Refunds", "body": format!("{prefix}\0!cut") }),
    );
    assert_eq!(f.send(&event).await.0, 200);
    let issues = f.issues();
    let description = issues[0]["description"].as_str().unwrap();
    assert_eq!(description.len(), 49_999);
    assert_eq!(description.strip_suffix('!').map(str::len), Some(prefix.len()));
    assert!(!description.contains('\0'));
}

// TS: hub/convex/whatsTrue.test.ts:348-361.
#[tokio::test]
async fn a_legal_question_goes_to_a_person_who_may_approve_legal_docs_never_to_an_agent_and_a_dismissal_cancels_it() {
    let f = Fx::new("wt-events-legal", S1);
    let legal = |id: &str, approvers: Value| {
        json!({ "id": id, "tier": "legal", "docTitle": "Privacy policy",
            "title": "Legal question: does a change affect Privacy policy?", "body": "**Does it?**", "approvers": approvers })
    };
    let listed = json!(["nobody@example.com", "ben@example.com", "eli@example.com"]);
    f.send(&f.event("prd_1", "stale.opened", legal("stl_2", listed))).await;
    f.send(&f.event("prd_1", "stale.opened", legal("stl_3", json!(["claude-code@laptop"])))).await;
    let issues = f.issues();
    let (with_eli, unassigned) = (&issues[0], &issues[1]);
    // Ben is listed first but cannot see the project's issues, so the question goes to Eli.
    assert_eq!(with_eli["labels"], json!(["docs", "legal"]));
    assert_eq!(with_eli["priority"], 2);
    assert_eq!(with_eli["assigneeId"], json!(f.eli));
    assert!(unassigned.get("assigneeId").is_none());
    f.send(&f.event("prd_1", "stale.dismissed", json!({ "id": "stl_2" }))).await;
    assert_eq!(f.issue(str_of(with_eli, "_id"))["status"], "canceled");
}

// TS: hub/convex/whatsTrue.test.ts:363-385, the route's part (verifyEvent itself: lib/tests.rs).
#[tokio::test]
async fn events_must_be_signed_recent_and_for_the_linked_product() {
    let f = Fx::new("wt-events-signed", &format!("{S1},{S2}"));
    let opened = f.event("prd_1", "stale.opened", json!({ "id": "stl_1", "title": "Update Refunds", "body": "" }));
    let text = serde_json::to_string(&opened).unwrap();
    let other = "3333333333333333333333333333333333333333333333333333333333333333";
    assert_eq!(f.signed(other, now_ms(), &text).await.0, 401);
    assert_eq!(f.signed(S1, now_ms() - 6.0 * 60_000.0, &text).await.0, 401);
    assert_eq!(f.signed(S1, now_ms(), &format!("{text} ")).await.0, 200);
    // During a rotation either secret is accepted.
    let fourth = f.event("prd_1", "stale.opened", json!({ "id": "stl_4", "title": "Update Refunds", "body": "" }));
    assert_eq!(f.signed(S2, now_ms(), &serde_json::to_string(&fourth).unwrap()).await.0, 200);
    let unlinked =
        f.send(&f.event("prd_other", "stale.opened", json!({ "id": "stl_5", "title": "x", "body": "" }))).await;
    assert_eq!(unlinked.1["ok"], false);
    assert_eq!(unlinked.1["error"]["code"], "not_linked");
    let mut mismatched = opened.clone();
    mismatched["id"] = json!("stale.opened:stl_other");
    assert_eq!(f.send(&mismatched).await.0, 400);
    let mut nowhere = opened.clone();
    nowhere["project"] = json!({ "id": "nope" });
    assert_eq!(f.send(&nowhere).await.0, 404);

    f.w.app.outbound.set_env(&[("ATLAS_PUBLIC_URL", OS), ("WHATS_TRUE_ORIGIN", TRUE), ("WHATS_TRUE_SECRET", "")]);
    assert_eq!(f.send(&opened).await.0, 404);
}

// TS: hub/convex/whatsTrue.test.ts:387-396.
#[tokio::test]
async fn issues_are_filed_by_an_owner_when_whoever_enabled_docs_can_no_longer_file_them() {
    let f = Fx::new("wt-events-filer", S1);
    f.w.patch(Table::WhatsTrueLinks, &f.link, json!({ "enabledBy": f.ben }));
    f.send(&f.event("prd_1", "stale.opened", json!({ "id": "stl_1", "title": "Update Refunds", "body": "" }))).await;
    assert_eq!(f.issues()[0]["creatorId"], json!(f.w.me));
}

// TS: http.ts:392-412 and lib/whatChanged.ts:90-103. The desktop sets nothing, so the route is not set up; an
// origin that is not https or a secret shorter than 32 bytes is not either. Then the body: too large by its
// length or its text, not JSON, and refusals that are not kept, so a retry is read again.
#[tokio::test]
async fn the_route_answers_as_todays_does_before_an_event_is_read() {
    let f = Fx::new("wt-events-route", S1);
    let opened = f.event("prd_1", "stale.opened", json!({ "id": "stl_1", "title": "Update Refunds", "body": "" }));
    let not_set_up = (
        404,
        json!({ "ok": false, "error": { "code": "not_configured", "message": "what's true? is not set up here" } }),
    );
    for env in [
        vec![],
        vec![("WHATS_TRUE_ORIGIN", TRUE)],
        vec![("WHATS_TRUE_ORIGIN", "http://true.krnl.studio"), ("WHATS_TRUE_SECRET", S1)],
        vec![("WHATS_TRUE_ORIGIN", "https://true.krnl.studio/"), ("WHATS_TRUE_SECRET", S1)],
        vec![("WHATS_TRUE_ORIGIN", TRUE), ("WHATS_TRUE_SECRET", "short")],
        vec![("WHATS_TRUE_ORIGIN", TRUE), ("WHATS_TRUE_SECRET", " , ")],
    ] {
        f.w.app.outbound.set_env(&env);
        assert_eq!(f.send(&opened).await, not_set_up, "{env:?}");
    }
    let (origin, secret) = (format!(" {TRUE} "), format!(" {S1} ,"));
    f.w.app.outbound.set_env(&[("WHATS_TRUE_ORIGIN", origin.as_str()), ("WHATS_TRUE_SECRET", secret.as_str())]);
    let too_large = (413, json!({ "ok": false, "error": { "code": "too_large", "message": "Too large" } }));
    let big = HttpRequest::builder()
        .method("POST")
        .uri(EVENTS_PATH)
        .header("content-length", "1000001")
        .body(Body::from("x".repeat(1_000_001)))
        .unwrap();
    assert_eq!(answer(&f.w.app, big).await, too_large);
    assert_eq!(f.signed(S1, now_ms(), &"x".repeat(1_000_001)).await, too_large);
    // A million UTF-16 units in three million bytes is not too large.
    let wide = "\u{2028}".repeat(1_000_000);
    assert_eq!(f.signed(S1, now_ms(), &wide).await.0, 400);
    assert_eq!(
        f.signed(S1, now_ms(), "{").await,
        (400, json!({ "ok": false, "error": { "code": "bad_request", "message": "Body must be JSON" } }))
    );
    for event in [json!([]), json!("stale.opened"), json!({ "id": "stale.opened:stl_1" })] {
        let (status, body) = f.send(&event).await;
        assert_eq!((status, &body["error"]["message"]), (400, &json!("Not an event KRNL OS reads")), "{event}");
    }
    let untitled = f.event("prd_1", "stale.opened", json!({ "id": "stl_1", "title": "", "body": "" }));
    assert_eq!(f.send(&untitled).await.1["error"]["message"], "An opened record needs a title");
    // The record could still be opened: a refusal is not kept.
    assert_eq!(f.send(&opened).await.0, 200);
    assert_eq!(f.issues().len(), 1);
    // Other methods, and other paths under it, are no route; a trailing slash is the route.
    let get = HttpRequest::builder().method("GET").uri(EVENTS_PATH).body(Body::empty()).unwrap();
    assert_eq!(answer(&f.w.app, get).await, (404, json!({ "error": "not_found" })));
    let under = HttpRequest::builder().method("POST").uri(format!("{EVENTS_PATH}/more")).body(Body::empty()).unwrap();
    assert_eq!(answer(&f.w.app, under).await, (404, json!({ "error": "not_found" })));
    let slashed = HttpRequest::builder().method("POST").uri(format!("{EVENTS_PATH}//")).body(Body::empty()).unwrap();
    assert_eq!(answer(&f.w.app, slashed).await.0, 401);
}

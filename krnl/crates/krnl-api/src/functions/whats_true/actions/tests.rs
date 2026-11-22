//! The Docs page's actions, as whatsTrue.test.ts runs them: asha (Rohit here) owns the workspace, bea is an
//! admin, eli can edit the project's knowledge and ben cannot see it. What's true? is the stand-in, reached
//! through the outbound route table; a test that seals sets the key whatsTrue.test.ts sets in its `env()`.

use std::sync::Arc;

use serde_json::json;

use super::*;
use crate::functions::whats_true::lib::TestKey;
use crate::functions::whats_true::standin::{Standin, TRUE};
use crate::functions::world::{person, World};
use crate::outbound::{Response, Routes};
use crate::Identity;

struct Fx {
    w: World,
    project: String,
    bea: Identity,
    eli: Identity,
    ben: Identity,
    standin: Standin,
    routes: Arc<Routes>,
}

fn member(w: &World, project: &str, name: &str, role: &str, level: &str) -> Identity {
    let who = person(name);
    let user = w.ok(&who, "users:ensure", json!({}));
    let id = w.put(
        Table::Members,
        json!({ "workspaceId": w.ws, "userId": user, "name": who.name, "kind": "human", "role": role }),
    );
    w.put(
        Table::Grants,
        json!({ "workspaceId": w.ws, "memberId": id, "projectId": project, "perms": { "chat": "none",
            "issues": level, "docs": level, "boards": "none", "agents": "none" } }),
    );
    who
}

impl Fx {
    fn new(name: &str) -> Fx {
        let w = World::new(name);
        let project = w.ok(&w.owner, "projects:create", json!({ "workspaceId": w.ws, "name": "Cube Arena" }));
        let project = project.as_str().unwrap().to_owned();
        let bea = member(&w, &project, "bea", "admin", "edit");
        let eli = member(&w, &project, "eli", "member", "edit");
        let ben = member(&w, &project, "ben", "member", "none");
        let standin = Standin::default();
        let routes = w.app.outbound.route(standin.routes());
        Fx { w, project, bea, eli, ben, standin, routes }
    }

    fn call(&self, who: &Identity, path: &str, extra: Value) -> AppResult<Value> {
        let mut a = json!({ "projectId": self.project });
        a.as_object_mut().unwrap().extend(fields(extra));
        self.w.call(who, path, a)
    }

    fn owner(&self, path: &str, extra: Value) -> AppResult<Value> {
        self.call(&self.w.owner, path, extra)
    }

    fn link(&self) -> Option<Doc> {
        self.w.app.store.read(|r| link_of(r, &self.w.ws, &self.project).map_err(anyhow::Error::from)).unwrap()
    }

    fn project_row(&self) -> Doc {
        self.w.app.store.read(|r| r.get(Table::Projects, &self.project)).unwrap().unwrap()
    }

    /// A link as an export carries it: no credential and no tokenId (purge.ts:316-318).
    fn imported(&self) -> String {
        self.w.put(
            Table::WhatsTrueLinks,
            json!({ "workspaceId": self.w.ws, "projectId": self.project, "origin": TRUE, "productId": "prd_1",
                "remoteWorkspaceId": "ws_acme", "name": "Cube Arena", "slug": "cube-arena", "enabledBy": self.w.me }),
        )
    }
}

fn data(result: AppResult<Value>) -> Value {
    result.unwrap_err().to_result()["errorData"].clone()
}

fn code(result: AppResult<Value>) -> Value {
    data(result)["code"].clone()
}

fn said(code: &str, message: &str) -> Value {
    json!({ "code": code, "message": message })
}

fn no_key() -> Value {
    said("not_configured", "what's true? encryption is not configured on this KRNL OS")
}

fn token_like(c: char) -> String {
    format!("wt_{}", c.to_string().repeat(64))
}

// TS: hub/convex/whatsTrue.test.ts:131-137. With no key (the desktop's state, D5) nothing can be linked; with
// one, Enable docs still stops at provisioning, which the desktop does not have (D4).
#[test]
fn a_server_without_a_sealing_key_offers_no_way_to_link_docs_and_refuses_one() {
    let f = Fx::new("wt-no-key");
    let status =
        |available: bool| json!({ "product": null, "canManage": true, "available": available, "provisioning": null });
    assert_eq!(f.owner("whatsTrue:status", json!({})).unwrap(), status(false));
    assert_eq!(data(f.owner("whatsTrue:enable", json!({ "workspaceId": "ws_acme" }))), no_key());
    let product = f.standin.add_product("Docs", "docs-site");
    let token = f.standin.add_token(&product);
    assert_eq!(data(f.owner("whatsTrue:link", json!({ "origin": TRUE, "token": token }))), no_key());
    assert_eq!(data(f.owner("whatsTrue:products", json!({}))), said("not_configured", messages::NOT_CONFIGURED));
    assert!(f.routes.seen().is_empty());
    assert!(f.project_row().get("whatsTrueLease").is_none());

    let _key = TestKey::set();
    assert_eq!(f.owner("whatsTrue:status", json!({})).unwrap(), status(true));
    assert_eq!(
        data(f.owner("whatsTrue:enable", json!({ "workspaceId": "ws_acme" }))),
        said("not_configured", messages::NOT_CONFIGURED)
    );
    assert_eq!(data(f.owner("whatsTrue:products", json!({}))), said("not_configured", messages::NOT_CONFIGURED));
    // The change held the project's lease and gave it back.
    assert!(f.project_row().get("whatsTrueLease").is_none());
    assert!(f.routes.seen().is_empty());
    assert!(f.link().is_none());
}

#[test]
fn a_native_profile_can_seal_but_provisioning_remains_disabled() {
    let f = Fx::new("wt-local-key");
    f.w.app
        .store
        .write(|w| crate::functions::doc_content::tests::activate_shared_baseline(w, &f.w.ws, None, [], [5; 32]))
        .unwrap();
    assert_eq!(
        f.owner("whatsTrue:status", json!({})).unwrap(),
        json!({ "product": null, "canManage": true, "available": true, "provisioning": null })
    );
    for path in ["whatsTrue:enable", "whatsTrue:products"] {
        let args = if path == "whatsTrue:enable" { json!({"workspaceId":"ws_acme"}) } else { json!({}) };
        assert_eq!(data(f.owner(path, args)), said("not_configured", messages::NOT_CONFIGURED));
    }
    assert!(f.project_row().get("whatsTrueLease").is_none());
    assert!(f.routes.seen().is_empty());
    assert!(f.link().is_none());
}

// TS: hub/convex/whatsTrue.test.ts:139-153.
#[test]
fn only_an_owner_or_admin_links_docs_and_someone_who_cannot_see_the_knowledge_sees_nothing() {
    let f = Fx::new("wt-manage");
    let _key = TestKey::set();
    for (path, extra) in [
        ("whatsTrue:enable", json!({ "workspaceId": "ws_acme" })),
        ("whatsTrue:products", json!({})),
        ("whatsTrue:link", json!({ "origin": TRUE, "token": token_like('a') })),
        ("whatsTrue:unlink", json!({})),
    ] {
        assert_eq!(data(f.call(&f.eli, path, extra)), said("forbidden", MANAGE), "{path}");
    }
    assert_eq!(code(f.call(&f.ben, "whatsTrue:status", json!({}))), "forbidden");
    assert_eq!(code(f.call(&f.ben, "whatsTrue:overview", json!({}))), "forbidden");
    // Nothing was asked of what's true?.
    assert!(f.routes.seen().is_empty());
    // An admin may.
    assert_eq!(f.call(&f.bea, "whatsTrue:unlink", json!({})).unwrap(), json!({ "revoked": false, "notice": null }));
}

// TS: hub/convex/whatsTrue.test.ts:187-200.
#[test]
fn a_self_hosted_whats_true_links_with_a_token_for_one_product_and_a_token_it_does_not_accept_is_refused() {
    let f = Fx::new("wt-link");
    let _key = TestKey::set();
    let product = f.standin.add_product("Docs", "docs-site");
    let token = f.standin.add_token(&product);
    let link = |origin: &str, token: &str| f.owner("whatsTrue:link", json!({ "origin": origin, "token": token }));
    assert_eq!(code(link(TRUE, "not a token")), "bad_request");
    assert_eq!(code(link("https://evil.example", &token)), "origin_not_approved");
    assert_eq!(code(link(TRUE, &token_like('0'))), "token_rejected");
    assert_eq!(
        link(&format!("{TRUE}/"), &token).unwrap(),
        json!({ "name": "Docs", "appUrl": format!("{TRUE}/app/p/docs-site") })
    );
    let saved = f.link().unwrap();
    assert_eq!((&saved["productId"], &saved["slug"]), (&json!(product), &json!("docs-site")));
    assert!(saved.get("tokenId").is_none());
    assert_eq!((&saved["origin"], &saved["name"], &saved["enabledBy"]), (&json!(TRUE), &json!("Docs"), &json!(f.w.me)));
    assert_eq!((&saved["workspaceId"], &saved["projectId"]), (&json!(f.w.ws), &json!(f.project)));
    assert!(saved.get("credential").is_none());
    assert_eq!(f.w.app.store.read(|r| Ok(lib::open_local(&f.w.app, r, &saved)?)).unwrap(), token);
    assert_eq!(f.owner("whatsTrue:status", json!({})).unwrap()["product"]["provisioned"], json!(false));
    assert_eq!(code(link(TRUE, &token)), "conflict");
    // Only the two links that got as far as asking were sent, each one command.
    assert_eq!(f.standin.commands(), ["workspace.get", "workspace.get"]);
    assert!(f.project_row().get("whatsTrueLease").is_none());
}

// TS: whatsTrue.ts:358-367. What a token's answer must say before it is linked.
#[test]
fn a_token_must_answer_for_exactly_one_product_with_an_address() {
    let f = Fx::new("wt-link-shape");
    let _key = TestKey::set();
    let token = token_like('a');
    let answering = |value: Value| {
        f.w.app.outbound.route(Routes::new().on("", move |_| Ok(Response::of_json(200, &value))));
        f.owner("whatsTrue:link", json!({ "origin": TRUE, "token": token }))
    };
    let product = |p: Value| json!({ "ok": true, "data": { "products": [p] } });
    let other = said("token_scope", messages::TOKEN_OTHER_PRODUCT);
    for answer in [
        json!({ "ok": true }),
        json!({ "ok": true, "data": { "products": [] } }),
        json!({ "ok": true, "data": { "products": [{ "id": "a", "name": "A", "slug": "aa" }, { "id": "b", "name": "B", "slug": "bb" }] } }),
        product(json!(null)),
        product(json!({ "id": 5, "name": "A", "slug": "aa" })),
        product(json!({ "id": "a", "name": "A", "slug": "Not a slug" })),
    ] {
        assert_eq!(data(answering(answer.clone())), other, "{answer}");
    }
    assert_eq!(
        data(answering(json!({ "ok": false, "error": { "code": "limit", "message": "Too many products" } }))),
        said("service_error", "what's true? could not link this product: Too many products")
    );
    assert_eq!(
        data(answering(json!({ "ok": false, "error": { "code": "unauthorized", "message": "No" } }))),
        said("token_rejected", messages::TOKEN_REJECTED)
    );
    assert!(f.link().is_none());
    // A name that is only white space is the address; an id is cut to 200 characters.
    let id = "i".repeat(250);
    let made = answering(product(json!({ "id": id, "name": " \n ", "slug": "guide", "extra": 1 }))).unwrap();
    assert_eq!(made, json!({ "name": "guide", "appUrl": format!("{TRUE}/app/p/guide") }));
    assert_eq!(f.link().unwrap()["productId"], json!("i".repeat(200)));
}

// TS: hub/convex/whatsTrue.test.ts:202-246.
#[test]
fn the_docs_page_reads_health_by_tier_open_stale_records_with_reasons_and_docs_due_with_the_token() {
    let f = Fx::new("wt-overview");
    let _key = TestKey::set();
    let product = f.standin.add_product("Cube Arena", "cube-arena");
    let token = f.standin.add_token(&product);
    f.owner("whatsTrue:link", json!({ "origin": TRUE, "token": token })).unwrap();
    let soon = to_iso_string(now_ms() + 5.0 * 86_400_000.0).unwrap()[..10].to_owned();
    {
        let mut s = f.standin.state();
        let shown = s.products.iter_mut().find(|p| p["id"] == product.as_str()).unwrap();
        shown["repo"] = json!("acme/cube");
        shown["enforced"] = json!(true);
        s.docs.insert(
            product.clone(),
            vec![
                json!({ "docId": "refunds", "title": "Refunds", "tier": "support", "status": "published", "due": "2020-01-01" }),
                json!({ "docId": "privacy", "title": "Privacy policy", "tier": "legal", "status": "published", "due": soon }),
                json!({ "docId": "faq", "title": "FAQ", "tier": "support", "status": "published", "due": null }),
                json!({ "docId": "draft", "title": "Draft", "tier": "support", "status": "draft", "due": null }),
            ],
        );
        s.records.insert(
            product.clone(),
            vec![
                json!({ "id": "stl_1", "docId": "refunds", "docTitle": "Refunds", "tier": "support", "status": "open",
                    "openedAt": 1, "krnlIssue": { "key": "CA-1", "url": "https://os.example/i" }, "reasons": [
                        { "kind": "paths", "pr": 12, "title": "Change refund window", "files": ["app/billing.ts"] },
                        { "kind": "fact", "key": "refund_days", "was": { "value": "14" },
                          "now": { "value": "30", "status": "active" }, "pr": 12 }] }),
                json!({ "id": "stl_0", "docId": "faq", "docTitle": "FAQ", "tier": "support", "status": "cleared",
                    "openedAt": 0, "krnlIssue": null, "reasons": [] }),
            ],
        );
        s.calls.clear();
    }
    let seen = f.call(&f.eli, "whatsTrue:overview", json!({})).unwrap();
    let app = format!("{TRUE}/app/p/cube-arena");
    assert_eq!(
        seen["product"],
        json!({ "name": "Cube Arena", "appUrl": app, "repo": "acme/cube", "enforced": true, "indexedAt": null, "indexError": null })
    );
    assert_eq!(
        seen["tiers"],
        json!([
            { "tier": "legal", "published": 1, "stale": 0, "overdue": 0 },
            { "tier": "support", "published": 2, "stale": 1, "overdue": 1 },
        ])
    );
    assert_eq!(
        seen["stale"],
        json!([{
            "id": "stl_1",
            "docTitle": "Refunds",
            "tier": "support",
            "status": "open",
            "openedAt": 1,
            "url": format!("{app}/stale/stl_1"),
            "issue": { "key": "CA-1", "url": "https://os.example/i" },
            "reasons": ["PR 12, \"Change refund window\", changed app/billing.ts", "refund_days changed from \"14\" to \"30\" in PR 12"],
        }])
    );
    assert_eq!(
        seen["due"],
        json!([
            { "docId": "refunds", "title": "Refunds", "tier": "support", "due": "2020-01-01", "url": format!("{app}/docs/refunds") },
            { "docId": "privacy", "title": "Privacy policy", "tier": "legal", "due": soon, "url": format!("{app}/legal/privacy") },
        ])
    );
    let mut commands = f.standin.commands();
    commands.sort();
    assert_eq!(commands, ["docs.list", "stale.list", "workspace.get"]);
    let stale = f.standin.state().calls.iter().find(|(c, _)| c == "stale.list").unwrap().1.clone();
    assert_eq!(stale, json!({ "status": "active", "limit": 100 }));

    // A token what's true? no longer accepts says so, in KRNL OS's words.
    for t in &mut f.standin.state().tokens {
        t.2 = true;
    }
    assert_eq!(code(f.call(&f.eli, "whatsTrue:overview", json!({}))), "token_rejected");
}

// TS: whatsTrue.ts:416-424 reasonLine, and the overview's own refusals (:472-473).
#[test]
fn every_reason_reads_as_a_line_and_a_refused_read_says_what_whats_true_said() {
    let line = |r: Value| reason_line(&r).unwrap();
    let files: Vec<String> = (1..=7).map(|n| format!("f{n}.ts")).collect();
    assert_eq!(
        line(json!({ "kind": "paths", "pr": 3, "title": "T", "files": files })),
        "PR 3, \"T\", changed f1.ts, f2.ts, f3.ts, f4.ts, f5.ts and 2 more"
    );
    assert_eq!(line(json!({ "kind": "paths", "title": "T", "files": [null, 1] })), "PR undefined, \"T\", changed , 1");
    assert_eq!(
        line(json!({ "kind": "features", "pr": 4, "title": "T", "labels": ["a", "b"] })),
        "PR 4, \"T\", is labelled a, b"
    );
    assert_eq!(
        line(
            json!({ "kind": "fact", "key": "plan", "was": null, "now": { "value": "Pro", "status": "retired" }, "pr": null })
        ),
        "plan changed to \"Pro\" (retired)"
    );
    assert_eq!(
        line(json!({ "kind": "fact", "key": "plan", "was": { "value": "Pro" }, "now": null, "pr": 0 })),
        "plan changed from \"Pro\" and was removed"
    );
    assert_eq!(
        line(json!({ "kind": "fact", "key": "plan", "was": "x" })),
        "plan changed from \"undefined\" and was removed"
    );
    assert_eq!(line(json!({ "kind": "age", "due": "2026-01-01" })), "It was due for review on 2026-01-01");
    for other in [json!({ "kind": "new" }), json!({}), json!(5), json!("paths")] {
        assert_eq!(line(other), "Something it depends on changed");
    }
    for thrown in [json!(null), json!({ "kind": "paths", "files": "a.ts" }), json!({ "kind": "features" })] {
        assert!(matches!(reason_line(&thrown), Err(AppError::Internal(_))), "{thrown}");
    }

    let f = Fx::new("wt-overview-refused");
    let _key = TestKey::set();
    let product = f.standin.add_product("Cube Arena", "cube-arena");
    let token = f.standin.add_token(&product);
    f.owner("whatsTrue:link", json!({ "origin": TRUE, "token": token })).unwrap();
    let answering = |answer: Value| {
        f.w.app.outbound.route(Routes::new().on("", move |_| Ok(Response::of_json(200, &answer))));
        f.owner("whatsTrue:overview", json!({}))
    };
    assert_eq!(
        data(answering(json!({ "ok": false, "error": { "code": "limit", "message": "Slow down" } }))),
        said("service_error", "what's true?: Slow down")
    );
    // An answer with no data, or a list that is not one, is a server error.
    for answer in [
        json!({ "ok": true }),
        json!({ "ok": true, "data": { "docs": "x" } }),
        json!({ "ok": true, "data": { "records": [null] } }),
    ] {
        assert!(matches!(answering(answer.clone()), Err(AppError::Internal(_))), "{answer}");
    }
    // A stale record whose issue has more than a key and a url fails the overview's returns validator.
    let odd = json!({ "ok": true, "data": { "records": [{ "id": "stl_1", "docTitle": "R", "tier": "support", "status": "open",
        "openedAt": 1, "krnlIssue": { "key": "CA-1", "url": "u", "extra": 1 } }] } });
    assert!(matches!(answering(odd), Err(AppError::Internal(_))));
    let empty = answering(json!({ "ok": true, "data": {} })).unwrap();
    assert_eq!(
        empty,
        json!({ "product": { "name": "Cube Arena", "appUrl": format!("{TRUE}/app/p/cube-arena"), "repo": "", "enforced": null,
            "indexedAt": null, "indexError": null }, "tiers": [], "stale": [], "due": [] })
    );
    // The stand-in heard only the link: every read since went to the routes above.
    assert_eq!(f.standin.commands(), ["workspace.get"]);
}

// D6 (krnl/DECISIONS.md): a link an import brought has no credential. The Docs page shows it, it cannot be
// read, and unlinking it asks nothing of what's true?, which is what lets its project go (m-df-link).
#[test]
fn a_link_an_import_brought_is_shown_cannot_be_read_and_unlinks_offline() {
    let f = Fx::new("wt-imported");
    f.imported();
    assert_eq!(
        f.owner("whatsTrue:status", json!({})).unwrap()["product"],
        json!({ "name": "Cube Arena", "slug": "cube-arena", "appUrl": format!("{TRUE}/app/p/cube-arena"), "provisioned": false })
    );
    assert_eq!(data(f.call(&f.eli, "whatsTrue:overview", json!({}))), no_key());
    {
        let _key = TestKey::set();
        assert_eq!(data(f.call(&f.eli, "whatsTrue:overview", json!({}))), no_key());
        assert_eq!(
            data(f.owner("whatsTrue:link", json!({ "origin": TRUE, "token": token_like('a') }))),
            said("conflict", LINKED)
        );
    }
    assert_eq!(
        f.owner("whatsTrue:unlink", json!({})).unwrap(),
        json!({ "revoked": false, "notice": messages::NOT_REVOKED })
    );
    assert!(f.link().is_none());
    assert!(f.project_row().get("whatsTrueLease").is_none());
    assert_eq!(f.owner("whatsTrue:unlink", json!({})).unwrap(), json!({ "revoked": false, "notice": null }));
    assert_eq!(
        data(f.call(&f.eli, "whatsTrue:overview", json!({}))),
        said("not_found", "Docs are not linked to this project")
    );
    assert!(f.routes.seen().is_empty());
}

// TS: whatsTrue.ts:89-178. One change to a project's link at a time: a lease another change holds turns a
// change away until it runs out, and each check of it is the TS one.
#[test]
fn one_change_to_a_link_at_a_time() {
    let f = Fx::new("wt-lease");
    let link = f.imported();
    let lease = |id: &str, until: f64| {
        f.w.patch(Table::Projects, &f.project, json!({ "whatsTrueLease": { "id": id, "until": until } }))
    };
    lease("another", now_ms() + 60_000.0);
    assert_eq!(data(f.owner("whatsTrue:unlink", json!({}))), said("conflict", BUSY));
    {
        let _key = TestKey::set();
        assert_eq!(
            data(f.owner("whatsTrue:enable", json!({ "workspaceId": "ws_acme", "productId": "prd_1" }))),
            said("conflict", BUSY)
        );
    }
    assert_eq!(f.project_row()["whatsTrueLease"]["id"], "another");
    assert!(f.link().is_some());

    let ctx = Ctx::new(&f.w.app, &f.w.owner);
    let read = |run: &dyn Fn(&Read) -> AppResult<()>| f.w.app.store.read(|r| Ok(run(r))).unwrap();
    let write = |run: &dyn Fn(&Write) -> AppResult<()>| {
        f.w.app.store.write(|w| run(w).map_err(anyhow::Error::from)).map_err(crate::rpc::app_error)
    };
    // `proceed` wants a minute left for what comes next; `save` only that the lease has not run out.
    lease("mine", now_ms() + 59_000.0);
    assert_eq!(data(read(&|r| proceed(&ctx, r, &f.project, "mine")).map(|_| Value::Null)), said("conflict", BUSY));
    lease("mine", now_ms() + 120_000.0);
    read(&|r| proceed(&ctx, r, &f.project, "mine")).unwrap();
    assert_eq!(data(read(&|r| proceed(&ctx, r, &f.project, "other")).map(|_| Value::Null)), said("conflict", BUSY));
    assert_eq!(
        data(write(&|w| save(&ctx, w, &f.project, "other", false, None)).map(|_| Value::Null)),
        said("conflict", BUSY)
    );
    lease("mine", now_ms() - 1.0);
    assert_eq!(
        data(write(&|w| save(&ctx, w, &f.project, "mine", false, None)).map(|_| Value::Null)),
        said("conflict", BUSY)
    );
    assert_eq!(data(read(&|r| proceed(&ctx, r, &f.project, "mine")).map(|_| Value::Null)), said("conflict", BUSY));
    // A release lets go of its own lease only.
    write(&|w| release(w, &f.project, "other")).unwrap();
    assert_eq!(f.project_row()["whatsTrueLease"]["id"], "mine");
    // A lease that ran out is taken over.
    assert_eq!(f.owner("whatsTrue:unlink", json!({})).unwrap()["revoked"], json!(false));
    assert!(f.w.app.store.read(|r| r.get(Table::WhatsTrueLinks, &link)).unwrap().is_none());
    assert!(f.project_row().get("whatsTrueLease").is_none());
    // An eleventh link of a project, from before, stays until the next save.
    for _ in 0..11 {
        f.imported();
    }
    lease("mine", now_ms() + 120_000.0);
    write(&|w| save(&ctx, w, &f.project, "mine", false, None)).unwrap();
    assert_eq!(f.w.app.store.read(|r| r.count(Table::WhatsTrueLinks, &[])).unwrap(), 1);
}

// TS: whatsTrue.ts:292-310. Enable docs checks what it is given, in order, before it claims anything.
#[test]
fn enable_checks_what_it_is_given_before_anything_is_claimed() {
    let f = Fx::new("wt-enable");
    let _key = TestKey::set();
    let enable = |extra: Value| {
        let mut a = json!({ "workspaceId": "ws_acme" });
        a.as_object_mut().unwrap().extend(fields(extra));
        f.owner("whatsTrue:enable", a)
    };
    assert_eq!(data(f.call(&f.eli, "whatsTrue:enable", json!({ "workspaceId": " " }))), said("forbidden", MANAGE));
    let choose = said("bad_request", "Choose a what's true? workspace and product");
    for extra in [
        json!({ "workspaceId": " \n" }),
        json!({ "workspaceId": "w".repeat(201), "slug": "Bad" }),
        json!({ "productId": "" }),
        json!({ "productId": " " }),
        json!({ "productId": "p".repeat(201) }),
    ] {
        assert_eq!(data(enable(extra.clone())), choose, "{extra}");
    }
    let address = said(
        "bad_request",
        "An address is 2 to 60 lowercase letters, numbers and hyphens, and starts with a letter or number",
    );
    for slug in ["Not a slug", "a", &"a".repeat(61), "-ab"] {
        assert_eq!(data(enable(json!({ "slug": slug, "name": " " }))), address, "{slug}");
    }
    assert_eq!(data(enable(json!({ "name": " \n\t " }))), said("bad_request", "Name the product"));
    f.w.patch(Table::Projects, &f.project, json!({ "name": " \u{a0} " }));
    assert_eq!(data(enable(json!({ "name": " " }))), said("bad_request", "Name the project first"));
    f.w.patch(Table::Projects, &f.project, json!({ "name": "Cube Arena" }));
    assert!(matches!(enable(json!({ "productId": null })), Err(AppError::BadArgs(_))));
    assert!(f.project_row().get("whatsTrueLease").is_none());
    // A project with docs linked enables again only for its own product.
    f.imported();
    for extra in [json!({}), json!({ "productId": "prd_2" })] {
        assert_eq!(data(enable(extra)), said("conflict", LINKED));
    }
    assert_eq!(data(enable(json!({ "productId": "prd_1" }))), said("not_configured", messages::NOT_CONFIGURED));
    assert!(f.project_row().get("whatsTrueLease").is_none());
    assert!(f.routes.seen().is_empty());
}

// TS: whatsTrue.ts:245-253 fit.
#[test]
fn a_name_is_fitted_to_its_length_without_breaking_a_character() {
    assert_eq!(fit("  Cube \n\t\u{3000} Arena  ", 100), "Cube Arena");
    assert_eq!(fit("ab cd", 3), "ab");
    assert_eq!(fit("a😀b", 2), "a");
    assert_eq!(fit("a😀b", 3), "a😀");
    assert_eq!(fit(" \u{feff} ", 100), "");
}

#[test]
fn credential_stays_local_across_restart_and_the_peer_can_configure_its_own() {
    use krnl_store::{sign_in, Store};

    let mut f = Fx::new("wt-device-credential");
    let _key = TestKey::set();
    let product = f.standin.add_product("Docs", "docs-site");
    let token = f.standin.add_token(&product);
    f.owner("whatsTrue:link", json!({"origin":TRUE,"token":token})).unwrap();
    let link = f.link().unwrap();
    f.w.app
        .store
        .write(|w| {
            Ok(w.conn().execute(
                "update productCredentials set tokenId = 'local-token-id-fixture' where integration = 'docs' and ownerId = ?1",
                [str_of(&link, "_id")],
            )?)
        })
        .unwrap();
    let exported =
        f.w.ok(&f.w.owner, "exports:page", json!({"workspaceId":f.w.ws,"table":"whatsTrueLinks","cursor":null}));
    assert!(exported["rows"].as_array().unwrap().iter().any(|row| row["_id"] == link["_id"]));
    let exported = exported.to_string();
    assert!(!exported.contains(&token) && !exported.contains("local-token-id-fixture"));

    let peer = Fx::new("wt-peer-credential");
    let (ops, _) = f.w.app.store.ops_since(0, 10_000).unwrap();
    assert!(ops
        .iter()
        .filter(|op| op.table == Table::WhatsTrueLinks.number())
        .all(|op| !matches!(op.field.as_str(), "credential" | "tokenId")));
    peer.w.app.store.write(|w| w.apply(&ops)).unwrap();
    let view = peer
        .w
        .app
        .store
        .read(|r| {
            let saved = r.get(Table::WhatsTrueLinks, str_of(&link, "_id"))?.unwrap();
            assert_eq!(saved["name"], "Docs");
            Ok(lib::open_local(&peer.w.app, r, &saved).unwrap_err().to_result()["errorData"].clone())
        })
        .unwrap();
    assert_eq!(view, said("not_configured", "Configure this what's true? link on this device"));
    let sign_in::Binding::Bound { user_id, .. } =
        f.w.app.store.read(|r| sign_in::bound_user(r, &f.w.owner.token_identifier)).unwrap()
    else {
        panic!("missing fixture identity")
    };
    let peer_owner = person("peer-owner");
    peer.w.app.store.write(|w| sign_in::bind(w, &peer_owner.token_identifier, &user_id, sign_in::Via::Sync)).unwrap();
    peer.w.app.outbound.route(f.standin.routes());
    let other_token = f.standin.add_token(&product);
    peer.w.ok(
        &peer_owner,
        "whatsTrue:link",
        json!({
            "projectId":f.project,"origin":TRUE,"token":other_token
        }),
    );
    let [home_token, peer_token] =
        [&f.w, &peer.w].map(|world| world.app.store.read(|r| Ok(lib::open_local(&world.app, r, &link)?)).unwrap());
    assert_eq!(home_token, token);
    assert_eq!(peer_token, other_token);

    let path = f.w.app.store.path().to_owned();
    let owner = f.w.owner.clone();
    drop(f.w.app);
    f.w.app = Arc::new(App::new(Store::open(&path, &[6; 32]).unwrap(), owner, None));
    f.w.app.outbound.route(f.standin.routes());
    assert_eq!(f.owner("whatsTrue:overview", json!({})).unwrap()["product"]["name"], "Docs");
    assert!(f.w.app.store.read(|r| Ok(lib::is_configured(&f.w.app, r, &link)?)).unwrap());
    f.owner("whatsTrue:unlink", json!({})).unwrap();
    assert!(f.link().is_none());
    let remaining = f
        .w
        .app
        .store
        .read(|r| Ok(r.conn().query_row("select count(*) from productCredentials", [], |row| row.get::<_, u32>(0))?))
        .unwrap();
    assert_eq!(remaining, 0);
}

#[test]
fn a_link_arriving_during_the_first_outbound_call_is_never_replaced() {
    let f = Fx::new("wt-arriving-link");
    let _key = TestKey::set();
    let app = Arc::downgrade(&f.w.app);
    let doc = json!({"workspaceId": f.w.ws, "projectId": f.project, "origin": TRUE,
        "productId": "other-product", "name": "Peer docs", "slug": "peer-docs", "credentialMode": "device",
        "enabledBy": f.w.me});
    f.w.app.outbound.route(Routes::new().on(&format!("POST {TRUE}"), move |_| {
        app.upgrade().unwrap().store.write(|w| w.insert(Table::WhatsTrueLinks, fields(doc.clone()))).unwrap();
        Ok(Response::of_json(
            200,
            &json!({"ok":true,"data":{"products":[
                {"id":"my-product","name":"My docs","slug":"my-docs"}
            ]}}),
        ))
    }));
    let result = f.owner("whatsTrue:link", json!({"origin":TRUE,"token":token_like('a')}));
    assert_eq!(data(result), said("conflict", LINKED));
    assert_eq!(f.link().unwrap()["productId"], "other-product");
}

#[test]
fn overview_reseals_a_legacy_credential_with_an_unpadded_key_before_restart() {
    use base64::Engine as _;
    use krnl_store::Store;

    let mut f = Fx::new("wt-legacy-reseal");
    let project = f.standin.add_product("Migrated Docs", "migrated-docs");
    let token = f.standin.add_token(&project);
    let key = [29; 32];
    let credential = lib::seal_legacy_fixture(key, &token, &f.project).unwrap();
    f.w.put(
        Table::WhatsTrueLinks,
        json!({"workspaceId": f.w.ws, "projectId": f.project,
        "origin": TRUE, "productId": project, "name": "Migrated Docs", "slug": "migrated-docs",
        "enabledBy": f.w.me, "credential": credential, "tokenId":"legacy-id"}),
    );
    f.w.app
        .store
        .write(|w| {
            w.conn().execute_batch(
                "drop trigger productCredentials_deletedDocsLink;
             drop trigger productCredentials_deletedProject;
             drop table productCredentials;
             drop table productSealingKey;
             delete from migrations where name in (
                'whats_true/002-local-product-credentials', 'whats_true/003-keep-legacy-release-reader'
             );",
            )?;
            Ok(())
        })
        .unwrap();
    let path = f.w.app.store.path().to_owned();
    let owner = f.w.owner.clone();
    drop(f.w.app);
    f.w.app = Arc::new(App::new(Store::open(&path, &[6; 32]).unwrap(), owner.clone(), None));
    f.w.app.outbound.route(f.standin.routes());
    let unpadded = base64::engine::general_purpose::STANDARD_NO_PAD.encode(key);
    f.w.app.outbound.set_env(&[("WHATS_TRUE_ENCRYPTION_KEY", &unpadded)]);
    assert_eq!(f.owner("whatsTrue:overview", json!({})).unwrap()["product"]["name"], "Migrated Docs");

    drop(f.w.app);
    f.w.app = Arc::new(App::new(Store::open(&path, &[6; 32]).unwrap(), owner, None));
    f.w.app.outbound.set_env(&[]);
    f.w.app.outbound.route(f.standin.routes());
    assert_eq!(f.owner("whatsTrue:overview", json!({})).unwrap()["product"]["name"], "Migrated Docs");
    assert_eq!(
        f.w.app
            .store
            .read(|r| Ok(r.conn().query_row("select tokenId, legacy from productCredentials", [], |row| Ok((
                row.get::<_, String>(0)?,
                row.get::<_, i64>(1)?
            )))?))
            .unwrap(),
        ("legacy-id".into(), 0)
    );
}

//! hub/convex/whatChanged.test.ts and the parts of whatChangedEnable.test.ts that hold without
//! provisioning (D4): what changed? is a route table that answers as the tests' stubbed `fetch` does.

use std::collections::VecDeque;
use std::sync::{Arc, Mutex};

use base64::engine::general_purpose::STANDARD;
use base64::Engine as _;
use krnl_core::{AppError, AppResult, Table};
use serde_json::{json, Value};

use super::links::{save, Save};
use crate::functions::now_ms;
use crate::functions::world::{person, World};
use crate::outbound::{Failure, Request, Response, Routes};
use crate::rpc::ActionCtx;
use crate::Identity;

const ORIGIN: &str = "https://changes.example.com";
const URL: &str = "POST https://changes.example.com/api/integration/krnl";
const NOT_SET_UP: &str = "Enable releases is not set up on this KRNL OS. Use Self-hosted what changed? instead.";
const NOT_REVOKED: &str = "The link is removed, but its token could not be revoked. Open what changed?, go to Agents and revoke it there, or it stays valid.";

struct Fixture {
    w: World,
    project: String,
}

impl Fixture {
    /// A workspace whose owner has a project, on a KRNL OS that approves ORIGIN and holds a sealing key,
    /// as the TS tests set WHAT_CHANGED_ORIGINS and WHAT_CHANGED_ENCRYPTION_KEY.
    fn new(name: &str, project: &str) -> Fixture {
        let w = World::new(name);
        let project = w.ok(&w.owner, "projects:create", json!({ "workspaceId": w.ws, "name": project }));
        let f = Fixture { w, project: project.as_str().unwrap().into() };
        f.env(&[]);
        f
    }

    fn env(&self, more: &[(&str, &str)]) {
        let key = STANDARD.encode([8u8; 32]);
        let mut vars = vec![("WHAT_CHANGED_ORIGINS", ORIGIN), ("WHAT_CHANGED_ENCRYPTION_KEY", key.as_str())];
        vars.extend_from_slice(more);
        self.w.app.outbound.set_env(&vars);
    }

    /// A person in the workspace with `level` on issues and knowledge in the project.
    fn member(&self, name: &str, role: &str, level: &str) -> (Identity, String) {
        let who = person(name);
        let user = self.w.ok(&who, "users:ensure", json!({}));
        let member = self.w.put(
            Table::Members,
            json!({ "workspaceId": self.w.ws, "userId": user, "name": who.name, "kind": "human", "role": role }),
        );
        self.w.put(
            Table::Grants,
            json!({ "workspaceId": self.w.ws, "memberId": member, "projectId": self.project,
                "perms": { "chat": "none", "issues": level, "docs": level, "boards": "none", "agents": "none" } }),
        );
        (who, member)
    }

    fn link(&self, who: &Identity, product: &str, token: &str) -> AppResult<Value> {
        self.w.call(
            who,
            "whatChanged:link",
            json!({ "projectId": self.project, "origin": ORIGIN, "productId": product, "token": token }),
        )
    }

    fn command(&self, who: &Identity, product: Option<&str>, command: &str, args: Value) -> AppResult<Value> {
        let mut a = json!({ "projectId": self.project, "command": command, "args": args });
        if let Some(p) = product {
            a["productId"] = json!(p);
        }
        self.w.call(who, "whatChanged:command", a)
    }

    fn status(&self, who: &Identity) -> Value {
        self.w.ok(who, "whatChanged:status", json!({ "projectId": self.project }))
    }

    fn project_row(&self) -> Value {
        Value::Object(self.w.app.store.read(|r| r.get(Table::Projects, &self.project)).unwrap().unwrap())
    }

    fn links(&self) -> Vec<Value> {
        match self.project_row().get("whatChanged") {
            None => vec![],
            Some(Value::Array(links)) => links.clone(),
            Some(link) => vec![link.clone()],
        }
    }
}

/// The commands what changed? was sent, as their JSON bodies.
fn bodies(routes: &Routes) -> Vec<Value> {
    routes.seen().iter().map(|r| serde_json::from_str(&r.text()).unwrap()).collect()
}

/// A stand-in that answers each request with the next of `answers`.
fn answering(answers: Vec<Result<Response, Failure>>) -> Routes {
    let queue = Arc::new(Mutex::new(VecDeque::from(answers)));
    Routes::new().on(URL, move |_| queue.lock().unwrap().pop_front().expect("an answer for every request"))
}

fn ok_products(ids: &[&str]) -> Result<Response, Failure> {
    let products: Vec<Value> = ids.iter().map(|id| json!({ "id": id })).collect();
    Ok(Response::of_json(200, &json!({ "ok": true, "data": { "products": products } })))
}

fn said(result: AppResult<Value>) -> (String, String) {
    match result {
        Err(AppError::App { code, message }) => (code.into(), message),
        other => panic!("not a refusal: {other:?}"),
    }
}

// TS: hub/convex/whatChanged.test.ts:16-94
#[test]
fn a_link_is_sealed_narrows_live_rights_and_refuses_removed_members_and_administration() {
    let f = Fixture::new("changed-native", "Tool");
    let (editor, editor_id) = f.member("editor", "member", "edit");
    let (viewer, _) = f.member("viewer", "member", "view");
    let routes = f.w.app.outbound.route(Routes::new().on(URL, |request: &Request| {
        assert_eq!(request.header_value("authorization"), Some("Bearer scoped-secret"));
        ok_products(&["tool-product"])
    }));
    assert_eq!(f.link(&f.w.owner, "tool-product", "scoped-secret").unwrap(), Value::Null);
    assert!(!f.links()[0]["credential"].as_str().unwrap().contains("scoped-secret"));
    let public = f.status(&viewer);
    assert_eq!(
        (&public["linked"], &public["role"], &public["canManage"]),
        (&json!(true), &json!("viewer"), &json!(false))
    );
    assert!(!public.to_string().contains("credential"));
    f.command(&editor, None, "entry.create", json!({ "title": "Captured" })).unwrap();
    let sent = bodies(&routes).pop().unwrap();
    assert_eq!((&sent["maxRole"], &sent["args"]["productId"]), (&json!("editor"), &json!("tool-product")));
    let refused = |who: &Identity, command: &str, args: Value| {
        let said = f.w.refused(
            who,
            "whatChanged:command",
            json!({ "projectId": f.project, "command": command, "args": args }),
        );
        assert!(said.contains("not available"), "{command}: {said}");
    };
    refused(&editor, "release.publish", json!({ "id": "release" }));
    refused(&viewer, "entry.create", json!({ "title": "No" }));
    f.command(&viewer, None, "workspace.get", json!({})).unwrap();
    assert_eq!(bodies(&routes).pop().unwrap()["maxRole"], "viewer");
    f.command(&f.w.owner, None, "release.publish", json!({ "id": "release" })).unwrap();
    assert_eq!(bodies(&routes).pop().unwrap()["maxRole"], "publisher");
    refused(&f.w.owner, "token.create", json!({}));
    assert_eq!(
        f.w.refused(&editor, "whatChanged:unlink", json!({ "projectId": f.project })),
        "Only an owner or admin can link a product"
    );
    f.w.patch(Table::Members, &editor_id, json!({ "removed": true }));
    assert_eq!(
        said(f.command(&editor, None, "workspace.get", json!({}))),
        ("forbidden".into(), "You are not in this workspace".into())
    );
    f.w.ok(&f.w.owner, "whatChanged:unlink", json!({ "projectId": f.project }));
    assert_eq!(f.status(&f.w.owner)["linked"], false);
}

// TS: hub/convex/whatChanged.test.ts:96-191
#[test]
fn a_capture_reads_the_saved_issue_and_refuses_unfinished_foreign_and_hidden_ones() {
    let f = Fixture::new("changed-capture", "Launch");
    f.env(&[("ATLAS_PUBLIC_URL", "https://os.krnl.studio")]);
    let (editor, _) = f.w.join("captureeditor");
    let other = f.w.ok(&f.w.owner, "projects:create", json!({ "workspaceId": f.w.ws, "name": "Other" }));
    let routes = f.w.app.outbound.route(Routes::new().on(URL, |_| {
        Ok(Response::of_json(
            200,
            &json!({ "ok": true, "data": { "products": [{ "id": "launch-product" }], "id": "captured-entry" } }),
        ))
    }));
    f.link(&f.w.owner, "launch-product", "capture-secret").unwrap();
    let issue = |project: &Value, title: &str, more: Value| {
        let mut a = json!({ "projectId": project, "title": title });
        a.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
        f.w.ok(&f.w.owner, "issues:create", a)
    };
    let project = json!(f.project);
    let done = issue(
        &project,
        "Restore the saved filter",
        json!({ "description": "Private diagnostic notes", "status": "done" }),
    );
    let capture = |who: &Identity, id: &Value| {
        f.w.call(who, "whatChanged:captureIssue", json!({ "projectId": f.project, "issueId": id }))
    };
    assert_eq!(capture(&editor, &done["id"]).unwrap()["ok"], true);
    let sent = bodies(&routes).pop().unwrap();
    let id = done["id"].as_str().unwrap();
    assert_eq!((&sent["command"], &sent["maxRole"]), (&json!("entry.create"), &json!("editor")));
    assert_eq!(
        sent["args"],
        json!({ "title": "Restore the saved filter", "body": "Private diagnostic notes", "kind": "improvement",
            "productId": "launch-product", "sources": [{ "type": "krnl", "id": format!("issue:{id}"), "label": done["key"],
            "url": format!("https://os.krnl.studio/w/{}/p/{}/issues/{id}", f.w.ws, f.project) }] })
    );
    let unfinished = issue(&project, "Still being reviewed", json!({ "status": "in_review" }));
    assert!(f
        .w
        .refused(&f.w.owner, "whatChanged:captureIssue", json!({ "projectId": f.project, "issueId": unfinished["id"] }))
        .contains("Complete the issue"));
    let foreign = issue(&other, "Other product", json!({ "status": "done" }));
    assert_eq!(said(capture(&f.w.owner, &foreign["id"])), ("not_found".into(), "No such issue in this project".into()));
    let folder = f.w.ok(&f.w.owner, "folders:create", json!({ "projectId": f.project, "name": "Owner only" }));
    f.w.ok(&f.w.owner, "folders:setAccess", json!({ "folderId": folder, "members": [f.w.me] }));
    let hidden = issue(&project, "Hidden source", json!({ "status": "done", "folderId": folder }));
    assert_eq!(said(capture(&editor, &hidden["id"])), ("not_found".into(), "No such issue in this project".into()));
    let forged =
        json!({ "type": "krnl", "id": format!("issue:{}", hidden["id"].as_str().unwrap()), "label": "Hidden" });
    let use_capture = "Use Capture completed issues for KRNL OS issues, so the server checks them first";
    for (command, args) in [
        ("entry.create", json!({ "title": "Hidden source", "sources": [forged] })),
        ("import.apply", json!({ "reviewed": true, "entries": [{ "title": "Hidden source", "sources": [forged] }] })),
    ] {
        assert_eq!(said(f.command(&editor, None, command, args)), ("bad_request".into(), use_capture.into()));
    }
    assert_eq!(routes.seen().len(), 2);
    f.command(
        &editor,
        None,
        "entry.create",
        json!({ "title": "Typed by hand", "sources": [{ "type": "manual", "id": "note:1" }] }),
    )
    .unwrap();
    assert_eq!(routes.seen().len(), 3);
    // TS: whatChanged.ts:740-741: with no public URL a capture names nothing.
    f.env(&[]);
    assert_eq!(
        said(capture(&editor, &done["id"])),
        ("bad_request".into(), "Set the KRNL OS public URL before capturing issue sources".into())
    );
}

// TS: hub/convex/whatChanged.test.ts:205-303
#[test]
fn a_failed_link_says_which_of_the_four_things_is_wrong_and_saves_nothing() {
    let f = Fixture::new("changed-link-errors", "Tool");
    let attempt = |origin: &str| {
        said(f.w.call(
            &f.w.owner,
            "whatChanged:link",
            json!({ "projectId": f.project, "origin": origin,
            "productId": "tool-product", "token": "scoped-secret" }),
        ))
    };
    // 1. The origin is not approved: nothing is sent to it.
    let routes = f.w.app.outbound.route(answering(vec![]));
    for origin in [
        "https://elsewhere.example.com",
        "http://changes.example.com",
        "https://changes.example.com/api",
        "https://user:pass@changes.example.com",
        "changes.example.com",
    ] {
        let (code, message) = attempt(origin);
        assert_eq!(code, "origin_not_approved");
        assert!(message.contains("Use an approved what changed? HTTPS origin"));
    }
    assert!(routes.seen().is_empty());
    let refusal = |status: u16, code: &str, message: &str| {
        Ok(Response::of_json(status, &json!({ "ok": false, "error": { "code": code, "message": message } })))
    };
    f.w.app.outbound.route(answering(vec![
        refusal(401, "unauthorized", "Invalid API token"),
        refusal(403, "forbidden", "Product mismatch"),
        ok_products(&["someone-else"]),
        ok_products(&[]),
        ok_products(&["tool-product", "second-product"]),
        Err(Failure::Network("fetch failed".into())),
        Err(Failure::Timeout),
        Ok(Response::new(502, "<html>Bad gateway</html>")),
        refusal(500, "internal", "Request could not be completed"),
        ok_products(&["tool-product"]),
    ]));
    // 2. what changed? does not know the token (or it was revoked).
    let rejected = attempt(ORIGIN);
    assert_eq!(rejected.0, "token_rejected");
    assert!(rejected.1.contains("did not accept this token"));
    // 3. The token is for another product, or reaches more than this one.
    let other = attempt(ORIGIN);
    assert_eq!(other.0, "token_scope");
    assert!(other.1.contains("different product"));
    assert_eq!(attempt(ORIGIN), other);
    assert_eq!(attempt(ORIGIN), other);
    let more = attempt(ORIGIN);
    assert_eq!(more.0, "token_scope");
    assert!(more.1.contains("more than this one product"));
    // 4. The service cannot be reached, is too slow, or is not what changed?.
    let unreachable = attempt(ORIGIN);
    assert_eq!(unreachable.0, "service_unreachable");
    assert!(unreachable.1.contains("Could not reach what changed?"));
    let slow = attempt(ORIGIN);
    assert_eq!(slow.0, "service_unreachable");
    assert!(slow.1.contains("did not answer in time"));
    let wrong = attempt(ORIGIN);
    assert_eq!(wrong.0, "service_unreachable");
    assert!(wrong.1.contains("not like what changed? does"));
    assert!(unreachable.1 != slow.1 && slow.1 != wrong.1 && unreachable.1 != wrong.1);
    // Any other refusal passes on what the service said.
    let refused = attempt(ORIGIN);
    assert_eq!(refused.0, "service_error");
    assert!(refused.1.contains("Request could not be completed"));
    // None of it leaked the token or saved a link, and every lease was given back.
    for said in [&rejected, &other, &more, &unreachable, &slow, &wrong, &refused] {
        assert!(!said.1.contains("scoped-secret"));
    }
    assert_eq!(f.status(&f.w.owner)["linked"], false);
    assert!(f.project_row().get("whatChanged").is_none());
    // The same credential links once the service accepts it.
    attempt_ok(&f);
    assert_eq!(f.status(&f.w.owner)["linked"], true);
}

fn attempt_ok(f: &Fixture) {
    f.link(&f.w.owner, "tool-product", "scoped-secret").unwrap();
}

// TS: hub/convex/whatChanged.test.ts:305-326
#[test]
fn a_linked_product_that_stops_answering_says_so_instead_of_a_server_error() {
    let f = Fixture::new("changed-down", "Tool");
    f.w.app.outbound.route(Routes::new().on(URL, |_| ok_products(&["tool-product"])));
    f.link(&f.w.owner, "tool-product", "scoped-secret").unwrap();
    f.w.app.outbound.route(Routes::new().on(URL, |_| Err(Failure::Network("fetch failed".into()))));
    assert_eq!(said(f.command(&f.w.owner, None, "workspace.get", json!({}))).0, "service_unreachable");
}

/// whatChangedEnable.test.ts `world()`: asha owns the project, bea is an admin, eli can edit, vic can
/// view, ben has no access to issues and nia is in no workspace.
struct People {
    f: Fixture,
    bea: (Identity, String),
    eli: Identity,
    vic: Identity,
    ben: Identity,
    nia: Identity,
}

fn people(name: &str) -> People {
    let f = Fixture::new(name, "Cube Arena");
    let bea = f.member("bea", "admin", "edit");
    let eli = f.member("eli", "member", "edit").0;
    let vic = f.member("vic", "member", "view").0;
    let ben = f.member("ben", "member", "none").0;
    let nia = person("nia");
    f.w.ok(&nia, "users:ensure", json!({}));
    People { f, bea, eli, vic, ben, nia }
}

impl People {
    fn enable(&self, who: &Identity) -> AppResult<Value> {
        self.f.w.call(
            who,
            "whatChanged:enable",
            json!({ "projectId": self.f.project, "workspaceId": "personal", "slug": "cube-arena" }),
        )
    }

    fn products(&self, who: &Identity) -> AppResult<Value> {
        self.f.w.call(who, "whatChanged:products", json!({ "projectId": self.f.project }))
    }
}

// TS: hub/convex/whatChangedEnable.test.ts:196-220. Status's `provisioning` is null for everyone here
// (D4), where TS configured gives the owner and admin its origin.
#[test]
fn a_member_without_link_rights_is_refused_before_anything_is_asked() {
    let p = people("changed-enable-rights");
    let routes = p.f.w.app.outbound.route(Routes::new());
    for (who, said_why) in [
        (&p.eli, "Only an owner or admin can link a product"),
        (&p.vic, "Only an owner or admin can link a product"),
        (&p.ben, "You need access to issues and knowledge in this project"),
        (&p.nia, "You are not in this workspace"),
    ] {
        assert_eq!(said(p.products(who)).1, said_why);
        assert_eq!(said(p.enable(who)).1, said_why);
    }
    assert!(routes.seen().is_empty());
    assert!(p.f.links().is_empty());
    for (who, manages) in [(&p.f.w.owner, true), (&p.bea.0, true), (&p.eli, false), (&p.vic, false)] {
        let status = p.f.status(who);
        assert_eq!((&status["canManage"], &status["provisioning"]), (&json!(manages), &Value::Null));
    }
}

// TS: hub/convex/whatChangedEnable.test.ts:222-226
#[test]
fn a_removed_member_is_refused() {
    let p = people("changed-enable-removed");
    let routes = p.f.w.app.outbound.route(Routes::new());
    p.f.w.patch(Table::Members, &p.bea.1, json!({ "removed": true }));
    assert_eq!(said(p.enable(&p.bea.0)).1, "You are not in this workspace");
    assert!(routes.seen().is_empty());
}

// TS: hub/convex/whatChangedEnable.test.ts:228-246. Provisioning is off on the desktop (D4): every
// deployment is the TS one that cannot do it.
#[test]
fn enable_releases_is_off_and_only_the_manual_form_is_offered() {
    let p = people("changed-enable-off");
    let routes = p.f.w.app.outbound.route(Routes::new());
    assert_eq!(p.f.status(&p.f.w.owner)["provisioning"], Value::Null);
    assert_eq!(said(p.enable(&p.f.w.owner)), ("not_configured".into(), NOT_SET_UP.into()));
    assert!(said(p.products(&p.f.w.owner)).1.contains("not set up"));
    assert!(routes.seen().is_empty());
    assert!(p.f.links().is_empty());
    // whatChanged.ts:194-207: the lease enable took is given back.
    assert!(p.f.project_row().get("whatChangedLease").is_none());
    // whatChanged.ts:594-601: its arguments are checked first, after the person's rights.
    for (a, message) in [
        (json!({ "workspaceId": " " }), "Choose a what changed? workspace and product"),
        (json!({ "workspaceId": "w", "productId": "x".repeat(201) }), "Choose a what changed? workspace and product"),
        (
            json!({ "workspaceId": "w", "slug": "Cube" }),
            "An address is 2 to 71 lowercase letters, numbers and hyphens, and starts with a letter or number",
        ),
        (json!({ "workspaceId": "w", "name": " \n " }), "Name the product"),
    ] {
        let mut a = a;
        a["projectId"] = json!(p.f.project);
        assert_eq!(said(p.f.w.call(&p.f.w.owner, "whatChanged:enable", a)), ("bad_request".into(), message.into()));
    }
}

// TS: hub/convex/whatChangedEnable.test.ts:352-358
#[test]
fn without_the_encryption_key_nothing_is_made() {
    let p = people("changed-enable-key");
    p.f.w.app.outbound.set_env(&[("WHAT_CHANGED_ORIGINS", ORIGIN)]);
    let routes = p.f.w.app.outbound.route(Routes::new());
    assert_eq!(
        said(p.enable(&p.f.w.owner)),
        ("not_configured".into(), "what changed? encryption is not configured on this KRNL OS".into())
    );
    assert!(routes.seen().is_empty());
    assert!(p.f.project_row().get("whatChangedLease").is_none());
}

// TS: hub/convex/whatChangedEnable.test.ts:561-579 ("Enable releases is off on this server"), with a
// link made by hand, as enabling cannot be done here (D4).
#[test]
fn an_unlink_with_nothing_to_revoke_with_still_drops_the_link_and_says_what_to_do() {
    let p = people("changed-unlink-notice");
    let routes = p.f.w.app.outbound.route(Routes::new().on(URL, |_| ok_products(&["prod_a"])));
    p.f.link(&p.f.w.owner, "prod_a", "wc_typed").unwrap();
    let calls = routes.seen().len();
    let result = p.f.w.ok(&p.f.w.owner, "whatChanged:unlink", json!({ "projectId": p.f.project }));
    assert_eq!(result, json!({ "revoked": false, "notice": NOT_REVOKED }));
    assert!(NOT_REVOKED.contains("could not be revoked") && NOT_REVOKED.contains("Agents"));
    assert!(p.f.links().is_empty());
    assert_eq!(p.f.status(&p.f.w.owner)["linked"], false);
    assert_eq!(routes.seen().len(), calls);
    // Nothing linked: nothing to do, and no lease is taken (whatChanged.ts:682).
    let result = p.f.w.ok(&p.f.w.owner, "whatChanged:unlink", json!({ "projectId": p.f.project }));
    assert_eq!(result, json!({ "revoked": false, "notice": null }));
}

#[test]
fn a_local_unlink_receipt_replays_the_warning_and_leaves_a_new_link_alone() {
    let p = people("changed-unlink-receipt");
    let routes = p.f.w.app.outbound.route(Routes::new().on(URL, |_| ok_products(&["prod_a"])));
    p.f.link(&p.f.w.owner, "prod_a", "wc_typed").unwrap();
    let args = json!({
        "projectId": p.f.project, "productId": "prod_a", "operationId": "unlink-with-receipt-0001",
    });
    let first = p.f.w.ok(&p.f.w.owner, "whatChanged:unlink", args.clone());
    assert_eq!(first, json!({"revoked":false,"notice":NOT_REVOKED}));
    assert_eq!(p.f.w.ok(&p.f.w.owner, "whatChanged:unlink", args.clone()), first);
    p.f.link(&p.f.w.owner, "prod_a", "wc_typed").unwrap();
    assert_eq!(p.f.w.ok(&p.f.w.owner, "whatChanged:unlink", args.clone()), first);
    let mut changed = args;
    changed["productId"] = json!("prod_b");
    assert_eq!(said(p.f.w.call(&p.f.w.owner, "whatChanged:unlink", changed)).0, "bad_request");
    assert_eq!(p.f.links().len(), 1);
    assert_eq!(routes.seen().len(), 2);
}

// TS: hub/convex/whatChangedEnable.test.ts:648-655
#[test]
fn unlinking_needs_the_same_rights_as_linking_and_asks_nobody_anything_without_them() {
    let p = people("changed-unlink-rights");
    let routes = p.f.w.app.outbound.route(Routes::new().on(URL, |_| ok_products(&["prod_a"])));
    p.f.link(&p.f.w.owner, "prod_a", "wc_typed").unwrap();
    let calls = routes.seen().len();
    for who in [&p.eli, &p.vic, &p.ben, &p.nia] {
        assert!(p.f.w.call(who, "whatChanged:unlink", json!({ "projectId": p.f.project })).is_err());
    }
    assert_eq!(routes.seen().len(), calls);
    assert_eq!(p.f.links().len(), 1);
}

/// A stand-in what changed? with two products, each reached by its own token: every command answers
/// with the product the token is for, as workspace.get lists it.
fn two_products() -> Routes {
    Routes::new().on(URL, |request| {
        let (id, name, slug) = match request.header_value("authorization") {
            Some("Bearer wc_meter") => ("prod_meter", "Usage Meter", "usage-meter"),
            Some("Bearer wc_bubble") => ("prod_bubble", "ClipBubble", "clipbubble"),
            _ => {
                return Ok(Response::of_json(
                    401,
                    &json!({ "ok": false, "error": { "code": "unauthorized", "message": "No" } }),
                ))
            }
        };
        Ok(Response::of_json(
            200,
            &json!({ "ok": true, "data": { "products": [{ "id": id, "name": name, "slug": slug }] } }),
        ))
    })
}

// TS: hub/convex/whatChangedEnable.test.ts:663-719, with both products linked by hand (D4). Unlinking
// one here revokes nothing, as with no session in TS, and says so.
#[test]
fn a_project_links_two_products_and_each_call_goes_to_the_one_chosen() {
    let p = people("changed-two");
    let routes = p.f.w.app.outbound.route(two_products());
    p.f.link(&p.f.w.owner, "prod_meter", "wc_meter").unwrap();
    p.f.link(&p.f.w.owner, "prod_bubble", "wc_bubble").unwrap();
    let links = p.f.links();
    assert_eq!(
        links.iter().map(|l| l["productId"].clone()).collect::<Vec<_>>(),
        [json!("prod_meter"), json!("prod_bubble")]
    );
    assert_ne!(links[0]["credential"], links[1]["credential"]);
    assert_eq!(
        p.f.status(&p.f.w.owner)["products"],
        json!([
            { "productId": "prod_meter", "origin": ORIGIN, "name": "Usage Meter", "slug": "usage-meter" },
            { "productId": "prod_bubble", "origin": ORIGIN, "name": "ClipBubble", "slug": "clipbubble" }
        ])
    );
    for product in ["prod_meter", "prod_bubble"] {
        let read = p.f.command(&p.eli, Some(product), "workspace.get", json!({})).unwrap();
        assert_eq!(read["data"]["products"][0]["id"], product);
    }
    assert_eq!(said(p.f.command(&p.eli, None, "workspace.get", json!({}))).1, "Choose which product first");
    assert_eq!(
        said(p.f.command(&p.eli, Some("prod_elsewhere"), "workspace.get", json!({}))),
        ("not_found".into(), "That product is not linked to this project".into())
    );
    // A command cannot name a product other than the one it is sent to.
    let foreign = p.f.command(&p.eli, Some("prod_meter"), "workspace.get", json!({ "productId": "prod_bubble" }));
    assert!(matches!(foreign, Err(AppError::Internal(_))));
    let done = |title: &str| {
        p.f.w.ok(&p.f.w.owner, "issues:create", json!({ "projectId": p.f.project, "title": title, "status": "done" }))
            ["id"]
            .clone()
    };
    let (one, two) = (done("Meter shows tokens"), done("Bubble pastes images"));
    p.f.env(&[("ATLAS_PUBLIC_URL", "https://os.krnl.studio")]);
    let before = routes.seen().len();
    let capture = |issue: &Value, product: Option<&str>| {
        let mut a = json!({ "projectId": p.f.project, "issueId": issue });
        if let Some(product) = product {
            a["productId"] = json!(product);
        }
        p.f.w.call(&p.eli, "whatChanged:captureIssue", a)
    };
    assert_eq!(capture(&one, Some("prod_meter")).unwrap()["ok"], true);
    assert_eq!(capture(&two, Some("prod_bubble")).unwrap()["ok"], true);
    assert_eq!(said(capture(&one, None)).1, "Choose which product first");
    let sent: Vec<(Option<String>, Value, Value)> = routes.seen()[before..]
        .iter()
        .map(|r| {
            let body: Value = serde_json::from_str(&r.text()).unwrap();
            (
                r.header_value("authorization").map(str::to_owned),
                body["command"].clone(),
                body["args"]["productId"].clone(),
            )
        })
        .collect();
    assert_eq!(
        sent,
        [
            (Some("Bearer wc_meter".into()), json!("entry.create"), json!("prod_meter")),
            (Some("Bearer wc_bubble".into()), json!("entry.create"), json!("prod_bubble"))
        ]
    );
    // Unlinking one keeps the other link, which still works.
    let unlinked =
        p.f.w.ok(&p.f.w.owner, "whatChanged:unlink", json!({ "projectId": p.f.project, "productId": "prod_meter" }));
    assert_eq!(unlinked, json!({ "revoked": false, "notice": NOT_REVOKED }));
    assert_eq!(p.f.links().iter().map(|l| l["productId"].clone()).collect::<Vec<_>>(), [json!("prod_bubble")]);
    assert_eq!(p.f.command(&p.eli, Some("prod_bubble"), "workspace.get", json!({})).unwrap()["ok"], true);
    assert_eq!(said(p.f.command(&p.eli, Some("prod_meter"), "workspace.get", json!({}))).0, "not_found");
    // With one left, a request that names none means it, as before.
    assert_eq!(p.f.command(&p.eli, None, "workspace.get", json!({})).unwrap()["ok"], true);
}

// TS: hub/convex/whatChangedEnable.test.ts:720-730
#[test]
fn unlinking_needs_a_product_named_when_there_are_several() {
    let p = people("changed-unlink-several");
    let routes = p.f.w.app.outbound.route(two_products());
    p.f.link(&p.f.w.owner, "prod_meter", "wc_meter").unwrap();
    p.f.link(&p.f.w.owner, "prod_bubble", "wc_bubble").unwrap();
    let calls = routes.seen().len();
    assert_eq!(
        said(p.f.w.call(&p.f.w.owner, "whatChanged:unlink", json!({ "projectId": p.f.project }))).1,
        "Choose which product first"
    );
    assert_eq!(p.f.links().len(), 2);
    assert_eq!(routes.seen().len(), calls);
    assert!(p.f.project_row().get("whatChangedLease").is_none());
}

// TS: hub/convex/whatChangedEnable.test.ts:934-954
#[test]
fn a_save_that_changed_nothing_there_checks_the_persons_rights_in_the_write_itself() {
    let p = people("changed-save-rights");
    let (bea, bea_id) = &p.bea;
    let ctx = ActionCtx::new(&p.f.w.app, Some(bea));
    let put = json!({ "origin": ORIGIN, "productId": "prod_typed",
        "credential": super::lib::seal(&p.f.w.app, &p.f.w.ws, "wc_typed", &p.f.project).unwrap() });
    let save_as = |changed_there: bool| {
        let s = Save {
            project_id: &p.f.project,
            lease: "mine",
            changed_there,
            put: Some(put.clone()),
            drop: None,
            settles: None,
        };
        save(&ctx, s, None)
    };
    p.f.w.patch(
        Table::Projects,
        &p.f.project,
        json!({ "whatChangedLease": { "id": "mine", "until": now_ms() + 60_000.0 } }),
    );
    // Bea holds the lease, but is made a member, then a guest, then removed before her link is written.
    let owner = &p.f.w.owner;
    for lose in [
        ("members:setRole", json!({ "role": "member" })),
        ("members:setRole", json!({ "role": "guest" })),
        ("members:remove", json!({})),
    ] {
        let _ = p.f.w.call(owner, "members:setRole", json!({ "memberId": bea_id, "role": "admin" }));
        let mut a = lose.1;
        a["memberId"] = json!(bea_id);
        p.f.w.ok(owner, lose.0, a);
        assert!(save_as(false).is_err());
        assert!(p.f.links().is_empty());
    }
    // A save after what changed? made or revoked a token keeps that, whoever the person is now.
    save_as(true).unwrap();
    assert_eq!(p.f.links().iter().map(|l| l["productId"].clone()).collect::<Vec<_>>(), [json!("prod_typed")]);
    assert_eq!(p.f.links()[0]["change"], "mine");
    // whatChanged.ts:232-233: a lease that is not this change's, or has run out, saves nothing.
    for held in [json!({ "id": "theirs", "until": now_ms() + 60_000.0 }), json!({ "id": "mine", "until": 1 })] {
        p.f.w.patch(Table::Projects, &p.f.project, json!({ "whatChangedLease": held }));
        let refused = save_as(true).unwrap_err();
        assert_eq!(
            refused.to_string(),
            "Another change to this project\u{2019}s products is still going. Try again in a minute."
        );
    }
}

// TS: hub/convex/whatChangedEnable.test.ts:1025-1049, with the store refusing the write that gives
// the lease back as the TS test's Postgres trigger does, and a link made by hand (D4).
#[test]
fn a_lease_that_cannot_be_given_back_does_not_fail_a_saved_change_and_runs_out_instead() {
    let p = people("changed-lease-kept");
    p.f.w.app.outbound.route(two_products());
    let trigger = |sql: &str| p.f.w.app.store.write(|w| Ok(w.conn().execute_batch(sql)?)).unwrap();
    trigger(
        "create trigger keep_lease before update on projects
         when json_extract(old.doc, '$.whatChangedLease') is not null and json_extract(new.doc, '$.whatChangedLease') is null
         begin select raise(abort, 'the lease cannot be given back'); end;",
    );
    p.f.link(&p.f.w.owner, "prod_meter", "wc_meter").unwrap();
    assert_eq!(p.f.links().len(), 1);
    assert_eq!(
        said(p.f.link(&p.f.w.owner, "prod_bubble", "wc_bubble")).1,
        "Another change to this project\u{2019}s products is still going. Try again in a minute."
    );
    trigger("drop trigger keep_lease;");
    p.f.w.patch(
        Table::Projects,
        &p.f.project,
        json!({ "whatChangedLease": { "id": "run out", "until": now_ms() - 1.0 } }),
    );
    p.f.link(&p.f.w.owner, "prod_bubble", "wc_bubble").unwrap();
    assert_eq!(p.f.links().len(), 2);
}

// TS: hub/convex/whatChangedEnable.test.ts:1051-1063, with links made by hand (D4).
#[test]
fn a_project_links_at_most_twenty_products() {
    let p = people("changed-max");
    let routes = p.f.w.app.outbound.route(two_products());
    p.f.link(&p.f.w.owner, "prod_meter", "wc_meter").unwrap();
    let mut links = p.f.links();
    for i in 1..20 {
        let mut l = links[0].clone();
        l["productId"] = json!(format!("prod_{i}"));
        links.push(l);
    }
    p.f.w.patch(Table::Projects, &p.f.project, json!({ "whatChanged": links }));
    let calls = routes.seen().len();
    assert_eq!(
        said(p.f.link(&p.f.w.owner, "prod_bubble", "wc_bubble")),
        ("bad_request".into(), "A project can link at most 20 products. Unlink one first.".into())
    );
    assert_eq!(routes.seen().len(), calls);
    // One it links already can still be linked again: it takes no new place.
    p.f.link(&p.f.w.owner, "prod_meter", "wc_meter").unwrap();
    assert_eq!(p.f.links().len(), 20);
    assert_eq!(p.f.links()[0]["productId"], "prod_meter");
}

// TS: whatChanged.ts:713-716 and :246-257 (named): a workspace.get that names the product keeps its
// name and address for the switcher; a link saved without them gets them then.
#[test]
fn a_read_keeps_the_name_and_address_what_changed_gives() {
    let f = Fixture::new("changed-named", "Tool");
    f.w.app.outbound.route(Routes::new().on(URL, |_| ok_products(&["tool-product"])));
    f.link(&f.w.owner, "tool-product", "scoped-secret").unwrap();
    assert_eq!(f.links()[0].get("name"), None);
    f.w.app.outbound.route(Routes::new().on(URL, |_| {
        Ok(Response::of_json(200, &json!({ "ok": true, "data": { "products": [{ "id": "tool-product", "name": "  The\n Tool ", "slug": "the-tool" }] } })))
    }));
    f.command(&f.w.owner, None, "workspace.get", json!({})).unwrap();
    assert_eq!((&f.links()[0]["name"], &f.links()[0]["slug"]), (&json!("The Tool"), &json!("the-tool")));
    // Another command names nothing.
    f.w.patch(
        Table::Projects,
        &f.project,
        json!({ "whatChanged": [{ "productId": "tool-product", "origin": ORIGIN,
        "credential": f.links()[0]["credential"] }] }),
    );
    f.command(&f.w.owner, None, "entry.create", json!({})).unwrap();
    assert_eq!(f.links()[0].get("name"), None);
}

// TS: whatChanged.ts:240 (save): a product the project no longer links takes what its repositories send
// it with it (lib/releaseFeeds.ts:60-66 dropProductFeeds), and the project's other product keeps its own.
#[test]
fn unlinking_a_product_stops_what_its_repositories_send_it() {
    let p = people("changed-unlink-feeds");
    p.f.w.app.outbound.route(two_products());
    p.f.link(&p.f.w.owner, "prod_meter", "wc_meter").unwrap();
    p.f.link(&p.f.w.owner, "prod_bubble", "wc_bubble").unwrap();
    let (ws, project, me) = (&p.f.w.ws, &p.f.project, &p.f.w.me);
    // TS: schema.ts:861-914
    let repo = p.f.w.put(
        Table::GithubRepos,
        json!({ "workspaceId": ws, "projectId": project, "installationId": 7, "repoId": 501, "fullName": "krnl/cube",
            "defaultBranch": "main", "private": false, "automation": true, "addedBy": me }),
    );
    let feed = |product: &str| {
        p.f.w.put(
            Table::ReleaseFeeds,
            json!({ "workspaceId": ws, "projectId": project, "productId": product, "githubRepoId": repo,
                "repoId": 501, "mode": "pulls", "addedBy": me }),
        )
    };
    let (meter, bubble) = (feed("prod_meter"), feed("prod_bubble"));
    p.f.w.put(
        Table::ReleaseFeedQueue,
        json!({ "workspaceId": ws, "projectId": project, "feedId": meter, "capture": { "title": "Meter shows tokens" },
            "state": "waiting", "tries": 0, "due": now_ms() }),
    );
    p.f.w.ok(&p.f.w.owner, "whatChanged:unlink", json!({ "projectId": project, "productId": "prod_meter" }));
    let read = |table: Table, eq: &[(&str, Value)]| p.f.w.app.store.read(|r| r.count(table, eq)).unwrap();
    assert_eq!(read(Table::ReleaseFeeds, &[("productId", json!("prod_meter"))]), 0);
    assert_eq!(read(Table::ReleaseFeeds, &[("productId", json!("prod_bubble"))]), 1);
    assert_eq!(read(Table::ReleaseFeedQueue, &[("feedId", json!(meter))]), 0);
    // The change it had waiting may be on its way, so the project is held as a try would hold it.
    assert_eq!(read(Table::ReleaseSends, &[("projectId", json!(project))]), 1);
    assert!(p.f.w.app.store.read(|r| r.get(Table::ReleaseFeeds, &bubble)).unwrap().is_some());
}

#[test]
fn manual_release_attempt_survives_lost_reply_and_restart() {
    use std::sync::atomic::{AtomicUsize, Ordering};

    let mut f = Fixture::new("changed-attempt", "Launch");
    f.env(&[("ATLAS_PUBLIC_URL", "https://os.krnl.studio")]);
    let sends = Arc::new(AtomicUsize::new(0));
    let routes = || {
        Routes::new().on(URL, {
            let sends = sends.clone();
            move |request| {
                let body: Value = serde_json::from_str(&request.text()).unwrap();
                if body["command"] == "workspace.get" {
                    return ok_products(&["launch-product"]);
                }
                let n = sends.fetch_add(1, Ordering::SeqCst);
                match n {
                    0 => Err(Failure::Network("reply was lost".into())),
                    1 => Ok(Response::of_json(
                        400,
                        &json!({ "ok": false, "error": {"code": "forbidden", "message": "confirmed refusal"} }),
                    )),
                    _ => Ok(Response::of_json(200, &json!({ "ok": true, "data": { "id": "entry-one" } }))),
                }
            }
        })
    };
    f.w.app.outbound.route(routes());
    f.link(&f.w.owner, "launch-product", "fixture-token").unwrap();
    let issue = f.w.ok(
        &f.w.owner,
        "issues:create",
        json!({ "projectId": f.project, "title": "Captured from a saved issue", "status": "done" }),
    );
    let command = |id: &str| {
        json!({
            "projectId": f.project, "operationId": id, "command": "entry.create", "args": { "title": "Saved once" },
        })
    };
    let pending = command("manual-attempt-lost");
    let first = f.w.call(&f.w.owner, "whatChanged:command", pending.clone());
    let path = f.w.app.store.path().to_owned();
    let identity = f.w.owner.clone();
    drop(f.w.app);
    let store = krnl_store::Store::open(&path, &[6; 32]).unwrap();
    f.w.app = Arc::new(crate::App::new(store, identity, None));
    f.env(&[("ATLAS_PUBLIC_URL", "https://os.krnl.studio")]);
    f.w.app.outbound.route(routes());
    let retry = f.w.call(&f.w.owner, "whatChanged:command", pending);
    assert_eq!(sends.load(Ordering::SeqCst), 1);
    assert_eq!(said(first).0, "outcome_unknown");
    assert_eq!(said(retry).0, "outcome_unknown");

    let refused = command("manual-attempt-refused");
    let reply = f.w.ok(&f.w.owner, "whatChanged:command", refused.clone());
    assert_eq!(reply["ok"], false);
    assert_eq!(f.w.ok(&f.w.owner, "whatChanged:command", refused), reply);
    let capture = json!({
        "projectId": f.project, "issueId": issue["id"], "operationId": "manual-attempt-capture",
    });
    let entry = f.w.ok(&f.w.owner, "whatChanged:captureIssue", capture.clone());
    assert_eq!(entry["data"]["id"], "entry-one");
    assert_eq!(f.w.ok(&f.w.owner, "whatChanged:captureIssue", capture), entry);
    assert_eq!(sends.load(Ordering::SeqCst), 3);
}

//! uiPages, uiWidgets and templates:install (ui_pages.rs, ui_templates.rs), through the UI's functions and the
//! agent API, as the Phase 2A-UI renderer (hub/src/components/intelligent-ui/) and agents use them.

use krnl_store::test_support::test_dir;
use std::sync::Arc;

use krnl_core::{AppError, Table};
use krnl_store::Store;
use serde_json::{json, Value};

use super::agent_api::tests::{Studio, World};
use super::agent_dispatch::Reply;
use super::reviews_tests::{Fixture, BOT};
use super::ui_spec::limits::MAX_HTML_BUNDLE_BYTES;
use super::Run;
use crate::rpc::Ctx;
use crate::{App, Identity};

fn code_and_message(e: AppError) -> (String, String) {
    match e {
        AppError::App { code, message } | AppError::AppWithData { code, message, .. } => (code.to_owned(), message),
        other => panic!("not an app error: {other:?}"),
    }
}

fn refused(w: &World, path: &str, a: Value) -> (String, String) {
    code_and_message(w.ui_as(&w.app.identity, path, a).unwrap_err())
}

/// A database with a title, an amount and a date, in a project (or the workspace).
fn ledger(w: &World, s: &Studio, project: Option<&str>) -> String {
    let mut a = json!({ "workspaceId": s.ws, "name": "Ledger", "properties": [
        { "id": "p_item", "name": "Item", "type": "title" },
        { "id": "p_amount", "name": "Amount", "type": "number" },
        { "id": "p_date", "name": "Date", "type": "date" },
    ] });
    if let Some(p) = project {
        a["projectId"] = json!(p);
    }
    w.ui("databases:create", a).as_str().unwrap().to_owned()
}

fn spec(db: &str) -> Value {
    json!({ "specVersion": 1, "id": "page_ledger", "title": "Ledger", "root": { "type": "stack", "id": "root", "children": [
        { "type": "kpi_card", "id": "kpi_spend", "title": "Spent this month", "databaseId": db, "propertyId": "p_amount",
          "aggregation": "sum", "format": "currency_inr", "filter": { "propertyId": "p_date", "op": "in_current_month" } },
        { "type": "data_table", "id": "table", "databaseId": db, "propertyIds": ["p_item", "p_amount", "p_date"],
          "sort": [{ "propertyId": "p_date", "direction": "desc" }] },
    ] } })
}

fn manifest(db: &str) -> Value {
    json!({ "manifestVersion": 1, "slug": "spend-gauge", "name": "Spend gauge", "version": "1.0.0",
            "reads": [{ "key": "spend", "kind": "aggregate" }],
            "allowedActions": [{ "type": "db_row_create", "databaseId": db, "propertyIds": ["p_item", "p_amount"] }] })
}

fn create(w: &World, s: &Studio, a: Value) -> Value {
    let mut a = a;
    a["workspaceId"] = json!(s.ws);
    w.ui("uiPages:create", a)
}

#[test]
fn a_page_is_made_read_changed_against_its_version_and_archived() {
    let w = World::new("ui-pages-crud");
    let s = w.studio("KRNL");
    let db = ledger(&w, &s, None);
    let made = create(&w, &s, json!({ "spec": spec(&db), "slug": "ledger", "icon": "📒", "pinned": true }));
    assert_eq!(made["version"], 1);
    let id = made["id"].as_str().unwrap().to_owned();
    assert!(krnl_core::id::is_id_of(&id, Table::UiPages));

    let got = w.ui("uiPages:get", json!({ "pageId": id }));
    assert_eq!(
        (&got["title"], &got["slug"], &got["pinned"], &got["specVersion"]),
        (&json!("Ledger"), &json!("ledger"), &json!(true), &json!(1))
    );
    assert_eq!(got["spec"], spec(&db));
    assert_eq!(got["canEdit"], true);
    assert_eq!(got["createdBy"], json!(s.owner));
    assert!(got["bindings"].as_array().unwrap().iter().all(|b| b["status"] == "ok"), "{}", got["bindings"]);
    assert_eq!(w.ui("uiPages:get", json!({ "workspaceId": s.ws, "slug": "ledger" }))["_id"], json!(id));

    // A change names the version it was made to; one made to an older version is refused, never merged.
    let changed = w.ui("uiPages:update", json!({ "pageId": id, "expectedVersion": 1, "title": "Spend", "icon": null }));
    assert_eq!(changed["version"], 2);
    let (code, message) = refused(&w, "uiPages:update", json!({ "pageId": id, "expectedVersion": 1, "title": "Lost" }));
    assert_eq!(code, "conflict");
    assert!(message.contains("it is at version 2"), "{message}");
    let got = w.ui("uiPages:get", json!({ "pageId": id }));
    assert_eq!((&got["title"], got.get("icon"), &got["version"]), (&json!("Spend"), None, &json!(2)));

    // Slugs are one per workspace.
    let (code, _) = refused(&w, "uiPages:create", json!({ "workspaceId": s.ws, "spec": spec(&db), "slug": "ledger" }));
    assert_eq!(code, "conflict");
    create(&w, &s, json!({ "spec": spec(&db), "slug": "ledger-two" }));
    let listed = w.ui("uiPages:list", json!({ "workspaceId": s.ws }));
    assert_eq!(listed.as_array().unwrap().len(), 2);
    assert!(listed[0].get("spec").is_none(), "a listing leaves the spec out");
    assert_eq!(w.ui("uiPages:list", json!({ "workspaceId": s.ws, "pinned": true })).as_array().unwrap().len(), 1);

    assert_eq!(w.ui("uiPages:remove", json!({ "pageId": id, "expectedVersion": 2 }))["version"], 3);
    assert_eq!(w.ui("uiPages:get", json!({ "pageId": id })), Value::Null);
    assert_eq!(w.ui("uiPages:list", json!({ "workspaceId": s.ws })).as_array().unwrap().len(), 1);
    // Its slug is free again.
    create(&w, &s, json!({ "spec": spec(&db), "slug": "ledger" }));
}

#[test]
fn a_deleted_property_is_repaired_one_binding_at_a_time() {
    let w = World::new("ui-pages-repair");
    let s = w.studio("KRNL");
    let db = ledger(&w, &s, None);
    let id = create(&w, &s, json!({ "spec": spec(&db) }))["id"].as_str().unwrap().to_owned();
    // The date goes: the card's filter and the table's sort and column all name it now.
    w.ui(
        "databases:properties",
        json!({ "databaseId": db, "properties": [
            { "id": "p_item", "name": "Item", "type": "title" },
            { "id": "p_amount", "name": "Amount", "type": "number" },
        ] }),
    );
    let got = w.ui("uiPages:get", json!({ "pageId": id }));
    assert!(
        got["bindings"].as_array().unwrap().iter().any(|b| b["status"] == "missing_property"),
        "{}",
        got["bindings"]
    );

    // The Repair binding card mends the table's sort alone: the others are still broken, as they were.
    let mut mended = spec(&db);
    mended["root"]["children"][1]["sort"][0]["propertyId"] = json!("p_item");
    let changed = w.ui("uiPages:update", json!({ "pageId": id, "expectedVersion": 1, "spec": mended }));
    assert_eq!(changed["version"], 2);
    assert_eq!(w.ui("uiPages:get", json!({ "pageId": id }))["spec"], mended);

    // A change that breaks something new is still refused, and says what.
    let mut worse = mended.clone();
    worse["root"]["children"][0]["propertyId"] = json!("p_gone");
    let (code, message) = refused(&w, "uiPages:update", json!({ "pageId": id, "expectedVersion": 2, "spec": worse }));
    assert_eq!(code, "bad_request");
    assert!(message.contains("p_gone"), "{message}");
    // So is a new block bound to the property already gone: the leave is for where it was, not for its name.
    let mut more = mended.clone();
    more["root"]["children"]
        .as_array_mut()
        .unwrap()
        .push(json!({ "type": "data_table", "id": "dates", "databaseId": db, "propertyIds": ["p_item", "p_date"] }));
    let (code, message) = refused(&w, "uiPages:update", json!({ "pageId": id, "expectedVersion": 2, "spec": more }));
    assert_eq!(code, "bad_request");
    assert!(
        message.contains("root.children[2].propertyIds[1]: The database Ledger has no property p_date"),
        "{message}"
    );
    // And a new page gets no such leave: every binding must hold.
    let (code, _) = refused(&w, "uiPages:create", json!({ "workspaceId": s.ws, "spec": mended }));
    assert_eq!(code, "bad_request");
}

#[test]
fn specs_are_checked_in_full_before_anything_is_stored() {
    let w = World::new("ui-pages-valid");
    let s = w.studio("KRNL");
    let db = ledger(&w, &s, None);
    let try_spec = |spec: Value| refused(&w, "uiPages:create", json!({ "workspaceId": s.ws, "spec": spec }));

    let mut v2 = spec(&db);
    v2["specVersion"] = json!(2);
    assert_eq!(try_spec(v2).1, "The page spec is not valid: specVersion: Only spec version 1 is supported");

    let mut unknown = spec(&db);
    unknown["root"]["children"][0]["type"] = json!("raw_html");
    assert_eq!(try_spec(unknown).1, "The page spec is not valid: root.children[0].type: Unknown block type: raw_html");

    let mut typo = spec(&db);
    typo["root"]["children"][1]["propertyIds"][1] = json!("p_amonut");
    assert_eq!(
        try_spec(typo).1,
        "The page spec is not valid: root.children[1].propertyIds[1]: The database Ledger has no property p_amonut"
    );

    let mut missing = spec(&db);
    missing["root"]["children"][0]["databaseId"] = json!("db_not_here");
    assert_eq!(
        try_spec(missing).1,
        "The page spec is not valid: root.children[0].databaseId: No database db_not_here in this workspace"
    );

    // Too large: a spec past 1 MB of JSON is refused before it is read.
    let mut big = spec(&db);
    big["description"] = json!("x".repeat(1024 * 1024));
    let (code, message) = try_spec(big);
    assert_eq!(code, "bad_request");
    assert!(message.starts_with("A page spec can be at most 1024 KB of JSON"), "{message}");

    // Every problem is in the error's data, with its path.
    let mut many = spec(&db);
    many["root"]["children"][0]["format"] = json!("yen");
    many["root"]["children"][1]["limit"] = json!(5000);
    let e = w.ui_as(&w.app.identity, "uiPages:create", json!({ "workspaceId": s.ws, "spec": many })).unwrap_err();
    let AppError::AppWithData { data, .. } = e else { panic!("{e:?}") };
    assert_eq!(
        data[0].1,
        json!([
            { "path": "root.children[0].format", "message": "Expected one of currency_inr, currency_usd, number, percent, duration" },
            { "path": "root.children[1].limit", "message": "Expected a whole number from 1 to 500" },
        ])
    );
    assert_eq!(w.app.store.read(|r| r.count(Table::UiPages, &[])).unwrap(), 0);
}

#[test]
fn a_page_never_binds_another_workspaces_database() {
    let w = World::new("ui-pages-cross");
    let s = w.studio("KRNL");
    let other = w.studio("Elsewhere");
    let theirs = ledger(&w, &other, None);
    let (code, message) = refused(&w, "uiPages:create", json!({ "workspaceId": s.ws, "spec": spec(&theirs) }));
    assert_eq!(code, "bad_request");
    assert!(
        message.contains(&format!("root.children[0].databaseId: No database {theirs} in this workspace")),
        "{message}"
    );
    // Nor does a widget's write grant, nor a change to a page made here.
    let (_, message) = refused(
        &w,
        "uiWidgets:save",
        json!({ "workspaceId": s.ws, "manifest": manifest(&theirs), "htmlBundle": "<p>x</p>" }),
    );
    assert!(message.contains("No database"), "{message}");
    let mine = ledger(&w, &s, None);
    let page = create(&w, &s, json!({ "spec": spec(&mine) }));
    let (_, message) =
        refused(&w, "uiPages:update", json!({ "pageId": page["id"], "expectedVersion": 1, "spec": spec(&theirs) }));
    assert!(message.contains("No database"), "{message}");
    // And the other workspace's page is not reached through this one's.
    let theirs_page = create(&w, &other, json!({ "spec": spec(&theirs) }));
    assert_eq!(w.ui("uiPages:list", json!({ "workspaceId": s.ws })).as_array().unwrap().len(), 1);
    assert_eq!(w.ui("uiPages:get", json!({ "pageId": theirs_page["id"] }))["workspaceId"], json!(other.ws));
}

#[test]
fn viewers_read_pages_and_only_editors_change_them() {
    let f = Fixture::new("ui-pages-rbac");
    let db = ledger(&f.w, &f.s, Some(&f.p));
    let page = create(&f.w, &f.s, json!({ "spec": spec(&db), "projectId": f.p, "slug": "spend" }));
    // Priya can view the project's docs and nothing more.
    let read = f.w.ui_as(&f.priya, "uiPages:get", json!({ "pageId": page["id"] })).unwrap();
    assert_eq!(read["title"], "Ledger");
    assert_eq!(read["canEdit"], false);
    let listed = f.w.ui_as(&f.priya, "uiPages:list", json!({ "workspaceId": f.s.ws })).unwrap();
    assert_eq!(listed.as_array().unwrap().len(), 1);
    for (path, a) in [
        ("uiPages:create", json!({ "workspaceId": f.s.ws, "projectId": f.p, "spec": spec(&db) })),
        ("uiPages:update", json!({ "pageId": page["id"], "expectedVersion": 1, "title": "Mine" })),
        ("uiPages:remove", json!({ "pageId": page["id"] })),
        (
            "uiWidgets:save",
            json!({ "workspaceId": f.s.ws, "projectId": f.p, "manifest": manifest(&db), "htmlBundle": "<p>x</p>" }),
        ),
        ("templates:install", json!({ "workspaceId": f.s.ws, "projectId": f.p, "template": "burn-tracker@v1" })),
    ] {
        let (code, _) = code_and_message(f.w.ui_as(&f.priya, path, a).unwrap_err());
        assert_eq!(code, "forbidden", "{path}");
    }
    assert_eq!(f.w.app.store.read(|r| r.count(Table::Databases, &[])).unwrap(), 1, "the refused install made nothing");

    // A page in a project hidden from a member is not there for them.
    f.w.set_access(
        &f.pm,
        Some(&f.p),
        json!({ "chat": "none", "issues": "none", "docs": "none", "boards": "none", "agents": "none" }),
    );
    assert_eq!(f.w.ui_as(&f.priya, "uiPages:get", json!({ "pageId": page["id"] })).unwrap(), Value::Null);
    assert_eq!(f.w.ui_as(&f.priya, "uiPages:list", json!({ "workspaceId": f.s.ws })).unwrap(), json!([]));
}

#[test]
fn a_read_only_agent_key_reads_pages_and_changes_none() {
    let f = Fixture::new("ui-pages-readonly");
    let db = ledger(&f.w, &f.s, Some(&f.p));
    create(&f.w, &f.s, json!({ "spec": spec(&db), "projectId": f.p, "slug": "spend" }));
    let (id, key) = f.w.key(&f.s, "Reader");
    f.w.patch(Table::ApiKeys, &id, json!({ "scope": { "projects": [f.p], "level": "read", "expiresAt": 4.0e12 } }));
    f.w.put(
        Table::Members,
        json!({ "workspaceId": f.s.ws, "kind": "agent", "name": "reader", "role": "member",
                "agent": { "runtime": "local", "keyId": id, "createdBy": f.s.owner } }),
    );
    let Reply::Result(page) = f.w.dispatch(&key, "reader", "ui_page_get", json!({ "page": "spend" })) else { panic!() };
    assert_eq!(page["slug"], "spend");
    let Reply::Result(listed) = f.w.dispatch(&key, "reader", "ui_page_list", json!({})) else { panic!() };
    assert_eq!(listed["pages"].as_array().unwrap().len(), 1);
    let Reply::Result(told) = f.w.dispatch(&key, "reader", "ui_guide", json!({})) else { panic!() };
    assert!(told["guide"].is_string());
    for (action, a) in [
        ("ui_page_create", json!({ "spec": spec(&db), "project": "KOB" })),
        ("ui_page_update", json!({ "page": "spend", "expected_version": 1, "title": "x" })),
        ("ui_widget_save", json!({ "manifest": manifest(&db), "html_bundle": "<p>x</p>" })),
        ("template_install", json!({ "template": "burn-tracker@v1" })),
    ] {
        let Reply::Refused { code, message, status, .. } = f.w.dispatch(&key, "reader", action, a) else {
            panic!("{action}")
        };
        assert_eq!((code.as_str(), status), ("forbidden", 403), "{action}");
        assert_eq!(message, format!("level: this workspace API key is read-only, so it cannot use {action}"));
    }
}

#[test]
fn an_agent_key_reaches_only_its_own_workspace() {
    let f = Fixture::new("ui-pages-agent");
    let other = f.w.studio("Elsewhere");
    let theirs = ledger(&f.w, &other, None);
    let theirs_page = create(&f.w, &other, json!({ "spec": spec(&theirs), "slug": "theirs" }));
    let db = ledger(&f.w, &f.s, Some(&f.p));
    let made =
        f.agent("ui_page_create", json!({ "spec": spec(&db), "project": "KOB", "slug": "agent-page", "pinned": true }));
    assert_eq!(made["version"], 1);
    let got = f.agent("ui_page_get", json!({ "page": "agent-page" }));
    assert_eq!(got["projectId"], json!(f.p));
    let updated = f.agent("ui_page_update", json!({ "page": made["id"], "expected_version": 1, "title": "Agent's" }));
    assert_eq!(updated["version"], 2);
    f.no("ui_page_get", json!({ "page": theirs_page["id"] }), "not_found", "No such page");
    f.no("ui_page_get", json!({ "page": "theirs" }), "not_found", "No such page");
    let e = f.w.call(&f.key, BOT, "ui_page_create", json!({ "spec": spec(&theirs) })).unwrap_err();
    assert!(code_and_message(e).1.contains("No database"));
    assert_eq!(f.agent("ui_page_list", json!({}))["pages"].as_array().unwrap().len(), 1);
}

/// An app with two workspaces of one person, served to a sign-in limited to the first (remote_auth.rs).
fn scoped_world(name: &str) -> (World, Identity, String, String, String) {
    let dir = test_dir(&format!("krnl-ui-{name}-"));
    let db = dir.path().join("krnl.db");
    let ada = Identity { token_identifier: "token|ada".into(), name: "Ada".into(), email: String::new() };
    let (first, second, theirs) = {
        let w = World {
            app: Arc::new(App::new(Store::open_for_test(&db, &[6u8; 32]).unwrap(), ada.clone(), None)),
            _dir: None,
        };
        let one = w.studio("One");
        let two = w.studio("Two");
        let db2 = ledger(&w, &two, None);
        let page = create(&w, &two, json!({ "spec": spec(&db2), "slug": "two" }));
        let user = w.app.store.read(|r| Ok(Ctx::new(&w.app, &ada).user(r)?.unwrap())).unwrap();
        w.app
            .store
            .write(|wr| {
                krnl_store::sign_in::bind(
                    wr,
                    "token|ada-one",
                    user["_id"].as_str().unwrap(),
                    krnl_store::sign_in::Via::Import,
                )
            })
            .unwrap();
        (one.ws, two.ws, page["id"].as_str().unwrap().to_owned())
    };
    let tokens = json!([
        { "token": "ada-token-0123456789abcdef0123456789abcd", "id": "ada" },
        { "token": "ada-one-token-0123456789abcdef01234567", "id": "ada-one", "workspace_id": first },
    ]);
    let mut app = App::new(Store::open_for_test(&db, &[6u8; 32]).unwrap(), ada, None);
    app.install_remote_auth(crate::remote_auth::RemoteAuth::tokens(&tokens.to_string(), None).unwrap());
    let one = Identity { token_identifier: "token|ada-one".into(), name: "Ada".into(), email: String::new() };
    (World { app: Arc::new(app), _dir: Some(dir) }, one, first, second, theirs)
}

#[test]
fn a_sign_in_limited_to_one_workspace_reaches_no_other_workspaces_pages() {
    let (w, one, first, second, theirs) = scoped_world("scoped");
    assert_eq!(w.ui_as(&one, "uiPages:get", json!({ "pageId": theirs })).unwrap(), Value::Null);
    assert_eq!(w.ui_as(&one, "uiPages:get", json!({ "workspaceId": second, "slug": "two" })).unwrap(), Value::Null);
    assert_eq!(w.ui_as(&one, "uiPages:list", json!({ "workspaceId": second })).unwrap(), json!([]));
    assert_eq!(w.ui_as(&one, "uiWidgets:list", json!({ "workspaceId": second })).unwrap(), json!([]));
    for (path, a) in [
        ("uiPages:update", json!({ "pageId": theirs, "expectedVersion": 1, "title": "x" })),
        ("uiPages:remove", json!({ "pageId": theirs })),
        ("templates:install", json!({ "workspaceId": second, "template": "burn-tracker@v1" })),
        ("uiWidgets:save", json!({ "workspaceId": second, "manifest": manifest("x"), "htmlBundle": "<p>x</p>" })),
    ] {
        let (code, message) = code_and_message(w.ui_as(&one, path, a).unwrap_err());
        assert_eq!((code.as_str(), message.as_str()), ("forbidden", "You are not in this workspace"), "{path}");
    }
    // Its own workspace works as ever.
    let installed =
        w.ui_as(&one, "templates:install", json!({ "workspaceId": first, "template": "burn-tracker@v1" })).unwrap();
    assert_eq!(installed["installed"], true);
}

#[test]
fn widgets_are_saved_by_slug_in_versions_with_a_checked_manifest_and_bundle() {
    let w = World::new("ui-widgets");
    let s = w.studio("KRNL");
    let db = ledger(&w, &s, None);
    let save = |a: Value| {
        let mut a = a;
        a["workspaceId"] = json!(s.ws);
        w.ui_as(&w.app.identity, "uiWidgets:save", a)
    };
    let made = save(
        json!({ "manifest": manifest(&db), "htmlBundle": "<p id=x></p><script>krnlWidget.onData(()=>{})</script>" }),
    )
    .unwrap();
    assert_eq!((&made["slug"], &made["version"]), (&json!("spend-gauge"), &json!(1)));
    let id = made["id"].as_str().unwrap().to_owned();
    // Saving the same slug again is a new version, made to the one it names.
    let (code, message) =
        code_and_message(save(json!({ "manifest": manifest(&db), "htmlBundle": "<p>2</p>" })).unwrap_err());
    assert_eq!(code, "conflict");
    assert!(message.contains("it is at version 1"), "{message}");
    let two =
        save(json!({ "manifest": manifest(&db), "htmlBundle": "<p>2</p>", "expectedVersion": 1, "title": "Gauge" }))
            .unwrap();
    assert_eq!((&two["id"], &two["version"]), (&json!(id), &json!(2)));
    let got = w.ui("uiWidgets:get", json!({ "widgetId": id }));
    assert_eq!(
        (&got["htmlBundle"], &got["title"], &got["specVersion"]),
        (&json!("<p>2</p>"), &json!("Gauge"), &json!(1))
    );
    assert_eq!(got["manifest"], manifest(&db));
    assert_eq!(w.ui("uiWidgets:get", json!({ "workspaceId": s.ws, "slug": "spend-gauge" }))["_id"], json!(id));
    let listed = w.ui("uiWidgets:list", json!({ "workspaceId": s.ws }));
    assert_eq!(listed.as_array().unwrap().len(), 1);
    assert!(listed[0].get("htmlBundle").is_none(), "a listing leaves the markup out");

    // The manifest is checked strictly: undeclared fields, malformed scopes, grants to unknown properties.
    let mut extra = manifest(&db);
    extra["network"] = json!("https://evil.example");
    assert_eq!(
        code_and_message(save(json!({ "manifest": extra, "htmlBundle": "<p>x</p>" })).unwrap_err()).1,
        "The widget manifest is not valid: network: Unknown field. Use manifestVersion, slug, name, version, description, reads, allowedActions"
    );
    let mut scope = manifest(&db);
    scope["slug"] = json!("other");
    scope["allowedActions"][0]["propertyIds"] = json!(["p_item", "p_secret"]);
    assert_eq!(
        code_and_message(save(json!({ "manifest": scope, "htmlBundle": "<p>x</p>" })).unwrap_err()).1,
        "The widget manifest is not valid: manifest.allowedActions[0].propertyIds[1]: The database Ledger has no property p_secret"
    );
    let mut url = manifest(&db);
    url["slug"] = json!("other");
    url["allowedActions"] = json!([{ "type": "open_url", "urlPrefixes": ["https:"] }]);
    assert!(code_and_message(save(json!({ "manifest": url, "htmlBundle": "<p>x</p>" })).unwrap_err())
        .1
        .contains("urlPrefixes[0]"));
    // The bundle has a byte cap.
    let mut big = manifest(&db);
    big["slug"] = json!("big");
    let (code, message) = code_and_message(
        save(json!({ "manifest": big, "htmlBundle": "x".repeat(MAX_HTML_BUNDLE_BYTES + 1) })).unwrap_err(),
    );
    assert_eq!(
        (code.as_str(), message.as_str()),
        ("bad_request", "The widget is not valid: htmlBundle: Larger than 512 KB")
    );

    // A page binds a stored widget by slug, and is checked against its declared reads.
    let page_spec = |bindings: Value| {
        json!({ "specVersion": 1, "id": "p", "title": "W", "root": { "type": "embedded_widget", "id": "w",
                "widgetSlug": "spend-gauge", "bindings": bindings } })
    };
    let wrong = page_spec(json!({ "spend": { "kind": "value", "value": 1 } }));
    let (_, message) = refused(&w, "uiPages:create", json!({ "workspaceId": s.ws, "spec": wrong }));
    assert_eq!(message, "The page spec is not valid: root.bindings.spend.kind: The widget expects aggregate here");
    let right = page_spec(
        json!({ "spend": { "kind": "aggregate", "databaseId": db, "propertyId": "p_amount", "aggregation": "sum" } }),
    );
    let page = create(&w, &s, json!({ "spec": right }));
    let got = w.ui("uiPages:get", json!({ "pageId": page["id"] }));
    assert_eq!(got["widgets"], json!([{ "id": id, "manifest": manifest(&db), "htmlBundle": "<p>2</p>" }]));

    assert_eq!(w.ui("uiWidgets:remove", json!({ "widgetId": id, "expectedVersion": 2 }))["archived"], true);
    assert_eq!(w.ui("uiWidgets:get", json!({ "widgetId": id })), Value::Null);
    assert_eq!(w.ui("uiPages:get", json!({ "pageId": page["id"] }))["widgets"], json!([]));
}

#[test]
fn a_change_to_a_page_tells_the_windows_that_read_it() {
    let w = World::new("ui-pages-live");
    let s = w.studio("KRNL");
    let db = ledger(&w, &s, None);
    let page = create(&w, &s, json!({ "spec": spec(&db) }));
    let ctx = Ctx::new(&w.app, &w.app.identity);
    let Some(Run::Query(get)) = super::find("uiPages:get", "query") else { panic!() };
    let Some(Run::Mutation(update)) = super::find("uiPages:update", "mutation") else { panic!() };
    let Some(Run::Query(list)) = super::find("uiWidgets:list", "query") else { panic!() };
    let read = w.app.store.read(|r| {
        get(&ctx, r, json!({ "pageId": page["id"] })).map_err(anyhow::Error::from)?;
        list(&ctx, r, json!({ "workspaceId": s.ws })).map_err(anyhow::Error::from)?;
        Ok(r.reads())
    });
    let read = read.unwrap();
    let (_, wrote) = w
        .app
        .store
        .write_tracked(|wr| {
            update(&ctx, wr, json!({ "pageId": page["id"], "expectedVersion": 1, "title": "New" }))
                .map_err(anyhow::Error::from)
        })
        .unwrap();
    let topics = |scopes| w.app.store.read(|r| w.app.topics.deps(r, scopes, None)).unwrap();
    let (heard, told) = (topics(&read), topics(&wrote));
    let names =
        |t: &Value| t["tables"].as_array().unwrap().iter().map(|x| x.as_str().unwrap().to_owned()).collect::<Vec<_>>();
    assert!(
        told.iter().any(|t| names(t).contains(&"uiPages".into()) && heard.iter().any(|h| h["topic"] == t["topic"])),
        "read {heard:?}, wrote {told:?}"
    );
}

/// hub/src/components/intelligent-ui/templates/burnTracker.ts's widget markup, as the hub has it.
fn hub_gauge_html() -> String {
    let path =
        concat!(env!("CARGO_MANIFEST_DIR"), "/../../../hub/src/components/intelligent-ui/templates/burnTracker.ts");
    let ts = std::fs::read_to_string(path).unwrap();
    let start = ts.find("const GAUGE_HTML = String.raw`").unwrap() + "const GAUGE_HTML = String.raw`".len();
    let end = start + ts[start..].find("`;\n").unwrap();
    ts[start..end].to_owned()
}

// v1 and v2 are byte for byte as shipped (every install's digest is the bundle's), so their gauge is still the one
// that showed a breach in the brand orange; v3 shows it in red.
#[test]
fn the_built_in_burn_tracker_v1_to_v4_are_as_shipped() {
    use sha2::{Digest, Sha256};
    let dir = concat!(env!("CARGO_MANIFEST_DIR"), "/src/functions/ui_templates");
    let hex = |f: &str| {
        let bytes = std::fs::read(format!("{dir}/{f}")).unwrap();
        Sha256::digest(bytes).iter().map(|b| format!("{b:02x}")).collect::<String>()
    };
    assert_eq!(hex("burn_tracker_v1.json"), "6b8155b88c190fb2f47f14fb81a8423d30a8bb91d814483b57aadc4bc0a7bbc2");
    assert_eq!(hex("burn_tracker_v2.json"), "14abf9cfae6878717375398125ad0bf5bf5c49e53b307c9591ce0c40d8989f7b");
    assert_eq!(hex("burn_tracker_v3.json"), "fab7b0c46ff94725ee1a4070fccb5c63ed80e3b1955c2de143132536ea01356d");
    assert_eq!(hex("burn_tracker_v4.json"), "b5ee321267356b63c1d08665c1571eedd719e212960b36fbbb8fd3d629d919a7");
    let t = super::ui_templates::built_in("burn-tracker@v1").unwrap();
    let v2 = super::ui_templates::built_in("burn-tracker@v2").unwrap();
    let v3 = super::ui_templates::built_in("burn-tracker@v3").unwrap();
    let gauge = t["widgets"][0]["htmlBundle"].as_str().unwrap();
    assert_eq!(gauge, v2["widgets"][0]["htmlBundle"].as_str().unwrap());
    assert!(gauge.contains(".breach{color:var(--accent-500)!important}"));
    assert!(v3["widgets"][0]["htmlBundle"].as_str().unwrap().contains(".breach{color:var(--danger-fg)!important}"));
    assert_eq!(t["widgets"][0]["manifest"]["slug"], "burn-runway-gauge");
    assert_eq!(t["pages"][0]["spec"]["templateKey"], "burn_tracker");
    assert_eq!(t["pages"][0]["spec"]["root"]["children"][0]["children"][0]["databaseId"], "db_burn_expenses");
    let refs: Vec<&str> = t["databases"].as_array().unwrap().iter().map(|d| d["ref"].as_str().unwrap()).collect();
    assert_eq!(refs, ["db_burn_expenses", "db_burn_subscriptions"]);
}

/// Every databaseId a value names, anywhere in it.
fn database_ids(v: &Value, out: &mut Vec<String>) {
    match v {
        Value::Object(o) => {
            for (k, x) in o {
                if k == "databaseId" {
                    out.push(x.as_str().unwrap().to_owned());
                } else {
                    database_ids(x, out);
                }
            }
        }
        Value::Array(a) => a.iter().for_each(|x| database_ids(x, out)),
        _ => {}
    }
}

#[test]
fn an_agent_installs_the_burn_tracker_in_one_call_and_its_bindings_survive_renames() {
    let f = Fixture::new("ui-template");
    let installed = f.agent("template_install", json!({ "template": "burn-tracker@v1", "project": "KOB" }));
    assert_eq!((&installed["installed"], &installed["template"]), (&json!(true), &json!("burn-tracker@v1")));
    let dbs = installed["databases"].as_array().unwrap();
    assert_eq!(dbs.len(), 2);
    let expenses = dbs[0]["id"].as_str().unwrap().to_owned();
    let subscriptions = dbs[1]["id"].as_str().unwrap().to_owned();
    assert_eq!((&dbs[0]["ref"], &dbs[0]["name"]), (&json!("db_burn_expenses"), &json!("Expenses")));
    // The template's property ids are the databases' own.
    let props: Vec<&str> = dbs[0]["properties"].as_array().unwrap().iter().map(|p| p["id"].as_str().unwrap()).collect();
    assert_eq!(props, ["p_item", "p_vendor", "p_category", "p_date", "p_amount", "p_recurring"]);
    assert_eq!(installed["widgets"][0]["slug"], "burn-runway-gauge");
    let widget_id = installed["widgets"][0]["id"].as_str().unwrap().to_owned();
    assert_eq!(installed["pages"][0]["slug"], "burn-tracker");

    // One Tier 1 page, bound to the new databases by id, with its Tier 2 widget stored and named by id.
    let page = f.agent("ui_page_get", json!({ "page": "burn-tracker" }));
    assert_eq!((&page["pinned"], &page["projectId"], &page["icon"]), (&json!(true), &json!(f.p), &json!("🔥")));
    let mut ids = vec![];
    database_ids(&page["spec"], &mut ids);
    assert!(ids.len() > 10);
    assert!(ids.iter().all(|id| *id == expenses || *id == subscriptions), "{ids:?}");
    let widget_block = &page["spec"]["root"]["children"][1]["children"][0];
    assert_eq!(
        (&widget_block["widgetId"], &widget_block["widgetSlug"]),
        (&json!(widget_id), &json!("burn-runway-gauge"))
    );
    assert_eq!(page["widgets"][0]["id"], json!(widget_id));
    assert_eq!(page["widgets"][0]["manifest"]["allowedActions"][0]["databaseId"], json!(expenses));
    let v1 = super::ui_templates::built_in("burn-tracker@v1").unwrap();
    assert_eq!(page["widgets"][0]["htmlBundle"], v1["widgets"][0]["htmlBundle"]);
    let statuses: Vec<&Value> = page["bindings"].as_array().unwrap().iter().map(|b| &b["status"]).collect();
    assert!(statuses.iter().all(|s| **s == "ok"), "{}", page["bindings"]);
    // The stored spec is still a valid spec, the same one the hub renders.
    assert_eq!(super::ui_spec::validate_page_spec(&page["spec"], &[page["widgets"][0].clone()]), Ok(()));

    // A column renamed: every binding still names it, by its id, under its new name.
    f.agent("db_property_update", json!({ "database": expenses, "property": "Amount", "name": "Cost (₹)" }));
    let page = f.agent("ui_page_get", json!({ "page": "burn-tracker" }));
    let amount: Vec<&Value> = page["bindings"]
        .as_array()
        .unwrap()
        .iter()
        .flat_map(|b| b["properties"].as_array().unwrap())
        .filter(|p| p["propertyId"] == "p_amount")
        .collect();
    assert!(amount.len() > 5);
    assert!(amount.iter().all(|p| p["name"] == "Cost (₹)" && p["status"] == "ok"));
    assert!(page["bindings"].as_array().unwrap().iter().all(|b| b["status"] == "ok"));
    // A column deleted: the bindings that named it say so, and the rest still read.
    f.agent("db_property_remove", json!({ "database": expenses, "property": "Vendor" }));
    let page = f.agent("ui_page_get", json!({ "page": "burn-tracker" }));
    let broken: Vec<&str> = page["bindings"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|b| b["status"] != "ok")
        .map(|b| b["path"].as_str().unwrap())
        .collect();
    assert_eq!(broken, ["root.children[2].children[0].tabs[0].children[0]"]);
    assert_eq!(page["version"], 1, "the page itself did not change");

    // Installing again under the same name returns the first install; a named install is a second copy.
    let again = f.agent("template_install", json!({ "template": "burn-tracker@v1", "project": "KOB" }));
    assert_eq!((&again["installed"], &again["pages"][0]["id"]), (&json!(false), &installed["pages"][0]["id"]));
    assert_eq!(f.w.app.store.read(|r| r.count(Table::Databases, &[])).unwrap(), 2);
    let second =
        f.agent("template_install", json!({ "template": "burn-tracker@v1", "project": "KOB", "slug": "burn-ops" }));
    assert_eq!(second["installed"], true);
    assert_eq!(second["pages"][0]["slug"], "burn-ops");
    assert_eq!(second["widgets"][0]["slug"], "burn-ops-burn-runway-gauge");
    assert_ne!(second["databases"][0]["id"], installed["databases"][0]["id"]);
    let pages = f.agent("ui_page_list", json!({ "project": "KOB" }));
    assert_eq!(pages["pages"].as_array().unwrap().len(), 2);
    assert_eq!(f.agent("ui_widget_list", json!({}))["widgets"].as_array().unwrap().len(), 2);
    let widget = f.agent("ui_widget_get", json!({ "widget": "burn-ops-burn-runway-gauge" }));
    assert_eq!(widget["manifest"]["allowedActions"][0]["databaseId"], second["databases"][0]["id"]);
}

#[test]
fn an_install_lands_whole_or_not_at_all() {
    let w = World::new("ui-template-atomic");
    let s = w.studio("KRNL");
    let mut bundle = super::ui_templates::built_in("burn-tracker@v1").unwrap();
    bundle["key"] = json!("burn-copy");
    // The page names a property no database has: nothing is made, the databases included.
    bundle["pages"][0]["spec"]["root"]["children"][0]["children"][0]["propertyId"] = json!("p_nope");
    let (code, message) = refused(&w, "templates:install", json!({ "workspaceId": s.ws, "bundle": bundle }));
    assert_eq!(code, "bad_request");
    assert!(
        message.contains("root.children[0].children[0].propertyId: The database Expenses has no property p_nope"),
        "{message}"
    );
    for table in [Table::Databases, Table::UiPages, Table::UiWidgets] {
        assert_eq!(w.app.store.read(|r| r.count(table, &[])).unwrap(), 0, "{}", table.name());
    }
    // A declarative bundle of the caller's own installs like a built-in one.
    let own = json!({ "key": "crm", "version": 1, "databases": [{ "ref": "people", "name": "People", "properties": [
        { "id": "name", "name": "Name", "type": "title" }, { "id": "deal", "name": "Deal", "type": "number" }] }],
        "pages": [{ "slug": "crm", "spec": { "specVersion": 1, "id": "crm", "title": "CRM", "root": {
            "type": "kpi_card", "id": "k", "title": "Pipeline", "databaseId": "people", "propertyId": "deal",
            "aggregation": "sum", "format": "currency_usd" } } }] });
    let done = w.ui("templates:install", json!({ "workspaceId": s.ws, "bundle": own }));
    let people = done["databases"][0]["id"].as_str().unwrap();
    let page = w.ui("uiPages:get", json!({ "workspaceId": s.ws, "slug": "crm" }));
    assert_eq!(page["spec"]["root"]["databaseId"], json!(people));
    assert_eq!(page["template"]["id"], "crm@v1");
    assert_eq!(page["title"], "CRM");
    let (_, message) = refused(&w, "templates:install", json!({ "workspaceId": s.ws, "template": "nope@v1" }));
    assert_eq!(message, "No template nope@v1. Built in: health@v1, deals@v1, money@v1, habits@v1, films@v1, content@v1, invoices@v1, trips@v1, hiring@v1, books@v1, stock@v1, event@v1, burn-tracker@v5");
}

#[test]
fn a_page_in_a_doc_is_filed_with_the_doc() {
    let f = Fixture::new("ui-pages-embedded");
    let db = ledger(&f.w, &f.s, Some(&f.p));
    let doc = f.w.put(
        Table::Docs,
        json!({ "workspaceId": f.s.ws, "projectId": f.p, "title": "Spend notes", "archived": false, "createdBy": f.s.owner }),
    );
    let page = create(&f.w, &f.s, json!({ "spec": spec(&db), "embeddedInDocId": doc }));
    let got = f.w.ui("uiPages:get", json!({ "pageId": page["id"] }));
    // It is given the doc's project as it is now, and keeps no place of its own.
    assert_eq!((&got["embeddedInDocId"], &got["projectId"]), (&json!(doc), &json!(f.p)));
    let stored = f.w.app.store.read(|r| r.get(Table::UiPages, page["id"].as_str().unwrap())).unwrap().unwrap();
    assert!(stored.get("projectId").is_none() && stored.get("folderId").is_none(), "{stored:?}");
    let inside = f.w.ui("uiPages:list", json!({ "workspaceId": f.s.ws, "embeddedInDocId": doc }));
    assert_eq!(inside.as_array().unwrap().len(), 1);
    let (code, _) = refused(
        &f.w,
        "uiPages:create",
        json!({ "workspaceId": f.s.ws, "spec": spec(&db), "embeddedInDocId": doc, "projectId": f.p }),
    );
    assert_eq!(code, "bad_request");
    let elsewhere = f.w.studio("Elsewhere");
    let their_doc = f.w.put(Table::Docs, json!({ "workspaceId": elsewhere.ws, "title": "Theirs", "archived": false }));
    let (code, _) = refused(
        &f.w,
        "uiPages:create",
        json!({ "workspaceId": f.s.ws, "spec": spec(&db), "embeddedInDocId": their_doc }),
    );
    assert_eq!(code, "not_found");
}

// The kit lists each tool by its action, the reads marked read-only, and so does a person's connection; a call through
// dispatch with an argument its tool does not take is refused before anything is done (KOB-69).
#[test]
fn the_kit_lists_the_ui_tools_and_dispatch_refuses_an_argument_they_do_not_take() {
    let reads = ["ui_guide", "ui_page_get", "ui_page_list", "ui_widget_get", "ui_widget_list"];
    for name in [
        "ui_guide",
        "ui_page_create",
        "ui_page_update",
        "ui_page_get",
        "ui_page_list",
        "ui_widget_save",
        "ui_widget_get",
        "ui_widget_list",
        "template_install",
    ] {
        let tool = krnl_mcp::kit_tools().iter().find(|t| t.name == name).unwrap_or_else(|| panic!("{name}"));
        assert_eq!((tool.action.as_str(), tool.read_only), (name, reads.contains(&name)), "{name}");
        assert!(krnl_mcp::remote_tools().iter().any(|t| t.name == name), "{name}");
        assert!(krnl_mcp::agent_tools().iter().any(|t| t.name == name), "{name}");
    }
    let f = Fixture::new("ui-pages-catalog");
    let db = ledger(&f.w, &f.s, Some(&f.p));
    let a = json!({ "manifest": manifest(&db), "html_bundle": "<p>x</p>", "fodler": "Notes" });
    let Reply::Refused { code, message, .. } = f.w.dispatch(&f.key, BOT, "ui_widget_save", a) else { panic!() };
    assert_eq!(code, "bad_request");
    assert!(
        message.starts_with("ui_widget_save does not take \"fodler\". It takes: manifest, html_bundle"),
        "{message}"
    );
}

/// A folder only the owner is let into.
fn owners_folder(f: &Fixture, name: &str) -> String {
    let folder = f.w.ui("folders:create", json!({ "projectId": f.p, "name": name })).as_str().unwrap().to_owned();
    f.w.ui("folders:setAccess", json!({ "folderId": folder, "members": [f.s.owner] }));
    folder
}

fn get_as(f: &Fixture, who: &Identity, page: &Value) -> Value {
    f.w.ui_as(who, "uiPages:get", json!({ "pageId": page })).unwrap()
}

// P1: an embedded page is reached where its doc is now, so a doc moved into a restricted folder takes its page with
// it at once, one archived takes it away, and a doc copied to a new id (a move across audiences) brings it along.
#[test]
fn an_embedded_page_is_wherever_its_doc_is_now() {
    let f = Fixture::new("ui-pages-embedded-move");
    let db = ledger(&f.w, &f.s, Some(&f.p));
    let doc = f.w.put(
        Table::Docs,
        json!({ "workspaceId": f.s.ws, "projectId": f.p, "title": "Spend notes", "markdown": "", "archived": false,
                "createdBy": f.s.owner }),
    );
    let page = create(&f.w, &f.s, json!({ "spec": spec(&db), "embeddedInDocId": doc, "slug": "notes-spend" }));
    let id = page["id"].clone();
    assert_eq!(get_as(&f, &f.priya, &id)["projectId"], json!(f.p));
    assert_eq!(
        f.w.ui_as(&f.priya, "uiPages:list", json!({ "workspaceId": f.s.ws })).unwrap().as_array().unwrap().len(),
        1
    );

    let folder = owners_folder(&f, "Board only");
    f.w.ui("knowledge:move", json!({ "docId": doc, "parentId": null, "folderId": folder }));
    assert_eq!(get_as(&f, &f.priya, &id), Value::Null);
    for a in [
        json!({ "workspaceId": f.s.ws }),
        json!({ "workspaceId": f.s.ws, "projectId": f.p }),
        json!({ "workspaceId": f.s.ws, "embeddedInDocId": doc }),
    ] {
        assert_eq!(f.w.ui_as(&f.priya, "uiPages:list", a.clone()).unwrap(), json!([]), "{a}");
    }
    assert_eq!(get_as(&f, &f.w.app.identity, &id)["folderId"], json!(folder));
    // The owner still edits it where it now is.
    f.w.ui("uiPages:update", json!({ "pageId": id, "expectedVersion": 1, "title": "Board spend" }));

    // A doc that is archived takes its page with it, for everyone, and fails closed for a change too.
    f.w.patch(Table::Docs, &doc, json!({ "archived": true }));
    assert_eq!(get_as(&f, &f.w.app.identity, &id), Value::Null);
    let (code, _) = refused(&f.w, "uiPages:update", json!({ "pageId": id, "expectedVersion": 2, "title": "x" }));
    assert_eq!(code, "not_found");
    f.w.patch(Table::Docs, &doc, json!({ "archived": false }));

    // A copy to a new id brings its pages along, each as a fresh row: they are reached as the copy is.
    let copy = f.w.put(
        Table::Docs,
        json!({ "workspaceId": f.s.ws, "projectId": f.p, "title": "Spend notes", "markdown": "", "archived": false,
                "createdBy": f.s.owner }),
    );
    f.w.app.store.write(|w| super::ui_pages::follow_doc(w, &doc, &copy).map_err(anyhow::Error::from)).unwrap();
    assert_eq!(get_as(&f, &f.w.app.identity, &id), Value::Null);
    let listed =
        f.w.ui_as(&f.priya, "uiPages:list", json!({ "workspaceId": f.s.ws, "embeddedInDocId": copy })).unwrap();
    let moved = get_as(&f, &f.priya, &listed[0]["_id"]);
    assert_ne!(moved["_id"], id);
    assert_eq!(
        (&moved["embeddedInDocId"], &moved["title"], &moved["version"]),
        (&json!(copy), &json!("Board spend"), &json!(3))
    );
}

/// A widget with this slug and `bytes` of markup.
fn sized_widget(w: &World, s: &Studio, db: &str, slug: &str, bytes: usize, expected: Option<i64>) -> Value {
    let mut m = manifest(db);
    m["slug"] = json!(slug);
    let mut a = json!({ "workspaceId": s.ws, "manifest": m, "htmlBundle": "x".repeat(bytes) });
    if let Some(v) = expected {
        a["expectedVersion"] = json!(v);
    }
    w.ui("uiWidgets:save", a)
}

fn widget_page(db: &str, slugs: &[String]) -> Value {
    let blocks: Vec<Value> = slugs
        .iter()
        .enumerate()
        .map(|(i, slug)| {
            json!({ "type": "embedded_widget", "id": format!("w{i}"), "widgetSlug": slug,
                    "bindings": { "spend": { "kind": "aggregate", "databaseId": db, "aggregation": "count" } } })
        })
        .collect();
    json!({ "specVersion": 1, "id": "widgets", "title": "Widgets", "root": { "type": "stack", "id": "root", "children": blocks } })
}

// P1: a page names at most 16 stored widgets, each once however many blocks show it, and their markup comes to at
// most 2 MB together, on a write (checked before any widget is read, and by manifest only) and on a read.
#[test]
fn a_page_embeds_stored_widgets_within_its_budget() {
    let w = World::new("ui-pages-budget");
    let s = w.studio("KRNL");
    let db = ledger(&w, &s, None);
    let many: Vec<String> = (0..17).map(|i| format!("g{i}")).collect();
    let (code, message) =
        refused(&w, "uiPages:create", json!({ "workspaceId": s.ws, "spec": widget_page(&db, &many) }));
    assert_eq!(
        (code.as_str(), message.as_str()),
        ("bad_request", "A page can embed at most 16 stored widgets; this one names 17")
    );
    // One widget in forty blocks is one widget.
    sized_widget(&w, &s, &db, "g0", 100, None);
    create(&w, &s, json!({ "spec": widget_page(&db, &vec!["g0".to_owned(); 40]) }));

    let five: Vec<String> = (1..=5).map(|i| format!("g{i}")).collect();
    for slug in &five {
        sized_widget(&w, &s, &db, slug, 400_000, None);
    }
    let page = create(&w, &s, json!({ "spec": widget_page(&db, &five) }));
    let got = w.ui("uiPages:get", json!({ "pageId": page["id"] }));
    assert_eq!(got["widgets"].as_array().unwrap().len(), 5);
    assert!(got.get("widgetsOmitted").is_none());
    // One grows past the budget: a read draws what fits and says what it left out, and a save is refused.
    sized_widget(&w, &s, &db, "g5", 500_000, Some(1));
    let got = w.ui("uiPages:get", json!({ "pageId": page["id"] }));
    assert_eq!(got["widgets"].as_array().unwrap().len(), 4);
    assert_eq!(
        (&got["widgetsOmitted"][0]["slug"], &got["widgetsOmitted"][0]["reason"]),
        (&json!("g5"), &json!("over_byte_budget"))
    );
    let (code, message) = refused(
        &w,
        "uiPages:update",
        json!({ "pageId": page["id"], "expectedVersion": 1, "spec": widget_page(&db, &five) }),
    );
    assert_eq!(
        (code.as_str(), message.as_str()),
        ("bad_request", "The stored widgets a page embeds can come to at most 2048 KB of markup together")
    );
    assert_eq!(w.ui("uiWidgets:get", json!({ "workspaceId": s.ws, "slug": "g5" }))["bytes"], 500_000);
}

/// A bundle of the caller's own, with one database and the pages named.
fn crm_bundle(pages: &[&str], deal: &str) -> Value {
    let pages: Vec<Value> = pages
        .iter()
        .map(|slug| {
            json!({ "slug": slug, "spec": { "specVersion": 1, "id": slug.replace('-', "_"), "title": "CRM", "root": {
                "type": "kpi_card", "id": "k", "title": "Pipeline", "databaseId": "people", "propertyId": "deal",
                "aggregation": "sum", "format": "currency_usd" } } })
        })
        .collect();
    json!({ "key": "crm", "version": 1, "databases": [{ "ref": "people", "name": "People", "properties": [
        { "id": "name", "name": "Name", "type": "title" }, { "id": "deal", "name": deal, "type": "number" }] }],
        "pages": pages })
}

// P1: a custom bundle cannot take a built-in's key, and an install is replayed only for the same bundle from the same
// source to the same place: its record carries the source and the bundle's SHA-256.
#[test]
fn a_custom_bundle_never_passes_for_a_built_in_and_a_replay_is_the_same_install() {
    let w = World::new("ui-template-provenance");
    let s = w.studio("KRNL");
    let install = |a: Value| {
        let mut a = a;
        a["workspaceId"] = json!(s.ws);
        w.ui_as(&w.app.identity, "templates:install", a)
    };
    let fake = super::ui_templates::built_in("burn-tracker@v1").unwrap();
    let (code, message) = code_and_message(install(json!({ "bundle": fake })).unwrap_err());
    assert_eq!(
        (code.as_str(), message.as_str()),
        ("bad_request", "burn-tracker is a built-in template's key. Give your template a key of its own.")
    );
    for table in [Table::Databases, Table::UiPages, Table::UiWidgets] {
        assert_eq!(w.app.store.read(|r| r.count(table, &[])).unwrap(), 0, "{}", table.name());
    }
    let built = install(json!({ "template": "burn-tracker@v1" })).unwrap();
    assert_eq!((&built["installed"], &built["source"]), (&json!(true), &json!("builtin")));
    // Another key on the built-in's first page slug is not that install.
    let mut copy = super::ui_templates::built_in("burn-tracker@v1").unwrap();
    copy["key"] = json!("burn-copy");
    let (code, message) = code_and_message(install(json!({ "bundle": copy })).unwrap_err());
    assert_eq!(code, "conflict");
    assert!(message.starts_with("A page called burn-tracker is already here"), "{message}");

    let first = install(json!({ "bundle": crm_bundle(&["crm"], "Deal") })).unwrap();
    let page = w.ui("uiPages:get", json!({ "workspaceId": s.ws, "slug": "crm" }));
    let stored = w.app.store.read(|r| r.get(Table::UiPages, page["_id"].as_str().unwrap())).unwrap().unwrap();
    assert_eq!(stored["template"]["source"], "custom");
    assert_eq!(stored["template"]["digest"], json!(super::ui_templates::digest(&crm_bundle(&["crm"], "Deal"))));
    assert_eq!(stored["template"]["digest"].as_str().unwrap().len(), 64);
    // The same bundle again is the install as it is.
    let again = install(json!({ "bundle": crm_bundle(&["crm"], "Deal") })).unwrap();
    assert_eq!((&again["installed"], &again["pages"]), (&json!(false), &first["pages"]));
    // The same key and version with other contents, or to another place, is another install.
    for a in [
        json!({ "bundle": crm_bundle(&["crm"], "Deal size") }),
        json!({ "bundle": crm_bundle(&["crm"], "Deal"), "projectId": w.project(&s, "Sales") }),
    ] {
        let (code, message) = code_and_message(install(a.clone()).unwrap_err());
        assert_eq!(code, "conflict", "{a}");
        assert!(message.starts_with("crm is another install of crm@v1"), "{message}");
    }
}

// P2: who may install where comes before anything about an earlier install; a replay returns every page it made, and
// one that is no longer whole is a conflict, not a partial answer.
#[test]
fn a_replay_checks_the_destination_first_returns_every_page_and_refuses_a_broken_install() {
    let f = Fixture::new("ui-template-replay");
    let a = json!({ "workspaceId": f.s.ws, "projectId": f.p, "bundle": crm_bundle(&["ops", "ops-costs"], "Deal") });
    let first = f.w.ui("templates:install", a.clone());
    assert_eq!(first["pages"].as_array().unwrap().len(), 2);
    let (code, _) = code_and_message(f.w.ui_as(&f.priya, "templates:install", a.clone()).unwrap_err());
    assert_eq!(code, "forbidden");
    let again = f.w.ui("templates:install", a.clone());
    assert_eq!((&again["installed"], &again["pages"]), (&json!(false), &first["pages"]));
    assert_eq!(again["databases"], first["databases"]);
    f.w.ui("uiPages:remove", json!({ "pageId": first["pages"][1]["id"] }));
    let (code, message) = refused(&f.w, "templates:install", a);
    assert_eq!(code, "conflict");
    assert!(message.contains("is no longer whole"), "{message}");
}

// P2: what a page says of its template is what the reader can see now: a database moved out of their reach drops out,
// and the names are today's, never the ones stored at install.
#[test]
fn a_page_tells_of_its_template_only_what_the_reader_can_see_now() {
    let f = Fixture::new("ui-template-view");
    let installed =
        f.w.ui("templates:install", json!({ "workspaceId": f.s.ws, "projectId": f.p, "template": "burn-tracker@v1" }));
    let expenses = installed["databases"][0]["id"].as_str().unwrap().to_owned();
    let subscriptions = installed["databases"][1]["id"].as_str().unwrap().to_owned();
    let template =
        || f.w.ui_as(&f.priya, "uiPages:list", json!({ "workspaceId": f.s.ws })).unwrap()[0]["template"].clone();
    let names = |t: &Value| t["databases"].as_array().unwrap().iter().map(|d| d["name"].clone()).collect::<Vec<_>>();
    assert_eq!(names(&template()), [json!("Expenses"), json!("Subscriptions")]);
    let folder = owners_folder(&f, "Finance only");
    f.w.patch(Table::Databases, &expenses, json!({ "folderId": folder }));
    f.agent("db_update", json!({ "database": subscriptions, "name": "Renewals" }));
    let t = template();
    assert_eq!(names(&t), [json!("Renewals")]);
    assert!(!t.to_string().contains(&expenses) && !t.to_string().contains("Expenses"), "{t}");
}

// P2: removing a folder moves the pages and widgets in it up with everything else, and an install in a restricted
// folder keeps its widgets there, not at the project's root.
#[test]
fn a_folder_removed_moves_its_pages_and_widgets_up_and_an_install_keeps_its_widgets_in_its_folder() {
    let f = Fixture::new("ui-pages-folders");
    let folder = owners_folder(&f, "Board only");
    let installed = f.w.ui(
        "templates:install",
        json!({ "workspaceId": f.s.ws, "projectId": f.p, "folderId": folder, "template": "burn-tracker@v1" }),
    );
    let widget = installed["widgets"][0]["id"].clone();
    let page = installed["pages"][0]["id"].clone();
    assert_eq!(f.w.ui("uiWidgets:get", json!({ "widgetId": widget }))["folderId"], json!(folder));
    assert_eq!(f.w.ui_as(&f.priya, "uiWidgets:get", json!({ "widgetId": widget })).unwrap(), Value::Null);
    assert_eq!(f.w.ui_as(&f.priya, "uiWidgets:list", json!({ "workspaceId": f.s.ws })).unwrap(), json!([]));
    assert_eq!(get_as(&f, &f.priya, &page), Value::Null);

    f.w.ui("folders:remove", json!({ "folderId": folder }));
    assert!(f.w.ui("uiWidgets:get", json!({ "widgetId": widget })).get("folderId").is_none());
    assert!(get_as(&f, &f.w.app.identity, &page).get("folderId").is_none());
    assert_eq!(get_as(&f, &f.priya, &page)["_id"], page);
    assert_eq!(
        f.w.ui_as(&f.priya, "uiWidgets:list", json!({ "workspaceId": f.s.ws })).unwrap().as_array().unwrap().len(),
        1
    );
}

// P2: a page's reads need view access to a database, and what it writes (a button's action, a grant of a widget it
// defines) needs edit access; a row change must name a live row of that database.
#[test]
fn what_a_page_writes_needs_edit_access_and_a_real_row() {
    let f = Fixture::new("ui-pages-writes");
    let q = f.w.project(&f.s, "Finance");
    let db = ledger(&f.w, &f.s, Some(&q));
    let perms =
        |docs: &str| json!({ "chat": "view", "issues": "view", "docs": docs, "boards": "view", "agents": "none" });
    f.w.set_access(&f.pm, Some(&f.p), perms("edit"));
    f.w.set_access(&f.pm, Some(&q), perms("view"));
    let page = |root: Value, widgets: Value| {
        json!({ "workspaceId": f.s.ws, "projectId": f.p,
                "spec": { "specVersion": 1, "id": "w", "title": "W", "root": root, "widgets": widgets } })
    };
    let kpi = json!({ "type": "kpi_card", "id": "k", "title": "Spend", "databaseId": db, "propertyId": "p_amount",
                      "aggregation": "sum", "format": "number" });
    f.w.ui_as(&f.priya, "uiPages:create", page(kpi, json!([]))).unwrap();
    let button = |action: Value| json!({ "type": "action_button", "id": "b", "label": "Add", "action": action });
    let add = button(json!({ "type": "db_row_create", "databaseId": db, "values": { "p_item": "x" } }));
    let (code, message) = code_and_message(f.w.ui_as(&f.priya, "uiPages:create", page(add, json!([]))).unwrap_err());
    assert_eq!(code, "bad_request");
    assert_eq!(
        message,
        format!(
            "The page spec is not valid: root.action.databaseId: No database {db} in this workspace that you can edit"
        )
    );
    let inline = json!([{ "id": "w1", "manifest": manifest(&db), "htmlBundle": "<p>x</p>" }]);
    let gauge = json!({ "type": "embedded_widget", "id": "g", "widgetId": "w1",
                        "bindings": { "spend": { "kind": "aggregate", "databaseId": db, "aggregation": "count" } } });
    let (_, message) = code_and_message(f.w.ui_as(&f.priya, "uiPages:create", page(gauge, inline)).unwrap_err());
    assert!(message.contains("widgets[0].manifest.allowedActions[0].databaseId: No database"), "{message}");

    // A row change names a live row of the database it says.
    let other = ledger(&f.w, &f.s, Some(&q));
    let theirs = f.w.put(
        Table::DatabaseRows,
        json!({ "workspaceId": f.s.ws, "databaseId": other, "values": {}, "archived": false }),
    );
    let mine = f
        .w
        .put(Table::DatabaseRows, json!({ "workspaceId": f.s.ws, "databaseId": db, "values": {}, "archived": false }));
    let change = |row: &str| {
        button(json!({ "type": "db_row_update", "databaseId": db, "rowId": row, "values": { "p_item": "y" } }))
    };
    let (code, message) = refused(&f.w, "uiPages:create", page(change(&theirs), json!([])));
    assert_eq!(code, "bad_request");
    assert_eq!(
        message,
        format!("The page spec is not valid: root.action.rowId: The database Ledger has no row {theirs}")
    );
    f.w.ui("uiPages:create", page(change(&mine), json!([])));
}

// A page editor who cannot edit a database may keep a write to it that is already on the page, untouched, and
// add no other.
#[test]
fn a_write_already_on_a_page_is_kept_but_never_copied_or_changed() {
    let f = Fixture::new("ui-pages-kept-write");
    let q = f.w.project(&f.s, "Finance");
    let db = ledger(&f.w, &f.s, Some(&q));
    let perms =
        |docs: &str| json!({ "chat": "view", "issues": "view", "docs": docs, "boards": "view", "agents": "none" });
    f.w.set_access(&f.pm, Some(&f.p), perms("edit"));
    f.w.set_access(&f.pm, Some(&q), perms("view"));
    let button = |id: &str, item: &str| {
        json!({ "type": "action_button", "id": id, "label": "Add", "action":
                { "type": "db_row_create", "databaseId": db, "values": { "p_item": item } } })
    };
    let spec = |title: &str, children: Vec<Value>| json!({ "specVersion": 1, "id": "w", "title": title, "root": { "type": "stack", "id": "root", "children": children } });
    let page = create(&f.w, &f.s, json!({ "projectId": f.p, "spec": spec("W", vec![button("b", "x")]) }));
    let update = |version: i64, spec: Value| {
        f.w.ui_as(&f.priya, "uiPages:update", json!({ "pageId": page["id"], "expectedVersion": version, "spec": spec }))
    };

    // A second write to the same database is refused, though the first one fails the same way.
    let (code, message) = code_and_message(update(1, spec("W", vec![button("b", "x"), button("c", "x")])).unwrap_err());
    assert_eq!(code, "bad_request");
    assert_eq!(
        message,
        format!(
            "The page spec is not valid: root.children[1].action.databaseId: No database {db} in this workspace that you can edit"
        )
    );
    // So is a change to what the stored write writes.
    let (code, _) = code_and_message(update(1, spec("W", vec![button("b", "y")])).unwrap_err());
    assert_eq!(code, "bad_request");
    // Left as it was, it does not stop a change to the rest of the page.
    let changed = update(1, spec("Renamed", vec![button("b", "x")])).unwrap();
    assert_eq!(changed["version"], 2);
}

// P2: rows a reader may not see never use up a listing's limit, so an older visible page or widget is still listed.
#[test]
fn rows_a_reader_cannot_see_never_use_up_a_listings_limit() {
    let f = Fixture::new("ui-pages-limit");
    let db = ledger(&f.w, &f.s, Some(&f.p));
    let page = create(&f.w, &f.s, json!({ "spec": spec(&db), "projectId": f.p }));
    f.w.ui(
        "uiWidgets:save",
        json!({ "workspaceId": f.s.ws, "projectId": f.p, "manifest": manifest(&db), "htmlBundle": "<p>x</p>" }),
    );
    let hidden = f.w.project(&f.s, "Hidden");
    let theirs = create(&f.w, &f.s, json!({ "spec": spec(&ledger(&f.w, &f.s, Some(&hidden))), "projectId": hidden }));
    assert_eq!(get_as(&f, &f.priya, &theirs["id"]), Value::Null, "Priya cannot see the Hidden project");
    let ws = f.s.ws.clone();
    f.w.app
        .store
        .write(|w| {
            for i in 0..super::ui_pages::LIST_MAX + 1 {
                let row = json!({ "workspaceId": ws, "projectId": hidden, "title": format!("Hidden {i}"), "spec": {},
                                  "version": 1, "archived": false });
                w.insert(Table::UiPages, super::fields(row))?;
                let row = json!({ "workspaceId": ws, "projectId": hidden, "slug": format!("hidden-{i}"), "manifest": {},
                                  "htmlBundle": "", "version": 1, "archived": false });
                w.insert(Table::UiWidgets, super::fields(row))?;
            }
            Ok(())
        })
        .unwrap();
    let pages = f.w.ui_as(&f.priya, "uiPages:list", json!({ "workspaceId": f.s.ws })).unwrap();
    assert_eq!(pages.as_array().unwrap().iter().map(|p| p["_id"].clone()).collect::<Vec<_>>(), [page["id"].clone()]);
    let widgets = f.w.ui_as(&f.priya, "uiWidgets:list", json!({ "workspaceId": f.s.ws })).unwrap();
    assert_eq!(widgets.as_array().unwrap().len(), 1);
}

// P3: a binding must fit its property's type, as the renderer needs it, and a page says when one no longer does.
#[test]
fn a_binding_must_fit_its_propertys_type_and_a_page_says_when_one_no_longer_does() {
    let w = World::new("ui-pages-types");
    let s = w.studio("KRNL");
    let db = ledger(&w, &s, None);
    let calendar = |date: &str, filter: Value| {
        let mut b = json!({ "type": "calendar_view", "id": "c", "databaseId": db, "datePropertyId": date,
                            "titlePropertyId": "p_item" });
        if !filter.is_null() {
            b["filter"] = filter;
        }
        json!({ "workspaceId": s.ws, "spec": { "specVersion": 1, "id": "c", "title": "Due", "root": b } })
    };
    let (code, message) = refused(&w, "uiPages:create", calendar("p_item", Value::Null));
    assert_eq!(code, "bad_request");
    assert_eq!(
        message,
        "The page spec is not valid: root.datePropertyId: Item is a title property, and this needs a date property"
    );
    let (_, message) = refused(
        &w,
        "uiPages:create",
        calendar("p_date", json!({ "propertyId": "p_amount", "op": "in_current_month" })),
    );
    assert_eq!(
        message,
        "The page spec is not valid: root.filter.propertyId: Amount is a number property, and this needs a property this filter condition fits"
    );
    let page = w.ui("uiPages:create", calendar("p_date", Value::Null));
    // The date column becomes text: the page still reads, and says which binding no longer fits.
    let props = w.app.store.read(|r| r.get(Table::Databases, &db)).unwrap().unwrap()["properties"].clone();
    let mut props = props.as_array().unwrap().clone();
    props[2]["type"] = json!("text");
    w.patch(Table::Databases, &db, json!({ "properties": props }));
    let got = w.ui("uiPages:get", json!({ "pageId": page["id"] }));
    assert_eq!(got["bindings"][0]["status"], "incompatible_type");
    let date = &got["bindings"][0]["properties"][0];
    assert_eq!(
        (&date["propertyId"], &date["status"], &date["type"], &date["needs"]),
        (&json!("p_date"), &json!("incompatible_type"), &json!("text"), &json!("a date property"))
    );
}

// P3: through the agent, as over the RPC, "" is not a slug and is refused; only null clears it.
#[test]
fn an_agent_clears_a_slug_only_with_null() {
    let f = Fixture::new("ui-pages-slug");
    let db = ledger(&f.w, &f.s, Some(&f.p));
    let made = f.agent("ui_page_create", json!({ "spec": spec(&db), "project": "KOB", "slug": "spend" }));
    f.no(
        "ui_page_update",
        json!({ "page": made["id"], "expected_version": 1, "slug": "" }),
        "bad_request",
        "A slug is up to 64 lower-case letters, digits and hyphens, starting with a letter or digit",
    );
    let (_, message) =
        refused(&f.w, "uiPages:update", json!({ "pageId": made["id"], "expectedVersion": 1, "slug": "" }));
    assert!(message.starts_with("A slug is up to 64"), "{message}");
    assert_eq!(f.agent("ui_page_get", json!({ "page": "spend" }))["version"], 1);
    f.agent("ui_page_update", json!({ "page": made["id"], "expected_version": 1, "slug": null }));
    let got = f.agent("ui_page_get", json!({ "page": made["id"] }));
    assert_eq!((got.get("slug"), &got["version"]), (None, &json!(2)));
}

// P1 (round 2): a page read names every widget it embeds: those past the cap are said to be left out, by the
// name the spec gives them, with nothing read for them, and none of the markup left out is in the answer.
#[test]
fn a_read_says_which_widgets_past_the_cap_it_left_out() {
    let w = World::new("ui-pages-past-cap");
    let s = w.studio("KRNL");
    let db = ledger(&w, &s, None);
    let slugs: Vec<String> = (0..18).map(|i| format!("g{i}")).collect();
    for slug in &slugs[..17] {
        sized_widget(&w, &s, &db, slug, 100, None);
    }
    // Made before the cap, as a page from elsewhere could be: written as it is.
    let page = w.put(
        Table::UiPages,
        json!({ "workspaceId": s.ws, "title": "Many", "spec": widget_page(&db, &slugs), "version": 1,
                "archived": false, "pinned": false }),
    );
    let got = w.ui("uiPages:get", json!({ "pageId": page }));
    assert_eq!(got["widgets"].as_array().unwrap().len(), 16);
    assert_eq!(
        got["widgetsOmitted"],
        json!([
            { "widgetId": null, "widgetSlug": "g16", "reason": "too_many_widgets" },
            { "widgetId": null, "widgetSlug": "g17", "reason": "too_many_widgets" },
        ])
    );
}

// P1 (round 2): what is over the budget is left out of the answer, markup and all.
#[test]
fn markup_over_the_budget_is_never_in_the_answer() {
    let w = World::new("ui-pages-budget-answer");
    let s = w.studio("KRNL");
    let db = ledger(&w, &s, None);
    let five: Vec<String> = (1..=5).map(|i| format!("g{i}")).collect();
    for slug in &five {
        sized_widget(&w, &s, &db, slug, 400_000, None);
    }
    let page = create(&w, &s, json!({ "spec": widget_page(&db, &five) }));
    sized_widget(&w, &s, &db, "g5", 500_000, Some(1));
    let got = w.ui("uiPages:get", json!({ "pageId": page["id"] }));
    let text = got.to_string();
    assert!(text.len() < 4 * 400_000 + 100_000, "{} bytes", text.len());
    assert_eq!(got["widgetsOmitted"][0]["bytes"], 500_000);
    assert!(got["widgets"].as_array().unwrap().iter().all(|d| d["htmlBundle"].as_str().unwrap().len() == 400_000));
}

fn pages_count(w: &World) -> u64 {
    w.app.store.read(|r| r.count(Table::UiPages, &[])).unwrap()
}

// P2 (round 2): an install is found again by the name it was made under, however its pages are renamed or
// archived since, and a second install is never made beside it unasked; a later page's slug is not its name.
#[test]
fn an_install_is_found_by_its_name_whatever_became_of_its_pages() {
    let w = World::new("ui-template-install-key");
    let s = w.studio("KRNL");
    let install = |a: Value| {
        let mut a = a;
        a["workspaceId"] = json!(s.ws);
        w.ui_as(&w.app.identity, "templates:install", a)
    };
    let bundle = crm_bundle(&["ops", "ops-costs"], "Deal");
    let first = install(json!({ "bundle": bundle })).unwrap();
    let (one, two) = (first["pages"][0]["id"].clone(), first["pages"][1]["id"].clone());
    let made = pages_count(&w);
    // A later page's slug is not the install's name: asking for it is the name taken, not this install.
    let (code, message) = code_and_message(install(json!({ "bundle": bundle, "slug": "ops-costs" })).unwrap_err());
    assert_eq!(code, "conflict");
    assert!(message.starts_with("A page called ops-costs is already here"), "{message}");
    // The first page renamed: the install is still found, as it is.
    w.ui("uiPages:update", json!({ "pageId": one, "expectedVersion": 1, "slug": "operations" }));
    let again = install(json!({ "bundle": bundle })).unwrap();
    assert_eq!(again["installed"], false);
    assert_eq!(again["pages"].as_array().unwrap().len(), 2);
    // The first page archived, then gone altogether: the install is no longer whole, and nothing new is made.
    w.ui("uiPages:remove", json!({ "pageId": one }));
    for gone in [0, 1] {
        let (code, message) = code_and_message(install(json!({ "bundle": bundle })).unwrap_err());
        assert_eq!(code, "conflict");
        assert!(message.contains("is no longer whole"), "{message}");
        assert_eq!(pages_count(&w), made - gone);
        if gone == 0 {
            w.app.store.write(|tx| tx.delete(Table::UiPages, one.as_str().unwrap())).unwrap();
        }
    }
    let row = w.app.store.read(|r| r.get(Table::UiPages, two.as_str().unwrap())).unwrap().unwrap();
    assert_eq!((&row["installKey"], &row["template"]["installKey"]), (&json!("ops"), &json!("ops")));
}

// P2 (round 2): who cannot see an install hears that its name is taken and nothing else, whether it is the
// same bundle, another one, or not an install at all.
#[test]
fn a_hidden_install_tells_of_nothing_but_its_name_being_taken() {
    let f = Fixture::new("ui-template-hidden");
    let perms = json!({ "chat": "view", "issues": "view", "docs": "edit", "boards": "view", "agents": "none" });
    f.w.set_access(&f.pm, Some(&f.p), perms);
    let folder = owners_folder(&f, "Board only");
    let bundle = crm_bundle(&["crm"], "Deal");
    let owner = |a: Value| {
        let mut a = a;
        a["workspaceId"] = json!(f.s.ws);
        a["projectId"] = json!(f.p);
        a["folderId"] = json!(folder);
        f.w.ui("templates:install", a)
    };
    owner(json!({ "bundle": bundle, "slug": "same" }));
    owner(json!({ "bundle": crm_bundle(&["crm"], "Deal size"), "slug": "other" }));
    let plain = json!({ "specVersion": 1, "id": "plain", "title": "Plain", "root": { "type": "stack", "id": "root", "children": [] } });
    f.w.ui(
        "uiPages:create",
        json!({ "workspaceId": f.s.ws, "projectId": f.p, "folderId": folder, "slug": "plain", "spec": plain }),
    );
    let mut said = vec![];
    for slug in ["same", "other", "plain"] {
        let a = json!({ "workspaceId": f.s.ws, "projectId": f.p, "bundle": bundle, "slug": slug });
        let (code, message) = code_and_message(f.w.ui_as(&f.priya, "templates:install", a).unwrap_err());
        said.push((code, message.replace(slug, "NAME")));
    }
    assert_eq!(said[0].0, "conflict");
    assert!(said.iter().all(|x| *x == said[0]), "{said:?}");
    assert!(said[0].1.starts_with("A page called NAME is already here"), "{}", said[0].1);
    // The owner, who sees it, is told it is another install.
    let a = json!({ "workspaceId": f.s.ws, "projectId": f.p, "bundle": bundle, "slug": "other", "folderId": folder });
    let (_, message) = refused(&f.w, "templates:install", a);
    assert!(message.starts_with("other is another install of crm@v1"), "{message}");
}

// P2 (round 2): a page in a doc that cannot be placed now (a template page whose template is gone) is out of
// reach on its own: a listing goes on past it.
#[test]
fn a_listing_goes_on_past_a_page_whose_doc_cannot_be_placed() {
    let w = World::new("ui-pages-unplaced-host");
    let s = w.studio("KRNL");
    let db = ledger(&w, &s, None);
    let visible = create(&w, &s, json!({ "spec": spec(&db) }));
    let host = w.put(
        Table::Docs,
        json!({ "workspaceId": s.ws, "title": "Template page", "markdown": "", "archived": false,
                "databaseTemplateId": krnl_core::new_id(Table::DatabaseTemplates), "createdBy": s.owner }),
    );
    let lost = w.put(
        Table::UiPages,
        json!({ "workspaceId": s.ws, "embeddedInDocId": host, "title": "Lost", "spec": spec(&db), "version": 1,
                "archived": false, "pinned": false }),
    );
    let listed = w.ui("uiPages:list", json!({ "workspaceId": s.ws }));
    assert_eq!(
        listed.as_array().unwrap().iter().map(|p| p["_id"].clone()).collect::<Vec<_>>(),
        [visible["id"].clone()]
    );
    assert_eq!(w.ui("uiPages:list", json!({ "workspaceId": s.ws, "embeddedInDocId": host })), json!([]));
    assert_eq!(w.ui("uiPages:get", json!({ "pageId": lost })), Value::Null);
}

/// What packages/connectors (runtime/sinks.ts) binds and writes: the target each name resolves to, as
/// `resolveBindings()` reads `template_install`'s `databases` (by name, lower-cased), and the columns each
/// connector writes or reads in it.
const CONNECTOR_TARGETS: &[(&str, &[&str], &[&str])] = &[
    (
        "expenses",
        &["expenses", "ledger", "expense ledger"],
        &[
            "Sync key",
            "Name",
            "Date",
            "Provider",
            "Account",
            "Product",
            "Amount",
            "Currency",
            "Amount (USD)",
            "Source",
            "Invoice",
        ],
    ),
    (
        "subscriptions",
        &["subscriptions", "fixed subscriptions"],
        &[
            "Sync key",
            "Name",
            "Amount",
            "Currency",
            "Billing",
            "Renews on",
            "Last charged",
            "Status",
            "Owner",
            "Decision",
            "Notes",
        ],
    ),
    (
        "metered",
        &["metered", "metered infra"],
        &[
            "Sync key",
            "Name",
            "Provider",
            "Account",
            "Month",
            "MTD spend",
            "EOM projection",
            "Provider cap",
            "Hard cap",
            "Currency",
            "Owner",
            "Decision",
            "Last synced",
        ],
    ),
];

#[test]
fn the_burn_tracker_binds_every_connector_target_with_the_columns_they_write() {
    let f = Fixture::new("ui-template-connectors");
    let installed = f.agent("template_install", json!({ "template": "burn-tracker@v2" }));
    let dbs = installed["databases"].as_array().unwrap();
    let mut bound = std::collections::BTreeMap::new();
    for (target, names, columns) in CONNECTOR_TARGETS {
        let found: Vec<&Value> = dbs
            .iter()
            .filter(|d| {
                let k = d["name"].as_str().unwrap().trim().to_lowercase();
                k == *target || names.contains(&k.as_str())
            })
            .collect();
        assert_eq!(found.len(), 1, "{target} binds one database: {dbs:?}");
        let have: Vec<&str> =
            found[0]["properties"].as_array().unwrap().iter().map(|p| p["name"].as_str().unwrap()).collect();
        for c in *columns {
            assert!(have.contains(c), "{target} has no column {c}: {have:?}");
        }
        bound.insert(*target, found[0]["id"].as_str().unwrap().to_owned());
    }

    // Each connector's rows land, keyed by Sync key, and a replay updates instead of duplicating.
    let rows = [
        (
            "expenses",
            json!({ "Sync key": "led:github:krnl:2026-11-02:actions", "Name": "GitHub actions · 2026-11-02",
                    "Date": "2026-11-02", "Provider": "GitHub", "Account": "krnl", "Product": "actions",
                    "Amount": 840.5, "Currency": "INR", "Amount (USD)": 10.0, "Source": "github" }),
        ),
        (
            "metered",
            json!({ "Sync key": "metered:github:krnl:2026-11", "Name": "GitHub · krnl · 2026-11", "Provider": "GitHub",
                    "Account": "krnl", "Month": "2026-11", "MTD spend": 840.5, "EOM projection": 2100.0,
                    "Currency": "INR", "Last synced": "2026-11-02T10:00:00.000Z", "Provider cap": 5000 }),
        ),
        (
            "subscriptions",
            json!({ "Sync key": "figma", "Name": "Figma", "Amount": 3800, "Currency": "INR", "Billing": "Monthly",
                    "Renews on": "2026-12-01", "Last charged": "2026-11-01", "Status": "Active" }),
        ),
    ];
    for (target, row) in &rows {
        let args = json!({ "database": bound[target], "rows": [row], "key_property": "Sync key" });
        let first = f.agent("db_rows_add", args.clone());
        assert_eq!((&first["added"], &first["updated"]), (&json!(1), &json!(0)), "{target}: {first}");
        let again = f.agent("db_rows_add", args);
        assert_eq!((&again["added"], &again["updated"]), (&json!(0), &json!(1)), "{target}: {again}");
    }
}

/// A subscription row as the Gmail connector reads it (db_query), and the precondition it sends with its update.
fn subscription(f: &Fixture) -> (String, String, Value) {
    let installed = f.agent("template_install", json!({ "template": "burn-tracker@v2" }));
    let db = installed["databases"][1]["id"].as_str().unwrap().to_owned();
    f.agent(
        "db_rows_add",
        json!({ "database": db, "key_property": "Sync key", "rows": [{ "Sync key": "figma", "Name": "Figma",
                "Amount": 3800, "Currency": "INR", "Last charged": "2026-10-01", "Status": "Active" }] }),
    );
    let row = f.agent("db_query", json!({ "database": db }))["rows"][0].clone();
    (db, row["id"].as_str().unwrap().to_owned(), row["values"].clone())
}

fn gmail_expect(values: &Value) -> Value {
    json!({ "Name": values["Name"], "Sync key": values["Sync key"], "Last charged": values["Last charged"] })
}

#[test]
fn db_rows_update_writes_when_its_expect_still_holds() {
    let f = Fixture::new("rows-update-expect");
    let (db, id, values) = subscription(&f);
    let edit = json!({ "id": id, "values": { "Last charged": "2026-11-01", "Amount": 3900 }, "expect": gmail_expect(&values) });
    let r = f.agent("db_rows_update", json!({ "database": db, "edits": [edit] }));
    assert_eq!(r["updated"], json!(1));
    let now = &f.agent("db_query", json!({ "database": db }))["rows"][0]["values"];
    assert_eq!(now["Amount"], json!(3900));
    // The values as db_query shows them hold, and empty is null or blank, text trimmed, as `same_cell` has it.
    assert_eq!(now["Last charged"], json!({ "start": "2026-11-01" }));
    let edit = json!({ "id": id, "values": { "Notes": "checked" },
                       "expect": { "Last charged": { "start": "2026-11-01" }, "Sync key": " figma ", "Notes": "", "Decision": null } });
    assert_eq!(f.agent("db_rows_update", json!({ "database": db, "edits": [edit] }))["updated"], json!(1));
    // A date as it was typed is not the date stored: no parsing, so it no longer holds.
    let typed = json!({ "id": id, "values": { "Notes": "x" }, "expect": { "Last charged": "2026-11-01" } });
    let e = f.w.call(&f.key, BOT, "db_rows_update", json!({ "database": db, "edits": [typed] })).unwrap_err();
    assert_eq!(code_and_message(e).0, "conflict");
}

#[test]
fn db_rows_update_refuses_and_writes_nothing_when_its_expect_no_longer_holds() {
    let f = Fixture::new("rows-update-expect-conflict");
    let (db, id, values) = subscription(&f);
    let mut values = values;
    // Someone charged it meanwhile, then someone rekeyed it: each after the connector read the row.
    for (column, changed) in [("Last charged", json!("2026-10-15")), ("Sync key", json!("figma-team"))] {
        let expect = gmail_expect(&values);
        f.agent("db_rows_update", json!({ "database": db, "edits": [{ "id": id, "values": { column: changed } }] }));
        let before = f.agent("db_query", json!({ "database": db }))["rows"][0]["values"].clone();
        let edit = json!({ "id": id, "values": { "Last charged": "2026-11-01", "Amount": 3900 }, "expect": expect });
        let e = f.w.call(&f.key, BOT, "db_rows_update", json!({ "database": db, "edits": [edit] })).unwrap_err();
        let (code, message) = code_and_message(e);
        assert_eq!(code, "conflict", "{message}");
        assert!(message.contains(column), "{message}");
        assert_eq!(f.agent("db_query", json!({ "database": db }))["rows"][0]["values"], before);
        values = before;
    }
    // A malformed expect is refused before anything is read.
    let e =
        f.w.call(
            &f.key,
            BOT,
            "db_rows_update",
            json!({ "database": db, "edits": [{ "id": id, "values": {}, "expect": [1] }] }),
        )
        .unwrap_err();
    assert_eq!(code_and_message(e).0, "bad_request");
}

/// An `expect` refused (never `conflict`, never compared): `bad_request` or `forbidden`, with its message.
fn expect_refused(f: &Fixture, db: &str, id: &str, expect: Value) -> (String, String) {
    let edit = json!({ "id": id, "values": { "Notes": "x" }, "expect": expect });
    code_and_message(f.w.call(&f.key, BOT, "db_rows_update", json!({ "database": db, "edits": [edit] })).unwrap_err())
}

fn notes(f: &Fixture, db: &str) -> Value {
    f.agent("db_query", json!({ "database": db }))["rows"][0]["values"]["Notes"].clone()
}

// P1-5: a property `expect` names that the database does not have (renamed, mistyped, removed) is refused by
// name, never read as an empty cell; the names and ids db_schema gives both stay accepted.
#[test]
fn an_expect_naming_no_property_is_refused_by_name() {
    let f = Fixture::new("rows-update-expect-unresolved");
    let (db, id, _) = subscription(&f);
    for name in ["Last chargd", "s_nope"] {
        let (code, message) = expect_refused(&f, &db, &id, json!({ name: null }));
        assert_eq!(code, "bad_request", "{message}");
        assert!(message.contains(name) && message.contains("no property"), "{message}");
    }
    f.agent("db_property_update", json!({ "database": db, "property": "Last charged", "name": "Charged on" }));
    let (code, message) = expect_refused(&f, &db, &id, json!({ "Last charged": { "start": "2026-10-01" } }));
    assert_eq!((code.as_str(), message.contains("Last charged")), ("bad_request", true), "{message}");
    // By its id, or by its name now, it is the same property.
    for name in ["s_last_charged", "Charged on", "charged ON"] {
        let edit = json!({ "id": id, "values": { "Notes": name }, "expect": { name: { "start": "2026-10-01" } } });
        assert_eq!(f.agent("db_rows_update", json!({ "database": db, "edits": [edit] }))["updated"], 1, "{name}");
    }
    f.agent("db_property_remove", json!({ "database": db, "property": "Charged on" }));
    let (code, _) = expect_refused(&f, &db, &id, json!({ "s_last_charged": null }));
    assert_eq!(code, "bad_request");
    assert_eq!(notes(&f, &db), "charged ON");
}

// P1-6: choices compare by their stable id. A label stands for its choice only when exactly one choice has it;
// a label two choices share, or none has, is refused. A list of choices is compared in order.
#[test]
fn an_expect_compares_choices_by_id() {
    let f = Fixture::new("rows-update-expect-choices");
    let (db, id, values) = subscription(&f);
    assert_eq!(values["Status"], "Active");
    let holds = |expect: Value| {
        let edit = json!({ "id": id, "values": { "Notes": "ok" }, "expect": expect });
        f.w.call(&f.key, BOT, "db_rows_update", json!({ "database": db, "edits": [edit] }))
    };
    for want in [json!("Active"), json!("st_active"), json!(" active ")] {
        assert_eq!(holds(json!({ "Status": want })).unwrap()["updated"], json!(1), "{want}");
    }
    assert_eq!(code_and_message(holds(json!({ "Status": "Trial" })).unwrap_err()).0, "conflict");
    let (code, message) = expect_refused(&f, &db, &id, json!({ "Status": "Paused" }));
    assert_eq!(code, "bad_request", "{message}");
    assert!(message.contains("Paused"), "{message}");
    // Two choices with one label: the label is refused, either id still compares.
    let schema = f.w.app.store.read(|r| r.get(Table::Databases, &db)).unwrap().unwrap();
    let mut properties = schema["properties"].clone();
    for p in properties.as_array_mut().unwrap() {
        if p["id"] == "s_status" {
            p["settings"]["options"]
                .as_array_mut()
                .unwrap()
                .push(json!({ "id": "st_active_2", "name": "Active", "color": "red" }));
        }
    }
    properties.as_array_mut().unwrap().push(json!({ "id": "s_tags", "name": "Tags", "type": "multi_select", "settings": {
        "options": [{ "id": "t_a", "name": "Ops", "color": "red" }, { "id": "t_b", "name": "Infra", "color": "blue" }] } }));
    f.w.patch(Table::Databases, &db, json!({ "properties": properties }));
    let (code, message) = expect_refused(&f, &db, &id, json!({ "Status": "Active" }));
    assert_eq!(code, "bad_request", "{message}");
    assert_eq!(holds(json!({ "Status": "st_active" })).unwrap()["updated"], json!(1));
    assert_eq!(code_and_message(holds(json!({ "Status": "st_active_2" })).unwrap_err()).0, "conflict");
    // A multi-select by ids or labels, in order; empty is null or [].
    for empty in [json!(null), json!([])] {
        assert_eq!(holds(json!({ "Tags": empty })).unwrap()["updated"], json!(1));
    }
    f.agent(
        "db_rows_update",
        json!({ "database": db, "edits": [{ "id": id, "values": { "Tags": ["Ops", "Infra"] } }] }),
    );
    assert_eq!(holds(json!({ "Tags": ["t_a", "Infra"] })).unwrap()["updated"], json!(1));
    for stale in [json!(["Infra", "Ops"]), json!(["Ops"]), json!(null)] {
        assert_eq!(code_and_message(holds(json!({ "Tags": stale })).unwrap_err()).0, "conflict", "{stale}");
    }
    assert_eq!(code_and_message(holds(json!({ "Tags": "Ops" })).unwrap_err()).0, "bad_request");
}

// P1-6: numbers and dates compare as db_query shows them, exactly as `same_cell`: no parsing ("100%" is not 1,
// "3800" is not 3800), and a number is its value (3800 and 3800.0 alike).
#[test]
fn an_expect_compares_numbers_and_dates_as_stored() {
    let f = Fixture::new("rows-update-expect-typed");
    let (db, id, values) = subscription(&f);
    assert_eq!((&values["Amount"], &values["Last charged"]), (&json!(3800), &json!({ "start": "2026-10-01" })));
    let holds = |expect: Value| {
        let edit = json!({ "id": id, "values": { "Notes": "ok" }, "expect": expect });
        f.w.call(&f.key, BOT, "db_rows_update", json!({ "database": db, "edits": [edit] }))
    };
    for want in [json!(3800), json!(3800.0)] {
        assert_eq!(holds(json!({ "Amount": want })).unwrap()["updated"], json!(1), "{want}");
    }
    for want in [json!("3800"), json!("380000%"), json!(3800.5), json!(null)] {
        assert_eq!(code_and_message(holds(json!({ "Amount": want })).unwrap_err()).0, "conflict", "{want}");
    }
    assert_eq!(holds(json!({ "Last charged": { "start": "2026-10-01" } })).unwrap()["updated"], json!(1));
    for want in [json!("2026-10-01"), json!({ "start": "2026-10-02" }), json!({ "start": " 2026-10-01" })] {
        assert_eq!(code_and_message(holds(json!({ "Last charged": want })).unwrap_err()).0, "conflict", "{want}");
    }
    // Percent is a number's format, not its value: 1 is 1, "100%" is text.
    f.agent(
        "db_property_add",
        json!({ "database": db, "property": { "id": "s_share", "name": "Share", "type": "number",
        "settings": { "format": "percent" } } }),
    );
    f.agent("db_rows_update", json!({ "database": db, "edits": [{ "id": id, "values": { "Share": 1 } }] }));
    assert_eq!(holds(json!({ "Share": 1 })).unwrap()["updated"], json!(1));
    assert_eq!(code_and_message(holds(json!({ "Share": "100%" })).unwrap_err()).0, "conflict");
}

// P1-6: a property worked out rather than stored is refused as a precondition, whatever it holds.
#[test]
fn an_expect_on_a_computed_property_is_refused() {
    let f = Fixture::new("rows-update-expect-computed");
    let (db, id, _) = subscription(&f);
    f.agent(
        "db_property_add",
        json!({ "database": db, "property": { "id": "s_twice", "name": "Twice", "type": "formula",
        "settings": { "formula": { "expression": "prop(\"Amount\") * 2", "resultType": "number" } } } }),
    );
    for (name, value) in [("Twice", json!(7600)), ("s_twice", json!(null))] {
        let (code, message) = expect_refused(&f, &db, &id, json!({ name: value }));
        assert_eq!(code, "bad_request", "{message}");
        assert!(message.contains("formula") && message.contains("cannot be a precondition"), "{message}");
    }
}

// P0-1: `expect` sees what db_query sees. A relation into a database the caller cannot see is refused, forbidden,
// before any cell is read, so whether it holds or not tells nothing; under its real name it is no property at all.
#[test]
fn an_expect_on_a_relation_the_caller_cannot_see_is_refused_without_comparing() {
    let f = Fixture::new("rows-update-expect-hidden");
    let (db, id, _) = subscription(&f);
    let vendors =
        f.agent("db_create", json!({ "name": "Vendors", "project": "KOB" }))["id"].as_str().unwrap().to_owned();
    let acme = f.agent("db_rows_add", json!({ "database": vendors, "rows": [{ "Name": "Acme" }] }))["ids"][0].clone();
    f.agent(
        "db_property_add",
        json!({ "database": db, "property": { "id": "s_vendor", "name": "Vendor", "type": "relation",
        "settings": { "relation": { "databaseId": vendors } } } }),
    );
    f.agent("db_rows_update", json!({ "database": db, "edits": [{ "id": id, "values": { "Vendor": [acme] } }] }));
    let edit = json!({ "id": id, "values": { "Notes": "seen" }, "expect": { "Vendor": [acme] } });
    assert_eq!(f.agent("db_rows_update", json!({ "database": db, "edits": [edit] }))["updated"], 1);
    // The vendors go where the agent cannot see them.
    let folder = owners_folder(&f, "Finance only");
    f.w.patch(Table::Databases, &vendors, json!({ "folderId": folder }));
    let shown = f.agent("db_query", json!({ "database": db }))["rows"][0]["values"].clone();
    assert!(shown.get("Vendor").is_none(), "{shown}");
    for want in [json!([acme]), json!([]), json!(null), json!(["nope"])] {
        for name in ["s_vendor", "Restricted relation"] {
            let (code, message) = expect_refused(&f, &db, &id, json!({ name: want.clone() }));
            assert_eq!(code, "forbidden", "{name} {want}: {message}");
            assert!(!message.contains("Vendor") && !message.contains("Vendors"), "{message}");
        }
        assert_eq!(expect_refused(&f, &db, &id, json!({ "Vendor": want })).0, "bad_request");
    }
    assert_eq!(notes(&f, &db), "seen");
}

// P1-6: every row's `expect` is checked before any row is written: one stale row refuses the whole update.
#[test]
fn a_multi_row_update_with_one_stale_row_writes_nothing() {
    let f = Fixture::new("rows-update-expect-many");
    let (db, _, _) = subscription(&f);
    f.agent(
        "db_rows_add",
        json!({ "database": db, "key_property": "Sync key", "rows": [
        { "Sync key": "notion", "Name": "Notion", "Amount": 800, "Status": "Active" },
        { "Sync key": "linear", "Name": "Linear", "Amount": 600, "Status": "Trial" }] }),
    );
    let rows = f.agent("db_query", json!({ "database": db }))["rows"].as_array().unwrap().clone();
    assert_eq!(rows.len(), 3);
    let before: Vec<Value> = rows.iter().map(|r| r["values"].clone()).collect();
    let edits = |stale: Option<usize>| -> Vec<Value> {
        rows.iter()
            .enumerate()
            .map(|(i, r)| {
                let status = if stale == Some(i) { json!("Cancelled") } else { r["values"]["Status"].clone() };
                json!({ "id": r["id"], "values": { "Notes": format!("pass {i}") }, "expect": { "Status": status, "Amount": r["values"]["Amount"] } })
            })
            .collect()
    };
    for stale in [Some(0), Some(2)] {
        for confirm in [false, true] {
            let mut a = json!({ "database": db, "edits": edits(stale) });
            if confirm {
                // Previewed while it held, applied once it no longer does.
                let ok = json!({ "database": db, "edits": edits(None), "dry_run": true });
                let preview = f.agent("db_rows_update", ok);
                a = json!({ "database": db, "edits": edits(None), "confirmation": preview["confirmation"] });
                let target = rows[stale.unwrap()]["id"].clone();
                f.agent(
                    "db_rows_update",
                    json!({ "database": db, "edits": [{ "id": target, "values": { "Status": "Cancelled" } }] }),
                );
            }
            let e = f.w.call(&f.key, BOT, "db_rows_update", a).unwrap_err();
            let (code, message) = code_and_message(e);
            assert!(code == "conflict", "{code}: {message}");
            if confirm {
                let target = rows[stale.unwrap()]["id"].clone();
                let back = before[stale.unwrap()]["Status"].clone();
                f.agent(
                    "db_rows_update",
                    json!({ "database": db, "edits": [{ "id": target, "values": { "Status": back } }] }),
                );
            }
            let now: Vec<Value> = f.agent("db_query", json!({ "database": db }))["rows"]
                .as_array()
                .unwrap()
                .iter()
                .map(|r| r["values"].clone())
                .collect();
            assert_eq!(now, before, "stale row {stale:?}, confirmed {confirm}");
        }
    }
    assert_eq!(f.agent("db_rows_update", json!({ "database": db, "edits": edits(None) }))["updated"], 3);
}

/// The database a template install made for `r`, as the install answers it.
fn by_ref<'v>(installed: &'v Value, r: &str) -> &'v Value {
    installed["databases"].as_array().unwrap().iter().find(|d| d["ref"] == r).unwrap_or_else(|| panic!("no {r}"))
}

fn property_ids(d: &Value) -> Vec<String> {
    d["properties"].as_array().unwrap().iter().map(|p| p["id"].as_str().unwrap().to_owned()).collect()
}

// P1-3: v1 is as first shipped (two databases, Item/Vendor/Service/Monthly cost), so its installs replay; v2 is the
// three-database template, and every v1 property is in v2 under the same id and type. v3 keeps v2's
// databases and pages and shows a breach in red.
#[test]
fn burn_tracker_v1_is_as_shipped_and_v3_is_the_hubs_three_database_template() {
    let v1 = super::ui_templates::built_in("burn-tracker@v1").unwrap();
    let v2 = super::ui_templates::built_in("burn-tracker@v2").unwrap();
    let v3 = super::ui_templates::built_in("burn-tracker@v3").unwrap();
    assert_eq!((&v1["version"], &v2["version"], &v3["version"]), (&json!(1), &json!(2), &json!(3)));
    for k in ["key", "name", "description", "databases", "pages"] {
        assert_eq!(v3[k], v2[k], "{k}");
    }
    assert_eq!(v3["widgets"][0]["manifest"], v2["widgets"][0]["manifest"]);
    let refs = |t: &Value| t["databases"].as_array().unwrap().iter().map(|d| d["ref"].clone()).collect::<Vec<_>>();
    assert_eq!(refs(&v1), [json!("db_burn_expenses"), json!("db_burn_subscriptions")]);
    assert_eq!(refs(&v2), [json!("db_burn_expenses"), json!("db_burn_subscriptions"), json!("db_burn_metered")]);
    assert_eq!(v1["databases"][0]["properties"][0]["name"], "Item");
    assert_ne!(v3["widgets"][0]["htmlBundle"], v2["widgets"][0]["htmlBundle"]);
    for (old, new) in v1["databases"].as_array().unwrap().iter().zip(v2["databases"].as_array().unwrap()) {
        for p in old["properties"].as_array().unwrap() {
            let q = new["properties"].as_array().unwrap().iter().find(|q| q["id"] == p["id"]).expect("kept in v2");
            assert_eq!(q["type"], p["type"], "{}", p["id"]);
        }
    }
    // The hub's preview names the same databases and properties as v3.
    let ts = std::fs::read_to_string(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../hub/src/components/intelligent-ui/templates/burnTracker.ts"
    ))
    .unwrap();
    for d in v3["databases"].as_array().unwrap() {
        assert!(ts.contains(&format!("'{}'", d["ref"].as_str().unwrap())), "{}", d["ref"]);
        for p in d["properties"].as_array().unwrap() {
            assert!(ts.contains(&format!("'{}'", p["id"].as_str().unwrap())), "{}", p["id"]);
        }
    }
}

// burn-tracker@v3 over a v2 or v1 install upgrades it in place: the same databases, page
// and widget, and the widget, still as the earlier version shipped it, takes the hub's gauge, which shows a breach in
// red. Installing v3 again is a replay, and v2 is now a conflict, as v1 is after v2.
#[test]
fn burn_tracker_v3_over_a_v2_or_v1_install_turns_its_gauge_red_in_place() {
    let v3 = super::ui_templates::built_in("burn-tracker@v3").unwrap();
    let gauge = &v3["widgets"][0]["htmlBundle"];
    for from in ["burn-tracker@v1", "burn-tracker@v2"] {
        let f = Fixture::new("ui-template-v3");
        let before = f.agent("template_install", json!({ "template": from, "project": "KOB" }));
        let widget = before["widgets"][0]["id"].clone();
        let was = f.agent("ui_widget_get", json!({ "widget": "burn-runway-gauge" }));
        assert_ne!(&was["htmlBundle"], gauge);

        let up = f.agent("template_install", json!({ "template": "burn-tracker@v3", "project": "KOB" }));
        assert_eq!(
            (&up["installed"], &up["upgradedFrom"], &up["template"]),
            (&json!(true), &json!(from), &json!("burn-tracker@v3"))
        );
        assert_eq!((&up["pages"][0]["id"], &up["widgets"][0]["id"]), (&before["pages"][0]["id"], &widget));
        for d in before["databases"].as_array().unwrap() {
            assert_eq!(by_ref(&up, d["ref"].as_str().unwrap())["id"], d["id"]);
        }
        let now = f.agent("ui_widget_get", json!({ "widget": "burn-runway-gauge" }));
        assert_eq!(&now["htmlBundle"], gauge, "{from}");
        assert!(now["htmlBundle"].as_str().unwrap().contains(".breach{color:var(--danger-fg)!important}"));
        assert_eq!((&now["manifest"], &now["title"]), (&was["manifest"], &was["title"]));
        assert_eq!(now["version"].as_f64().unwrap(), was["version"].as_f64().unwrap() + 1.0);
        let page = f.agent("ui_page_get", json!({ "page": "burn-tracker" }));
        assert_eq!(page["template"]["id"], "burn-tracker@v3");
        assert_eq!(&page["widgets"][0]["htmlBundle"], gauge);
        assert!(page["bindings"].as_array().unwrap().iter().all(|b| b["status"] == "ok"), "{}", page["bindings"]);

        let again = f.agent("template_install", json!({ "template": "burn-tracker@v3", "project": "KOB" }));
        assert_eq!((&again["installed"], &again["widgets"]), (&json!(false), &up["widgets"]));
        assert_eq!(f.agent("ui_widget_get", json!({ "widget": "burn-runway-gauge" }))["version"], now["version"]);
        let e = f.w.call(&f.key, BOT, "template_install", json!({ "template": "burn-tracker@v2", "project": "KOB" }));
        assert_eq!(code_and_message(e.unwrap_err()).0, "conflict");
    }
}

// A gauge a person changed keeps their markup when v3 upgrades the install it came from.
#[test]
fn burn_tracker_v3_keeps_a_gauge_a_person_changed() {
    let f = Fixture::new("ui-template-v3-own");
    f.agent("template_install", json!({ "template": "burn-tracker@v2", "project": "KOB" }));
    let was = f.agent("ui_widget_get", json!({ "widget": "burn-runway-gauge" }));
    let mine = was["htmlBundle"].as_str().unwrap().replace("var(--accent-500)", "hotpink");
    f.agent(
        "ui_widget_save",
        json!({ "manifest": was["manifest"], "html_bundle": mine, "expected_version": was["version"] }),
    );
    let up = f.agent("template_install", json!({ "template": "burn-tracker@v3", "project": "KOB" }));
    assert_eq!((&up["upgradedFrom"], &up["template"]), (&json!("burn-tracker@v2"), &json!("burn-tracker@v3")));
    let now = f.agent("ui_widget_get", json!({ "widget": "burn-runway-gauge" }));
    assert_eq!(now["htmlBundle"], json!(mine));
    assert_eq!(now["version"].as_f64().unwrap(), was["version"].as_f64().unwrap() + 1.0);
}

/// The runway gauge's cash in the bank on the burn tracker's page, as stored.
fn page_cash(f: &Fixture) -> Value {
    let page = f.agent("ui_page_get", json!({ "page": "burn-tracker" }));
    let mut found = vec![];
    fn walk(v: &Value, out: &mut Vec<Value>) {
        match v {
            Value::Object(o) => {
                if let Some(cash) = o.get("bindings").and_then(|b| b.get("cashInBank")) {
                    out.push(cash.clone());
                }
                o.values().for_each(|x| walk(x, out));
            }
            Value::Array(a) => a.iter().for_each(|x| walk(x, out)),
            _ => {}
        }
    }
    walk(&page["spec"], &mut found);
    assert_eq!(found.len(), 1, "{found:?}");
    found.remove(0)
}

#[test]
fn burn_tracker_v5_upgrades_the_shipped_v4_in_place_and_replays() {
    let f = Fixture::new("ui-template-v5");
    let install = |template: &str| f.agent("template_install", json!({ "template": template, "project": "KOB" }));
    let before = install("burn-tracker@v4");
    assert_eq!(before["databases"].as_array().unwrap().len(), 3);
    let expenses = &by_ref(&before, "db_burn_expenses")["id"];
    f.agent("db_rows_add", json!({ "database": expenses, "rows": [{ "Name": "Hosting", "Amount": 1250 }] }));
    let rows = || f.agent("db_query", json!({ "database": expenses }))["rows"].clone();
    let saved = rows();
    assert_eq!(saved.as_array().unwrap().len(), 1);

    let up = install("burn-tracker");
    assert_eq!(up["installed"], true);
    assert_eq!(up["upgradedFrom"], "burn-tracker@v4");
    assert_eq!(up["template"], "burn-tracker@v5");
    assert_eq!(up["databases"], before["databases"]);
    assert_eq!(up["pages"][0]["id"], before["pages"][0]["id"]);
    assert_eq!(up["widgets"][0]["id"], before["widgets"][0]["id"]);
    let get = || f.agent("ui_page_get", json!({ "page": "burn-tracker" }));
    let page = get();
    assert_eq!(page["widgets"][0]["htmlBundle"], hub_gauge_html());
    assert_eq!(rows(), saved);

    let again = install("burn-tracker");
    assert_eq!(again["installed"], false);
    assert_eq!(again["databases"], up["databases"]);
    assert_eq!(f.w.app.store.read(|r| r.count(Table::Databases, &[])).unwrap(), 3);
    assert_eq!(get(), page);
    assert_eq!(rows(), saved);
}

#[test]
fn burn_tracker_v5_changes_only_the_version_and_the_gauge() {
    let mut expected = super::ui_templates::built_in("burn-tracker@v4").unwrap();
    expected["version"] = json!(5);
    expected["widgets"][0]["htmlBundle"] = json!(hub_gauge_html());
    assert_eq!(super::ui_templates::built_in("burn-tracker@v5").unwrap(), expected);
    assert_eq!(super::ui_templates::built_in("burn-tracker").unwrap(), expected);
}

#[test]
fn burn_tracker_v5_keeps_a_persons_gauge_and_confirmed_values_on_v4() {
    let f = Fixture::new("ui-template-v5-own");
    f.agent("template_install", json!({ "template": "burn-tracker@v4", "project": "KOB" }));
    let get = || f.agent("ui_page_get", json!({ "page": "burn-tracker" }));
    let page = get();
    let mut mine = page["spec"].clone();
    let bindings = mine.pointer_mut("/root/children/1/children/0/bindings").unwrap();
    bindings["cashInBank"]["value"] = json!(4200000);
    bindings["hardCap"].as_object_mut().unwrap().remove("unconfirmed");
    mine.pointer_mut("/root/children/0/children/0/capTarget").unwrap().as_object_mut().unwrap().remove("unconfirmed");
    f.agent("ui_page_update", json!({ "page": page["_id"], "expected_version": page["version"], "spec": mine }));
    let widget = f.agent("ui_widget_get", json!({ "widget": "burn-runway-gauge" }));
    f.agent(
        "ui_widget_save",
        json!({ "manifest": widget["manifest"], "html_bundle": "<p>Our gauge</p>", "expected_version": widget["version"] }),
    );

    let up = f.agent("template_install", json!({ "template": "burn-tracker@v5", "project": "KOB" }));
    assert_eq!(up["upgradedFrom"], "burn-tracker@v4");
    let after = get();
    assert_eq!(after["spec"], mine);
    assert_eq!(after["widgets"][0]["htmlBundle"], "<p>Our gauge</p>");
}

// v4 removes the invented cash and the quoted cap. Its gauge can show a zero balance.
#[test]
fn burn_tracker_v4_invents_no_cash_and_quotes_no_cap() {
    let v3 = super::ui_templates::built_in("burn-tracker@v3").unwrap();
    let v4 = super::ui_templates::built_in("burn-tracker@v4").unwrap();
    assert_eq!(v4["version"], 4);
    for k in ["key", "name", "databases"] {
        assert_eq!(v4[k], v3[k], "{k}");
    }
    assert_eq!(v4["widgets"][0]["manifest"], v3["widgets"][0]["manifest"]);
    let text = v4.to_string();
    assert!(!text.contains("4200000") && !text.contains("3,00,000"), "{text}");
    let said = "See monthly spending and renewals. You can change the starting cap.";
    assert_eq!((&v4["description"], &v4["pages"][0]["spec"]["description"]), (&json!(said), &json!(said)));
    assert_eq!(
        v4["pages"][0]["spec"].pointer("/root/children/1/children/0/bindings/cashInBank").unwrap(),
        &json!({"kind":"value","valueType":"number","value":null})
    );
    let root = &v4["pages"][0]["spec"]["root"];
    assert_eq!(root.pointer("/children/1/children/0/bindings/hardCap/unconfirmed"), Some(&json!(true)));
    assert_eq!(root.pointer("/children/0/children/0/capTarget/unconfirmed"), Some(&json!(true)));
    let ts = std::fs::read_to_string(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../hub/src/components/intelligent-ui/templates/burnTracker.ts"
    ))
    .unwrap();
    assert!(ts.contains(&format!("description: '{said}'")));
    assert!(ts.contains("cashInBank: { kind: 'value', valueType: 'number', value: null }"));
}

#[test]
fn burn_tracker_v5_keeps_the_old_sample_for_confirmation() {
    for from in ["burn-tracker@v1", "burn-tracker@v2", "burn-tracker@v3"] {
        let f = Fixture::new("ui-template-v5");
        let before = f.agent("template_install", json!({ "template": from, "project": "KOB" }));
        assert_eq!(page_cash(&f), json!({ "kind": "value", "value": 4200000 }), "{from}");
        let up = f.agent("template_install", json!({ "template": "burn-tracker", "project": "KOB" }));
        assert_eq!(
            (&up["installed"], &up["upgradedFrom"], &up["template"]),
            (&json!(true), &json!(from), &json!("burn-tracker@v5"))
        );
        assert_eq!(up["pages"][0]["id"], before["pages"][0]["id"]);
        assert_eq!(up["widgets"][0]["id"], before["widgets"][0]["id"]);
        for db in before["databases"].as_array().unwrap() {
            assert_eq!(by_ref(&up, db["ref"].as_str().unwrap())["id"], db["id"]);
        }
        assert_eq!(
            page_cash(&f),
            json!({ "kind": "value", "valueType": "number", "value": 4200000, "unconfirmed": true }),
            "{from}"
        );
        let page = f.agent("ui_page_get", json!({ "page": "burn-tracker" }));
        assert_eq!(page["template"]["id"], "burn-tracker@v5");
        assert_eq!(page["widgets"][0]["htmlBundle"], hub_gauge_html());
        assert!(!page["spec"]["description"].as_str().unwrap().contains("3,00,000"));
        let again = f.agent("template_install", json!({ "template": "burn-tracker@v5", "project": "KOB" }));
        assert_eq!(again["installed"], json!(false));
    }
}

#[test]
fn burn_tracker_v5_preserves_edited_pages_and_repaired_bindings() {
    for from in ["burn-tracker@v1", "burn-tracker@v2", "burn-tracker@v3"] {
        for cash in [1850000, 0, 4200000] {
            let f = Fixture::new("ui-template-v5-own");
            f.agent("template_install", json!({ "template": from, "project": "KOB" }));
            let get = || f.agent("ui_page_get", json!({ "page": "burn-tracker" }));
            let path = "/root/children/1/children/0";
            for amount in [250000, cash] {
                let page = get();
                let mut mine = page["spec"].clone();
                mine["description"] = json!("Our figures");
                mine["embeddable"]["blockIds"][1] = json!("our_balance");
                let gauge = mine.pointer_mut(path).unwrap();
                gauge["id"] = json!("our_balance");
                gauge["bindings"]["cashInBank"]["value"] = json!(amount);
                gauge["bindings"]["hardCap"]["value"] = json!(250000);
                gauge["bindings"]["expenses"]["propertyIds"][0] = json!("p_vendor");
                let card = mine.pointer_mut("/root/children/0/children/0/capTarget").unwrap();
                card["value"] = json!(220000);
                card["warnAt"] = json!(0.9);
                f.agent(
                    "ui_page_update",
                    json!({ "page": page["_id"], "expected_version": page["version"], "spec": mine }),
                );
            }
            let mut expected = get()["spec"].clone();
            let binding = &mut expected.pointer_mut(path).unwrap()["bindings"]["cashInBank"];
            binding["valueType"] = json!("number");
            if cash == 4200000 {
                binding["unconfirmed"] = json!(true);
            }
            for installed in [true, false] {
                let up = f.agent("template_install", json!({ "template": "burn-tracker", "project": "KOB" }));
                assert_eq!(up["installed"], installed);
                let mut now = get()["spec"].clone();
                if from == "burn-tracker@v1" {
                    let tabs = now.pointer_mut("/root/children/2/children/0/tabs").unwrap().as_array_mut().unwrap();
                    assert_eq!(tabs.pop().unwrap()["id"], "tab_metered");
                }
                assert_eq!(now, expected, "{from}, {cash}");
            }
        }
    }
}

#[test]
fn burn_tracker_v4_confirms_a_renamed_spending_card_with_the_gauge() {
    let f = Fixture::new("ui-template-v4-card");
    f.agent("template_install", json!({ "template": "burn-tracker@v3", "project": "KOB" }));
    let get = || f.agent("ui_page_get", json!({ "page": "burn-tracker" }));
    let page = get();
    let mut spec = page["spec"].clone();
    spec["embeddable"]["blockIds"][0] = json!("our_spending");
    let cards = &mut spec["root"]["children"][0]["children"];
    cards[0]["id"] = json!("our_spending");
    // Last month's card has its own target, even if the starting figures happen to agree.
    cards[1]["capTarget"] = cards[0]["capTarget"].clone();
    f.agent("ui_page_update", json!({ "page": page["_id"], "expected_version": page["version"], "spec": spec }));

    let mut expected = spec["root"]["children"][0]["children"].clone();
    expected[0]["capTarget"]["unconfirmed"] = json!(true);
    for installed in [true, false] {
        let up = f.agent("template_install", json!({ "template": "burn-tracker", "project": "KOB" }));
        assert_eq!(up["installed"], installed);
        let now = get();
        assert_eq!(now["spec"]["embeddable"], spec["embeddable"]);
        assert_eq!(now["spec"]["root"]["children"][0]["children"], expected);
        assert_eq!(now["spec"]["root"]["children"][1]["children"][0]["bindings"]["hardCap"]["unconfirmed"], true);
    }
}

#[test]
fn burn_tracker_v4_refuses_ambiguous_spending_cards_without_changing_the_page() {
    let f = Fixture::new("ui-template-v4-ambiguous-card");
    f.agent("template_install", json!({ "template": "burn-tracker@v3", "project": "KOB" }));
    let get = || f.agent("ui_page_get", json!({ "page": "burn-tracker" }));
    let page = get();
    let mut spec = page["spec"].clone();
    let cards = spec.pointer_mut("/root/children/0/children").unwrap().as_array_mut().unwrap();
    let mut other = cards[0].clone();
    other["id"] = json!("another_card");
    cards.push(other);
    f.agent("ui_page_update", json!({ "page": page["_id"], "expected_version": page["version"], "spec": spec }));
    let before = get();
    let error =
        f.w.call(&f.key, BOT, "template_install", json!({"template":"burn-tracker","project":"KOB"})).unwrap_err();
    assert!(code_and_message(error).1.contains("Nothing was changed"));
    assert_eq!(get(), before);
}

#[test]
fn burn_tracker_v5_refuses_an_ambiguous_gauge_without_changing_the_page() {
    let f = Fixture::new("ui-template-v5-ambiguous");
    f.agent("template_install", json!({ "template": "burn-tracker@v3", "project": "KOB" }));
    let get = || f.agent("ui_page_get", json!({ "page": "burn-tracker" }));
    let page = get();
    let mut spec = page["spec"].clone();
    let children = spec.pointer_mut("/root/children/1/children").unwrap().as_array_mut().unwrap();
    let mut other = children[0].clone();
    other["id"] = json!("another_gauge");
    children.push(other);
    f.agent("ui_page_update", json!({ "page": page["_id"], "expected_version": page["version"], "spec": spec }));
    let before = get();
    let error =
        f.w.call(&f.key, BOT, "template_install", json!({"template":"burn-tracker","project":"KOB"})).unwrap_err();
    assert!(code_and_message(error).1.contains("Nothing was changed"));
    assert_eq!(get(), before);
}

// P1-3: burn-tracker@v2 over a burn-tracker@v1 install upgrades it in place: every database, property and page
// keeps its id, rows and names (a person's renames and the template's v1 names alike); the missing columns, Metered
// Infra and its tab are added, and a column of the same name and type a person (or an older connector) added is
// taken as the template's. Installing v2 again is a replay; v1 now conflicts.
#[test]
fn burn_tracker_v2_upgrades_a_v1_install_in_place() {
    let f = Fixture::new("ui-template-upgrade");
    let v1 = f.agent("template_install", json!({ "template": "burn-tracker@v1", "project": "KOB" }));
    assert_eq!(v1["databases"].as_array().unwrap().len(), 2);
    let expenses = by_ref(&v1, "db_burn_expenses")["id"].as_str().unwrap().to_owned();
    let subscriptions = by_ref(&v1, "db_burn_subscriptions")["id"].as_str().unwrap().to_owned();
    let page = v1["pages"][0]["id"].clone();
    let widget = v1["widgets"][0]["id"].clone();
    // People's work in it: rows, a renamed column, a renamed database, and a column of their own that v2 also has.
    f.agent(
        "db_rows_add",
        json!({ "database": expenses, "rows": [{ "Item": "AWS", "Vendor": "Amazon", "Amount": 1200,
        "Date": "2026-11-03", "Category": "Infrastructure" }] }),
    );
    f.agent("db_property_update", json!({ "database": expenses, "property": "Vendor", "name": "Merchant" }));
    f.agent("db_update", json!({ "database": subscriptions, "name": "Renewals" }));
    let own = f.agent(
        "db_property_add",
        json!({ "database": subscriptions, "property": { "name": "Sync key", "type": "text" } }),
    );
    let own = own["id"].as_str().unwrap().to_owned();
    f.agent(
        "db_rows_add",
        json!({ "database": subscriptions, "rows": [{ "Service": "Figma", "Monthly cost": 3800,
        "Status": "Active", "Sync key": "figma" }] }),
    );
    let rows_before = |db: &str| f.agent("db_query", json!({ "database": db }))["rows"].clone();
    let (ex_rows, sub_rows) = (rows_before(&expenses), rows_before(&subscriptions));
    let v1_ids = (property_ids(by_ref(&v1, "db_burn_expenses")), property_ids(by_ref(&v1, "db_burn_subscriptions")));

    let up = f.agent("template_install", json!({ "template": "burn-tracker@v2", "project": "KOB" }));
    assert_eq!(
        (&up["installed"], &up["upgradedFrom"], &up["template"], &up["source"]),
        (&json!(true), &json!("burn-tracker@v1"), &json!("burn-tracker@v2"), &json!("builtin"))
    );
    let ex = by_ref(&up, "db_burn_expenses");
    let sub = by_ref(&up, "db_burn_subscriptions");
    let metered = by_ref(&up, "db_burn_metered");
    assert_eq!((ex["id"].as_str().unwrap(), sub["id"].as_str().unwrap()), (expenses.as_str(), subscriptions.as_str()));
    assert_eq!(
        (&ex["name"], &sub["name"], &metered["name"]),
        (&json!("Expenses"), &json!("Renewals"), &json!("Metered Infra"))
    );
    let v2 = super::ui_templates::built_in("burn-tracker@v2").unwrap();
    assert_eq!(property_ids(metered), property_ids(&v2["databases"][2]));
    // Every v1 id kept, in place, and every v2 column there by its id (bar the one taken by name).
    assert!(property_ids(ex).starts_with(&v1_ids.0) && property_ids(sub).starts_with(&v1_ids.1));
    for (d, t) in [(ex, &v2["databases"][0]), (sub, &v2["databases"][1])] {
        for p in t["properties"].as_array().unwrap() {
            let id = p["id"].as_str().unwrap();
            assert!(id == "s_sync_key" || property_ids(d).iter().any(|x| x == id), "{id}");
        }
    }
    let name_of = |d: &Value, id: &str| {
        d["properties"].as_array().unwrap().iter().find(|p| p["id"] == id).unwrap()["name"].clone()
    };
    assert_eq!((name_of(ex, "p_item"), name_of(ex, "p_vendor")), (json!("Item"), json!("Merchant")));
    assert_eq!((name_of(sub, "s_service"), name_of(sub, "s_cost")), (json!("Service"), json!("Monthly cost")));
    assert_eq!(name_of(sub, &own), "Sync key");
    assert!(!property_ids(sub).iter().any(|x| x == "s_sync_key"), "no second Sync key");
    // The rows are as they were (new columns empty).
    for (db, before) in [(&expenses, &ex_rows), (&subscriptions, &sub_rows)] {
        let now = rows_before(db);
        assert_eq!(now.as_array().unwrap().len(), before.as_array().unwrap().len());
        for (n, b) in now.as_array().unwrap().iter().zip(before.as_array().unwrap()) {
            assert_eq!(n["id"], b["id"]);
            for (k, v) in b["values"].as_object().unwrap() {
                assert_eq!(&n["values"][k], v, "{k}");
            }
        }
    }
    // The same page and widget, the page's spec now v2's, with its Metered tab bound to the new database.
    assert_eq!((&up["pages"][0]["id"], &up["widgets"][0]["id"]), (&page, &widget));
    let got = f.agent("ui_page_get", json!({ "page": "burn-tracker" }));
    assert_eq!((&got["_id"], &got["version"]), (&page, &json!(2)));
    assert!(got["spec"].to_string().contains(metered["id"].as_str().unwrap()));
    assert!(got["bindings"].as_array().unwrap().iter().all(|b| b["status"] == "ok"), "{}", got["bindings"]);
    assert_eq!(got["template"]["id"], "burn-tracker@v2");
    assert_eq!(got["template"]["installKey"], "burn-tracker");
    let listed = f.agent("db_list", json!({ "project": "KOB" }));
    for (id, expected_ref) in [(&expenses, "db_burn_expenses"), (&subscriptions, "db_burn_subscriptions")] {
        let entry = listed.as_array().unwrap().iter().find(|d| d["id"] == *id).unwrap();
        assert_eq!(entry["templateInstallKey"], "burn-tracker");
        assert_eq!(entry["templateRef"], expected_ref);
    }

    // v2 again, twice: a replay, nothing new.
    for _ in 0..2 {
        let again = f.agent("template_install", json!({ "template": "burn-tracker@v2", "project": "KOB" }));
        assert_eq!(again["installed"], false);
        assert!(again.get("upgradedFrom").is_none());
        assert_eq!(again["databases"], up["databases"]);
        assert_eq!(again["pages"][0]["id"], page);
    }
    assert_eq!(f.w.app.store.read(|r| r.count(Table::Databases, &[])).unwrap(), 3);
    assert_eq!(f.agent("ui_page_get", json!({ "page": "burn-tracker" }))["version"], 2);
    let e =
        f.w.call(&f.key, BOT, "template_install", json!({ "template": "burn-tracker@v1", "project": "KOB" }))
            .unwrap_err();
    assert_eq!(code_and_message(e).0, "conflict");
    // Even if a pre-stamp database AND its legacy page lack installKey/templateInstallKey/templateRef
    // (e.g. after native sync rematerializes a pre-002 page and database), db_list and ui_page_list(install_key)
    // both still resolve ownership via page_install_key with no 500-page cap.
    f.w.app
        .store
        .write(|w| {
            w.conn().execute(
                "update databases set doc = json_remove(doc, '$.templateInstallKey', '$.templateRef') where id = ?1",
                [&expenses],
            )?;
            w.conn().execute(
                "update uiPages set doc = json_remove(doc, '$.installKey', '$.template.installKey') where id = ?1",
                [page.as_str().unwrap()],
            )?;
            Ok(())
        })
        .unwrap();
    let listed = f.agent("db_list", json!({ "project": "KOB" }));
    let ex_entry = listed.as_array().unwrap().iter().find(|d| d["id"] == expenses).unwrap();
    assert_eq!(
        (&ex_entry["templateInstallKey"], &ex_entry["templateRef"]),
        (&json!("burn-tracker"), &json!("db_burn_expenses"))
    );
    let by_key =
        f.agent("ui_page_list", json!({ "project": "KOB", "include_archived": true, "install_key": "burn-tracker" }));
    assert_eq!(by_key["pages"].as_array().unwrap().len(), 1);
    assert_eq!(by_key["pages"][0]["template"]["installKey"], "burn-tracker");
    let no_key = f.agent("ui_page_list", json!({ "project": "KOB", "include_archived": true, "install_key": "other" }));
    assert!(no_key["pages"].as_array().unwrap().is_empty());
    // Round 11 P1-1: template_install itself finds the rematerialized legacy install (replays instead of name-taken conflict).
    let replay_legacy = f.agent("template_install", json!({ "template": "burn-tracker@v2", "project": "KOB" }));
    assert_eq!(replay_legacy["installed"], false);
    // Round 11 P1-2: renaming and then clearing the legacy page's slug never mutates or drops ownership.
    f.agent("ui_page_update", json!({ "page": page, "expected_version": 2, "slug": "renamed-burn" }));
    f.agent("ui_page_update", json!({ "page": page, "expected_version": 3, "slug": null }));
    let listed_after_clear = f.agent("db_list", json!({ "project": "KOB" }));
    let ex_after_clear = listed_after_clear.as_array().unwrap().iter().find(|d| d["id"] == expenses).unwrap();
    assert_eq!(
        (&ex_after_clear["templateInstallKey"], &ex_after_clear["templateRef"]),
        (&json!("burn-tracker"), &json!("db_burn_expenses"))
    );
    let by_key_after_clear =
        f.agent("ui_page_list", json!({ "project": "KOB", "include_archived": true, "install_key": "burn-tracker" }));
    assert_eq!(by_key_after_clear["pages"].as_array().unwrap().len(), 1);
    let standalone = f.agent("db_create", json!({ "name": "Standalone", "project": "KOB" }))["id"].clone();
    let listed = f.agent("db_list", json!({ "project": "KOB" }));
    assert!(listed
        .as_array()
        .unwrap()
        .iter()
        .find(|d| d["id"] == standalone)
        .unwrap()
        .get("templateInstallKey")
        .is_none());
}

// Round 12/13 P1-1: upgrading a pre-002 v1 install with native sync enabled succeeds on BOTH sender
// (even when local migration `002` backfilled unjournaled `installKey`/`template.installKey` onto
// `uiPages.doc`) AND a peer whose rematerialized page lacks those keys — `rematerialize_if_journaled_v2`
// reconciles the sender before patching so sender and peer have identical `None -> None` admission images.
#[test]
fn a_rematerialized_legacy_v1_install_upgrades_with_native_sync_enabled() {
    use krnl_core::sync_types::{
        Change, Field, Operation, Placement, RowMutation, RowOrigin, TransactionId, TypedRowId, WriteKind,
    };

    let f = Fixture::new("ui-template-legacy-v1-sync-upgrade");
    f.w.app
        .store
        .write(|w| crate::functions::doc_content::tests::activate_shared_baseline(w, &f.s.ws, None, [], [11; 32]))
        .unwrap();
    let v1 = f.agent("template_install", json!({ "template": "burn-tracker@v1", "project": "KOB" }));
    let page = v1["pages"][0]["id"].as_str().unwrap().to_owned();
    let expenses = by_ref(&v1, "db_burn_expenses")["id"].as_str().unwrap().to_owned();

    // Build a genuine pre-002 v2 sync mutation for `page` (no `installKey`, no `template.installKey`)
    // and install it as the established journal on BOTH sender and a separate peer store.
    let mut legacy_doc = f.w.app.store.read(|r| r.get(Table::UiPages, &page)).unwrap().unwrap();
    legacy_doc.remove("installKey");
    if let Some(t) = legacy_doc.get_mut("template").and_then(Value::as_object_mut) {
        t.remove("installKey");
    }
    let row_id = TypedRowId::new(Table::UiPages, page.clone()).unwrap();
    let tx = TransactionId([77; 16]);
    let origin = RowOrigin::Created { device: [11; 32], transaction: tx };
    let mut ops = Vec::new();
    for (k, v) in &legacy_doc {
        if k == "_id" {
            continue;
        }
        ops.push(Operation {
            hlc: krnl_core::Hlc { millis: 1_700_000_000_000, counter: ops.len() as u32, device: 11 },
            kind: WriteKind::User,
            change: Change::Set { field: Field::Column(k.clone()), value: v.clone() },
        });
    }
    let pre_002_mutation = RowMutation {
        row: row_id.clone(),
        transaction: tx,
        origin,
        placement: Placement { before: None, after: None },
        operations: ops,
    };

    // Replace sender's page journal with the pre-002 journal, then apply migration `002`'s unjournaled
    // local backfill directly onto sender's `uiPages.doc` (simulating a device that ran `002` locally).
    f.w.app
        .store
        .write(|w| {
            w.conn().execute(
                "delete from sync_retained_ops_v2 where op_id in (select op_id from sync_journal_v2 where tbl = ?1 and id = ?2)",
                (Table::UiPages.number(), &page),
            )?;
            w.conn().execute(
                "delete from sync_journal_v2 where tbl = ?1 and id = ?2",
                (Table::UiPages.number(), &page),
            )?;
            w.conn().execute(
                "delete from sync_origins_v2 where tbl = ?1 and id = ?2",
                (Table::UiPages.number(), &page),
            )?;
            w.conn().execute("delete from uiPages where id = ?1", [&page])?;
            w.apply_v2(&pre_002_mutation)?;
            // Local unjournaled migration 002 backfill on sender ONLY:
            w.conn().execute(
                "update uiPages set doc = json_set(doc, '$.installKey', 'burn-tracker', '$.template.installKey', 'burn-tracker') where id = ?1",
                [&page],
            )?;
            w.conn().execute(
                "update databases set doc = json_remove(doc, '$.templateInstallKey', '$.templateRef') where id = ?1",
                [&expenses],
            )?;
            Ok(())
        })
        .unwrap();

    // Peer holds the exact same pre-002 page rematerialized from the journal (no `installKey`).
    let peer_world = World::new("ui-template-legacy-v1-sync-peer");
    let peer = &peer_world.app.store;
    peer.write(|w| {
        w.enable_sync_capture_v2([22; 32])?;
        w.apply_v2(&pre_002_mutation)?;
        Ok(())
    })
    .unwrap();
    let peer_before = peer.read(|r| r.get(Table::UiPages, &page)).unwrap().unwrap();
    assert!(peer_before.get("installKey").is_none());
    assert!(peer_before.get("template").and_then(|t| t.get("installKey")).is_none());

    let after = f.w.app.store.read(|r| Ok(r.sync_outbox_v2(0, 1000)?.keys().last().copied().unwrap_or(0))).unwrap();
    let up = f.agent("template_install", json!({ "template": "burn-tracker@v2", "project": "KOB" }));
    assert_eq!((&up["installed"], &up["upgradedFrom"]), (&json!(true), &json!("burn-tracker@v1")));
    assert_eq!(up["pages"][0]["id"], page);

    // Inspect sender's captured v2 sync mutation AND apply it on the peer: BOTH sender and peer
    // preserve `None -> None` on `installKey` and `template.installKey` (matching `row_admission`).
    let outbox = f.w.app.store.read(|r| r.sync_outbox_v2(after, 100)).unwrap();
    let page_records: Vec<_> = outbox
        .values()
        .flatten()
        .filter(|rec| rec.mutation.row.table() == Table::UiPages && rec.mutation.row.id() == page)
        .collect();
    assert!(!page_records.is_empty(), "expected captured v2 sync mutation for upgraded page");
    for rec in &page_records {
        let before = rec.before.as_ref().expect("existing page has before image");
        let after_doc = rec.after.as_ref().expect("upgraded page has after image");
        assert_eq!(before.get("installKey"), after_doc.get("installKey"));
        assert_eq!(
            before.get("template").and_then(|t| t.get("installKey")),
            after_doc.get("template").and_then(|t| t.get("installKey"))
        );
        assert!(after_doc.get("installKey").is_none());
        assert!(after_doc.get("template").and_then(|t| t.get("installKey")).is_none());
        peer.write(|w| {
            w.apply_v2(&rec.mutation)?;
            Ok(())
        })
        .unwrap();
    }
    let peer_after = peer.read(|r| r.get(Table::UiPages, &page)).unwrap().unwrap();
    assert_eq!(peer_before.get("installKey"), peer_after.get("installKey"));
    assert_eq!(
        peer_before.get("template").and_then(|t| t.get("installKey")),
        peer_after.get("template").and_then(|t| t.get("installKey"))
    );
    assert_eq!(peer_after["template"]["id"], "burn-tracker@v2");

    let got = f.agent("ui_page_get", json!({ "page": page }));
    assert_eq!(
        (&got["template"]["id"], &got["template"]["installKey"]),
        (&json!("burn-tracker@v2"), &json!("burn-tracker"))
    );
    let replay = f.agent("template_install", json!({ "template": "burn-tracker@v2", "project": "KOB" }));
    assert_eq!(replay["installed"], false);
}

// Round 15/16 P1-1 & P1-2: a genuine Phase 2B (`907d129a`) `burn-tracker@v1` install whose template
// record contains ONLY `{ id, databases, widgets }` (no `source`, `pages`, `digest`, `projectId`,
// `folderId`) and whose page was renamed to `renamed-burn` before migration `002` backfilled
// `installKey = "renamed-burn"` still:
// 1. upgrades in place to `burn-tracker@v2` (and replays cleanly),
// 2. reports canonical `installKey: "burn-tracker"` in `ui_page_list(install_key: "burn-tracker")` and
//    `templateInstallKey: "burn-tracker"` on all 3 databases in `db_list` (so connector recovery never
//    creates duplicate databases even if the widget is later archived).
#[test]
fn a_renamed_pre_002_burn_tracker_v1_install_upgrades_in_place() {
    renamed_pre_002_burn_tracker_upgrade(false);
}

#[test]
fn a_renamed_pre_002_burn_tracker_v1_install_upgrades_after_hosted_pruning() {
    renamed_pre_002_burn_tracker_upgrade(true);
}

fn renamed_pre_002_burn_tracker_upgrade(hosted: bool) {
    let mut f = Fixture::new("ui-template-renamed-pre002-burn");
    let v1 = f.agent("template_install", json!({ "template": "burn-tracker@v1", "project": "KOB" }));
    let page = v1["pages"][0]["id"].as_str().unwrap().to_owned();
    let expenses = by_ref(&v1, "db_burn_expenses")["id"].as_str().unwrap().to_owned();
    let subscriptions = by_ref(&v1, "db_burn_subscriptions")["id"].as_str().unwrap().to_owned();
    let widget = v1["widgets"][0]["id"].as_str().unwrap().to_owned();
    f.agent("ui_page_update", json!({ "page": page, "expected_version": 1, "slug": "renamed-burn" }));
    // Rewrite `template` to the exact Phase 2B (`907d129a`) shape (`{ id, databases, widgets }` with
    // creation-time `name`/`properties` on each database) plus migration `002`'s backfill of `renamed-burn`.
    let p2b_record = json!({
        "id": "burn-tracker@v1",
        "installKey": "renamed-burn",
        "databases": v1["databases"],
        "widgets": [{ "slug": "burn-runway-gauge", "id": widget, "version": 1 }]
    });
    f.w.app
        .store
        .write(|w| {
            w.conn().execute(
                "update uiPages set doc = json_set(doc, '$.installKey', 'renamed-burn', '$.template', json(?1)) where id = ?2",
                (p2b_record.to_string(), &page),
            )?;
            Ok(())
        })
        .unwrap();
    if hosted {
        crate::functions::world::prune_legacy_history(&mut f.w.app);
    }
    let up = f.agent("template_install", json!({ "template": "burn-tracker@v2", "project": "KOB" }));
    assert_eq!((&up["installed"], &up["upgradedFrom"]), (&json!(true), &json!("burn-tracker@v1")));
    assert_eq!(up["pages"][0]["id"], page);
    assert_eq!(by_ref(&up, "db_burn_expenses")["id"], expenses);
    if hosted {
        let remaining: u64 =
            f.w.app
                .store
                .read(|r| Ok(r.conn().query_row("select count(*) from template_creation", [], |row| row.get(0))?))
                .unwrap();
        assert_eq!(remaining, 0);
    }
    let metered = by_ref(&up, "db_burn_metered")["id"].as_str().unwrap().to_owned();
    let replay = f.agent("template_install", json!({ "template": "burn-tracker@v2", "project": "KOB" }));
    assert_eq!(replay["installed"], false);
    assert_eq!(replay["pages"][0]["id"], page);
    // Canonical `"burn-tracker"` key is returned by both `ui_page_list` and `db_list` on all 3 DBs.
    let listed_pages =
        f.agent("ui_page_list", json!({ "project": "KOB", "include_archived": true, "install_key": "burn-tracker" }));
    assert_eq!(listed_pages["pages"].as_array().unwrap().len(), 1);
    assert_eq!(listed_pages["pages"][0]["_id"], page);
    assert_eq!(listed_pages["pages"][0]["template"]["installKey"], "burn-tracker");
    let listed_dbs = f.agent("db_list", json!({ "project": "KOB" }));
    for db_id in [&expenses, &subscriptions, &metered] {
        let entry = listed_dbs.as_array().unwrap().iter().find(|d| d["id"] == *db_id).unwrap();
        assert_eq!(entry["templateInstallKey"], "burn-tracker");
    }
}

// Round 17 P1-1 & P1-2:
// 1. A Phase 2B named copy of `burn-tracker@v1` (`slug: "burn-q2"`, no `source`/`install` in record,
//    prefixed widget slug `"burn-q2-burn-runway-gauge"`) resolves to `"burn-q2"` — NEVER `"burn-tracker"`.
//    Installing default `burn-tracker@v2` installs beside it without upgrading or binding `"burn-q2"`,
//    while `template_install("burn-tracker@v2", slug: "burn-q2")` upgrades `"burn-q2"` in place.
// 2. A Phase 2B custom bundle that reused `"id": "burn-tracker@v1"` (different databases/widgets) is NOT
//    treated as built-in, so a default `burn-tracker@v2` install refuses to overwrite its page spec.
#[test]
fn phase_2b_named_copy_and_custom_burn_tracker_are_never_confused_with_default_builtin() {
    let f = Fixture::new("ui-template-p2b-named-and-custom");
    // 1. Install a named copy `burn-q2`, then rewrite its template record to Phase 2B shape (`{ id, databases, widgets }`).
    let q2 = f.agent("template_install", json!({ "template": "burn-tracker@v1", "project": "KOB", "slug": "burn-q2" }));
    let q2_page = q2["pages"][0]["id"].as_str().unwrap().to_owned();
    let q2_expenses = by_ref(&q2, "db_burn_expenses")["id"].as_str().unwrap().to_owned();
    let q2_widget = q2["widgets"][0]["id"].as_str().unwrap().to_owned();
    let p2b_q2_record = json!({
        "id": "burn-tracker@v1",
        "installKey": "burn-q2",
        "databases": q2["databases"],
        "widgets": [{ "slug": "burn-q2-burn-runway-gauge", "id": q2_widget, "version": 1 }]
    });
    f.w.app
        .store
        .write(|w| {
            w.conn().execute(
                "update uiPages set doc = json_set(doc, '$.installKey', 'burn-q2', '$.template', json(?1)) where id = ?2",
                (p2b_q2_record.to_string(), &q2_page),
            )?;
            Ok(())
        })
        .unwrap();

    // Default `burn-tracker@v2` installs fresh beside `burn-q2` — NEVER upgrades or binds `burn-q2`!
    let default_v2 = f.agent("template_install", json!({ "template": "burn-tracker@v2", "project": "KOB" }));
    assert_eq!(default_v2["installed"], true);
    assert!(default_v2.get("upgradedFrom").is_none());
    assert_ne!(default_v2["pages"][0]["id"], q2_page);
    assert_ne!(by_ref(&default_v2, "db_burn_expenses")["id"], q2_expenses);
    // `burn-q2` still resolves under `"burn-q2"` in `db_list` and upgrades in place when targeted explicitly.
    let dbs = f.agent("db_list", json!({ "project": "KOB" }));
    let q2_entry = dbs.as_array().unwrap().iter().find(|d| d["id"] == q2_expenses).unwrap();
    assert_eq!(q2_entry["templateInstallKey"], "burn-q2");
    let q2_up =
        f.agent("template_install", json!({ "template": "burn-tracker@v2", "project": "KOB", "slug": "burn-q2" }));
    assert_eq!((&q2_up["installed"], &q2_up["upgradedFrom"]), (&json!(true), &json!("burn-tracker@v1")));
    assert_eq!(q2_up["pages"][0]["id"], q2_page);
    assert_eq!(q2_up["widgets"][0]["id"], q2_widget);

    // 2. Phase 2B custom bundle reusing `id: "burn-tracker@v1"` on a fresh fixture: built-in v2 MUST NOT overwrite it.
    let f2 = Fixture::new("ui-template-p2b-custom-collision");
    let custom_db =
        f2.agent("db_create", json!({ "name": "My Custom Burn", "project": "KOB" }))["id"].as_str().unwrap().to_owned();
    let custom_spec = json!({
        "specVersion": 1, "id": "custom_burn", "title": "Custom Burn",
        "root": { "type": "stack", "id": "root", "children": [] }
    });
    let custom_page = f2.agent(
        "ui_page_create",
        json!({ "project": "KOB", "slug": "burn-tracker", "title": "Custom Burn", "spec": custom_spec }),
    )["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let p2b_custom_record = json!({
        "id": "burn-tracker@v1",
        "installKey": "burn-tracker",
        "databases": [{ "ref": "my_custom_db", "id": custom_db }],
        "widgets": []
    });
    f2.w.app
        .store
        .write(|w| {
            w.conn().execute(
                "update uiPages set doc = json_set(doc, '$.installKey', 'burn-tracker', '$.template', json(?1)) where id = ?2",
                (p2b_custom_record.to_string(), &custom_page),
            )?;
            Ok(())
        })
        .unwrap();
    let err =
        f2.w.call(&f2.key, BOT, "template_install", json!({ "template": "burn-tracker@v2", "project": "KOB" }))
            .unwrap_err();
    assert_eq!(code_and_message(err).0, "conflict");
    let still_custom = f2.agent("ui_page_get", json!({ "page": custom_page }));
    assert_eq!(still_custom["spec"], custom_spec);

    // 3. Round 18 P1: Phase 2B custom bundle keeping built-in v1 databases AND widget (`burn-runway-gauge`
    //    with the exact built-in `htmlBundle`) but supplying a DIFFERENT page spec MUST NOT upgrade as built-in.
    let f3 = Fixture::new("ui-template-p2b-custom-spec");
    let v1_base = f3.agent("template_install", json!({ "template": "burn-tracker@v1", "project": "KOB" }));
    let v1_page = v1_base["pages"][0]["id"].as_str().unwrap().to_owned();
    let base_wid = v1_base["widgets"][0]["id"].as_str().unwrap().to_owned();
    f3.w.app.store.write(|w| w.delete(Table::UiPages, &v1_page)).unwrap();
    let alt_spec = json!({
        "specVersion": 1, "id": "custom_spec_same_dbs", "title": "My Custom Layout",
        "root": { "type": "stack", "id": "root", "children": [] }
    });
    let base_page = f3.agent(
        "ui_page_create",
        json!({ "project": "KOB", "slug": "burn-tracker", "title": "My Custom Layout", "spec": alt_spec }),
    )["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let p2b_same_dbs_record = json!({
        "id": "burn-tracker@v1",
        "installKey": "burn-tracker",
        "databases": v1_base["databases"],
        "widgets": [{ "slug": "burn-runway-gauge", "id": base_wid, "version": 1 }]
    });
    f3.w.app
        .store
        .write(|w| {
            w.conn().execute(
                "update uiPages set doc = json_set(doc, '$.installKey', 'burn-tracker', '$.template', json(?1)) where id = ?2",
                (p2b_same_dbs_record.to_string(), &base_page),
            )?;
            Ok(())
        })
        .unwrap();
    let err3 =
        f3.w.call(&f3.key, BOT, "template_install", json!({ "template": "burn-tracker@v2", "project": "KOB" }))
            .unwrap_err();
    assert_eq!(code_and_message(err3).0, "conflict");
    assert_eq!(f3.agent("ui_page_get", json!({ "page": base_page }))["spec"], alt_spec);

    // 4. Round 18 P2-2 & P2-3: Phase 2B named copy `burn-q2` renamed to `renamed-copy` BEFORE migration `002`
    //    AND whose widget HTML was subsequently edited via `ui_widget_save` STILL:
    //    - resolves under `"burn-q2"` in `ui_page_list(install_key: "burn-q2")` (not `"renamed-copy"`),
    //    - upgrades in place on `template_install("burn-tracker@v2", slug: "burn-q2")` without widget collision,
    //    - keeps the edited widget HTML and remains findable by `"burn-q2"` after upgrade.
    let f4 = Fixture::new("ui-template-p2b-renamed-copy-edited-widget");
    let rc =
        f4.agent("template_install", json!({ "template": "burn-tracker@v1", "project": "KOB", "slug": "burn-q2" }));
    let rc_page = rc["pages"][0]["id"].as_str().unwrap().to_owned();
    let rc_wid = rc["widgets"][0]["id"].as_str().unwrap().to_owned();
    // Rename the page to `renamed-copy` and edit the widget's HTML bundle (bumping widget version to 2).
    f4.agent("ui_page_update", json!({ "page": rc_page, "expected_version": 1, "slug": "renamed-copy" }));
    let orig_widget = f4.agent("ui_widget_get", json!({ "widget": rc_wid }));
    let edited_html = "<div>Edited runway gauge</div>";
    f4.agent(
        "ui_widget_save",
        json!({
            "project": "KOB",
            "expected_version": orig_widget["version"],
            "manifest": orig_widget["manifest"],
            "html_bundle": edited_html,
            "title": orig_widget["title"],
        }),
    );
    let p2b_rc_record = json!({
        "id": "burn-tracker@v1",
        "installKey": "renamed-copy",
        "databases": rc["databases"],
        "widgets": [{ "slug": "burn-q2-burn-runway-gauge", "id": rc_wid, "version": 1 }]
    });
    f4.w.app
        .store
        .write(|w| {
            w.conn().execute(
                "update uiPages set doc = json_set(doc, '$.installKey', 'renamed-copy', '$.template', json(?1)) where id = ?2",
                (p2b_rc_record.to_string(), &rc_page),
            )?;
            Ok(())
        })
        .unwrap();
    let before_list =
        f4.agent("ui_page_list", json!({ "project": "KOB", "include_archived": true, "install_key": "burn-q2" }));
    assert_eq!(before_list["pages"].as_array().unwrap().len(), 1);
    assert_eq!(before_list["pages"][0]["_id"], rc_page);
    let wrong_list =
        f4.agent("ui_page_list", json!({ "project": "KOB", "include_archived": true, "install_key": "renamed-copy" }));
    assert_eq!(wrong_list["pages"].as_array().unwrap().len(), 0);
    let rc_up =
        f4.agent("template_install", json!({ "template": "burn-tracker@v2", "project": "KOB", "slug": "burn-q2" }));
    assert_eq!((&rc_up["installed"], &rc_up["upgradedFrom"]), (&json!(true), &json!("burn-tracker@v1")));
    assert_eq!(rc_up["pages"][0]["id"], rc_page);
    assert_eq!(rc_up["widgets"][0]["id"], rc_wid);
    assert_eq!(f4.agent("ui_widget_get", json!({ "widget": rc_wid }))["htmlBundle"], edited_html);
    let after_list =
        f4.agent("ui_page_list", json!({ "project": "KOB", "include_archived": true, "install_key": "burn-q2" }));
    assert_eq!(after_list["pages"].as_array().unwrap().len(), 1);
    assert_eq!(after_list["pages"][0]["_id"], rc_page);
    let rc_replay =
        f4.agent("template_install", json!({ "template": "burn-tracker@v2", "project": "KOB", "slug": "burn-q2" }));
    assert_eq!(rc_replay["installed"], false);
    assert_eq!(rc_replay["pages"][0]["id"], rc_page);

    // 5. Round 19 P1: Phase 2B custom bundle keeping the EXACT built-in page spec, widget HTML, and
    //    widget manifest, while adding an extra column to Expenses in its creation-time schema, MUST
    //    NOT upgrade as built-in.
    let f5 = Fixture::new("ui-template-p2b-custom-db-col");
    let v1_col = f5.agent("template_install", json!({ "template": "burn-tracker@v1", "project": "KOB" }));
    let col_page = v1_col["pages"][0]["id"].as_str().unwrap().to_owned();
    let col_wid = v1_col["widgets"][0]["id"].as_str().unwrap().to_owned();
    let mut custom_dbs = v1_col["databases"].clone();
    custom_dbs[0]["properties"]
        .as_array_mut()
        .unwrap()
        .push(json!({ "id": "p_cost_center", "name": "Cost center", "type": "text" }));
    let p2b_extra_col_record = json!({
        "id": "burn-tracker@v1",
        "installKey": "burn-tracker",
        "databases": custom_dbs,
        "widgets": [{ "slug": "burn-runway-gauge", "id": col_wid, "version": 1 }]
    });
    f5.w.app
        .store
        .write(|w| {
            w.conn().execute(
                "update uiPages set doc = json_set(doc, '$.installKey', 'burn-tracker', '$.template', json(?1)) where id = ?2",
                (p2b_extra_col_record.to_string(), &col_page),
            )?;
            Ok(())
        })
        .unwrap();
    let err5 =
        f5.w.call(&f5.key, BOT, "template_install", json!({ "template": "burn-tracker@v2", "project": "KOB" }))
            .unwrap_err();
    assert_eq!(code_and_message(err5).0, "conflict");

    // 6. Round 19 P2-2: A baseline-only replica (ONLY v2 `Baseline` ops for the widget, NO `ops`
    //    history and NO `RowOrigin::Created`) of a renamed Phase 2B named copy (`burn-q2` -> `renamed-copy`)
    //    whose widget HTML was edited BEFORE the baseline snapshot STILL resolves under `"burn-q2"`
    //    and upgrades in place keeping its edited widget HTML.
    {
        use krnl_core::sync_types::{
            Change, Field, Operation, Placement, RowMutation, RowOrigin, TransactionId, TypedRowId, WriteKind,
        };

        // 6. Round 19 P2-2 + Round 20/21 + Round 32 P2: A replica whose widget has ONLY v2
        //    `Baseline` ops (edited before baseline, no `ops` for the widget) while the renamed
        //    page (`burn-q2` -> `renamed-copy`) retains its local creation slug still resolves
        //    under `"burn-q2"` in `ui_page_list` (install-key recovery), while
        //    `template_install("burn-tracker@v2", slug: "burn-q2")` refuses to blindly overwrite
        //    the page spec without positive creation evidence for the modified widget HTML.
        let f6 = Fixture::new("ui-template-p2b-baseline-replica-edited-widget");
        let rep =
            f6.agent("template_install", json!({ "template": "burn-tracker@v1", "project": "KOB", "slug": "burn-q2" }));
        let rep_page = rep["pages"][0]["id"].as_str().unwrap().to_owned();
        let rep_wid = rep["widgets"][0]["id"].as_str().unwrap().to_owned();
        f6.agent("ui_page_update", json!({ "page": rep_page, "expected_version": 1, "slug": "renamed-copy" }));
        let rep_widget_orig = f6.agent("ui_widget_get", json!({ "widget": rep_wid }));
        let rep_edited_html = "<div>Edited before baseline snapshot</div>";
        f6.agent(
            "ui_widget_save",
            json!({
                "project": "KOB",
                "expected_version": rep_widget_orig["version"],
                "manifest": rep_widget_orig["manifest"],
                "html_bundle": rep_edited_html,
                "title": rep_widget_orig["title"],
            }),
        );
        let p2b_rep_record = json!({
            "id": "burn-tracker@v1",
            "installKey": "renamed-copy",
            "databases": rep["databases"],
            "widgets": [{ "slug": "burn-q2-burn-runway-gauge", "id": rep_wid, "version": 1 }]
        });
        let widget_doc = f6.w.app.store.read(|r| r.get(Table::UiWidgets, &rep_wid)).unwrap().unwrap();
        let wid_row = TypedRowId::new(Table::UiWidgets, rep_wid.clone()).unwrap();
        let mut ops = vec![Operation {
            hlc: Operation::BASELINE_CLOCK,
            kind: WriteKind::Baseline,
            change: Change::Set {
                field: Field::Column("_creationTime".into()),
                value: widget_doc["_creationTime"].clone(),
            },
        }];
        for (k, v) in &widget_doc {
            if matches!(k.as_str(), "_id" | "_creationTime") {
                continue;
            }
            ops.push(Operation {
                hlc: Operation::BASELINE_CLOCK,
                kind: WriteKind::Baseline,
                change: Change::Set { field: Field::Column(k.clone()), value: v.clone() },
            });
        }
        f6.w.app
            .store
            .write(|w| {
                // Remove v1 `ops` for the widget (simulating a baseline-only widget snapshot).
                w.conn().execute("delete from ops where id = ?1", [&rep_wid])?;
                crate::functions::doc_content::tests::activate_shared_baseline(w, &f6.s.ws, None, [], [14; 32])?;
                w.conn().execute(
                    "delete from sync_retained_ops_v2 where op_id in (select op_id from sync_journal_v2 where tbl = ?1 and id = ?2)",
                    (Table::UiWidgets.number(), &rep_wid),
                )?;
                w.conn().execute(
                    "delete from sync_journal_v2 where tbl = ?1 and id = ?2",
                    (Table::UiWidgets.number(), &rep_wid),
                )?;
                w.conn().execute(
                    "delete from sync_origins_v2 where tbl = ?1 and id = ?2",
                    (Table::UiWidgets.number(), &rep_wid),
                )?;
                w.seed_v2(&RowMutation {
                    row: wid_row,
                    origin: RowOrigin::LegacyBaseline { manifest: [7u8; 32] },
                    transaction: TransactionId([7u8; 16]),
                    placement: Placement { before: None, after: None },
                    operations: ops,
                })?;
                w.conn().execute(
                    "update uiPages set doc = json_set(doc, '$.installKey', 'renamed-copy', '$.template', json(?1)) where id = ?2",
                    (p2b_rep_record.to_string(), &rep_page),
                )?;
                Ok(())
            })
            .unwrap();
        // Round 20 P2-2 + Round 21 P1-1: A subsequent local edit on the baseline-only replica writes
        // to legacy `ops` without a `_creationTime` row; `created_field` ignores that post-baseline
        // patch, so `burn-q2` STILL resolves under `"burn-q2"` in `ui_page_list` (install-key
        // recovery), while `template_install("burn-tracker@v2", slug: "burn-q2")` refuses to blindly
        // overwrite the page spec without positive creation evidence for the modified widget HTML.
        let rep_edited_again = "<div>Edited again locally on baseline replica</div>";
        f6.agent(
            "ui_widget_save",
            json!({
                "project": "KOB",
                "expected_version": 2,
                "manifest": rep_widget_orig["manifest"],
                "html_bundle": rep_edited_again,
                "title": rep_widget_orig["title"],
            }),
        );
        let rep_listed =
            f6.agent("ui_page_list", json!({ "project": "KOB", "include_archived": true, "install_key": "burn-q2" }));
        assert_eq!(rep_listed["pages"].as_array().unwrap().len(), 1);
        assert_eq!(rep_listed["pages"][0]["_id"], rep_page);
        let rep_orig_spec = f6.agent("ui_page_get", json!({ "page": rep_page }))["spec"].clone();
        let rep_err =
            f6.w.call(
                &f6.key,
                BOT,
                "template_install",
                json!({ "template": "burn-tracker@v2", "project": "KOB", "slug": "burn-q2" }),
            )
            .unwrap_err();
        assert_eq!(code_and_message(rep_err).0, "conflict");
        assert_eq!(f6.agent("ui_page_get", json!({ "page": rep_page }))["spec"], rep_orig_spec);
        assert_eq!(f6.agent("ui_widget_get", json!({ "widget": rep_wid }))["htmlBundle"], rep_edited_again);

        // 7. Round 20 P1 + Round 21 P1-1 & P1-2: On a baseline-only replica:
        //    (a) a Phase 2B custom `burn-tracker@v1` with a different widget manifest + title edit (`v2`),
        //    (b) a Phase 2B custom `burn-tracker@v1` differing ONLY in widget HTML (`v2`, shipped manifest/title/desc),
        //    (c) a Phase 2B custom `burn-tracker@v1` differing ONLY in `p_amount.settings.currency`
        //    MUST ALL be refused with `conflict` and NEVER overwritten by v2.
        let f7 = Fixture::new("ui-template-p2b-custom-manifest-v2-replica");
        let cm = f7.agent("template_install", json!({ "template": "burn-tracker@v1", "project": "KOB" }));
        let cm_page = cm["pages"][0]["id"].as_str().unwrap().to_owned();
        let cm_wid = cm["widgets"][0]["id"].as_str().unwrap().to_owned();
        let cm_widget = f7.agent("ui_widget_get", json!({ "widget": cm_wid }));
        let mut custom_manifest = cm_widget["manifest"].clone();
        custom_manifest["description"] = json!("Custom widget manifest description");
        f7.agent(
            "ui_widget_save",
            json!({
                "project": "KOB",
                "expected_version": cm_widget["version"],
                "manifest": custom_manifest,
                "html_bundle": cm_widget["htmlBundle"],
                "title": "Edited Custom Title",
            }),
        );
        let p2b_cm_record = json!({
            "id": "burn-tracker@v1",
            "installKey": "burn-tracker",
            "databases": cm["databases"],
            "widgets": [{ "slug": "burn-runway-gauge", "id": cm_wid, "version": 1 }]
        });
        let cm_doc = f7.w.app.store.read(|r| r.get(Table::UiWidgets, &cm_wid)).unwrap().unwrap();
        let cm_ops: Vec<Operation> = cm_doc
            .iter()
            .filter(|(k, _)| k.as_str() != "_id")
            .map(|(k, v)| Operation {
                hlc: Operation::BASELINE_CLOCK,
                kind: WriteKind::Baseline,
                change: Change::Set { field: Field::Column(k.clone()), value: v.clone() },
            })
            .collect();
        let cm_orig_spec = f7.agent("ui_page_get", json!({ "page": cm_page }))["spec"].clone();
        f7.w.app
            .store
            .write(|w| {
                w.conn().execute("delete from ops where id in (?1, ?2)", (&cm_wid, &cm_page))?;
                crate::functions::doc_content::tests::activate_shared_baseline(w, &f7.s.ws, None, [], [15; 32])?;
                for sql in [
                    "delete from sync_retained_ops_v2 where op_id in (select op_id from sync_journal_v2 where tbl = ?1 and id = ?2)",
                    "delete from sync_journal_v2 where tbl = ?1 and id = ?2",
                    "delete from sync_origins_v2 where tbl = ?1 and id = ?2",
                ] {
                    w.conn().execute(sql, (Table::UiWidgets.number(), &cm_wid))?;
                }
                w.seed_v2(&RowMutation {
                    row: TypedRowId::new(Table::UiWidgets, cm_wid.clone()).unwrap(),
                    origin: RowOrigin::LegacyBaseline { manifest: [8u8; 32] },
                    transaction: TransactionId([8u8; 16]),
                    placement: Placement { before: None, after: None },
                    operations: cm_ops,
                })?;
                w.conn().execute(
                    "update uiPages set doc = json_set(doc, '$.installKey', 'burn-tracker', '$.template', json(?1)) where id = ?2",
                    (p2b_cm_record.to_string(), &cm_page),
                )?;
                Ok(())
            })
            .unwrap();
        let err7 =
            f7.w.call(&f7.key, BOT, "template_install", json!({ "template": "burn-tracker@v2", "project": "KOB" }))
                .unwrap_err();
        assert_eq!(code_and_message(err7).0, "conflict");
        assert_eq!(f7.agent("ui_page_get", json!({ "page": cm_page }))["spec"], cm_orig_spec);

        // 7b. Round 21 P1-2: Baseline-only Phase 2B custom `burn-tracker@v1` differing ONLY in
        //     `p_amount.settings.currency` (same `{id, name, type}` projection) is refused.
        let f7b = Fixture::new("ui-template-p2b-custom-currency-replica");
        let cc = f7b.agent("template_install", json!({ "template": "burn-tracker@v1", "project": "KOB" }));
        let cc_page = cc["pages"][0]["id"].as_str().unwrap().to_owned();
        let cc_exp = by_ref(&cc, "db_burn_expenses")["id"].as_str().unwrap().to_owned();
        let cc_wid = cc["widgets"][0]["id"].as_str().unwrap().to_owned();
        let mut cc_db_doc = f7b.w.app.store.read(|r| r.get(Table::Databases, &cc_exp)).unwrap().unwrap();
        for p in cc_db_doc["properties"].as_array_mut().unwrap() {
            if p["id"] == "p_amount" {
                p["settings"]["currency"] = json!("$");
            }
        }
        let p2b_cc_record = json!({
            "id": "burn-tracker@v1",
            "installKey": "burn-tracker",
            "databases": cc["databases"],
            "widgets": [{ "slug": "burn-runway-gauge", "id": cc_wid, "version": 1 }]
        });
        let cc_orig_spec = f7b.agent("ui_page_get", json!({ "page": cc_page }))["spec"].clone();
        f7b.w
            .app
            .store
            .write(|w| {
                w.conn().execute("delete from ops where id in (?1, ?2, ?3)", (&cc_exp, &cc_wid, &cc_page))?;
                w.conn().execute(
                    "update databases set doc = json_set(doc, '$.properties', json(?1)) where id = ?2",
                    (cc_db_doc["properties"].to_string(), &cc_exp),
                )?;
                w.conn().execute(
                    "update uiPages set doc = json_set(doc, '$.installKey', 'burn-tracker', '$.template', json(?1)) where id = ?2",
                    (p2b_cc_record.to_string(), &cc_page),
                )?;
                Ok(())
            })
            .unwrap();
        let err7b = f7b
            .w
            .call(&f7b.key, BOT, "template_install", json!({ "template": "burn-tracker@v2", "project": "KOB" }))
            .unwrap_err();
        assert_eq!(code_and_message(err7b).0, "conflict");
        assert_eq!(f7b.agent("ui_page_get", json!({ "page": cc_page }))["spec"], cc_orig_spec);

        // 7c. Round 22 P1-2: Permanently deleting that custom-currency Expenses database on a
        //     baseline-only replica (where the retained v2 baseline still carries the mismatch) must
        //     still classify the install as custom — NEVER emitting `"is no longer whole"` for
        //     connector recovery.
        let cc_ops: Vec<Operation> = cc_db_doc
            .iter()
            .filter(|(k, _)| k.as_str() != "_id")
            .map(|(k, v)| Operation {
                hlc: Operation::BASELINE_CLOCK,
                kind: WriteKind::Baseline,
                change: Change::Set { field: Field::Column(k.clone()), value: v.clone() },
            })
            .collect();
        f7b.w
            .app
            .store
            .write(|w| {
                crate::functions::doc_content::tests::activate_shared_baseline(w, &f7b.s.ws, None, [], [16; 32])?;
                for sql in [
                    "delete from sync_retained_ops_v2 where op_id in (select op_id from sync_journal_v2 where tbl = ?1 and id = ?2)",
                    "delete from sync_journal_v2 where tbl = ?1 and id = ?2",
                    "delete from sync_origins_v2 where tbl = ?1 and id = ?2",
                ] {
                    w.conn().execute(sql, (Table::Databases.number(), &cc_exp))?;
                }
                w.seed_v2(&RowMutation {
                    row: TypedRowId::new(Table::Databases, cc_exp.clone()).unwrap(),
                    origin: RowOrigin::LegacyBaseline { manifest: [10u8; 32] },
                    transaction: TransactionId([10u8; 16]),
                    placement: Placement { before: None, after: None },
                    operations: cc_ops,
                })?;
                w.delete(Table::Databases, &cc_exp)?;
                Ok(())
            })
            .unwrap();
        let (code7c, msg7c) = code_and_message(
            f7b.w
                .call(&f7b.key, BOT, "template_install", json!({ "template": "burn-tracker@v2", "project": "KOB" }))
                .unwrap_err(),
        );
        assert_eq!(code7c, "conflict");
        assert!(
            !msg7c.contains("is no longer whole"),
            "rejected custom install with deleted DB must not emit connector recovery signal: {msg7c}"
        );
    }

    // 9. Round 21 P2-3 + Round 22 P1-1 & P2-4:
    //    (a) A keyless baseline-only `quarterly-budget` custom copy with matching widget and page spec
    //        but different DB currency (and archived widget) resolves to `"quarterly-budget"` (NEVER
    //        `"burn-tracker"`), so a default built-in `burn-tracker@v2` install succeeds beside it.
    //    (b) A Phase 2B custom `burn-tracker@v1` that copied the built-in DBs, widget, and page spec
    //        with first-page slug `quarterly-budget` (unprefixed widget) is NEVER claimed or upgraded
    //        by a default `burn-tracker@v2` request.
    let f9 = Fixture::new("ui-template-p2b-keyless-custom-no-block");
    let qb = f9.agent("template_install", json!({ "template": "burn-tracker@v1", "project": "KOB" }));
    let qb_orig_page = qb["pages"][0]["id"].as_str().unwrap().to_owned();
    let qb_exp = by_ref(&qb, "db_burn_expenses")["id"].as_str().unwrap().to_owned();
    let qb_wid = qb["widgets"][0]["id"].as_str().unwrap().to_owned();
    let qb_spec = f9.agent("ui_page_get", json!({ "page": qb_orig_page }))["spec"].clone();
    f9.w.app.store.write(|w| w.delete(Table::UiPages, &qb_orig_page)).unwrap();
    let q_page = f9.agent(
        "ui_page_create",
        json!({ "project": "KOB", "slug": "quarterly-budget", "title": "Quarterly Budget", "spec": qb_spec }),
    )["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let p2b_q_record = json!({
        "id": "burn-tracker@v1",
        "databases": qb["databases"],
        "widgets": [{ "slug": "burn-runway-gauge", "id": qb_wid, "version": 1 }]
    });
    let mut qb_db_doc = f9.w.app.store.read(|r| r.get(Table::Databases, &qb_exp)).unwrap().unwrap();
    for p in qb_db_doc["properties"].as_array_mut().unwrap() {
        if p["id"] == "p_amount" {
            p["settings"]["currency"] = json!("$");
        }
    }
    f9.w.app
        .store
        .write(|w| {
            w.conn().execute("delete from ops where id in (?1, ?2, ?3)", (&qb_exp, &qb_wid, &q_page))?;
            w.conn().execute(
                "update databases set doc = json_set(doc, '$.properties', json(?1)) where id = ?2",
                (qb_db_doc["properties"].to_string(), &qb_exp),
            )?;
            w.conn().execute(
                "update uiWidgets set doc = json_set(doc, '$.archived', json('true')) where id = ?1",
                [&qb_wid],
            )?;
            w.conn().execute(
                "update uiPages set doc = json_remove(json_set(doc, '$.template', json(?1)), '$.installKey') where id = ?2",
                (p2b_q_record.to_string(), &q_page),
            )?;
            Ok(())
        })
        .unwrap();
    let default_ok = f9.agent("template_install", json!({ "template": "burn-tracker@v2", "project": "KOB" }));
    assert_eq!(default_ok["installed"], true);
    assert_ne!(default_ok["pages"][0]["id"], q_page);
    let q_listed = f9.agent(
        "ui_page_list",
        json!({ "project": "KOB", "include_archived": true, "install_key": "quarterly-budget" }),
    );
    assert_eq!(q_listed["pages"].as_array().unwrap().len(), 1);
    assert_eq!(q_listed["pages"][0]["_id"], q_page);

    let f9b = Fixture::new("ui-template-p2b-custom-slug-unprefixed-widget");
    let qb2 = f9b.agent("template_install", json!({ "template": "burn-tracker@v1", "project": "KOB" }));
    let qb2_orig = qb2["pages"][0]["id"].as_str().unwrap().to_owned();
    let qb2_wid = qb2["widgets"][0]["id"].as_str().unwrap().to_owned();
    let qb2_spec = f9b.agent("ui_page_get", json!({ "page": qb2_orig }))["spec"].clone();
    f9b.w.app.store.write(|w| w.delete(Table::UiPages, &qb2_orig)).unwrap();
    let qb2_page = f9b.agent(
        "ui_page_create",
        json!({ "project": "KOB", "slug": "quarterly-budget", "title": "Quarterly Budget", "spec": qb2_spec }),
    )["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let p2b_qb2_record = json!({
        "id": "burn-tracker@v1",
        "installKey": "quarterly-budget",
        "databases": qb2["databases"],
        "widgets": [{ "slug": "burn-runway-gauge", "id": qb2_wid, "version": 1 }]
    });
    f9b.w.app
        .store
        .write(|w| {
            w.conn().execute(
                "update uiPages set doc = json_set(doc, '$.installKey', 'quarterly-budget', '$.template', json(?1)) where id = ?2",
                (p2b_qb2_record.to_string(), &qb2_page),
            )?;
            Ok(())
        })
        .unwrap();
    let err9b = f9b
        .w
        .call(&f9b.key, BOT, "template_install", json!({ "template": "burn-tracker@v2", "project": "KOB" }))
        .unwrap_err();
    assert_eq!(code_and_message(err9b).0, "conflict");
    assert_eq!(f9b.agent("ui_page_get", json!({ "page": qb2_page }))["spec"], qb2_spec);
    assert_eq!(
        f9b.agent("ui_page_list", json!({ "project": "KOB", "include_archived": true, "install_key": "burn-tracker" }))
            ["pages"]
            .as_array()
            .unwrap()
            .len(),
        0
    );

    // 8. Round 20 P2-3: Permanently deleting a Phase 2B database must still report `"is no longer whole"`
    //    on `burn-tracker@v2` so `packages/connectors` can recover surviving DBs and recreate the missing one.
    let f8 = Fixture::new("ui-template-p2b-deleted-db-recovery");
    let del = f8.agent("template_install", json!({ "template": "burn-tracker@v1", "project": "KOB" }));
    let del_page = del["pages"][0]["id"].as_str().unwrap().to_owned();
    let del_sub = by_ref(&del, "db_burn_subscriptions")["id"].as_str().unwrap().to_owned();
    let del_wid = del["widgets"][0]["id"].as_str().unwrap().to_owned();
    let p2b_del_record = json!({
        "id": "burn-tracker@v1",
        "installKey": "burn-tracker",
        "databases": del["databases"],
        "widgets": [{ "slug": "burn-runway-gauge", "id": del_wid, "version": 1 }]
    });
    f8.w.app
        .store
        .write(|w| {
            w.conn().execute(
                "update uiPages set doc = json_set(doc, '$.installKey', 'burn-tracker', '$.template', json(?1)) where id = ?2",
                (p2b_del_record.to_string(), &del_page),
            )?;
            w.delete(Table::Databases, &del_sub)?;
            Ok(())
        })
        .unwrap();
    let (code8, msg8) = code_and_message(
        f8.w.call(&f8.key, BOT, "template_install", json!({ "template": "burn-tracker@v2", "project": "KOB" }))
            .unwrap_err(),
    );
    assert_eq!(code8, "conflict");
    assert!(
        msg8.contains("is no longer whole"),
        "expected no-longer-whole conflict for connector recovery, got: {msg8}"
    );

    // 10. Round 23 P1-1: Baseline-only custom install whose retained baseline page spec differs from
    //     v1 MUST NOT become eligible for a built-in upgrade after its live spec is edited to match v1.
    {
        use krnl_core::sync_types::{
            Change, Field, Operation, Placement, RowMutation, RowOrigin, TransactionId, TypedRowId, WriteKind,
        };

        let f10 = Fixture::new("ui-template-p2b-retained-spec-baseline");
        let b10 = f10.agent("template_install", json!({ "template": "burn-tracker@v1", "project": "KOB" }));
        let p10 = b10["pages"][0]["id"].as_str().unwrap().to_owned();
        let w10 = b10["widgets"][0]["id"].as_str().unwrap().to_owned();
        let v1_live_spec = f10.agent("ui_page_get", json!({ "page": p10 }))["spec"].clone();
        let mut baseline_doc = f10.w.app.store.read(|r| r.get(Table::UiPages, &p10)).unwrap().unwrap();
        let p2b_10_record = json!({
            "id": "burn-tracker@v1",
            "installKey": "burn-tracker",
            "databases": b10["databases"],
            "widgets": [{ "slug": "burn-runway-gauge", "id": w10, "version": 1 }]
        });
        baseline_doc.insert(
            "spec".into(),
            json!({ "specVersion": 1, "id": "custom_baseline_spec", "title": "Custom Baseline", "root": { "type": "stack", "id": "root", "children": [] } }),
        );
        baseline_doc.insert("template".into(), p2b_10_record.clone());
        baseline_doc.insert("installKey".into(), json!("burn-tracker"));
        let page_ops: Vec<Operation> = baseline_doc
            .iter()
            .filter(|(k, _)| k.as_str() != "_id")
            .map(|(k, v)| Operation {
                hlc: Operation::BASELINE_CLOCK,
                kind: WriteKind::Baseline,
                change: Change::Set { field: Field::Column(k.clone()), value: v.clone() },
            })
            .collect();
        f10.w
            .app
            .store
            .write(|w| {
                w.conn().execute("delete from ops where id = ?1", [&p10])?;
                crate::functions::doc_content::tests::activate_shared_baseline(w, &f10.s.ws, None, [], [17; 32])?;
                for sql in [
                    "delete from sync_retained_ops_v2 where op_id in (select op_id from sync_journal_v2 where tbl = ?1 and id = ?2)",
                    "delete from sync_journal_v2 where tbl = ?1 and id = ?2",
                    "delete from sync_origins_v2 where tbl = ?1 and id = ?2",
                ] {
                    w.conn().execute(sql, (Table::UiPages.number(), &p10))?;
                }
                w.seed_v2(&RowMutation {
                    row: TypedRowId::new(Table::UiPages, p10.clone()).unwrap(),
                    origin: RowOrigin::LegacyBaseline { manifest: [11u8; 32] },
                    transaction: TransactionId([11u8; 16]),
                    placement: Placement { before: None, after: None },
                    operations: page_ops,
                })?;
                w.conn().execute(
                    "update uiPages set doc = json_set(doc, '$.spec', json(?1), '$.template', json(?2)) where id = ?3",
                    (v1_live_spec.to_string(), p2b_10_record.to_string(), &p10),
                )?;
                Ok(())
            })
            .unwrap();
        let err10 = f10
            .w
            .call(&f10.key, BOT, "template_install", json!({ "template": "burn-tracker@v2", "project": "KOB" }))
            .unwrap_err();
        assert_eq!(code_and_message(err10).0, "conflict");
        assert_eq!(f10.agent("ui_page_get", json!({ "page": p10 }))["spec"], v1_live_spec);
    }

    // 11. Round 23 P1-2: A multi-page Phase 2B custom bundle that copied the shipped v1 bundle and
    //     added a second page sharing the same template record MUST NOT upgrade the first page.
    let f11 = Fixture::new("ui-template-p2b-multipage-custom");
    let mp = f11.agent("template_install", json!({ "template": "burn-tracker@v1", "project": "KOB" }));
    let mp_p1 = mp["pages"][0]["id"].as_str().unwrap().to_owned();
    let mp_w = mp["widgets"][0]["id"].as_str().unwrap().to_owned();
    let mp_p1_spec = f11.agent("ui_page_get", json!({ "page": mp_p1 }))["spec"].clone();
    let mp_p2 = f11.agent(
        "ui_page_create",
        json!({
            "project": "KOB", "slug": "burn-extra", "title": "Extra",
            "spec": { "specVersion": 1, "id": "extra", "title": "Extra", "root": { "type": "stack", "id": "root", "children": [] } }
        }),
    )["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let p2b_mp_record = json!({
        "id": "burn-tracker@v1",
        "databases": mp["databases"],
        "widgets": [{ "slug": "burn-runway-gauge", "id": mp_w, "version": 1 }]
    });
    f11.w
        .app
        .store
        .write(|w| {
            for (pid, key) in [(&mp_p1, "burn-tracker"), (&mp_p2, "burn-extra")] {
                w.conn().execute(
                    "update uiPages set doc = json_set(doc, '$.installKey', ?1, '$.template', json(?2)) where id = ?3",
                    (key, p2b_mp_record.to_string(), pid),
                )?;
            }
            Ok(())
        })
        .unwrap();
    let err11 = f11
        .w
        .call(&f11.key, BOT, "template_install", json!({ "template": "burn-tracker@v2", "project": "KOB" }))
        .unwrap_err();
    assert_eq!(code_and_message(err11).0, "conflict");
    assert_eq!(f11.agent("ui_page_get", json!({ "page": mp_p1 }))["spec"], mp_p1_spec);

    // 12. Round 23 P2-3: A baseline-only `quarterly-budget` custom install whose widget slug is
    //     `burn-tracker-burn-runway-gauge` (a prefix Phase 2B could never emit for the default
    //     slug) MUST NOT reserve `"burn-tracker"`.
    let f12 = Fixture::new("ui-template-p2b-impossible-default-prefix");
    let ip =
        f12.agent("template_install", json!({ "template": "burn-tracker@v1", "project": "KOB", "slug": "temp-copy" }));
    let ip_orig = ip["pages"][0]["id"].as_str().unwrap().to_owned();
    let ip_wid = ip["widgets"][0]["id"].as_str().unwrap().to_owned();
    let mut ip_spec = f12.agent("ui_page_get", json!({ "page": ip_orig }))["spec"].clone();
    fn replace_slug(v: &mut Value) {
        match v {
            Value::String(s) if s == "temp-copy-burn-runway-gauge" => *s = "burn-tracker-burn-runway-gauge".into(),
            Value::Array(a) => a.iter_mut().for_each(replace_slug),
            Value::Object(m) => m.values_mut().for_each(replace_slug),
            _ => {}
        }
    }
    replace_slug(&mut ip_spec);
    f12.w
        .app
        .store
        .write(|w| {
            w.delete(Table::UiPages, &ip_orig)?;
            w.conn().execute(
                "update uiWidgets set doc = json_set(doc, '$.slug', 'burn-tracker-burn-runway-gauge', '$.manifest.slug', 'burn-tracker-burn-runway-gauge') where id = ?1",
                [&ip_wid],
            )?;
            Ok(())
        })
        .unwrap();
    let ip_page = f12.agent(
        "ui_page_create",
        json!({ "project": "KOB", "slug": "quarterly-budget", "title": "Quarterly Budget", "spec": ip_spec }),
    )["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let p2b_ip_record = json!({
        "id": "burn-tracker@v1",
        "databases": ip["databases"],
        "widgets": [{ "slug": "burn-tracker-burn-runway-gauge", "id": ip_wid, "version": 1 }]
    });
    f12.w
        .app
        .store
        .write(|w| {
            w.conn().execute("delete from ops where id in (?1, ?2)", (&ip_wid, &ip_page))?;
            w.conn().execute(
                "update uiPages set doc = json_remove(json_set(doc, '$.template', json(?1)), '$.installKey') where id = ?2",
                (p2b_ip_record.to_string(), &ip_page),
            )?;
            Ok(())
        })
        .unwrap();
    assert_eq!(
        f12.agent("ui_page_list", json!({ "project": "KOB", "include_archived": true, "install_key": "burn-tracker" }))
            ["pages"]
            .as_array()
            .unwrap()
            .len(),
        0
    );
    let ip_v2 = f12.agent("template_install", json!({ "template": "burn-tracker@v2", "project": "KOB" }));
    assert_eq!(ip_v2["installed"], true);
    assert_ne!(ip_v2["pages"][0]["id"], ip_page);

    // 13. Round 23 P2-4: A Phase 2B custom page created as `quarterly-budget`, renamed to
    //     `burn-tracker` before migration `002` (which backfilled `installKey = "burn-tracker"`),
    //     and later renamed away to `qb-renamed` MUST recover `"quarterly-budget"` from creation
    //     history so `"burn-tracker"` stays free for a default built-in v2 install.
    let f13 = Fixture::new("ui-template-p2b-pre002-rename-custom");
    let c13_spec = json!({
        "specVersion": 1, "id": "qb_custom", "title": "Quarterly Budget",
        "root": { "type": "stack", "id": "root", "children": [] }
    });
    let c13_page = f13.agent(
        "ui_page_create",
        json!({ "project": "KOB", "slug": "quarterly-budget", "title": "Quarterly Budget", "spec": c13_spec }),
    )["id"]
        .as_str()
        .unwrap()
        .to_owned();
    f13.agent("ui_page_update", json!({ "page": c13_page, "expected_version": 1, "slug": "burn-tracker" }));
    let p2b_c13_record =
        json!({ "id": "burn-tracker@v1", "installKey": "burn-tracker", "databases": [], "widgets": [] });
    f13.w
        .app
        .store
        .write(|w| {
            w.conn().execute(
                "update uiPages set doc = json_set(doc, '$.installKey', 'burn-tracker', '$.template', json(?1)) where id = ?2",
                (p2b_c13_record.to_string(), &c13_page),
            )?;
            Ok(())
        })
        .unwrap();
    f13.agent("ui_page_update", json!({ "page": c13_page, "expected_version": 2, "slug": "qb-renamed" }));
    assert_eq!(
        f13.agent(
            "ui_page_list",
            json!({ "project": "KOB", "include_archived": true, "install_key": "quarterly-budget" })
        )["pages"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    let c13_v2 = f13.agent("template_install", json!({ "template": "burn-tracker@v2", "project": "KOB" }));
    assert_eq!(c13_v2["installed"], true);
    assert_ne!(c13_v2["pages"][0]["id"], c13_page);

    // 14. Round 24 P1-1: A Phase 2B custom copy of `burn-tracker@v1` with ONLY the page title
    //     changed (persisted separately from `spec`) MUST NOT be upgraded in place as built-in.
    let f14 = Fixture::new("ui-template-p2b-custom-page-title");
    let t14 = f14.agent("template_install", json!({ "template": "burn-tracker@v1", "project": "KOB" }));
    let t14_orig = t14["pages"][0]["id"].as_str().unwrap().to_owned();
    let t14_wid = t14["widgets"][0]["id"].as_str().unwrap().to_owned();
    let t14_spec = f14.agent("ui_page_get", json!({ "page": t14_orig }))["spec"].clone();
    f14.w.app.store.write(|w| w.delete(Table::UiPages, &t14_orig)).unwrap();
    let t14_page = f14.agent(
        "ui_page_create",
        json!({ "project": "KOB", "slug": "burn-tracker", "title": "My Custom Burn Title", "icon": "🔥", "pinned": true, "spec": t14_spec }),
    )["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let p2b_t14_record = json!({
        "id": "burn-tracker@v1",
        "installKey": "burn-tracker",
        "databases": t14["databases"],
        "widgets": [{ "slug": "burn-runway-gauge", "id": t14_wid, "version": 1 }]
    });
    f14.w
        .app
        .store
        .write(|w| {
            w.conn().execute(
                "update uiPages set doc = json_set(doc, '$.installKey', 'burn-tracker', '$.template', json(?1)) where id = ?2",
                (p2b_t14_record.to_string(), &t14_page),
            )?;
            Ok(())
        })
        .unwrap();
    let err14 = f14
        .w
        .call(&f14.key, BOT, "template_install", json!({ "template": "burn-tracker@v2", "project": "KOB" }))
        .unwrap_err();
    assert_eq!(code_and_message(err14).0, "conflict");
    assert_eq!(f14.agent("ui_page_get", json!({ "page": t14_page }))["spec"], t14_spec);

    // 15. Round 24 P2-3: Phase 2B only ever shipped `burn-tracker@v1`. A `source`-less
    //     `burn-tracker@v2` record MUST NOT replay as the built-in template.
    let f15 = Fixture::new("ui-template-p2b-no-v2-inference");
    let v2_15 = f15.agent("template_install", json!({ "template": "burn-tracker@v2", "project": "KOB" }));
    let p15 = v2_15["pages"][0]["id"].as_str().unwrap().to_owned();
    let w15 = v2_15["widgets"][0]["id"].as_str().unwrap().to_owned();
    let sourceless_v2 = json!({
        "id": "burn-tracker@v2",
        "installKey": "burn-tracker",
        "databases": v2_15["databases"],
        "widgets": [{ "slug": "burn-runway-gauge", "id": w15, "version": 1 }]
    });
    f15.w
        .app
        .store
        .write(|w| {
            w.conn().execute(
                "update uiPages set doc = json_set(doc, '$.template', json(?1)) where id = ?2",
                (sourceless_v2.to_string(), &p15),
            )?;
            Ok(())
        })
        .unwrap();
    let err15 = f15
        .w
        .call(&f15.key, BOT, "template_install", json!({ "template": "burn-tracker@v2", "project": "KOB" }))
        .unwrap_err();
    assert_eq!(code_and_message(err15).0, "conflict");

    // 16. Round 24 P1-2: When a renamed Phase 2B built-in `burn-tracker@v1` install and a separate
    //     custom install created at the freed `burn-tracker` slug (with a `db_burn_metered` ref) both
    //     resolve to `installKey: "burn-tracker"`, `ui_page_list` and `db_list` distinguish them by
    //     `source` and stable `installId` / `templateInstallId`.
    let f16 = Fixture::new("ui-template-p2b-install-id-isolation");
    let bi16 = f16.agent("template_install", json!({ "template": "burn-tracker@v1", "project": "KOB" }));
    let bi16_page = bi16["pages"][0]["id"].as_str().unwrap().to_owned();
    let bi16_exp = by_ref(&bi16, "db_burn_expenses")["id"].as_str().unwrap().to_owned();
    let bi16_wid = bi16["widgets"][0]["id"].as_str().unwrap().to_owned();
    f16.agent("ui_page_update", json!({ "page": bi16_page, "expected_version": 1, "slug": "burn-renamed" }));
    let custom16_db = f16.agent("db_create", json!({ "name": "Custom Metered", "project": "KOB" }))["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let custom16_page = f16.agent(
        "ui_page_create",
        json!({
            "project": "KOB", "slug": "burn-tracker", "title": "Custom Page",
            "spec": { "specVersion": 1, "id": "custom16", "title": "Custom Page", "root": { "type": "stack", "id": "root", "children": [] } }
        }),
    )["id"]
        .as_str()
        .unwrap()
        .to_owned();
    f16.agent("ui_page_update", json!({ "page": custom16_page, "expected_version": 1, "slug": "custom-renamed" }));
    let p2b_bi16 = json!({
        "id": "burn-tracker@v1",
        "installKey": "burn-renamed",
        "databases": bi16["databases"],
        "widgets": [{ "slug": "burn-runway-gauge", "id": bi16_wid, "version": 1 }]
    });
    let p2b_custom16 = json!({
        "id": "custom-metrics@v1",
        "installKey": "burn-tracker",
        "databases": [{ "ref": "db_burn_metered", "id": custom16_db }],
        "widgets": []
    });
    f16.w
        .app
        .store
        .write(|w| {
            w.conn().execute(
                "update uiPages set doc = json_set(doc, '$.installKey', 'burn-renamed', '$.template', json(?1)) where id = ?2",
                (p2b_bi16.to_string(), &bi16_page),
            )?;
            w.conn().execute(
                "update uiPages set doc = json_set(doc, '$.installKey', 'burn-tracker', '$.template', json(?1)) where id = ?2",
                (p2b_custom16.to_string(), &custom16_page),
            )?;
            w.conn().execute("update uiWidgets set doc = json_set(doc, '$.archived', json('true')) where id = ?1", [&bi16_wid])?;
            Ok(())
        })
        .unwrap();
    let (code16, msg16) = code_and_message(
        f16.w
            .call(&f16.key, BOT, "template_install", json!({ "template": "burn-tracker@v2", "project": "KOB" }))
            .unwrap_err(),
    );
    assert_eq!(code16, "conflict");
    assert!(msg16.contains("is no longer whole"), "got: {msg16}");
    assert!(msg16.ends_with(&format!("(install {bi16_page})")), "expected install id tag in conflict: {msg16}");
    let pages16 =
        f16.agent("ui_page_list", json!({ "project": "KOB", "include_archived": true, "install_key": "burn-tracker" }));
    let bi_summary = pages16["pages"].as_array().unwrap().iter().find(|p| p["_id"] == bi16_page).unwrap();
    let cu_summary = pages16["pages"].as_array().unwrap().iter().find(|p| p["_id"] == custom16_page).unwrap();
    assert_eq!(
        (&bi_summary["template"]["source"], &bi_summary["template"]["installId"]),
        (&json!("builtin"), &json!(bi16_page))
    );
    assert_eq!(
        (&cu_summary["template"]["source"], &cu_summary["template"]["installId"]),
        (&json!("custom"), &json!(custom16_page))
    );
    let dbs16 = f16.agent("db_list", json!({ "project": "KOB" }));
    let bi_db_row = dbs16.as_array().unwrap().iter().find(|d| d["id"] == bi16_exp).unwrap();
    let cu_db_row = dbs16.as_array().unwrap().iter().find(|d| d["id"] == custom16_db).unwrap();
    assert_eq!(
        (&bi_db_row["templateInstallKey"], &bi_db_row["templateInstallId"]),
        (&json!("burn-tracker"), &json!(bi16_page))
    );
    assert_eq!(
        (&cu_db_row["templateInstallKey"], &cu_db_row["templateInstallId"]),
        (&json!("burn-tracker"), &json!(custom16_page))
    );

    // 17. Round 25 P1-1: A Phase 2B custom copy of `burn-tracker@v1` created WITHOUT `icon`, and
    //     edited LATER to add `icon: "🔥"`, MUST NOT qualify as built-in on `burn-tracker@v2`.
    let mut f17 = Fixture::new("ui-template-p2b-later-icon-edit");
    let t17 = f17.agent("template_install", json!({ "template": "burn-tracker@v1", "project": "KOB" }));
    let t17_orig = t17["pages"][0]["id"].as_str().unwrap().to_owned();
    let t17_wid = t17["widgets"][0]["id"].as_str().unwrap().to_owned();
    let t17_spec = f17.agent("ui_page_get", json!({ "page": t17_orig }))["spec"].clone();
    f17.w.app.store.write(|w| w.delete(Table::UiPages, &t17_orig)).unwrap();
    // Create the custom page with matching title/pinned/spec/slug, but NO `icon` at creation.
    let t17_page = f17.agent(
        "ui_page_create",
        json!({ "project": "KOB", "slug": "burn-tracker", "title": "Burn & Runway", "pinned": true, "spec": t17_spec }),
    )["id"]
        .as_str()
        .unwrap()
        .to_owned();
    // Add `icon: "🔥"` in a later update (writes to `ops` after the creation window).
    f17.agent("ui_page_update", json!({ "page": t17_page, "expected_version": 1, "icon": "🔥" }));
    let p2b_t17_record = json!({
        "id": "burn-tracker@v1",
        "installKey": "burn-tracker",
        "databases": t17["databases"],
        "widgets": [{ "slug": "burn-runway-gauge", "id": t17_wid, "version": 1 }]
    });
    f17.w
        .app
        .store
        .write(|w| {
            w.conn().execute(
                "update uiPages set doc = json_set(doc, '$.installKey', 'burn-tracker', '$.template', json(?1)) where id = ?2",
                (p2b_t17_record.to_string(), &t17_page),
            )?;
            Ok(())
        })
        .unwrap();
    crate::functions::world::prune_legacy_history(&mut f17.w.app);
    let err17 = f17
        .w
        .call(&f17.key, BOT, "template_install", json!({ "template": "burn-tracker@v2", "project": "KOB" }))
        .unwrap_err();
    assert_eq!(code_and_message(err17).0, "conflict");
    assert_eq!(f17.agent("ui_page_get", json!({ "page": t17_page }))["spec"], t17_spec);

    // 18. Round 25 P2-3: A whole renamed Phase 2B built-in `burn-tracker@v1` colliding with an
    //     indexed custom page at `installKey = "burn-tracker"` upgrades in place AND replays
    //     cleanly on subsequent `burn-tracker@v2` calls (never blocked by the custom page).
    let f18 = Fixture::new("ui-template-p2b-colliding-custom-replay");
    let custom18_page = f18.agent(
        "ui_page_create",
        json!({
            "project": "KOB", "slug": "burn-tracker", "title": "Custom Older Page",
            "spec": { "specVersion": 1, "id": "custom18", "title": "Custom Older Page", "root": { "type": "stack", "id": "root", "children": [] } }
        }),
    )["id"]
        .as_str()
        .unwrap()
        .to_owned();
    f18.agent(
        "ui_page_update",
        json!({ "page": custom18_page, "expected_version": 1, "slug": "custom-older-renamed" }),
    );
    let bi18 = f18.agent("template_install", json!({ "template": "burn-tracker@v1", "project": "KOB" }));
    let bi18_page = bi18["pages"][0]["id"].as_str().unwrap().to_owned();
    let bi18_wid = bi18["widgets"][0]["id"].as_str().unwrap().to_owned();
    f18.agent("ui_page_update", json!({ "page": bi18_page, "expected_version": 1, "slug": "burn-renamed" }));
    let p2b_custom18 = json!({
        "id": "custom-metrics@v1",
        "installKey": "burn-tracker",
        "databases": [],
        "widgets": []
    });
    let p2b_bi18 = json!({
        "id": "burn-tracker@v1",
        "installKey": "burn-renamed",
        "databases": bi18["databases"],
        "widgets": [{ "slug": "burn-runway-gauge", "id": bi18_wid, "version": 1 }]
    });
    f18.w
        .app
        .store
        .write(|w| {
            w.conn().execute(
                "update uiPages set doc = json_set(doc, '$.installKey', 'burn-tracker', '$.template', json(?1)) where id = ?2",
                (p2b_custom18.to_string(), &custom18_page),
            )?;
            w.conn().execute(
                "update uiPages set doc = json_set(doc, '$.installKey', 'burn-renamed', '$.template', json(?1)) where id = ?2",
                (p2b_bi18.to_string(), &bi18_page),
            )?;
            Ok(())
        })
        .unwrap();
    let up18 = f18.agent("template_install", json!({ "template": "burn-tracker@v2", "project": "KOB" }));
    assert_eq!((&up18["installed"], &up18["upgradedFrom"]), (&json!(true), &json!("burn-tracker@v1")));
    assert_eq!(up18["pages"][0]["id"], bi18_page);
    let rep18 = f18.agent("template_install", json!({ "template": "burn-tracker@v2", "project": "KOB" }));
    assert_eq!(rep18["installed"], false);
    assert_eq!(rep18["pages"][0]["id"], bi18_page);

    // 19. Round 26 P1: On a baseline-only replica where a Phase 2B custom copy omitted `icon` at
    //     creation and added `icon: "🔥"` BEFORE the v2 baseline was captured (so the baseline
    //     carries `icon: "🔥"` and `version: 2`, with no local `ops`), `burn-tracker@v2` MUST
    //     refuse with `conflict` and never overwrite the custom page's spec.
    {
        use krnl_core::sync_types::{
            Change, Field, Operation, Placement, RowMutation, RowOrigin, TransactionId, TypedRowId, WriteKind,
        };
        let f19 = Fixture::new("ui-template-p2b-baseline-post-icon-edit");
        let t19 = f19.agent("template_install", json!({ "template": "burn-tracker@v1", "project": "KOB" }));
        let t19_orig = t19["pages"][0]["id"].as_str().unwrap().to_owned();
        let t19_wid = t19["widgets"][0]["id"].as_str().unwrap().to_owned();
        let t19_spec = f19.agent("ui_page_get", json!({ "page": t19_orig }))["spec"].clone();
        f19.w.app.store.write(|w| w.delete(Table::UiPages, &t19_orig)).unwrap();
        let t19_page = f19.agent(
            "ui_page_create",
            json!({ "project": "KOB", "slug": "burn-tracker", "title": "Burn & Runway", "pinned": true, "spec": t19_spec }),
        )["id"]
            .as_str()
            .unwrap()
            .to_owned();
        f19.agent("ui_page_update", json!({ "page": t19_page, "expected_version": 1, "icon": "🔥" }));
        let p2b_t19_record = json!({
            "id": "burn-tracker@v1",
            "installKey": "burn-tracker",
            "databases": t19["databases"],
            "widgets": [{ "slug": "burn-runway-gauge", "id": t19_wid, "version": 1 }]
        });
        f19.w
            .app
            .store
            .write(|w| {
                w.conn().execute(
                    "update uiPages set doc = json_set(doc, '$.installKey', 'burn-tracker', '$.template', json(?1)) where id = ?2",
                    (p2b_t19_record.to_string(), &t19_page),
                )?;
                Ok(())
            })
            .unwrap();
        let p19_doc = f19.w.app.store.read(|r| r.get(Table::UiPages, &t19_page)).unwrap().unwrap();
        let p19_ops: Vec<Operation> = p19_doc
            .iter()
            .filter(|(k, _)| k.as_str() != "_id")
            .map(|(k, v)| Operation {
                hlc: Operation::BASELINE_CLOCK,
                kind: WriteKind::Baseline,
                change: Change::Set { field: Field::Column(k.clone()), value: v.clone() },
            })
            .collect();
        f19.w
            .app
            .store
            .write(|w| {
                w.conn().execute("delete from ops where id = ?1", [&t19_page])?;
                crate::functions::doc_content::tests::activate_shared_baseline(w, &f19.s.ws, None, [], [19; 32])?;
                for sql in [
                    "delete from sync_retained_ops_v2 where op_id in (select op_id from sync_journal_v2 where tbl = ?1 and id = ?2)",
                    "delete from sync_journal_v2 where tbl = ?1 and id = ?2",
                    "delete from sync_origins_v2 where tbl = ?1 and id = ?2",
                ] {
                    w.conn().execute(sql, (Table::UiPages.number(), &t19_page))?;
                }
                w.seed_v2(&RowMutation {
                    row: TypedRowId::new(Table::UiPages, t19_page.clone()).unwrap(),
                    origin: RowOrigin::LegacyBaseline { manifest: [19u8; 32] },
                    transaction: TransactionId([19u8; 16]),
                    placement: Placement { before: None, after: None },
                    operations: p19_ops,
                })?;
                Ok(())
            })
            .unwrap();
        let err19 = f19
            .w
            .call(&f19.key, BOT, "template_install", json!({ "template": "burn-tracker@v2", "project": "KOB" }))
            .unwrap_err();
        assert_eq!(code_and_message(err19).0, "conflict");
        assert_eq!(f19.agent("ui_page_get", json!({ "page": t19_page }))["spec"], t19_spec);

        // 19b. Round 27 P1: On a baseline-only replica (where the baseline exporter strips
        //      `computedRelations`), a Phase 2B custom DB whose `p_amount` currency was edited
        //      to match built-in before baseline capture MUST still be refused with `conflict`.
        let f19b = Fixture::new("ui-template-p2b-baseline-db-edit");
        let t19b = f19b.agent("template_install", json!({ "template": "burn-tracker@v1", "project": "KOB" }));
        let t19b_page = t19b["pages"][0]["id"].as_str().unwrap().to_owned();
        let t19b_exp = by_ref(&t19b, "db_burn_expenses")["id"].as_str().unwrap().to_owned();
        let t19b_wid = t19b["widgets"][0]["id"].as_str().unwrap().to_owned();
        let t19b_spec = f19b.agent("ui_page_get", json!({ "page": t19b_page }))["spec"].clone();
        let p2b_t19b_record = json!({
            "id": "burn-tracker@v1",
            "installKey": "burn-tracker",
            "databases": t19b["databases"],
            "widgets": [{ "slug": "burn-runway-gauge", "id": t19b_wid, "version": 1 }]
        });
        let db19b_doc = f19b.w.app.store.read(|r| r.get(Table::Databases, &t19b_exp)).unwrap().unwrap();
        let db19b_ops: Vec<Operation> = db19b_doc
            .iter()
            .filter(|(k, _)| !matches!(k.as_str(), "_id" | "computedRelations"))
            .map(|(k, v)| Operation {
                hlc: Operation::BASELINE_CLOCK,
                kind: WriteKind::Baseline,
                change: Change::Set { field: Field::Column(k.clone()), value: v.clone() },
            })
            .collect();
        f19b.w
            .app
            .store
            .write(|w| {
                w.conn().execute("delete from ops where id = ?1", [&t19b_exp])?;
                crate::functions::doc_content::tests::activate_shared_baseline(w, &f19b.s.ws, None, [], [20; 32])?;
                for sql in [
                    "delete from sync_retained_ops_v2 where op_id in (select op_id from sync_journal_v2 where tbl = ?1 and id = ?2)",
                    "delete from sync_journal_v2 where tbl = ?1 and id = ?2",
                    "delete from sync_origins_v2 where tbl = ?1 and id = ?2",
                ] {
                    w.conn().execute(sql, (Table::Databases.number(), &t19b_exp))?;
                }
                w.seed_v2(&RowMutation {
                    row: TypedRowId::new(Table::Databases, t19b_exp.clone()).unwrap(),
                    origin: RowOrigin::LegacyBaseline { manifest: [20u8; 32] },
                    transaction: TransactionId([20u8; 16]),
                    placement: Placement { before: None, after: None },
                    operations: db19b_ops,
                })?;
                w.conn().execute(
                    "update uiPages set doc = json_set(doc, '$.installKey', 'burn-tracker', '$.template', json(?1)) where id = ?2",
                    (p2b_t19b_record.to_string(), &t19b_page),
                )?;
                Ok(())
            })
            .unwrap();
        let err19b = f19b
            .w
            .call(&f19b.key, BOT, "template_install", json!({ "template": "burn-tracker@v2", "project": "KOB" }))
            .unwrap_err();
        assert_eq!(code_and_message(err19b).0, "conflict");
        assert_eq!(f19b.agent("ui_page_get", json!({ "page": t19b_page }))["spec"], t19b_spec);
    }

    // 20. Round 26 P2: With two whole Phase 2B built-in `burn-tracker@v1` installs sharing the same
    //     key and place, the first `burn-tracker@v2` upgrades the oldest install, and an identical
    //     retry replays that same upgraded install instead of switching to and mutating the second.
    let f20 = Fixture::new("ui-template-p2b-two-builtins-no-switch");
    let first20 = f20.agent("template_install", json!({ "template": "burn-tracker@v1", "project": "KOB" }));
    let p20_1 = first20["pages"][0]["id"].as_str().unwrap().to_owned();
    let w20_1 = first20["widgets"][0]["id"].as_str().unwrap().to_owned();
    // Free both page slug and widget slug (simulating Phase 2B rename + archive, then second install, then unarchive).
    f20.agent("ui_page_update", json!({ "page": p20_1, "expected_version": 1, "slug": "burn-old" }));
    f20.w
        .app
        .store
        .write(|w| {
            w.conn().execute("update uiWidgets set doc = json_set(doc, '$.archived', json('true')) where id = ?1", [&w20_1])?;
            w.conn().execute("update uiPages set doc = json_set(doc, '$.installKey', 'burn-old', '$.template.installKey', 'burn-old') where id = ?1", [&p20_1])?;
            Ok(())
        })
        .unwrap();
    let p2b_20_1 = json!({
        "id": "burn-tracker@v1",
        "installKey": "burn-old",
        "databases": first20["databases"],
        "widgets": [{ "slug": "burn-runway-gauge", "id": w20_1, "version": 1 }]
    });
    // Temporarily move `p20_1` to another workspace so a genuine second default v1 installs at
    // `burn-tracker` (simulating Phase 2B's duplicate default install), then restore `p20_1`.
    let other_ws = f20.w.studio("TempMove").ws;
    f20.w
        .app
        .store
        .write(|w| {
            w.conn().execute(
                "update uiPages set doc = json_set(doc, '$.workspaceId', ?1) where id = ?2",
                (&other_ws, &p20_1),
            )?;
            Ok(())
        })
        .unwrap();
    let real_second20 = f20.agent("template_install", json!({ "template": "burn-tracker@v1", "project": "KOB" }));
    let p20_b = real_second20["pages"][0]["id"].as_str().unwrap().to_owned();
    let w20_b = real_second20["widgets"][0]["id"].as_str().unwrap().to_owned();
    let p20_b_spec_before = f20.agent("ui_page_get", json!({ "page": p20_b }))["spec"].clone();
    let p2b_20_b = json!({
        "id": "burn-tracker@v1",
        "installKey": "burn-tracker",
        "databases": real_second20["databases"],
        "widgets": [{ "slug": "burn-runway-gauge", "id": w20_b, "version": 1 }]
    });
    f20.w
        .app
        .store
        .write(|w| {
            w.conn().execute("update uiWidgets set doc = json_set(doc, '$.archived', json('false')) where id = ?1", [&w20_1])?;
            w.conn().execute(
                "update uiPages set doc = json_set(doc, '$.workspaceId', ?1, '$.installKey', 'burn-old', '$.template', json(?2)) where id = ?3",
                (&f20.s.ws, p2b_20_1.to_string(), &p20_1),
            )?;
            w.conn().execute(
                "update uiPages set doc = json_set(doc, '$.installKey', 'burn-tracker', '$.template', json(?1)) where id = ?2",
                (p2b_20_b.to_string(), &p20_b),
            )?;
            Ok(())
        })
        .unwrap();
    // First call upgrades the oldest (`p20_1`) in place.
    let up20 = f20.agent("template_install", json!({ "template": "burn-tracker@v2", "project": "KOB" }));
    assert_eq!((&up20["installed"], &up20["upgradedFrom"]), (&json!(true), &json!("burn-tracker@v1")));
    assert_eq!(up20["pages"][0]["id"], p20_1);
    // Identical retry MUST replay `p20_1` (`installed: false`) and leave `p20_b` untouched at v1!
    let rep20 = f20.agent("template_install", json!({ "template": "burn-tracker@v2", "project": "KOB" }));
    assert_eq!(rep20["installed"], false);
    assert_eq!(rep20["pages"][0]["id"], p20_1);
    // Round 27 P2: requesting `burn-tracker@v1` after the canonical install reached v2 MUST
    // return `conflict` (matching single-install behavior), NEVER switching to `p20_b`!
    let v1_err20 = f20
        .w
        .call(&f20.key, BOT, "template_install", json!({ "template": "burn-tracker@v1", "project": "KOB" }))
        .unwrap_err();
    assert_eq!(code_and_message(v1_err20).0, "conflict");
    assert_eq!(f20.agent("ui_page_get", json!({ "page": p20_b }))["spec"], p20_b_spec_before);
    assert_eq!(f20.agent("ui_page_get", json!({ "page": p20_b }))["template"]["id"], "burn-tracker@v1");

    // 21. Round 28 P2: With two Phase 2B built-in `burn-tracker@v1` installs sharing the same key
    //     and place, if the oldest install has indeterminate baseline-only database history while
    //     the newer install's local creation history is intact, BOTH `burn-tracker@v2` and
    //     `burn-tracker@v1` MUST stop on the oldest candidate and return `conflict` instead of
    //     switching to, upgrading, or returning the newer install.
    {
        use krnl_core::sync_types::{
            Change, Field, Operation, Placement, RowMutation, RowOrigin, TransactionId, TypedRowId, WriteKind,
        };
        let f21 = Fixture::new("ui-template-p2b-indeterminate-oldest-no-switch");
        let first21 = f21.agent("template_install", json!({ "template": "burn-tracker@v1", "project": "KOB" }));
        let p21_1 = first21["pages"][0]["id"].as_str().unwrap().to_owned();
        let w21_1 = first21["widgets"][0]["id"].as_str().unwrap().to_owned();
        let exp21_1 = by_ref(&first21, "db_burn_expenses")["id"].as_str().unwrap().to_owned();
        f21.agent("ui_page_update", json!({ "page": p21_1, "expected_version": 1, "slug": "burn-old-21" }));
        let other_ws21 = f21.w.studio("TempMove21").ws;
        f21.w
            .app
            .store
            .write(|w| {
                w.conn().execute(
                    "update uiWidgets set doc = json_set(doc, '$.archived', json('true')) where id = ?1",
                    [&w21_1],
                )?;
                w.conn().execute(
                    "update uiPages set doc = json_set(doc, '$.workspaceId', ?1) where id = ?2",
                    (&other_ws21, &p21_1),
                )?;
                Ok(())
            })
            .unwrap();
        let second21 = f21.agent("template_install", json!({ "template": "burn-tracker@v1", "project": "KOB" }));
        let p21_2 = second21["pages"][0]["id"].as_str().unwrap().to_owned();
        let w21_2 = second21["widgets"][0]["id"].as_str().unwrap().to_owned();
        let p21_2_spec_before = f21.agent("ui_page_get", json!({ "page": p21_2 }))["spec"].clone();
        let p2b_21_1 = json!({
            "id": "burn-tracker@v1",
            "installKey": "burn-old-21",
            "databases": first21["databases"],
            "widgets": [{ "slug": "burn-runway-gauge", "id": w21_1, "version": 1 }]
        });
        let p2b_21_2 = json!({
            "id": "burn-tracker@v1",
            "installKey": "burn-tracker",
            "databases": second21["databases"],
            "widgets": [{ "slug": "burn-runway-gauge", "id": w21_2, "version": 1 }]
        });
        let db21_1_doc = f21.w.app.store.read(|r| r.get(Table::Databases, &exp21_1)).unwrap().unwrap();
        let db21_1_ops: Vec<Operation> = db21_1_doc
            .iter()
            .filter(|(k, _)| !matches!(k.as_str(), "_id" | "computedRelations"))
            .map(|(k, v)| Operation {
                hlc: Operation::BASELINE_CLOCK,
                kind: WriteKind::Baseline,
                change: Change::Set { field: Field::Column(k.clone()), value: v.clone() },
            })
            .collect();
        f21.w
            .app
            .store
            .write(|w| {
                w.conn().execute("delete from ops where id = ?1", [&exp21_1])?;
                crate::functions::doc_content::tests::activate_shared_baseline(w, &f21.s.ws, None, [], [21; 32])?;
                for sql in [
                    "delete from sync_retained_ops_v2 where op_id in (select op_id from sync_journal_v2 where tbl = ?1 and id = ?2)",
                    "delete from sync_journal_v2 where tbl = ?1 and id = ?2",
                    "delete from sync_origins_v2 where tbl = ?1 and id = ?2",
                ] {
                    w.conn().execute(sql, (Table::Databases.number(), &exp21_1))?;
                }
                w.seed_v2(&RowMutation {
                    row: TypedRowId::new(Table::Databases, exp21_1.clone()).unwrap(),
                    origin: RowOrigin::LegacyBaseline { manifest: [21u8; 32] },
                    transaction: TransactionId([21u8; 16]),
                    placement: Placement { before: None, after: None },
                    operations: db21_1_ops,
                })?;
                w.conn().execute("update uiWidgets set doc = json_set(doc, '$.archived', json('false')) where id = ?1", [&w21_1])?;
                w.conn().execute(
                    "update uiPages set doc = json_set(doc, '$.workspaceId', ?1, '$.installKey', 'burn-old-21', '$.template', json(?2)) where id = ?3",
                    (&f21.s.ws, p2b_21_1.to_string(), &p21_1),
                )?;
                w.conn().execute(
                    "update uiPages set doc = json_set(doc, '$.installKey', 'burn-tracker', '$.template', json(?1)) where id = ?2",
                    (p2b_21_2.to_string(), &p21_2),
                )?;
                Ok(())
            })
            .unwrap();
        let err21_v2 = f21
            .w
            .call(&f21.key, BOT, "template_install", json!({ "template": "burn-tracker@v2", "project": "KOB" }))
            .unwrap_err();
        assert_eq!(code_and_message(err21_v2).0, "conflict");
        assert_eq!(f21.agent("ui_page_get", json!({ "page": p21_2 }))["spec"], p21_2_spec_before);
        assert_eq!(f21.agent("ui_page_get", json!({ "page": p21_2 }))["template"]["id"], "burn-tracker@v1");
        let err21_v1 = f21
            .w
            .call(&f21.key, BOT, "template_install", json!({ "template": "burn-tracker@v1", "project": "KOB" }))
            .unwrap_err();
        assert_eq!(code_and_message(err21_v1).0, "conflict");

        // 21b. Round 29 P2-2: Nine indexed rows at `installKey = "burn-tracker"` (8 archived custom
        //      pages in another project + `p21_2` in KOB) MUST NOT prevent `install_pages` from
        //      scanning legacy rows and finding the older renamed indeterminate candidate `p21_1`.
        let other_proj = f21.agent("project_add", json!({ "name": "ArchiveProj" }))["id"].as_str().unwrap().to_owned();
        let stub_spec = json!({
            "specVersion": 1, "id": "stub", "title": "Stub",
            "root": { "type": "stack", "id": "root", "children": [] }
        });
        for i in 0..8 {
            let pid = f21.agent(
                "ui_page_create",
                json!({ "project": "ArchiveProj", "slug": format!("arch-stub-{i}"), "title": format!("Stub {i}"), "spec": stub_spec }),
            )["id"]
                .as_str()
                .unwrap()
                .to_owned();
            let tpl = json!({
                "id": format!("other-tpl-{i}@v1"),
                "source": "custom",
                "installKey": "burn-tracker",
                "projectId": other_proj,
                "pages": [pid],
                "databases": [],
                "widgets": []
            });
            f21.w
                .app
                .store
                .write(|w| {
                    w.conn().execute(
                        "update uiPages set doc = json_set(doc, '$.installKey', 'burn-tracker', '$.archived', json('true'), '$.template', json(?1)) where id = ?2",
                        (tpl.to_string(), &pid),
                    )?;
                    Ok(())
                })
                .unwrap();
        }
        let err21b_v2 = f21
            .w
            .call(&f21.key, BOT, "template_install", json!({ "template": "burn-tracker@v2", "project": "KOB" }))
            .unwrap_err();
        assert_eq!(code_and_message(err21b_v2).0, "conflict");
        assert_eq!(f21.agent("ui_page_get", json!({ "page": p21_2 }))["spec"], p21_2_spec_before);
        let err21b_v1 = f21
            .w
            .call(&f21.key, BOT, "template_install", json!({ "template": "burn-tracker@v1", "project": "KOB" }))
            .unwrap_err();
        assert_eq!(code_and_message(err21b_v1).0, "conflict");

        // 21c. Round 30 P2: On a baseline-only replica, a Phase 2B custom copy at `quarterly-budget`
        //      whose only edit before baseline capture was saving its existing `pinned: true` value
        //      (`version: 2`, `slug: "quarterly-budget"`, no local page creation history) MUST stay
        //      under `ui_page_list(install_key: "quarterly-budget")`, MUST NOT appear under
        //      `"burn-tracker"`, and MUST NOT block upgrading a genuine `"burn-tracker"` install.
        let f22 = Fixture::new("ui-template-p2b-baseline-v2-custom-slug");
        let base22 = f22.agent("template_install", json!({ "template": "burn-tracker@v1", "project": "KOB" }));
        let orig22_page = base22["pages"][0]["id"].as_str().unwrap().to_owned();
        let w22_1 = base22["widgets"][0]["id"].as_str().unwrap().to_owned();
        let spec22 = f22.agent("ui_page_get", json!({ "page": orig22_page }))["spec"].clone();
        f22.w.app.store.write(|w| w.delete(Table::UiPages, &orig22_page)).unwrap();
        let custom22_page = f22.agent(
            "ui_page_create",
            json!({
                "project": "KOB", "slug": "quarterly-budget", "title": "Burn & Runway",
                "icon": "🔥", "pinned": true, "spec": spec22
            }),
        )["id"]
            .as_str()
            .unwrap()
            .to_owned();
        // Saving existing `pinned: true` bumps `version` to 2 without renaming the slug.
        f22.agent("ui_page_update", json!({ "page": custom22_page, "expected_version": 1, "pinned": true }));
        let p2b_custom22 = json!({
            "id": "burn-tracker@v1",
            "installKey": "quarterly-budget",
            "databases": base22["databases"],
            "widgets": [{ "slug": "burn-runway-gauge", "id": w22_1, "version": 1 }]
        });
        f22.w
            .app
            .store
            .write(|w| {
                w.conn().execute(
                    "update uiPages set doc = json_set(doc, '$.installKey', 'quarterly-budget', '$.template', json(?1)) where id = ?2",
                    (p2b_custom22.to_string(), &custom22_page),
                )?;
                w.conn().execute("update uiWidgets set doc = json_set(doc, '$.archived', json('true')) where id = ?1", [&w22_1])?;
                Ok(())
            })
            .unwrap();
        let custom22_doc = f22.w.app.store.read(|r| r.get(Table::UiPages, &custom22_page)).unwrap().unwrap();
        let custom22_ops: Vec<Operation> = custom22_doc
            .iter()
            .filter(|(k, _)| k.as_str() != "_id")
            .map(|(k, v)| Operation {
                hlc: Operation::BASELINE_CLOCK,
                kind: WriteKind::Baseline,
                change: Change::Set { field: Field::Column(k.clone()), value: v.clone() },
            })
            .collect();
        f22.w
            .app
            .store
            .write(|w| {
                w.conn().execute("delete from ops where id = ?1", [&custom22_page])?;
                crate::functions::doc_content::tests::activate_shared_baseline(w, &f22.s.ws, None, [], [23; 32])?;
                for sql in [
                    "delete from sync_retained_ops_v2 where op_id in (select op_id from sync_journal_v2 where tbl = ?1 and id = ?2)",
                    "delete from sync_journal_v2 where tbl = ?1 and id = ?2",
                    "delete from sync_origins_v2 where tbl = ?1 and id = ?2",
                ] {
                    w.conn().execute(sql, (Table::UiPages.number(), &custom22_page))?;
                }
                w.seed_v2(&RowMutation {
                    row: TypedRowId::new(Table::UiPages, custom22_page.clone()).unwrap(),
                    origin: RowOrigin::LegacyBaseline { manifest: [23u8; 32] },
                    transaction: TransactionId([23u8; 16]),
                    placement: Placement { before: None, after: None },
                    operations: custom22_ops,
                })?;
                Ok(())
            })
            .unwrap();
        // Genuine built-in install in the same project.
        let genuine22 = f22.agent("template_install", json!({ "template": "burn-tracker@v1", "project": "KOB" }));
        let genuine22_page = genuine22["pages"][0]["id"].as_str().unwrap().to_owned();
        let qb_list22 = f22.agent(
            "ui_page_list",
            json!({ "project": "KOB", "include_archived": true, "install_key": "quarterly-budget" }),
        );
        assert_eq!(qb_list22["pages"].as_array().unwrap().len(), 1);
        assert_eq!(qb_list22["pages"][0]["_id"], custom22_page);
        let bt_list22 = f22.agent(
            "ui_page_list",
            json!({ "project": "KOB", "include_archived": true, "install_key": "burn-tracker" }),
        );
        assert_eq!(bt_list22["pages"].as_array().unwrap().len(), 1);
        assert_eq!(bt_list22["pages"][0]["_id"], genuine22_page);
        let up22 = f22.agent("template_install", json!({ "template": "burn-tracker@v2", "project": "KOB" }));
        assert_eq!((&up22["installed"], &up22["upgradedFrom"]), (&json!(true), &json!("burn-tracker@v1")));
        assert_eq!(up22["pages"][0]["id"], genuine22_page);

        // 21d. Round 31/32 P2: On a baseline-only replica, a Phase 2B custom page at
        //      `quarterly-budget` with a prefixed widget `burn-q2-burn-runway-gauge` — BOTH when
        //      unedited (`version: 1`) AND after saving its existing `pinned: true` (`version: 2`,
        //      leaving the slug unchanged) — MUST require its baseline slug to match `burn-q2`, so
        //      it stays under `quarterly-budget` and NEVER blocks replay or upgrade of a genuine
        //      `burn-q2` install in the same project.
        for bump_version in [false, true] {
            let f23 = Fixture::new(&format!("ui-template-p2b-baseline-named-custom-slug-{bump_version}"));
            let base23 = f23.agent(
                "template_install",
                json!({ "template": "burn-tracker@v1", "project": "KOB", "slug": "burn-q2" }),
            );
            let orig23_page = base23["pages"][0]["id"].as_str().unwrap().to_owned();
            let w23_1 = base23["widgets"][0]["id"].as_str().unwrap().to_owned();
            let spec23 = f23.agent("ui_page_get", json!({ "page": orig23_page }))["spec"].clone();
            f23.w.app.store.write(|w| w.delete(Table::UiPages, &orig23_page)).unwrap();
            let custom23_page = f23.agent(
                "ui_page_create",
                json!({
                    "project": "KOB", "slug": "quarterly-budget", "title": "Burn & Runway",
                    "icon": "🔥", "pinned": true, "spec": spec23
                }),
            )["id"]
                .as_str()
                .unwrap()
                .to_owned();
            if bump_version {
                f23.agent("ui_page_update", json!({ "page": custom23_page, "expected_version": 1, "pinned": true }));
            }
            let p2b_custom23 = json!({
                "id": "burn-tracker@v1",
                "installKey": "quarterly-budget",
                "databases": base23["databases"],
                "widgets": [{ "slug": "burn-q2-burn-runway-gauge", "id": w23_1, "version": 1 }]
            });
            f23.w
                .app
                .store
                .write(|w| {
                    w.conn().execute(
                        "update uiPages set doc = json_set(doc, '$.installKey', 'quarterly-budget', '$.template', json(?1)) where id = ?2",
                        (p2b_custom23.to_string(), &custom23_page),
                    )?;
                    w.conn().execute("update uiWidgets set doc = json_set(doc, '$.archived', json('true')) where id = ?1", [&w23_1])?;
                    Ok(())
                })
                .unwrap();
            let custom23_doc = f23.w.app.store.read(|r| r.get(Table::UiPages, &custom23_page)).unwrap().unwrap();
            let custom23_ops: Vec<Operation> = custom23_doc
                .iter()
                .filter(|(k, _)| k.as_str() != "_id")
                .map(|(k, v)| Operation {
                    hlc: Operation::BASELINE_CLOCK,
                    kind: WriteKind::Baseline,
                    change: Change::Set { field: Field::Column(k.clone()), value: v.clone() },
                })
                .collect();
            let seed_byte = if bump_version { 25u8 } else { 24u8 };
            f23.w
                .app
                .store
                .write(|w| {
                    w.conn().execute("delete from ops where id = ?1", [&custom23_page])?;
                    crate::functions::doc_content::tests::activate_shared_baseline(w, &f23.s.ws, None, [], [seed_byte; 32])?;
                    for sql in [
                        "delete from sync_retained_ops_v2 where op_id in (select op_id from sync_journal_v2 where tbl = ?1 and id = ?2)",
                        "delete from sync_journal_v2 where tbl = ?1 and id = ?2",
                        "delete from sync_origins_v2 where tbl = ?1 and id = ?2",
                    ] {
                        w.conn().execute(sql, (Table::UiPages.number(), &custom23_page))?;
                    }
                    w.seed_v2(&RowMutation {
                        row: TypedRowId::new(Table::UiPages, custom23_page.clone()).unwrap(),
                        origin: RowOrigin::LegacyBaseline { manifest: [seed_byte; 32] },
                        transaction: TransactionId([seed_byte; 16]),
                        placement: Placement { before: None, after: None },
                        operations: custom23_ops,
                    })?;
                    Ok(())
                })
                .unwrap();
            let genuine23 = f23.agent(
                "template_install",
                json!({ "template": "burn-tracker@v1", "project": "KOB", "slug": "burn-q2" }),
            );
            let genuine23_page = genuine23["pages"][0]["id"].as_str().unwrap().to_owned();
            let qb_list23 = f23.agent(
                "ui_page_list",
                json!({ "project": "KOB", "include_archived": true, "install_key": "quarterly-budget" }),
            );
            assert_eq!(qb_list23["pages"].as_array().unwrap().len(), 1);
            assert_eq!(qb_list23["pages"][0]["_id"], custom23_page);
            let q2_list23 = f23
                .agent("ui_page_list", json!({ "project": "KOB", "include_archived": true, "install_key": "burn-q2" }));
            assert_eq!(q2_list23["pages"].as_array().unwrap().len(), 1);
            assert_eq!(q2_list23["pages"][0]["_id"], genuine23_page);
            let up23 = f23.agent(
                "template_install",
                json!({ "template": "burn-tracker@v2", "project": "KOB", "slug": "burn-q2" }),
            );
            assert_eq!((&up23["installed"], &up23["upgradedFrom"]), (&json!(true), &json!("burn-tracker@v1")));
            assert_eq!(up23["pages"][0]["id"], genuine23_page);
        }
    }
}

// Round 13 P1-2: `original_field` prefers legacy v1 `ops` creation slug over a post-rename v2
// `Baseline` snapshot (without decoding sibling `spec` ops), and a replica holding ONLY the
// post-rename baseline snapshot still replays the original custom bundle without duplicating it.
#[test]
fn original_field_prefers_v1_ops_over_v2_baseline_and_replica_replays_post_rename_custom_bundle() {
    use krnl_core::sync_types::{
        Change, Field, Operation, Placement, RowMutation, RowOrigin, TransactionId, TypedRowId, WriteKind,
    };

    let f = Fixture::new("ui-template-v1-ops-vs-baseline");
    let bundle = json!({
        "key": "crm",
        "version": 1,
        "name": "CRM",
        "databases": [{ "ref": "deals", "name": "Deals", "properties": [{ "id": "p_name", "name": "Name", "type": "title" }] }],
        "widgets": [],
        "pages": [{
            "slug": "sales",
            "title": "Sales",
            "spec": { "specVersion": 1, "id": "sales", "title": "Sales", "root": { "type": "stack", "id": "root", "children": [] } }
        }]
    });
    let first = f.agent("template_install", json!({ "bundle": bundle, "project": "KOB" }));
    let page = first["pages"][0]["id"].as_str().unwrap().to_owned();
    // Rename to `revenue` before the v2 baseline snapshot, then strip `installKey`/`template.installKey`.
    f.agent("ui_page_update", json!({ "page": page, "expected_version": 1, "slug": "revenue" }));
    let mut snap_doc = f.w.app.store.read(|r| r.get(Table::UiPages, &page)).unwrap().unwrap();
    snap_doc.remove("installKey");
    if let Some(t) = snap_doc.get_mut("template").and_then(Value::as_object_mut) {
        t.remove("installKey");
    }
    let row_id = TypedRowId::new(Table::UiPages, page.clone()).unwrap();
    let baseline_ops: Vec<Operation> = snap_doc
        .iter()
        .filter(|(k, _)| k.as_str() != "_id")
        .map(|(k, v)| Operation {
            hlc: Operation::BASELINE_CLOCK,
            kind: WriteKind::Baseline,
            change: Change::Set { field: Field::Column(k.clone()), value: v.clone() },
        })
        .collect();
    let baseline_mutation = RowMutation {
        row: row_id,
        transaction: TransactionId([88; 16]),
        origin: RowOrigin::LegacyBaseline { manifest: [9; 32] },
        placement: Placement { before: None, after: None },
        operations: baseline_ops,
    };
    f.w.app
        .store
        .write(|w| {
            crate::functions::doc_content::tests::activate_shared_baseline(w, &f.s.ws, None, [], [13; 32])?;
            w.conn().execute(
                "delete from sync_retained_ops_v2 where op_id in (select op_id from sync_journal_v2 where tbl = ?1 and id = ?2)",
                (Table::UiPages.number(), &page),
            )?;
            w.conn().execute(
                "delete from sync_journal_v2 where tbl = ?1 and id = ?2",
                (Table::UiPages.number(), &page),
            )?;
            w.conn().execute(
                "delete from sync_origins_v2 where tbl = ?1 and id = ?2",
                (Table::UiPages.number(), &page),
            )?;
            w.conn().execute("delete from uiPages where id = ?1", [&page])?;
            let seeded = w.seed_v2(&baseline_mutation)?;
            assert!(matches!(seeded, krnl_store::V2Apply::Applied { changed: true, .. }), "seed_v2 returned {seeded:?}");
            Ok(())
        })
        .unwrap();

    // Case A: replica with ONLY the post-rename v2 baseline snapshot (no v1 `ops`) still replays
    // the original custom bundle cleanly instead of creating a duplicate install/database.
    let replay_replica = f.agent("template_install", json!({ "bundle": bundle, "project": "KOB" }));
    assert_eq!(replay_replica["installed"], false);
    assert_eq!(f.w.app.store.read(|r| r.count(Table::Databases, &[])).unwrap(), 1);
    // Round 14 P2: requesting the same bundle explicitly at `slug: "revenue"` on that baseline-only
    // replica MUST conflict (not silently replay the default install's IDs), because `template.install` is null.
    let explicit_conflict =
        f.w.call(&f.key, BOT, "template_install", json!({ "bundle": bundle, "project": "KOB", "slug": "revenue" }))
            .unwrap_err();
    assert_eq!(code_and_message(explicit_conflict).0, "conflict");

    // Round 14 P1-3: if migration `002` backfilled both keys from the renamed slug `"revenue"`,
    // retrying the default install (`sales`) still replays the existing default install instead of
    // creating a duplicate page and database.
    f.w.app
        .store
        .write(|w| {
            w.conn().execute(
                "update uiPages set doc = json_set(doc, '$.installKey', 'revenue', '$.template.installKey', 'revenue') where id = ?1",
                [&page],
            )?;
            Ok(())
        })
        .unwrap();
    let replay_after_002 = f.agent("template_install", json!({ "bundle": bundle, "project": "KOB" }));
    assert_eq!(replay_after_002["installed"], false);
    assert_eq!(replay_after_002["pages"][0]["id"], page);
    assert_eq!(f.w.app.store.read(|r| r.count(Table::Databases, &[])).unwrap(), 1);
    // Strip the 002 backfill again before testing Case B (v1 `ops` precedence over v2 `Baseline`).
    f.w.app
        .store
        .write(|w| {
            w.conn().execute(
                "update uiPages set doc = json_remove(doc, '$.installKey', '$.template.installKey') where id = ?1",
                [&page],
            )?;
            Ok(())
        })
        .unwrap();

    // Case B: on a source device that also holds the legacy v1 `ops` record (`slug: "sales"` -> `"revenue"`),
    // `original_field` prefers v1 `ops` (`"sales"`) over the post-rename v2 `Baseline` (`"revenue"`).
    f.w.app
        .store
        .write(|w| {
            w.conn().execute(
                "insert into ops (hlc, tbl, id, field, value) values (?1, ?2, ?3, 'slug', '\"sales\"')",
                ("0000000000001-000000-0000000000000001", Table::UiPages.number(), &page),
            )?;
            w.conn().execute(
                "insert into ops (hlc, tbl, id, field, value) values (?1, ?2, ?3, 'slug', '\"revenue\"')",
                ("0000000000002-000000-0000000000000001", Table::UiPages.number(), &page),
            )?;
            Ok(())
        })
        .unwrap();
    let orig = f.w.app.store.read(|r| r.original_field(Table::UiPages, &page, "slug")).unwrap();
    assert_eq!(orig, Some(json!("sales")));
    let listed = f.agent("ui_page_list", json!({ "project": "KOB", "include_archived": true, "install_key": "sales" }));
    assert_eq!(listed["pages"].as_array().unwrap().len(), 1);
    assert_eq!(listed["pages"][0]["template"]["installKey"], "sales");
}

// Round 13 P1-3: `page_summary` never follows `template.pages[0]` to leak a restricted/hidden first
// page's slug, and cross-workspace `template.pages[0]` references are ignored.
#[test]
fn legacy_install_key_never_leaks_unviewable_or_cross_workspace_first_page_slug() {
    let f = Fixture::new("ui-template-legacy-visibility");
    let bundle = json!({
        "key": "crm",
        "version": 1,
        "name": "CRM",
        "databases": [{ "ref": "deals", "name": "Deals", "properties": [{ "id": "p_name", "name": "Name", "type": "title" }] }],
        "widgets": [],
        "pages": [
            {
                "slug": "secret-sales",
                "title": "Secret Sales",
                "spec": { "specVersion": 1, "id": "secret-sales", "title": "Secret Sales", "root": { "type": "stack", "id": "root", "children": [] } }
            },
            {
                "slug": "public-notes",
                "title": "Public Notes",
                "spec": { "specVersion": 1, "id": "public-notes", "title": "Public Notes", "root": { "type": "stack", "id": "root", "children": [] } }
            }
        ]
    });
    let first = f.agent("template_install", json!({ "bundle": bundle, "project": "KOB" }));
    let p0 = first["pages"][0]["id"].as_str().unwrap().to_owned();
    let p1 = first["pages"][1]["id"].as_str().unwrap().to_owned();
    let deals = first["databases"][0]["id"].as_str().unwrap().to_owned();
    // Move `p0` into a restricted folder only the owner can see.
    let secret_folder =
        f.w.ui("folders:create", json!({ "projectId": f.p, "name": "Executive" })).as_str().unwrap().to_owned();
    f.w.app
        .store
        .write(|w| {
            w.patch(Table::Folders, &secret_folder, super::fields(json!({ "restrictedTo": [f.s.owner] })))?;
            w.patch(Table::UiPages, &p0, super::fields(json!({ "folderId": secret_folder })))?;
            Ok(())
        })
        .unwrap();
    let agent_room = f.w.ui(
        "rooms:createCode",
        json!({
            "workspaceId": f.s.ws, "projectId": f.p,
            "perms": { "chat": "view", "issues": "view", "docs": "view", "boards": "view", "agents": "view" }
        }),
    );
    f.w.ui_as(&f.priya, "rooms:enter", json!({ "code": agent_room["display"] })).unwrap();
    let (priya_key_id, priya_key) = f.w.key(&f.s, "PriyaReader");
    f.w.patch(
        Table::ApiKeys,
        &priya_key_id,
        json!({ "createdBy": f.pm, "scope": { "projects": [f.p], "level": "read", "expiresAt": 4.0e12 } }),
    );
    f.w.put(
        Table::Members,
        json!({
            "workspaceId": f.s.ws, "kind": "agent", "name": "priya-reader", "role": "member",
            "agent": { "runtime": "local", "keyId": priya_key_id, "createdBy": f.pm }
        }),
    );

    // Round 15 P1-1: check BOTH with migration-002 / stored `installKey` + `templateInstallKey` intact
    // AND after stripping them (keyless rematerialized case): Priya MUST NOT see `"secret-sales"` on
    // any of `uiPages:get`, `ui_page_list(install_key: "secret-sales")`, or `db_list`.
    for strip_keys in [false, true] {
        if strip_keys {
            f.w.app
                .store
                .write(|w| {
                    w.conn().execute(
                        "update uiPages set doc = json_remove(doc, '$.installKey', '$.template.installKey') where id in (?1, ?2)",
                        (&p0, &p1),
                    )?;
                    w.conn().execute(
                        "update databases set doc = json_remove(doc, '$.templateInstallKey', '$.templateRef') where id = ?1",
                        [&deals],
                    )?;
                    Ok(())
                })
                .unwrap();
        }
        let owner_p1 = f.w.ui("uiPages:get", json!({ "pageId": p1 }));
        assert_eq!(owner_p1["template"]["installKey"], "secret-sales");
        let priya_p1 = f.w.ui_as(&f.priya, "uiPages:get", json!({ "pageId": p1 })).unwrap();
        assert!(
            priya_p1["template"].get("installKey").is_none(),
            "must not leak restricted first page slug to Priya (strip={strip_keys}): {}",
            priya_p1["template"]
        );
        let priya_list = f.w.ok(
            &priya_key,
            "priya-reader",
            "ui_page_list",
            json!({ "project": "KOB", "include_archived": true, "install_key": "secret-sales" }),
        );
        assert!(
            priya_list["pages"].as_array().unwrap().is_empty(),
            "ui_page_list must not confirm restricted first-page slug via sibling (strip={strip_keys}): {priya_list}"
        );
        let priya_all = f.w.ok(&priya_key, "priya-reader", "ui_page_list", json!({ "project": "KOB" }));
        assert_eq!(priya_all["pages"].as_array().unwrap().len(), 1);
        assert_eq!(priya_all["pages"][0]["_id"], p1);
        let priya_dbs = f.w.ok(&priya_key, "priya-reader", "db_list", json!({ "project": "KOB" }));
        let priya_deal = priya_dbs.as_array().unwrap().iter().find(|d| d["id"] == deals).unwrap();
        assert_ne!(priya_deal.get("templateInstallKey"), Some(&json!("secret-sales")));
        assert_ne!(priya_deal.get("templateInstallKey"), Some(&json!(p0)));
        assert_ne!(priya_deal.get("templateInstallId"), Some(&json!(p0)));
        assert!(priya_deal.get("templateInstallKey").and_then(Value::as_str).is_some_and(|s| !s.is_empty()));
    }
    // Round 25 P2-4: when ALL owning pages of an install are restricted from Priya (while the
    // database remains viewable in KOB), `db_list` MUST NOT expose the restricted page's raw ID
    // in either `templateInstallId` or `templateInstallKey`.
    f.w.app
        .store
        .write(|w| {
            w.patch(Table::UiPages, &p1, super::fields(json!({ "folderId": secret_folder })))?;
            Ok(())
        })
        .unwrap();
    let priya_dbs_all_secret = f.w.ok(&priya_key, "priya-reader", "db_list", json!({ "project": "KOB" }));
    let priya_deal_secret = priya_dbs_all_secret.as_array().unwrap().iter().find(|d| d["id"] == deals).unwrap();
    assert!(
        priya_deal_secret.get("templateInstallId").is_none(),
        "must omit templateInstallId when viewer cannot view any owning page: {priya_deal_secret}"
    );
    assert_ne!(priya_deal_secret.get("templateInstallKey"), Some(&json!(p0)));
    assert_ne!(priya_deal_secret.get("templateInstallKey"), Some(&json!(p1)));
    assert_ne!(priya_deal_secret.get("templateInstallKey"), Some(&json!("secret-sales")));
    f.w.app
        .store
        .write(|w| {
            w.conn().execute("update uiPages set doc = json_remove(doc, '$.folderId') where id = ?1", [&p1])?;
            Ok(())
        })
        .unwrap();

    // Round 15 P2-1: archiving a keyless custom install's first page (in a project the viewer CAN see)
    // still lets that authorized viewer find it via `ui_page_list(include_archived: true, install_key: "secret-sales")`.
    f.w.app
        .store
        .write(|w| {
            w.conn().execute("update uiPages set doc = json_remove(doc, '$.folderId') where id = ?1", [&p0])?;
            Ok(())
        })
        .unwrap();
    f.w.ui("uiPages:remove", json!({ "pageId": p0 }));
    let owner_archived =
        f.agent("ui_page_list", json!({ "project": "KOB", "include_archived": true, "install_key": "secret-sales" }));
    let archived_pages = owner_archived["pages"].as_array().unwrap();
    assert_eq!(archived_pages.len(), 2);
    // Round 16 P2: both the archived first page AND the live sibling keep `template.installKey: "secret-sales"`.
    for p in archived_pages {
        assert_eq!(p["template"]["installKey"], "secret-sales", "missing installKey on sibling: {p}");
    }
    // Cross-workspace `template.pages[0]` forgery is never followed even for the owner.
    let other_ws = f.w.studio("Other");
    let other_page = f
        .w
        .ui(
            "uiPages:create",
            json!({
                "workspaceId": other_ws.ws,
                "slug": "other-ws-secret",
                "title": "Other",
                "spec": { "specVersion": 1, "id": "other", "title": "Other", "root": { "type": "stack", "id": "root", "children": [] } }
            }),
        )["id"]
        .as_str()
        .unwrap()
        .to_owned();
    f.w.app
        .store
        .write(|w| {
            w.conn().execute(
                "update uiPages set doc = json_set(doc, '$.template.pages[0]', ?1) where id = ?2",
                (&other_page, &p1),
            )?;
            Ok(())
        })
        .unwrap();
    let owner_forged = f.w.ui("uiPages:get", json!({ "pageId": p1 }));
    assert_ne!(owner_forged["template"]["installKey"], "other-ws-secret");
}

// Round 12 P1-2: a rematerialized legacy custom install whose bundle `key` differs from its first
// page's `slug` (e.g. `key: "crm"`, `pages[0].slug: "sales"`, `install: null`) keeps `"sales"` as its
// install key — before rename (even unsynced) and after renaming/clearing the slug (via sync journal).
#[test]
fn a_rematerialized_legacy_custom_install_keeps_its_first_page_slug_key() {
    let f = Fixture::new("ui-template-legacy-custom-key");
    f.w.app
        .store
        .write(|w| crate::functions::doc_content::tests::activate_shared_baseline(w, &f.s.ws, None, [], [12; 32]))
        .unwrap();
    let bundle = json!({
        "key": "crm",
        "version": 1,
        "name": "CRM",
        "databases": [{ "ref": "deals", "name": "Deals", "properties": [{ "id": "p_name", "name": "Name", "type": "title" }] }],
        "widgets": [],
        "pages": [{
            "slug": "sales",
            "title": "Sales",
            "spec": { "specVersion": 1, "id": "sales", "title": "Sales", "root": { "type": "stack", "id": "root", "children": [] } }
        }]
    });
    let first = f.agent("template_install", json!({ "bundle": bundle, "project": "KOB" }));
    assert_eq!(first["installed"], true);
    let page = first["pages"][0]["id"].as_str().unwrap().to_owned();
    let deals = first["databases"][0]["id"].as_str().unwrap().to_owned();
    // Strip stored keys to simulate pre-002 rematerialization.
    f.w.app
        .store
        .write(|w| {
            w.conn().execute(
                "update uiPages set doc = json_remove(doc, '$.installKey', '$.template.installKey') where id = ?1",
                [&page],
            )?;
            w.conn().execute(
                "update databases set doc = json_remove(doc, '$.templateInstallKey', '$.templateRef') where id = ?1",
                [&deals],
            )?;
            Ok(())
        })
        .unwrap();
    // Before rename: `ui_page_list(install_key: "sales")`, `db_list`, and replay all resolve `"sales"`.
    let listed = f.agent("ui_page_list", json!({ "project": "KOB", "include_archived": true, "install_key": "sales" }));
    assert_eq!(listed["pages"].as_array().unwrap().len(), 1);
    assert_eq!(listed["pages"][0]["template"]["installKey"], "sales");
    let wrong = f.agent("ui_page_list", json!({ "project": "KOB", "include_archived": true, "install_key": "crm" }));
    assert!(wrong["pages"].as_array().unwrap().is_empty());
    let dbs = f.agent("db_list", json!({ "project": "KOB" }));
    let deal_entry = dbs.as_array().unwrap().iter().find(|d| d["id"] == deals).unwrap();
    assert_eq!((&deal_entry["templateInstallKey"], &deal_entry["templateRef"]), (&json!("sales"), &json!("deals")));
    let replay = f.agent("template_install", json!({ "bundle": bundle, "project": "KOB" }));
    assert_eq!(replay["installed"], false);
    // After renaming and clearing the page's slug, the sync journal still preserves `"sales"` so
    // `ui_page_list`, `db_list`, and `template_install` never lose the install or create a duplicate.
    f.agent("ui_page_update", json!({ "page": page, "expected_version": 1, "slug": "revenue" }));
    f.agent("ui_page_update", json!({ "page": page, "expected_version": 2, "slug": null }));
    let listed_after =
        f.agent("ui_page_list", json!({ "project": "KOB", "include_archived": true, "install_key": "sales" }));
    assert_eq!(listed_after["pages"].as_array().unwrap().len(), 1);
    assert_eq!(listed_after["pages"][0]["template"]["installKey"], "sales");
    let dbs_after = f.agent("db_list", json!({ "project": "KOB" }));
    let deal_after = dbs_after.as_array().unwrap().iter().find(|d| d["id"] == deals).unwrap();
    assert_eq!((&deal_after["templateInstallKey"], &deal_after["templateRef"]), (&json!("sales"), &json!("deals")));
    let replay_after = f.agent("template_install", json!({ "bundle": bundle, "project": "KOB" }));
    assert_eq!(replay_after["installed"], false);
    assert_eq!(f.w.app.store.read(|r| r.count(Table::Databases, &[])).unwrap(), 1);
}

// P1-3: an upgrade never retypes a column: a type the template's version disagrees with is a conflict naming it,
// and nothing at all is written.
#[test]
fn a_burn_tracker_upgrade_refuses_a_retyped_column_and_writes_nothing() {
    let f = Fixture::new("ui-template-upgrade-conflict");
    let v1 = f.agent("template_install", json!({ "template": "burn-tracker@v1", "project": "KOB" }));
    let subscriptions = by_ref(&v1, "db_burn_subscriptions")["id"].as_str().unwrap().to_owned();
    // A column of their own called Last charged, but text: v2's is a date.
    f.agent(
        "db_property_add",
        json!({ "database": subscriptions, "property": { "name": "Last charged", "type": "text" } }),
    );
    let snapshot = |t: Table| f.w.app.store.read(|r| r.count(t, &[])).unwrap();
    let before = (snapshot(Table::Databases), f.w.app.store.read(|r| r.get(Table::Databases, &subscriptions)).unwrap());
    let page_before = f.agent("ui_page_get", json!({ "page": "burn-tracker" }));
    let e =
        f.w.call(&f.key, BOT, "template_install", json!({ "template": "burn-tracker@v2", "project": "KOB" }))
            .unwrap_err();
    let (code, message) = code_and_message(e);
    assert_eq!(code, "conflict");
    assert!(
        message.contains("Last charged") && message.contains("date") && message.contains("Nothing was changed"),
        "{message}"
    );
    assert_eq!(
        (snapshot(Table::Databases), f.w.app.store.read(|r| r.get(Table::Databases, &subscriptions)).unwrap()),
        before
    );
    let page_after = f.agent("ui_page_get", json!({ "page": "burn-tracker" }));
    assert_eq!((&page_after["version"], &page_after["template"]), (&page_before["version"], &page_before["template"]));
}

// P1-3: v2 into a workspace without v1 is a fresh install of its three databases; again, a replay.
#[test]
fn burn_tracker_v2_installs_fresh_and_replays() {
    let f = Fixture::new("ui-template-v2-fresh");
    let first = f.agent("template_install", json!({ "template": "burn-tracker@v2", "project": "KOB" }));
    assert_eq!((&first["installed"], &first["template"]), (&json!(true), &json!("burn-tracker@v2")));
    assert!(first.get("upgradedFrom").is_none());
    let names: Vec<&Value> = first["databases"].as_array().unwrap().iter().map(|d| &d["name"]).collect();
    assert_eq!(names, [&json!("Expenses"), &json!("Fixed Subscriptions"), &json!("Metered Infra")]);
    let again = f.agent("template_install", json!({ "template": "burn-tracker@v2", "project": "KOB" }));
    assert_eq!((&again["installed"], &again["databases"]), (&json!(false), &first["databases"]));
}

// Round 2 P1-4: an upgrade never makes two of the template's columns one. A person renamed v1's Vendor (p_vendor) to
// Source; v2 keeps p_vendor as Provider and also has a Source of its own (p_source). Taking the renamed Vendor for
// Source as well would collapse them: a conflict naming it, and nothing is written.
#[test]
fn a_burn_tracker_upgrade_refuses_two_template_columns_made_one() {
    let f = Fixture::new("ui-template-upgrade-collapse");
    let v1 = f.agent("template_install", json!({ "template": "burn-tracker@v1", "project": "KOB" }));
    let expenses = by_ref(&v1, "db_burn_expenses")["id"].as_str().unwrap().to_owned();
    f.agent("db_property_update", json!({ "database": expenses, "property": "Vendor", "name": "Source" }));
    let snapshot = |t: Table| f.w.app.store.read(|r| r.count(t, &[])).unwrap();
    let db = |id: &str| f.w.app.store.read(|r| r.get(Table::Databases, id)).unwrap();
    let before = (snapshot(Table::Databases), db(&expenses));
    let page_before = f.agent("ui_page_get", json!({ "page": "burn-tracker" }));
    let e =
        f.w.call(&f.key, BOT, "template_install", json!({ "template": "burn-tracker@v2", "project": "KOB" }))
            .unwrap_err();
    let (code, message) = code_and_message(e);
    assert_eq!(code, "conflict");
    assert!(message.contains("Source") && message.contains("Nothing was changed"), "{message}");
    assert_eq!((snapshot(Table::Databases), db(&expenses)), before);
    let page_after = f.agent("ui_page_get", json!({ "page": "burn-tracker" }));
    assert_eq!((&page_after["version"], &page_after["template"]), (&page_before["version"], &page_before["template"]));
    // Renamed out of the way, the upgrade goes through: Provider is still p_vendor, Source a column of its own.
    f.agent("db_property_update", json!({ "database": expenses, "property": "Source", "name": "Merchant" }));
    let up = f.agent("template_install", json!({ "template": "burn-tracker@v2", "project": "KOB" }));
    let ex = by_ref(&up, "db_burn_expenses");
    let ids = property_ids(ex);
    assert!(ids.iter().any(|x| x == "p_vendor") && ids.iter().any(|x| x == "p_source"), "{ids:?}");
    assert!(ex.get("adoptedProperties").is_none(), "{ex}");
}

// Round 2 P1-4: what an upgrade adopted by name (a Sync key a person added to v1, taken as v2's s_sync_key) is kept
// in the install's record and answered by every install after it, upgrade and replay alike, so a reader still finds
// that column by the template's id once it is renamed.
#[test]
fn a_burn_tracker_upgrade_keeps_and_answers_the_properties_it_adopted() {
    let f = Fixture::new("ui-template-upgrade-adopted");
    let v1 = f.agent("template_install", json!({ "template": "burn-tracker@v1", "project": "KOB" }));
    let subscriptions = by_ref(&v1, "db_burn_subscriptions")["id"].as_str().unwrap().to_owned();
    assert!(by_ref(&v1, "db_burn_subscriptions").get("adoptedProperties").is_none());
    let own = f.agent(
        "db_property_add",
        json!({ "database": subscriptions, "property": { "name": "Sync key", "type": "text" } }),
    )["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let up = f.agent("template_install", json!({ "template": "burn-tracker@v2", "project": "KOB" }));
    assert_eq!(by_ref(&up, "db_burn_subscriptions")["adoptedProperties"], json!({ "s_sync_key": own }));
    for r in ["db_burn_expenses", "db_burn_metered"] {
        assert!(by_ref(&up, r).get("adoptedProperties").is_none(), "{r}");
    }
    // Kept in the record: on every page of the install.
    let page = f.agent("ui_page_get", json!({ "page": "burn-tracker" }));
    let record = page["template"]["databases"].as_array().unwrap().iter().find(|d| d["ref"] == "db_burn_subscriptions");
    assert_eq!(record.unwrap()["adoptedProperties"], json!({ "s_sync_key": own }));
    // A person renames it: a replay still answers it, by the same id.
    f.agent("db_property_update", json!({ "database": subscriptions, "property": "Sync key", "name": "Key" }));
    let again = f.agent("template_install", json!({ "template": "burn-tracker@v2", "project": "KOB" }));
    assert_eq!(again["installed"], false);
    assert_eq!(by_ref(&again, "db_burn_subscriptions")["adoptedProperties"], json!({ "s_sync_key": own }));
    // Removed, it is answered no longer.
    f.agent("db_property_remove", json!({ "database": subscriptions, "property": "Key" }));
    let gone = f.agent("template_install", json!({ "template": "burn-tracker@v2", "project": "KOB" }));
    assert!(by_ref(&gone, "db_burn_subscriptions").get("adoptedProperties").is_none(), "{gone}");
}

// Round 3 P1-1: `by_id: true` names every property by its exact ID, never by a name. A property deleted and
// another renamed to its ID (while a caller's schema is stale) is not found, never written in its place.
#[test]
fn by_id_writes_never_fall_back_to_a_property_renamed_to_a_deleted_id() {
    let f = Fixture::new("rows-by-id");
    let (db, id, _) = subscription(&f);
    f.agent("db_rows_update", json!({ "database": db, "edits": [{ "id": id, "values": { "s_owner": "rohan" } }] }));
    // The person removes Notes, then renames Owner to Notes' old ID.
    f.agent("db_property_remove", json!({ "database": db, "property_id": "s_notes" }));
    f.agent("db_property_update", json!({ "database": db, "property_id": "s_owner", "name": "s_notes" }));
    let call = |action: &str, a: Value| f.w.call(&f.key, BOT, action, a).map_err(code_and_message);
    let gone = ("not_found".to_owned(), "No property with the ID s_notes".to_owned());
    let add = json!({ "database": db, "by_id": true, "key_property": "s_sync_key",
                      "rows": [{ "s_sync_key": "figma", "s_notes": "from the sidecar" }] });
    assert_eq!(call("db_rows_add", add).unwrap_err(), gone);
    let keyed = json!({ "database": db, "by_id": true, "key_property": "s_notes", "rows": [{ "s_sync_key": "x" }] });
    assert_eq!(call("db_rows_add", keyed).unwrap_err(), gone);
    let edit =
        json!({ "database": db, "by_id": true, "edits": [{ "id": id, "values": { "s_notes": "from the sidecar" } }] });
    assert_eq!(call("db_rows_update", edit).unwrap_err(), gone);
    let expect = json!({ "database": db, "by_id": true,
                         "edits": [{ "id": id, "values": { "s_cost": 1 }, "expect": { "s_notes": null } }] });
    let (code, message) = call("db_rows_update", expect).unwrap_err();
    assert_eq!(code, "bad_request", "{message}");
    // Owner, now called s_notes, is untouched; without by_id the name would have been found.
    let row = &f.agent("db_query", json!({ "database": db }))["rows"][0]["values"];
    assert_eq!(row["s_notes"], json!("rohan"));
    // By exact IDs that exist, the same calls land; by_id must be true or false.
    let ok = json!({ "database": db, "by_id": true, "key_property": "s_sync_key", "rows": [{ "s_sync_key": "figma", "s_cost": 3900 }] });
    assert_eq!(call("db_rows_add", ok).unwrap()["updated"], json!(1));
    let ok = json!({ "database": db, "by_id": true, "edits": [{ "id": id, "values": { "s_cost": 4000 }, "expect": { "s_cost": 3900 } }] });
    assert_eq!(call("db_rows_update", ok).unwrap()["updated"], json!(1));
    let odd = json!({ "database": db, "by_id": "yes", "rows": [{ "s_sync_key": "y" }] });
    assert_eq!(call("db_rows_add", odd).unwrap_err().0, "bad_request");
    assert_eq!(f.agent("db_query", json!({ "database": db }))["rows"][0]["values"]["s_notes"], json!("rohan"));
}

// Round 3 P1-1: a hidden relation's ID under by_id is still refused forbidden, before any cell is read.
#[test]
fn by_id_expect_on_a_hidden_relation_is_forbidden() {
    let f = Fixture::new("rows-by-id-hidden");
    let (db, id, _) = subscription(&f);
    let vendors =
        f.agent("db_create", json!({ "name": "Vendors", "project": "KOB" }))["id"].as_str().unwrap().to_owned();
    f.agent(
        "db_property_add",
        json!({ "database": db, "property": { "id": "s_vendor", "name": "Vendor", "type": "relation",
        "settings": { "relation": { "databaseId": vendors } } } }),
    );
    let folder = owners_folder(&f, "Finance only");
    f.w.patch(Table::Databases, &vendors, json!({ "folderId": folder }));
    let edit = json!({ "id": id, "values": { "s_cost": 1 }, "expect": { "s_vendor": null } });
    let e = f.w.call(&f.key, BOT, "db_rows_update", json!({ "database": db, "by_id": true, "edits": [edit] }));
    assert_eq!(code_and_message(e.unwrap_err()).0, "forbidden");
}

// Round 3 P1-3: db_schema's schemaHash, given back as schema_hash, refuses an update (409, nothing written) once
// the schema changed since the read — a column added meanwhile that an `expect` could not name.
#[test]
fn a_stale_schema_hash_refuses_the_update_and_writes_nothing() {
    let f = Fixture::new("rows-schema-hash");
    let (db, id, _) = subscription(&f);
    let read = f.agent("db_schema", json!({ "database": db }));
    let hash = read["schemaHash"].as_str().unwrap().to_owned();
    assert_eq!(hash.len(), 64);
    // Reading again changes nothing; a row written changes nothing either.
    f.agent("db_rows_update", json!({ "database": db, "edits": [{ "id": id, "values": { "s_cost": 3850 } }] }));
    assert_eq!(f.agent("db_schema", json!({ "database": db }))["schemaHash"], json!(hash));
    f.agent("db_property_add", json!({ "database": db, "property": { "name": "Flag", "type": "text" } }));
    let before = f.agent("db_query", json!({ "database": db }))["rows"][0]["values"].clone();
    let edit = json!({ "id": id, "values": { "s_cost": 3900 }, "expect": { "s_status": "Active" } });
    let e = f.w.call(&f.key, BOT, "db_rows_update", json!({ "database": db, "schema_hash": hash, "edits": [edit] }));
    let (code, message) = code_and_message(e.unwrap_err());
    assert_eq!(
        (code.as_str(), message.as_str()),
        (
            "conflict",
            "This database's schema changed since it was read, so nothing was updated. Call db_read and retry."
        )
    );
    assert_eq!(f.agent("db_query", json!({ "database": db }))["rows"][0]["values"], before);
    let fresh = f.agent("db_schema", json!({ "database": db }))["schemaHash"].clone();
    assert_ne!(fresh, json!(hash));
    let edit = json!({ "id": id, "values": { "s_cost": 3900 }, "expect": { "s_status": "Active" } });
    let r = f.agent("db_rows_update", json!({ "database": db, "schema_hash": fresh, "edits": [edit] }));
    assert_eq!(r["updated"], json!(1));
    // Round 4 P2: removing a column referenced by the update still reports conflict (409), not not_found,
    // when schema_hash is stale.
    f.agent("db_property_remove", json!({ "database": db, "property_id": "s_notes" }));
    let removed_edit = json!({ "id": id, "values": { "s_notes": "stale" }, "expect": { "s_notes": null } });
    let e = f.w.call(
        &f.key,
        BOT,
        "db_rows_update",
        json!({ "database": db, "by_id": true, "schema_hash": fresh, "edits": [removed_edit] }),
    );
    assert_eq!(code_and_message(e.unwrap_err()).0, "conflict");
    let e = f.w.call(&f.key, BOT, "db_rows_update", json!({ "database": db, "schema_hash": 1, "edits": [] }));
    assert_eq!(code_and_message(e.unwrap_err()).0, "bad_request");
}

// Round 3 P2-1: a choice label is matched trimmed and in any case, its spacing inside kept: "In progress" is
// not "In  progress", and "Active" is not " active " (option names are compared as they are stored).
#[test]
fn choice_labels_keep_their_inner_spacing() {
    let f = Fixture::new("rows-choice-spacing");
    let (db, id, _) = subscription(&f);
    f.agent(
        "db_property_add",
        json!({ "database": db, "property": { "id": "s_stage", "name": "Stage", "type": "select", "settings": { "options": [
        { "id": "o_one", "name": "In progress", "color": "#3b82f6" }, { "id": "o_two", "name": "In  progress", "color": "#3b82f6" },
        { "id": "o_a", "name": "Active", "color": "#3b82f6" }, { "id": "o_b", "name": "ACTIVE", "color": "#3b82f6" }] } } }),
    );
    f.agent("db_rows_update", json!({ "database": db, "edits": [{ "id": id, "values": { "s_stage": "o_one" } }] }));
    let edit = json!({ "id": id, "values": { "s_cost": 1 }, "expect": { "s_stage": " in progress " } });
    assert_eq!(f.agent("db_rows_update", json!({ "database": db, "edits": [edit] }))["updated"], json!(1));
    let edit = json!({ "id": id, "values": { "s_cost": 2 }, "expect": { "s_stage": "Active" } });
    let e = f.w.call(&f.key, BOT, "db_rows_update", json!({ "database": db, "edits": [edit] }));
    assert_eq!(code_and_message(e.unwrap_err()).0, "bad_request");
}

/// A doc in the project with live content, made as the editor makes one.
fn live_doc(f: &Fixture, title: &str) -> String {
    let doc = f.w.ui("docs:create", json!({ "workspaceId": f.s.ws, "projectId": f.p, "title": title }));
    for job in crate::scheduler::run_due(&f.w.app, super::now_ms() + 1.0).unwrap().actions {
        job.join().unwrap();
    }
    doc.as_str().unwrap().to_owned()
}

/// The doc's live blocks.
fn doc_blocks(f: &Fixture, doc: &str) -> Vec<Value> {
    f.w.app
        .store
        .read(|r| {
            let live = super::prosemirror::live_document(r, doc)?;
            Ok(krnl_docs::document::document_blocks(&live.doc)?)
        })
        .unwrap()
}

// An agent that makes a page for a doc sees it in that doc at once: the page and its block land in one write,
// the block names the page and nothing else about it, and the doc's Markdown carries it whole.
#[test]
fn an_agent_puts_a_page_in_a_doc_and_the_doc_shows_it() {
    let f = Fixture::new("ui-pages-in-doc");
    let db = ledger(&f.w, &f.s, Some(&f.p));
    let doc = live_doc(&f, "Spend notes");
    let before = doc_blocks(&f, &doc).len();
    let made = f.agent("ui_page_create", json!({ "spec": spec(&db), "doc": doc, "title": "Spend in notes" }));
    let page = made["id"].as_str().unwrap();
    assert_eq!(made["doc"]["id"], json!(doc));
    assert!(made["doc"]["revision"].as_i64().unwrap() >= 1, "{made}");

    let blocks = doc_blocks(&f, &doc);
    assert_eq!(blocks.len(), before + 1, "{blocks:?}");
    let last = blocks.last().unwrap();
    assert_eq!(last["type"], "appPage");
    assert_eq!(
        last["props"],
        json!({ "pageId": page, "blockId": "", "widgetId": "", "bindings": "{}" }),
        "the block names the page and nothing else about it"
    );
    let got = f.w.ui("uiPages:get", json!({ "pageId": page }));
    assert_eq!(got["embeddedInDocId"], json!(doc));
    // Priya reads the doc, so she reads the page in it.
    assert_eq!(get_as(&f, &f.priya, &json!(page))["title"], "Spend in notes");

    // Markdown keeps the block whole, so a doc written back from it keeps showing the page.
    let markdown =
        f.w.app
            .store
            .read(|r| {
                let live = super::prosemirror::live_document(r, &doc)?;
                Ok(krnl_docs::document::document_markdown(&live.doc)?)
            })
            .unwrap();
    assert!(markdown.contains("```atlas-block") && markdown.contains(page), "{markdown}");
    let back = krnl_docs::blocknote::markdown_to_blocks(&markdown).unwrap();
    assert!(back.iter().any(|b| b["type"] == "appPage" && b["props"]["pageId"] == json!(page)), "{back:?}");

    // A doc the agent cannot reach gets neither the page nor a block.
    let elsewhere = f.w.studio("Elsewhere");
    let theirs = f.w.put(Table::Docs, json!({ "workspaceId": elsewhere.ws, "title": "Theirs", "archived": false }));
    let pages = pages_count(&f.w);
    let Reply::Refused { code, .. } =
        f.w.dispatch(&f.key, BOT, "ui_page_create", json!({ "spec": spec(&db), "doc": theirs }))
    else {
        panic!("a doc in another workspace was written")
    };
    assert_eq!(code, "not_found");
    assert_eq!(pages_count(&f.w), pages, "nothing was made");
}

fn search(f: &Fixture, who: &Identity, a: Value) -> Vec<String> {
    let mut a = a;
    a["workspaceId"] = json!(f.s.ws);
    let hits = f.w.ui_as(who, "uiPages:search", a).unwrap();
    assert!(hits.as_array().unwrap().iter().all(|h| h.get("spec").is_none()), "a search never gives a spec");
    hits.as_array().unwrap().iter().map(|h| h["title"].as_str().unwrap().to_owned()).collect()
}

// Search finds App Pages by title as Knowledge lists them: not one archived, not one inside a doc (it is found
// with its doc), not one in a folder or project the reader cannot open. Pages they cannot see never use up the
// limit, and the command menu's search gives them as their own kind.
#[test]
fn search_finds_pages_by_title_as_knowledge_lists_them() {
    let f = Fixture::new("ui-pages-search");
    let db = ledger(&f.w, &f.s, Some(&f.p));
    let open = create(&f.w, &f.s, json!({ "spec": spec(&db), "projectId": f.p, "title": "Monthly Spend" }));
    create(&f.w, &f.s, json!({ "spec": spec(&db), "projectId": f.p, "title": "Hiring plan" }));
    let secret = owners_folder(&f, "Board only");
    create(&f.w, &f.s, json!({ "spec": spec(&db), "projectId": f.p, "folderId": secret, "title": "Spend by person" }));
    let gone = create(&f.w, &f.s, json!({ "spec": spec(&db), "projectId": f.p, "title": "Old spend" }));
    f.w.ui("uiPages:remove", json!({ "pageId": gone["id"] }));
    let doc = live_doc(&f, "Notes");
    create(&f.w, &f.s, json!({ "spec": spec(&db), "embeddedInDocId": doc, "title": "Spend in notes" }));
    let hidden = f.w.project(&f.s, "Hidden");
    let ws = f.s.ws.clone();
    f.w.app
        .store
        .write(|w| {
            for i in 0..30 {
                let row = json!({ "workspaceId": ws, "projectId": hidden, "title": format!("Spend hidden {i}"),
                                  "spec": {}, "version": 1, "archived": false });
                w.insert(Table::UiPages, super::fields(row))?;
            }
            Ok(())
        })
        .unwrap();

    assert_eq!(search(&f, &f.priya, json!({ "q": "SPEND" })), ["Monthly Spend"]);
    assert_eq!(search(&f, &f.priya, json!({ "q": "spend", "projectId": f.p })), ["Monthly Spend"]);
    assert_eq!(search(&f, &f.priya, json!({ "q": "spend", "projectId": hidden })), Vec::<String>::new());
    assert_eq!(search(&f, &f.priya, json!({ "q": "  " })), Vec::<String>::new());
    let mine = search(&f, &f.w.app.identity, json!({ "q": "spend", "projectId": f.p }));
    assert_eq!(mine, ["Spend by person", "Monthly Spend"], "newest first, the folder's page for the owner");

    let hits = f.w.ui_as(&f.priya, "search:all", json!({ "workspaceId": f.s.ws, "q": "spend" })).unwrap();
    let apps: Vec<&Value> = hits.as_array().unwrap().iter().filter(|h| h["kind"] == "app").collect();
    assert_eq!(apps.len(), 1, "{hits}");
    assert_eq!(
        (&apps[0]["id"], &apps[0]["title"], &apps[0]["projectId"], &apps[0]["sub"]),
        (&open["id"], &json!("Monthly Spend"), &json!(f.p), &json!("KRNL OS Build"))
    );
    // Someone outside the workspace finds nothing.
    let stranger = Identity { token_identifier: "test|stranger".into(), name: "Stranger".into(), email: String::new() };
    f.w.ui_as(&stranger, "users:ensure", json!({})).unwrap();
    assert_eq!(
        f.w.ui_as(&stranger, "uiPages:search", json!({ "workspaceId": f.s.ws, "q": "spend" })).unwrap(),
        json!([])
    );
}

// The UI lists what it can install: each built-in template once, at its latest version, by the name the install
// takes.
#[test]
fn templates_are_listed_at_their_latest_version_by_the_name_an_install_takes() {
    let f = Fixture::new("ui-templates-list");
    let listed = f.w.ui("templates:list", json!({ "workspaceId": f.s.ws }));
    let listed = listed.as_array().unwrap();
    let names: Vec<_> = listed.iter().map(|t| t["template"].as_str().unwrap()).collect();
    assert_eq!(
        names,
        [
            "health@v1",
            "deals@v1",
            "money@v1",
            "habits@v1",
            "films@v1",
            "content@v1",
            "invoices@v1",
            "trips@v1",
            "hiring@v1",
            "books@v1",
            "stock@v1",
            "event@v1",
            "burn-tracker@v5"
        ]
    );
    // Each has a poster of its own, and rows to try it with.
    let posters: std::collections::HashSet<_> =
        listed.iter().map(|t| (t["colour"].as_str().unwrap(), t["drawing"].as_str().unwrap())).collect();
    assert_eq!(posters.len(), listed.len());
    assert!(listed.iter().all(|t| t["examples"] == true));
    // What its card is printed from, and whether there is something to look at before it is installed.
    assert_eq!(
        (&listed[0]["colour"], &listed[0]["drawing"], &listed[0]["examples"]),
        (&json!("#ff6a55"), &json!("heart"), &json!(true))
    );
    // The burn tracker is older than covers. The list knows the one its pages are given.
    let burn = &listed[12];
    assert_eq!((&burn["colour"], &burn["drawing"]), (&json!("#ff7a1a"), &json!("flame")));
    assert_eq!(
        (&burn["template"], &burn["key"], &burn["version"], &burn["name"], &burn["pages"], &burn["databases"]),
        (&json!("burn-tracker@v5"), &json!("burn-tracker"), &json!(5), &json!("Burn tracker"), &json!(1), &json!(3))
    );
    // No cap is quoted: the person sets their own.
    assert_eq!(burn["description"], "See monthly spending and renewals. You can change the starting cap.");
    assert!(burn["description"].as_str().is_some_and(|d| !d.is_empty()));
    // Priya can list them, though she cannot install one.
    assert_eq!(
        f.w.ui_as(&f.priya, "templates:list", json!({ "workspaceId": f.s.ws })).unwrap().as_array().unwrap().len(),
        13
    );
    let installed =
        f.w.ui("templates:install", json!({ "workspaceId": f.s.ws, "projectId": f.p, "template": burn["template"] }));
    assert_eq!(installed["template"], "burn-tracker@v5");
    assert!(installed["pages"][0]["id"].is_string(), "{installed}");
}

/// An example's date, "@-3" or "@-3T23:10/@-2T06:50", as the hub writes it out (hub/src/appPages/examples.ts).
fn dated(value: &Value) -> Value {
    let Some(text) = value.as_str().filter(|t| t.starts_with('@')) else { return value.clone() };
    let mut ends = text.split('/').map(|end| {
        let (day, time) = end[1..].split_once('T').map_or((&end[1..], None), |(d, t)| (d, Some(t)));
        let day = jiff::civil::date(2026, 12, 25) + jiff::Span::new().days(day.parse::<i64>().unwrap());
        time.map_or(day.to_string(), |t| format!("{day}T{t}"))
    });
    let mut out = json!({ "start": ends.next() });
    if let Some(end) = ends.next() {
        out["end"] = json!(end);
    }
    out
}

// A template is a promise: it installs with nothing to repair, and the rows it is shown with are rows its tables
// would take.
#[test]
fn every_template_installs_whole_and_its_examples_are_rows_its_tables_would_take() {
    let f = Fixture::new("ui-templates-whole");
    for listed in super::ui_templates::latest_built_in() {
        let name = &listed["template"];
        let shown = f.w.ui("templates:preview", json!({ "workspaceId": f.s.ws, "template": name }));
        let bundle = &shown["bundle"];
        assert_eq!(Some(bundle), super::ui_templates::dressed(name.as_str().unwrap()).as_ref());
        assert_eq!(shown["examples"].is_object(), listed["examples"] == true, "{name}");

        for database in bundle["databases"].as_array().unwrap() {
            let at = format!("{name} {}", database["ref"]);
            let Some(example) = shown["examples"].get(database["ref"].as_str().unwrap()) else { continue };
            let columns: Vec<_> = example["columns"].as_array().unwrap().iter().map(|c| c.as_str().unwrap()).collect();
            let properties = database["properties"].as_array().unwrap();
            for column in &columns {
                let property =
                    properties.iter().find(|p| p["id"] == **column).unwrap_or_else(|| panic!("{at} {column}"));
                assert!(
                    !matches!(property["type"].as_str(), Some("formula" | "rollup")),
                    "{at} works {column} out itself"
                );
            }
            for row in example["rows"].as_array().unwrap() {
                let row = row.as_array().unwrap();
                assert_eq!(row.len(), columns.len(), "{at} {row:?}");
                // A person is a made-up one, and is only ever drawn.
                let values: serde_json::Map<String, Value> = columns
                    .iter()
                    .zip(row)
                    .filter(|(c, v)| !v.is_null() && properties.iter().any(|p| p["id"] == **c && p["type"] != "person"))
                    .map(|(c, v)| ((*c).to_owned(), dated(v)))
                    .collect();
                super::database_values::validate_values(&database["properties"], &json!(values))
                    .unwrap_or_else(|e| panic!("{at} {values:?}: {e:?}"));
            }
        }

        let made = f.w.ui("templates:install", json!({ "workspaceId": f.s.ws, "projectId": f.p, "template": name }));
        for page in made["pages"].as_array().unwrap() {
            let page = f.w.ui("uiPages:get", json!({ "pageId": page["id"] }));
            let broken: Vec<_> = page["bindings"].as_array().unwrap().iter().filter(|b| b["status"] != "ok").collect();
            assert!(broken.is_empty(), "{name}: {broken:?}");
            assert!(!page["bindings"].as_array().unwrap().is_empty(), "{name} reads nothing");
            // It is made with the cover its card shows.
            assert_eq!(
                (&page["spec"]["cover"]["colour"], &page["spec"]["cover"]["drawing"]),
                (&listed["colour"], &listed["drawing"])
            );
        }
    }
    // Someone who is not in the workspace is shown nothing.
    let stranger = Identity { token_identifier: "test|stranger".into(), name: "Stranger".into(), email: String::new() };
    f.w.ui_as(&stranger, "users:ensure", json!({})).unwrap();
    let ask = json!({ "workspaceId": f.s.ws, "template": "health" });
    assert_eq!(f.w.ui_as(&stranger, "templates:preview", ask).unwrap(), Value::Null);
    assert_eq!(f.w.ui("templates:preview", json!({ "workspaceId": f.s.ws, "template": "nope" })), Value::Null);
}

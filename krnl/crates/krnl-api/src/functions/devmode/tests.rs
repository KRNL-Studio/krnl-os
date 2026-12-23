//! Dev mode tests. Frame calls replace /api/devmode/call with the same arguments throughout;
//! HTTP status, headers, embedding HTML and bearer parsing belong to the HTTP unit and are left out.
use super::*;
use crate::functions::world::{person, World};
use crate::Identity;
const APP: &str = "https://app.example.com";
const LOCAL: &str = "http://localhost:5173";
struct Fixture {
    w: World,
    project: String,
    site: String,
    priya: Identity,
    pid: String,
    sam: Identity,
    sid: String,
    client: Identity,
    cid: String,
}
fn pin() -> Value {
    json!({"note":"Save does nothing\nClicked it twice and no toast appeared.","url":format!("{APP}/settings?tab=billing&token=abc123#access_token=xyz"),"target":{"tag":"BUTTON","testId":"save","role":"button","name":"Save","css":["main form > button.primary"],"rect":{"x":10,"y":20,"w":80,"h":32},"point":{"x":0.4,"y":1.7}},"page":{"title":"Settings","viewport":{"w":1440,"h":900,"dpr":2},"scrollY":120,"theme":"dark","userAgent":"Mozilla/5.0 (test)"},"evidence":{"console":[{"level":"error","text":"TypeError: plan is undefined","at":1}],"network":[{"method":"POST","url":"/api/settings","status":500,"ms":182.4,"at":2}],"steps":[{"kind":"click","label":"button \"Save\"","at":3}]},"build":"a1b2c3d","shots":[]})
}
impl Fixture {
    fn new(n: &str) -> Self {
        let w = World::new(n);
        let project =
            w.ok(&w.owner, "projects:create", json!({"workspaceId":w.ws,"name":"ResumeGuru"})).as_str().unwrap().into();
        let (priya, pid) = w.join("priya");
        let (sam, sid) = w.join("sam");
        let client = person("client");
        w.ok(&client, "users:ensure", json!({}));
        let code=w.ok(&w.owner,"rooms:createCode",json!({"workspaceId":w.ws,"projectId":project,"perms":{"chat":"view","issues":"view","docs":"view","boards":"view","agents":"none"}}));
        w.ok(&client, "rooms:enter", json!({"code":code["display"]}));
        let cid = w.app.store.read(|r| r.first(Table::Members, &[("name", json!("Client"))])).unwrap().unwrap()["_id"]
            .as_str()
            .unwrap()
            .into();
        let site = w
            .ok(
                &w.owner,
                "devmode:saveSite",
                json!({"projectId":project,"name":"ResumeGuru app","origins":[APP,format!("{LOCAL}/")]}),
            )
            .as_str()
            .unwrap()
            .into();
        Self { w, project, site, priya, pid, sam, sid, client, cid }
    }
    fn save(&self, who: &Identity, over: Value) -> AppResult<Value> {
        let mut a = json!({"projectId":self.project,"siteId":self.site,"name":"ResumeGuru app","origins":[APP]});
        a.as_object_mut().unwrap().extend(fields(over));
        self.w.call(who, "devmode:saveSite", a)
    }
    fn connect(&self, who: &Identity) -> String {
        self.w.ok(who, "devmode:connect", json!({"siteId":self.site,"origin":APP})).as_str().unwrap().into()
    }
    fn call_at(&self, token: &str, origin: &str, action: &str, a: Value) -> Value {
        let ctx = Ctx::new(&self.w.app, &self.priya);
        let hash = sha256(token);
        let result = if ["hello", "pins"].contains(&action) {
            self.w.app.store.read(|r| Ok(frame_read(&ctx, r, &hash, origin, action, &a))).unwrap()
        } else {
            self.w
                .app
                .store
                .write(|w| frame_write(&ctx, w, &hash, origin, action, &a).map_err(anyhow::Error::from))
                .map_err(crate::rpc::app_error)
        };
        match result {
            Ok(v) => v,
            Err(AppError::App { code, message }) => json!({"error":{"code":code,"message":message}}),
            Err(e) => panic!("{e}"),
        }
    }
    fn call(&self, t: &str, action: &str, a: Value) -> Value {
        self.call_at(t, APP, action, a)
    }
    fn file(&self, t: &str, over: Value) -> Value {
        let mut a = pin();
        a.as_object_mut().unwrap().extend(fields(over));
        self.call(t, "file", a)
    }
    fn issue(&self, filed: &Value) -> Value {
        self.w.ok(&self.w.owner, "issues:get", json!({"issueId":filed["result"]["issueId"]}))["issue"].clone()
    }
    fn pins(&self, who: &Identity, i: &Value) -> Value {
        self.w.ok(who, "devmode:issuePins", json!({"issueId":i["result"]["issueId"]}))
    }
    fn shot(&self, owner: &str, ct: &str, target: &str) -> String {
        self.w.put(Table::Storage,json!({"path":"screenshot","contentType":ct,"size":42,"grant":{"owner":owner,"target":target,"workspace":self.w.ws}}))
    }
    fn row(&self, t: Table, id: &str) -> Doc {
        self.w.app.store.read(|r| r.get(t, id)).unwrap().unwrap()
    }
}
fn message(v: &Value) -> &str {
    text(&v["error"], "message")
}
// TS: hub/convex/devmode.test.ts:82. Frame functions replace HTTP calls; HTTP details are left out.
#[test]
fn member_connects_and_files_screenshots_agents_can_read() {
    let f = Fixture::new("dev-file");
    assert_eq!(
        f.w.ok(&f.priya, "devmode:connectInfo", json!({"siteId":f.site,"origin":APP})),
        json!({"siteId":f.site,"site":"ResumeGuru app","project":"ResumeGuru","origin":APP,"allowed":true,"member":"Priya"})
    );
    let t = f.connect(&f.priya);
    assert!(t.starts_with("krnl_dev_"));
    let h = f.call(&t, "hello", json!({}));
    assert_eq!(h["result"]["me"]["name"], "Priya");
    assert_eq!(h["result"]["site"]["name"], "ResumeGuru app");
    assert_eq!(h["result"]["project"]["name"], "ResumeGuru");
    assert_eq!(h["result"]["canFile"], true);
    assert!(f.call(&t, "upload", json!({}))["result"].as_str().unwrap().contains("/api/storage/upload"));
    let page = f.shot(&f.pid, "image/png", &f.site);
    let element = f.shot(&f.pid, "image/jpeg", &f.site);
    let filed = f.file(&t, json!({"shots":[{"storageId":page,"role":"page"},{"storageId":element,"role":"element"}]}));
    assert!(filed.get("error").is_none(), "{filed}");
    let result = &filed["result"];
    assert!(regex::Regex::new("^[A-Z]+-1$").unwrap().is_match(text(result, "key")), "{result}");
    assert_eq!(result["path"], format!("/w/{}/p/{}/issues/{}", f.w.ws, f.project, text(result, "issueId")));
    let i = f.issue(&filed);
    assert_eq!(i["title"], "Save does nothing");
    assert_eq!(i["labels"], json!(["pin"]));
    assert!(i.get("folderId").is_none());
    let d = text(&i, "description");
    for s in [
        "Clicked it twice and no toast appeared.",
        "button \"Save\"",
        &format!("{APP}/settings?tab=billing&token=redacted)"),
    ] {
        assert!(d.contains(s), "{d}");
    }
    assert!(!d.contains("abc123") && !d.contains("xyz"));
    let on = f.call(&t, "pins", json!({"route":"/settings"}));
    assert_eq!(on["result"].as_array().unwrap().len(), 1);
    assert_eq!(on["result"][0]["key"], result["key"]);
    assert_eq!(on["result"][0]["title"], "Save does nothing");
    assert_eq!(on["result"][0]["status"], "open");
    assert_eq!(on["result"][0]["by"], "Priya");
    assert_eq!(f.call(&t, "pins", json!({"route":"/billing"})), json!({"result":[]}));
    let shown = f.pins(&f.w.owner, &filed);
    let p = &shown["pins"][0];
    assert_eq!(shown["pins"].as_array().unwrap().len(), 1);
    assert_eq!(p["site"], "ResumeGuru app");
    assert_eq!(p["route"], "/settings");
    assert_eq!(p["label"], "button \"Save\"");
    assert_eq!(p["build"], "a1b2c3d");
    assert_eq!(p["by"], "Priya");
    assert_eq!(p["target"]["point"], json!({"x":0.4,"y":1}));
    assert_eq!(p["browser"], "A browser");
    let mut roles: Vec<_> = shown["shots"].as_array().unwrap().iter().map(|s| text(s, "role")).collect();
    roles.sort();
    assert_eq!(roles, ["element", "page"]);
    let mut names: Vec<_> = shown["shots"].as_array().unwrap().iter().map(|s| text(s, "name").to_owned()).collect();
    names.sort();
    assert_eq!(
        names,
        vec![
            format!("{}-element.jpg", text(result, "key").to_lowercase()),
            format!("{}-page.png", text(result, "key").to_lowercase())
        ]
    );
    let key = f.w.ok(&f.w.owner, "keys:create", json!({"workspaceId":f.w.ws,"label":"MacBook"}));
    let hash = sha256(text(&key, "key"));
    let agent_call = |action: &str, a: Value| {
        let ctx = Ctx::new(&f.w.app, &f.w.owner);
        let call =
            super::super::agent_api::Call { token_hash: &hash, agent: "claude@mac", action, args: &a, session: None };
        f.w.app
            .store
            .write(|w| {
                super::super::agent_api::handle_call(&ctx, w, &call, || Ok(()))
                    .map(Visible::into_inner)
                    .map_err(anyhow::Error::from)
            })
            .unwrap()
    };
    agent_call("checkin", json!({}));
    let agent = agent_call("issue", json!({"id":result["key"]}));
    assert_eq!(agent["pins"].as_array().unwrap().len(), 1);
    assert_eq!(agent["pins"][0]["find_by"]["test_id"], "save");
    assert_eq!(agent["pins"][0]["find_by"]["role"], "button");
    assert_eq!(agent["pins"][0]["find_by"]["name"], "Save");
    for (k, v) in [
        ("site", json!("ResumeGuru app")),
        ("element", json!("button \"Save\"")),
        ("viewport", json!("1440x900 at 2x, dark")),
        ("build", json!("a1b2c3d")),
        ("console", json!(["error: TypeError: plan is undefined"])),
        ("requests", json!(["POST /api/settings → 500 in 182 ms"])),
        ("steps", json!(["click: button \"Save\""])),
    ] {
        assert_eq!(agent["pins"][0][k], v);
    }
    assert_eq!(agent["screenshots"].as_array().unwrap().len(), 2);
    assert!(text(&agent["screenshots"][0], "url").starts_with("http"));
    let plain = f.w.ok(&f.priya, "issues:create", json!({"projectId":f.project,"title":"Plain"}));
    let plain = agent_call("issue", json!({"id":plain["key"]}));
    assert!(plain.get("pins").is_none());
    assert!(plain.get("screenshots").is_none());
}
// TS: hub/convex/devmode.test.ts:150. Frame functions replace HTTP calls; nothing else left out.
#[test]
fn site_files_to_its_folder_and_assignee() {
    let f = Fixture::new("dev-place");
    let folder = f.w.ok(&f.w.owner, "folders:create", json!({"projectId":f.project,"name":"QA"}));
    f.save(&f.w.owner, json!({"folderId":folder,"assigneeId":f.pid})).unwrap();
    let t = f.connect(&f.priya);
    let i = f.issue(&f.file(&t, json!({})));
    assert_eq!(i["folderId"], folder);
    assert_eq!(i["assigneeId"], f.pid);
    assert_eq!(
        f.save(&f.priya, json!({})).unwrap_err().to_string(),
        "Only an owner or admin can manage dev mode sites"
    );
    assert_eq!(
        f.w.refused(&f.priya, "devmode:archiveSite", json!({"siteId":f.site})),
        "Only an owner or admin can manage dev mode sites"
    );
    let s = f.w.ok(&f.priya, "devmode:sites", json!({"projectId":f.project}));
    assert_eq!(s["canManage"], false);
    assert_eq!(s["sites"][0]["_id"], f.site);
    assert_eq!(s["sites"][0]["origins"], json!([APP]));
}
// TS: hub/convex/devmode.test.ts:166. Nothing left out.
#[test]
fn sites_are_visible_only_with_issues() {
    let f = Fixture::new("dev-sites");
    let s = f.w.ok(&f.client, "devmode:sites", json!({"projectId":f.project}));
    assert_eq!(s["canManage"], false);
    assert_eq!(s["sites"][0]["_id"], f.site);
    assert_eq!(s["sites"][0]["origins"], json!([APP, LOCAL]));
    assert_eq!(f.w.ok(&f.w.owner, "devmode:sites", json!({"projectId":f.project}))["canManage"], true);
    let code=f.w.ok(&f.w.owner,"rooms:createCode",json!({"workspaceId":f.w.ws,"projectId":f.project,"perms":{"chat":"view","issues":"none","docs":"view","boards":"view","agents":"none"}}));
    let blind = person("blind");
    f.w.ok(&blind, "users:ensure", json!({}));
    f.w.ok(&blind, "rooms:enter", json!({"code":code["display"]}));
    assert_eq!(f.w.ok(&blind, "devmode:sites", json!({"projectId":f.project})), json!({"sites":[],"canManage":false}));
}
// TS: hub/convex/devmode.test.ts:178. Nothing left out.
#[test]
fn http_is_only_for_loopback() {
    for u in [LOCAL, "http://app.localhost:3000", "http://admin.localhost:3000", "http://a.b.localhost", APP] {
        assert_eq!(clean_origin(u).as_deref(), Some(u));
    }
    for u in [
        "http://localhost.evil.com",
        "http://evillocalhost:3000",
        "http://app.localhost.example.com",
        "http://.localhost",
        "http://app.example.com",
    ] {
        assert_eq!(clean_origin(u), None);
    }
}
// TS: hub/convex/devmode.test.ts:188. Frame functions replace HTTP calls; nothing else left out.
#[test]
fn subdomains_of_localhost_can_connect() {
    let f = Fixture::new("dev-local");
    let s=f.w.ok(&f.w.owner,"devmode:saveSite",json!({"projectId":f.project,"name":"Subdomains","origins":["http://app.localhost:3000","http://admin.localhost:3000"]}));
    let t = f.w.ok(&f.priya, "devmode:connect", json!({"siteId":s,"origin":"http://app.localhost:3000"}));
    assert!(f.call_at(t.as_str().unwrap(), "http://app.localhost:3000", "hello", json!({})).get("result").is_some());
    assert!(f
        .save(&f.w.owner, json!({"origins":["http://app.localhost.example.com"]}))
        .unwrap_err()
        .to_string()
        .contains("is not an origin"));
}
// TS: hub/convex/devmode.test.ts:196. frameSite replaces frame HTTP; headers and HTML are left out for that unit.
#[test]
fn origins_and_tokens_are_exact() {
    let f = Fixture::new("dev-origins");
    for bad in [
        "http://app.example.com",
        "https://app.example.com/path",
        "https://user:pw@app.example.com",
        "app.example.com",
        "javascript:alert(1)",
    ] {
        assert_eq!(
            f.save(&f.w.owner, json!({"origins":[bad]})).unwrap_err().to_string(),
            format!("{bad} is not an origin. Use https://host, or http://localhost:port on this machine.")
        );
    }
    assert_eq!(
        f.save(&f.w.owner, json!({"origins":[" "]})).unwrap_err().to_string(),
        "Add the address the site runs at"
    );
    let copy = f.w.refused(
        &f.w.owner,
        "devmode:saveSite",
        json!({"projectId":f.project,"name":"Copy","origins":[format!("{APP}/")]}),
    );
    assert_eq!(copy, format!("{APP} is already on ResumeGuru app"));
    f.save(&f.w.owner, json!({"origins":[APP,LOCAL,"https://staging.example.com"]})).unwrap();
    let frame = f.w.app.store.read(|r| Ok(frame_site(r, &f.site).unwrap())).unwrap();
    assert_eq!(frame["origins"], json!([APP, LOCAL, "https://staging.example.com"]));
    assert_eq!(frame["name"], "ResumeGuru app");
    assert_eq!(f.w.app.store.read(|r| Ok(frame_site(r, "nonsense").unwrap())).unwrap(), Value::Null);
    assert_eq!(
        f.w.ok(&f.priya, "devmode:connectInfo", json!({"siteId":f.site,"origin":"https://evil.example.com"})),
        Value::Null
    );
    assert_eq!(
        f.w.refused(&f.priya, "devmode:connect", json!({"siteId":f.site,"origin":"https://evil.example.com"})),
        "Dev mode is not set up for that address"
    );
    let t = f.w.ok(&f.priya, "devmode:connect", json!({"siteId":f.site,"origin":LOCAL}));
    let t = t.as_str().unwrap();
    assert!(f.call_at(t, LOCAL, "hello", json!({})).get("result").is_some());
    for a in ["hello", "file"] {
        assert_eq!(f.call(t, a, pin()), signed_out());
    }
    for t in ["krnl_dev_madeup", "not-a-dev-token"] {
        assert_eq!(f.call_at(t, LOCAL, "hello", json!({})), signed_out());
    }
    f.save(&f.w.owner, json!({})).unwrap();
    assert_eq!(f.call_at(t, LOCAL, "hello", json!({})), signed_out());
    assert_eq!(f.w.app.store.read(|r| Ok(frame_site(r, &f.site).unwrap())).unwrap()["origins"], json!([APP]));
}
// TS: hub/convex/devmode.test.ts:235. Frame functions replace HTTP calls; nothing else left out.
#[test]
fn a_guest_of_another_project_cannot_read_the_site_or_project_name() {
    let f = Fixture::new("dev-private");
    let other = f.w.ok(&f.w.owner, "projects:create", json!({"workspaceId":f.w.ws,"name":"Private"}));
    let site = f.w.ok(&f.w.owner, "devmode:saveSite", json!({"projectId":other,"name":"Private app","origins":[APP]}));
    let args = json!({"siteId":site,"origin":APP});
    assert_eq!(f.w.ok(&f.w.owner, "devmode:connectInfo", args.clone())["site"], "Private app");
    assert_eq!(f.w.ok(&f.client, "devmode:connectInfo", args), Value::Null);
}

#[test]
fn access_is_rechecked_on_every_frame_call() {
    let f = Fixture::new("dev-access");
    assert_eq!(f.w.ok(&f.client, "devmode:connectInfo", json!({"siteId":f.site,"origin":APP}))["allowed"], false);
    assert_eq!(
        f.w.refused(&f.client, "devmode:connect", json!({"siteId":f.site,"origin":APP})),
        "You need edit access to issues where this site files them"
    );
    let stranger = person("stranger");
    f.w.ok(&stranger, "users:ensure", json!({}));
    assert_eq!(f.w.ok(&stranger, "devmode:connectInfo", json!({"siteId":f.site,"origin":APP})), Value::Null);
    assert!(f.w.call(&stranger, "devmode:connect", json!({"siteId":f.site,"origin":APP})).is_err());
    let t = f.connect(&f.priya);
    f.w.ok(
        &f.w.owner,
        "members:setAccess",
        json!({"memberId":f.pid,"perms":{"chat":"edit","issues":"view","docs":"edit","boards":"edit","agents":"none"}}),
    );
    assert_eq!(f.call(&t, "hello", json!({}))["result"]["canFile"], false);
    for a in ["file", "upload"] {
        assert_eq!(f.call(&t, a, pin()), forbidden("You can see pins here but not add them"));
    }
    f.w.ok(&f.w.owner, "members:remove", json!({"memberId":f.pid}));
    assert_eq!(f.call(&t, "hello", json!({})), signed_out());
    let sam = f.connect(&f.sam);
    assert!(f.file(&sam, json!({})).get("result").is_some());
}
// TS: hub/convex/devmode.test.ts:262. Frame functions replace HTTP calls; nothing else left out.
#[test]
fn pins_obey_issue_access_and_status() {
    let f = Fixture::new("dev-visibility");
    let p = f.connect(&f.priya);
    let s = f.connect(&f.sam);
    let open = f.file(&p, json!({"note":"Open one"}));
    let secret = f.file(&p, json!({"note":"Secret one"}));
    let dropped = f.file(&p, json!({"note":"Dropped one"}));
    let hr = f.w.ok(&f.w.owner, "folders:create", json!({"projectId":f.project,"name":"HR"}));
    f.w.ok(&f.w.owner, "folders:setAccess", json!({"folderId":hr,"members":[f.pid]}));
    f.w.ok(&f.w.owner, "folders:file", json!({"kind":"issue","id":secret["result"]["issueId"],"folderId":hr}));
    for (i, status) in [(&dropped, "canceled"), (&open, "in_progress")] {
        f.w.ok(&f.priya, "issues:update", json!({"issueId":i["result"]["issueId"],"status":status}));
    }
    let titles = |t: &str| {
        let v = f.call(t, "pins", json!({"route":"/settings"}));
        let mut a: Vec<_> = v["result"].as_array().unwrap().iter().map(|p| text(p, "title").to_owned()).collect();
        a.sort();
        a
    };
    assert_eq!(titles(&p), vec!["Open one", "Secret one"]);
    assert_eq!(titles(&s), vec!["Open one"]);
    assert_eq!(f.call(&s, "pins", json!({"route":"/settings"}))["result"][0]["status"], "working");
    assert_eq!(f.pins(&f.sam, &secret)["pins"], json!([]));
    assert_eq!(f.pins(&f.priya, &secret)["pins"].as_array().unwrap().len(), 1);
}
// TS: hub/convex/devmode.test.ts:287. frameSite replaces frame HTTP; status and headers are left out.
#[test]
fn disconnect_rate_limit_and_archive_stop_connections() {
    let f = Fixture::new("dev-disconnect");
    let first = f.connect(&f.priya);
    assert_eq!(f.call(&first, "disconnect", json!({})), json!({"result":null}));
    let c =
        f.w.app
            .store
            .read(|r| r.first(Table::SiteConnections, &[("tokenHash", json!(sha256(&first)))]))
            .unwrap()
            .unwrap();
    assert!(c["revokedAt"].is_u64(), "{}", c["revokedAt"]);
    assert_eq!(f.call(&first, "hello", json!({})), signed_out());
    let mut t = first;
    for _ in 0..9 {
        t = f.connect(&f.priya);
    }
    assert_eq!(
        f.w.refused(&f.priya, "devmode:connect", json!({"siteId":f.site,"origin":APP})),
        "Too many connections. Wait a minute and try again."
    );
    assert!(f.call(&t, "hello", json!({})).get("result").is_some());
    f.w.ok(&f.w.owner, "devmode:archiveSite", json!({"siteId":f.site}));
    assert_eq!(f.call(&t, "hello", json!({})), signed_out());
    assert_eq!(f.w.app.store.read(|r| Ok(frame_site(r, &f.site).unwrap())).unwrap(), Value::Null);
    assert_eq!(f.w.ok(&f.priya, "devmode:connectInfo", json!({"siteId":f.site,"origin":APP})), Value::Null);
}
// TS: hub/convex/devmode.test.ts:306. Frame functions replace HTTP calls; nothing else left out.
#[test]
fn oldest_connections_make_way_at_twenty() {
    let f = Fixture::new("dev-twenty");
    let t = f.connect(&f.priya);
    for i in 0..25 {
        f.w.put(Table::SiteConnections,json!({"workspaceId":f.w.ws,"siteId":f.site,"memberId":f.pid,"origin":APP,"tokenHash":format!("old-{i}"),"expiresAt":now_ms()+60000.0}));
    }
    let new = f.connect(&f.priya);
    let n = f
        .w
        .app
        .store
        .read(|r| {
            Ok(take(r.scan(Table::SiteConnections, &[], Order::Asc, None)?, 100, |c| !truthy(c.get("revokedAt"))).len())
        })
        .unwrap();
    assert_eq!(n, 20);
    // Clock readings are stored whole, as Date.now() gives them.
    let old =
        f.w.app.store.read(|r| r.first(Table::SiteConnections, &[("tokenHash", json!("old-0"))])).unwrap().unwrap();
    assert!(old["revokedAt"].is_u64(), "{}", old["revokedAt"]);
    let made =
        f.w.app
            .store
            .read(|r| r.first(Table::SiteConnections, &[("tokenHash", json!(sha256(&new)))]))
            .unwrap()
            .unwrap();
    assert!(made["expiresAt"].is_u64(), "{}", made["expiresAt"]);
    assert_eq!(f.call(&t, "hello", json!({})), signed_out());
    assert!(f.call(&new, "hello", json!({})).get("result").is_some());
}
// TS: hub/convex/devmode.test.ts:320. Frame functions replace HTTP; nothing else left out.
#[test]
fn screenshots_are_fresh_owned_valid_and_single_use() {
    let f = Fixture::new("dev-shots");
    let t = f.connect(&f.priya);
    let other = f.w.ok(
        &f.w.owner,
        "devmode:saveSite",
        json!({"projectId":f.project,"name":"Marketing site","origins":["https://example.com"]}),
    );
    let file = |s: Value| f.file(&t, json!({"shots":s}));
    for storage in [f.shot(&f.w.me, "image/png", &f.site), f.shot(&f.pid, "image/png", other.as_str().unwrap())] {
        assert_eq!(
            message(&file(json!([{"storageId":storage,"role":"page"}]))),
            "That screenshot was not uploaded for this site"
        );
    }
    let pdf = f.shot(&f.pid, "application/pdf", &f.site);
    assert_eq!(
        message(&file(json!([{"storageId":pdf,"role":"page"}]))),
        "Screenshots are PNG, JPEG or WebP, up to 8 MB"
    );
    assert_eq!(message(&file(json!([{"storageId":"nonsense","role":"page"}]))), "No such screenshot. Upload it again.");
    let three: Vec<_> = (0..3).map(|_| json!({"storageId":f.shot(&f.pid,"image/png",&f.site),"role":"page"})).collect();
    assert_eq!(message(&file(json!(three))), "At most two screenshots a pin");
    let old = f.shot(&f.pid, "image/png", &f.site);
    f.w.backdate(Table::Storage, &old, 7200000.0);
    assert_eq!(message(&file(json!([{"storageId":old,"role":"page"}]))), "That screenshot is too old. Take it again.");
    let used = f.shot(&f.pid, "image/png", &f.site);
    let shots = json!([{"storageId":used,"role":"page"}]);
    assert!(file(shots.clone()).get("result").is_some());
    assert_eq!(message(&file(shots)), "That screenshot belongs to something else");
    let board = f.w.ok(&f.w.owner, "boards:create", json!({"workspaceId":f.w.ws,"projectId":f.project,"name":"Flow"}));
    assert_eq!(
        f.w.refused(
            &f.w.owner,
            "boards:addMedia",
            json!({"boardId":board,"name":format!("{}.png","a".repeat(40)),"storageId":used})
        ),
        "This file belongs to another attachment"
    );
    // An agent placing it on a board is refused before anything could delete it.
    let key = sha256("devmode-shots-agent-key");
    f.w.put(
        Table::ApiKeys,
        json!({"workspaceId":f.w.ws,"label":"MacBook","tokenHash":key,"hint":"key0",
        "perms":crate::access::Perms::ALL_EDIT,"createdBy":f.w.me,"revoked":false}),
    );
    let nobody = Identity { token_identifier: String::new(), name: String::new(), email: String::new() };
    let ctx = Ctx::new(&f.w.app, &nobody);
    let agent = |action: &str, a: Value| {
        let call =
            super::super::agent_api::Call { token_hash: &key, agent: "claude@mac", action, args: &a, session: None };
        f.w.app
            .store
            .write(|w| Ok(super::super::agent_api::handle_call(&ctx, w, &call, || Ok(())).map(Visible::into_inner)))
            .unwrap()
    };
    agent("checkin", json!({})).unwrap();
    let agent_board = agent("board_create", json!({"name":"Agent flow","cards":[{"title":"A"}]})).unwrap();
    assert_eq!(
        agent("board_image", json!({"id":agent_board["id"],"storageId":used})).unwrap_err().to_string(),
        "That upload belongs to a document or an issue"
    );
    assert!(!f.row(Table::Storage, &used).is_empty());
}
// TS: hub/convex/devmode.test.ts:359. Frame functions replace HTTP calls; nothing else left out.
#[test]
fn malformed_offsite_and_empty_pins_are_refused() {
    let f = Fixture::new("dev-shape");
    let t = f.connect(&f.priya);
    for (over, why) in [
        (json!({"note":"   "}), "Say what is wrong"),
        (json!({"url":"https://evil.example.com/settings"}), "The pin is not on this site"),
        (json!({"target":{"tag":"div"}}), "That pin is not in the expected shape"),
        (json!({"evidence":{"console":"everything","network":[],"steps":[]}}), "That pin is not in the expected shape"),
    ] {
        assert_eq!(message(&f.file(&t, over)), why);
    }
    assert_eq!(
        message(&f.call(&t, "file", json!({"note":"Only a note"}))),
        "Send { note, url, target, page, evidence, shots }"
    );
    assert_eq!(f.call(&t, "launch", json!({})), unknown());
    let mut a = pin();
    a["note"] = json!("x".repeat(500));
    a["target"]["name"] = json!("y".repeat(1000));
    a["target"]["css"] = json!(vec!["div"; 10]);
    assert!(f.call(&t, "file", a).get("result").is_some());
}
// TS: hub/convex/devmode.test.ts:374. Nothing left out.
#[test]
fn browser_names() {
    for (ua,want) in [("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36","Chrome 141 on macOS"),("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1","Safari 18 on iOS"),("Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:140.0) Gecko/20100101 Firefox/140.0","Firefox 140 on Windows"),("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36 Edg/141.0.0.0","Edge 141 on Windows"),("curl/8.0","A browser")]{assert_eq!(browser_of(ua),want);}
}
// The version is the first `Version/` in the agent, even when a later one is what made it Safari.
#[test]
fn a_safari_version_is_the_first_one_named() {
    assert_eq!(browser_of("Version/1x Version/2.0 Safari"), "Safari 1");
}
// TS: hub/convex/devmode.test.ts:382. Nothing left out.
#[test]
fn titles_use_the_written_line_or_first_sentence() {
    for (given, note, want) in [
        (Some("  Save   does nothing "), "whatever the note says", "Save does nothing"),
        (Some("Two\nlines here"), "note", "Two lines here"),
        (
            Some(""),
            "The Save button does nothing. I clicked it twice and no toast appeared.",
            "The Save button does nothing",
        ),
        (None, "Why does Save do nothing? It fails with a 500.", "Why does Save do nothing?"),
        (Some("   "), "Save does nothing\nThe request fails with a 500. Nothing is shown.", "Save does nothing"),
        (Some(""), "\n\n  Leading blank lines are skipped. Then more.", "Leading blank lines are skipped"),
        (Some(""), "Total shows 1.5 instead of 2 on the invoice", "Total shows 1.5 instead of 2 on the invoice"),
        (Some(""), "e.g. the total is wrong on mobile", "e.g. the total is wrong on mobile"),
        (Some(""), "...", "..."),
        (Some(""), "   ", ""),
    ] {
        assert_eq!(pin_title(given, note), want);
    }
}
// TS: hub/convex/devmode.test.ts:399. Nothing left out.
#[test]
fn titles_cut_at_whole_words_and_do_not_split_emoji() {
    assert_eq!(TITLE_MAX, 120);
    let sentence="The billing page takes far too long to load the invoice list for accounts with many invoices because it fetches every single page first";
    for s in [pin_title(Some(""), sentence), pin_title(Some(sentence), "note")] {
        assert!(crate::functions::js::js_len(&s) <= 120);
        assert!(sentence.starts_with(&s));
        assert_eq!(sentence.as_bytes()[s.len()], b' ');
    }
    let exact = format!("{} {}", "a".repeat(59), "b".repeat(60));
    assert_eq!(pin_title(None, &exact), exact);
    assert_eq!(pin_title(None, &format!("{exact} more words")), exact);
    assert_eq!(pin_title(None, &format!("{}, {}", "a".repeat(59), "b".repeat(70))), "a".repeat(59));
    assert_eq!(pin_title(None, &"x".repeat(300)), "x".repeat(120));
    assert_eq!(pin_title(None, &format!("x{}", "😀".repeat(100))), format!("x{}", "😀".repeat(59)));
}
// TS: hub/convex/devmode.test.ts:421. Nothing left out. The best of three runs counts, so a busy machine pausing the
// test once does not fail it, while a pattern that backtracks takes seconds every time.
#[test]
fn long_notes_and_titles_take_linear_time() {
    let n = 200000;
    for (name, title, note) in [
        ("full stops in the note", None, format!("{}x", ".".repeat(n))),
        ("full stops in the title", Some(format!("{}x", ".".repeat(n))), "note".into()),
        ("commas and spaces", Some(format!("{}x", ", ".repeat(n / 2))), "note".into()),
        ("short sentences", None, "a. ".repeat(n / 3)),
    ] {
        let took = (0..3)
            .map(|_| {
                let start = std::time::Instant::now();
                pin_title(title.as_deref(), &note);
                start.elapsed()
            })
            .min()
            .unwrap();
        assert!(took.as_millis() < 500, "{name}: {took:?}");
    }
}
// TS: hub/convex/devmode.test.ts:437. Frame functions replace HTTP calls; nothing else left out.
#[test]
fn filed_titles_keep_the_whole_note() {
    let f = Fixture::new("dev-titles");
    let t = f.connect(&f.priya);
    let note = "Save does nothing when the plan is Pro. I clicked it twice and no toast appeared.";
    let written = f.issue(&f.file(&t, json!({"title":"Save fails on Pro","note":note})));
    assert_eq!(written["title"], "Save fails on Pro");
    assert!(
        text(&written, "description").contains(note) && text(&written, "description").contains("Pinned in dev mode on")
    );
    for a in [json!({"title":"","note":note}), json!({"title":"   ","note":note}), json!({"note":note})] {
        let i = f.issue(&f.file(&t, a));
        assert_eq!(i["title"], "Save does nothing when the plan is Pro");
        assert!(text(&i, "description").contains(note));
    }
    let long =
        format!("{}and then loses what I wrote.", "The settings page keeps reloading itself while I type ".repeat(4));
    let i = f.issue(&f.file(&t, json!({"note":long})));
    let title = text(&i, "title");
    assert!(crate::functions::js::js_len(title) <= 120 && long.starts_with(title));
    assert_eq!(long.as_bytes()[title.len()], b' ');
    assert!(text(&i, "description").contains(&long));
    assert_eq!(message(&f.file(&t, json!({"title":42}))), "That pin is not in the expected shape");
}
// TS: hub/convex/devmode.test.ts:473. Frame functions replace HTTP calls; nothing else left out.
#[test]
fn default_priority_is_managed_only_by_admins() {
    let f = Fixture::new("dev-priority");
    let t = f.connect(&f.priya);
    let site = || f.w.ok(&f.w.owner, "devmode:sites", json!({"projectId":f.project}))["sites"][0].clone();
    assert!(site().get("priority").is_none());
    assert_eq!(f.issue(&f.file(&t, json!({})))["priority"], 0);
    f.save(&f.w.owner, json!({"priority":2})).unwrap();
    assert_eq!(site()["priority"], 2);
    assert_eq!(f.issue(&f.file(&t, json!({})))["priority"], 2);
    assert_eq!(
        f.save(&f.priya, json!({"priority":1})).unwrap_err().to_string(),
        "Only an owner or admin can manage dev mode sites"
    );
    assert_eq!(
        f.w.refused(
            &f.priya,
            "devmode:saveSite",
            json!({"projectId":f.project,"name":"Mine","origins":["https://mine.example.com"],"priority":1})
        ),
        "Only an owner or admin can manage dev mode sites"
    );
    assert_eq!(site()["priority"], 2);
    assert_eq!(f.issue(&f.file(&t, json!({})))["priority"], 2);
    assert_eq!(
        f.w.ok(&f.w.owner, "devmode:sites", json!({"projectId":f.project}))["sites"].as_array().unwrap().len(),
        1
    );
    for n in [5.0, -1.0, 1.5] {
        assert_eq!(
            f.save(&f.w.owner, json!({"priority":n})).unwrap_err().to_string(),
            "Priority must be a whole number from 0 (none) to 4 (low)"
        );
        assert_eq!(site()["priority"], 2);
    }
    f.save(&f.w.owner, json!({})).unwrap();
    assert!(site().get("priority").is_none());
    assert_eq!(f.issue(&f.file(&t, json!({})))["priority"], 0);
}
// TS: hub/convex/leave.test.ts:149. Only dev mode revocation is ported; keys, runs, MCP, messages and room codes belong to their own tests.
#[test]
fn leaving_revokes_dev_mode_connections() {
    let f = Fixture::new("dev-leave");
    let p = f.connect(&f.priya);
    let s = f.connect(&f.sam);
    assert_eq!(f.call(&p, "hello", json!({}))["result"]["me"]["name"], "Priya");
    f.w.ok(&f.priya, "members:leave", json!({"workspaceId":f.w.ws}));
    assert_eq!(f.call(&p, "hello", json!({})), signed_out());
    assert!(f.call(&s, "hello", json!({})).get("result").is_some());
    let c =
        f.w.app.store.read(|r| r.first(Table::SiteConnections, &[("tokenHash", json!(sha256(&p)))])).unwrap().unwrap();
    assert!(c["revokedAt"].is_u64(), "{}", c["revokedAt"]);
}
// TS: hub/convex/leave.test.ts:220. Only dev mode is ported; old API keys and MCP sign-ins are left to their units.
#[test]
fn rejoining_does_not_restore_dev_mode_connection() {
    let f = Fixture::new("dev-rejoin");
    let p = f.connect(&f.priya);
    f.w.ok(&f.priya, "members:leave", json!({"workspaceId":f.w.ws}));
    let code = f.w.ok(&f.w.owner, "rooms:createCode", json!({"workspaceId":f.w.ws}));
    assert_eq!(f.w.ok(&f.priya, "rooms:enter", json!({"code":code["display"]}))["ok"], true);
    assert_eq!(f.row(Table::Members, &f.pid)["role"], "member");
    assert_eq!(f.call(&p, "hello", json!({})), signed_out());
}
// TS: hub/convex/leave.test.ts:238. Only dev mode is ported; API key, member-list and MCP assertions are left to their units.
#[test]
fn removing_revokes_dev_mode_connections() {
    let f = Fixture::new("dev-remove");
    let t = f.connect(&f.sam);
    for id in [&f.pid, &f.sid] {
        f.w.ok(&f.w.owner, "members:remove", json!({"memberId":id}));
    }
    assert_eq!(f.call(&t, "hello", json!({})), signed_out());
    let c =
        f.w.app.store.read(|r| r.first(Table::SiteConnections, &[("tokenHash", json!(sha256(&t)))])).unwrap().unwrap();
    assert!(c.contains_key("revokedAt"));
}
#[test]
fn site_refusals_are_literal_and_ordered() {
    let f = Fixture::new("dev-refusals");
    assert_eq!(f.save(&f.w.owner, json!({"name":"  "})).unwrap_err().to_string(), "Give the site a name");
    let origins: Vec<_> = (0..21).map(|i| format!("https://{i}.example.com")).collect();
    assert_eq!(
        f.save(&f.w.owner, json!({"origins":origins})).unwrap_err().to_string(),
        "A site can have at most 20 addresses"
    );
    f.w.patch(Table::Members, &f.cid, json!({"removed":true}));
    assert_eq!(
        f.save(&f.w.owner, json!({"assigneeId":f.cid})).unwrap_err().to_string(),
        "That person or agent cannot see issues where this site files them"
    );
    let other = f.w.ok(&f.w.owner, "projects:create", json!({"workspaceId":f.w.ws,"name":"Other"}));
    assert_eq!(f.save(&f.w.owner, json!({"projectId":other})).unwrap_err().to_string(), "No such site");
    f.w.ok(&f.w.owner, "devmode:archiveSite", json!({"siteId":f.site}));
    assert_eq!(f.save(&f.w.owner, json!({})).unwrap_err().to_string(), "No such site");
    let gone = krnl_core::id::new_id(Table::Sites);
    assert_eq!(f.w.refused(&f.w.owner, "devmode:archiveSite", json!({"siteId":gone})), "No such site");
    f.w.patch(Table::Projects, &f.project, json!({"deletingAt":now_ms()}));
    assert_eq!(f.save(&f.w.owner, json!({"priority":5})).unwrap_err().to_string(), "No such project");
}
#[test]
fn frame_pass_refusals_and_budgets() {
    let f = Fixture::new("dev-pass");
    // Exercise the production entry point without spending any of Priya's passes.
    let sam = f.connect(&f.sam);
    let ctx = Ctx::new(&f.w.app, &f.sam);
    let pass = |origin: &str| {
        f.w.app.store.write(|w| frame_pass(&ctx, w, &sha256(&sam), origin).map_err(anyhow::Error::from)).unwrap()
    };
    assert_eq!(pass(LOCAL), signed_out());
    assert_eq!(pass(APP), json!({"result":{"member":f.sid,"site":f.site,"origin":APP}}));
    let last_use = |token: &str| {
        let c =
            f.w.app
                .store
                .read(|r| r.first(Table::SiteConnections, &[("tokenHash", json!(sha256(token)))]))
                .unwrap()
                .unwrap();
        c["lastUsedAt"].as_u64().expect("lastUsedAt must be an integer")
    };
    assert!(last_use(&sam) > 0);

    let t = f.connect(&f.priya);
    // A pass returns every two seconds. Exercise all 30 calls in one instant.
    let ctx = Ctx::new(&f.w.app, &f.priya);
    let at = 1_800_000_000_000_u64;
    let pass = |token: &str| {
        f.w.app
            .store
            .write(|w| frame_pass_with_clock(&ctx, w, &sha256(token), APP, || at as f64).map_err(anyhow::Error::from))
            .unwrap()
    };
    assert_eq!(pass("madeup"), signed_out());
    let p = pass(&t);
    assert_eq!(p, json!({"result":{"member":f.pid,"site":f.site,"origin":APP}}));
    assert_eq!(last_use(&t), at);
    for _ in 1..30 {
        assert!(pass(&t).get("result").is_some());
    }
    let p = pass(&t);
    assert_eq!(message(&p), "Too many passes in a minute. Wait a moment.");
    assert_eq!(p["error"]["code"], "rate_limited");
    assert!(p["retryAfter"].as_f64().unwrap() > 0.0);
    f.w.ok(
        &f.w.owner,
        "members:setAccess",
        json!({"memberId":f.pid,"perms":{"chat":"view","issues":"view","docs":"view","boards":"view","agents":"none"}}),
    );
    assert_eq!(pass(&t), forbidden("You can see pins here but not test as other accounts"));
}
// TS: hub/convex/devmode.ts:397,453-455,574-575. An unknown read, an oversize screenshot refused inside the
// mutation (so its devmodeFile turn rolls back with it), and a refusal once the member's 30 are spent.
#[test]
fn frame_file_budget_unknown_reads_and_oversize_screenshot() {
    let f = Fixture::new("dev-budget");
    let t = f.connect(&f.priya);
    let ctx = Ctx::new(&f.w.app, &f.priya);
    assert_eq!(
        f.w.app.store.read(|r| Ok(frame_read(&ctx, r, &sha256(&t), APP, "unknown", &json!({})).unwrap())).unwrap(),
        unknown()
    );
    let shot = f.shot(&f.pid, "image/webp", &f.site);
    f.w.patch(Table::Storage, &shot, json!({"size":SHOT_MAX_BYTES+1.0}));
    assert_eq!(
        message(&f.file(&t, json!({"shots":[{"storageId":shot,"role":"page"}]}))),
        "Screenshots are PNG, JPEG or WebP, up to 8 MB"
    );
    // The refused pin took nothing from the budget: all 30 are still there. Spent here rather than by filing
    // 30 pins, which on a slow machine take long enough for the bucket to fill again.
    let left =
        f.w.app
            .store
            .write(|w| {
                let mut left = 0;
                while limit(w, &DEVMODE_FILE, &f.pid, 1.0, now_ms())?.is_ok() {
                    left += 1;
                }
                Ok(left)
            })
            .unwrap();
    assert_eq!(left, 30);
    let r = f.file(&t, json!({}));
    assert_eq!(message(&r), "Too many pins in a minute. Wait a moment.");
    assert_eq!(r["error"]["code"], "rate_limited");
    assert!(r["retryAfter"].as_f64().unwrap() > 0.0);
}
#[test]
fn pins_keep_their_project() {
    let f = Fixture::new("dev-pinned-move");
    let t = f.connect(&f.priya);
    let filed = f.file(&t, json!({}));
    let other = f.w.ok(&f.w.owner, "projects:create", json!({"workspaceId":f.w.ws,"name":"Other"}));
    let moved =
        f.w.ok(&f.w.owner, "issueBulk:move", json!({"issueIds":[filed["result"]["issueId"]],"projectId":other}));
    assert!(moved.to_string().contains("it was pinned on a site, which stays in its project"), "{moved}");
    assert_eq!(f.issue(&filed)["projectId"], f.project);
}
#[test]
fn signing_keys_parse_and_validate_the_first_public_point() {
    use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
    use p256::{elliptic_curve::sec1::ToSec1Point, SecretKey};
    use pass::devmode_keys;
    let sk = SecretKey::from_slice(&[1; 32]).unwrap();
    let point = sk.public_key().to_sec1_point(false);
    let good = json!({"kty":"EC","crv":"P-256","kid":"first","d":URL_SAFE_NO_PAD.encode(sk.to_bytes()),"x":URL_SAFE_NO_PAD.encode(point.x().unwrap()),"y":URL_SAFE_NO_PAD.encode(point.y().unwrap())});
    for raw in [good.clone(), json!([good.clone()]), json!({"keys":[good.clone()]})] {
        let k = devmode_keys(Some(&raw.to_string())).unwrap().unwrap();
        assert_eq!(k.signing.0, "first");
        assert_eq!(
            k.jwks,
            json!({"keys":[{"kty":"EC","crv":"P-256","kid":"first","x":good["x"],"y":good["y"],"alg":"ES256","use":"sig"}]})
        );
    }
    for raw in [None, Some(""), Some("  ")] {
        assert!(devmode_keys(raw).unwrap().is_none());
    }
    let error = |raw: &str| devmode_keys(Some(raw)).err().unwrap().0;
    assert_eq!(error("{"), "ATLAS_DEVMODE_KEYS is not JSON");
    assert_eq!(error("[]"), "ATLAS_DEVMODE_KEYS has no keys");
    assert_eq!(error("{}"), "ATLAS_DEVMODE_KEYS key 1 is not an ES256 (P-256) private key");
    let mut bad = good.clone();
    bad.as_object_mut().unwrap().remove("kid");
    assert_eq!(error(&bad.to_string()), "ATLAS_DEVMODE_KEYS key 1 has no kid");
    assert_eq!(error(&json!([good.clone(), good.clone()]).to_string()), "ATLAS_DEVMODE_KEYS has two keys named first");
    let mut bad = good.clone();
    bad["x"] = json!(URL_SAFE_NO_PAD.encode([0; 32]));
    assert_eq!(error(&bad.to_string()), "Invalid keyData");
    bad = good.clone();
    bad["d"] = json!("!");
    assert_eq!(error(&bad.to_string()), "Invalid keyData");
    let mut second = good.clone();
    second["kid"] = json!("second");
    second["d"] = json!("not imported");
    let keys = devmode_keys(Some(&json!([good, second]).to_string())).unwrap().unwrap();
    assert_eq!(keys.jwks["keys"][0]["kid"], "first");
    assert_eq!(keys.jwks["keys"][1]["kid"], "second");
}
#[test]
fn pin_bounds_urls_and_issue_text_follow_javascript() {
    assert_eq!(clean_origin(" https://EXAMPLE.com:443/ "), Some("https://example.com".into()));
    for bad in ["https://a.test/a", "https://a.test/?q=x", "https://a.test/#x", "https://u:p@a.test", "ftp://localhost"]
    {
        assert_eq!(clean_origin(bad), None);
    }
    assert_eq!(
        clean_url("https://u:p@app.example.com/x?token=1&token=2&a=hello%20world&sessionId=3#route", APP),
        Some("https://app.example.com/x?token=redacted&a=hello+world&sessionId=redacted#route".into())
    );
    assert_eq!(clean_url("https://evil.test/", APP), None);
    // Only ASCII case folds, as in JavaScript's /i: a long s and a Kelvin sign name no secret.
    for left in [
        format!("{APP}/x?%C5%BFecret=1"),
        format!("{APP}/x?%E2%84%AAey=1"),
        format!("{APP}/x?%C5%BFecret=1&%E2%84%AAey=1"),
    ] {
        assert_eq!(clean_url(&left, APP), Some(left.clone()));
    }
    assert_eq!(
        clean_url(&format!("{APP}/x?SECRET=1&%C5%BFecret=2"), APP),
        Some(format!("{APP}/x?SECRET=redacted&%C5%BFecret=2"))
    );
    let mut p = pin();
    p["target"]["tag"] = json!("BUTTON".repeat(20));
    p["target"]["css"] = json!(vec!["x".repeat(600); 10]);
    p["target"]["rect"]["x"] = json!(-1.2345);
    p["target"]["point"]["x"] = json!(-5);
    p["evidence"]["console"] =
        json!((0..30).map(|at| json!({"level":"error","text":"x".repeat(600),"at":at})).collect::<Vec<_>>());
    let c = clean_pin(&p);
    assert_eq!(text(&c["target"], "tag").len(), 40);
    assert_eq!(c["target"]["css"].as_array().unwrap().len(), 3);
    assert_eq!(c["target"]["css"][0].as_str().unwrap().len(), 500);
    assert_eq!(c["target"]["rect"]["x"], json!(-1.234));
    assert_eq!(c["target"]["point"]["x"], 0);
    assert_eq!(c["evidence"]["console"].as_array().unwrap().len(), 20);
    assert_eq!(c["evidence"]["console"][0]["at"], 10);
    let (title, description) = pin_issue(
        &json!({"note":"   "}),
        &json!({"target":{"tag":"div","css":["`thing`"]},"page":{"title":"[Page]"}}),
        "https://a.test/",
        "/",
    );
    assert_eq!(title, "Something on /");
    assert_eq!(description, "Pinned in dev mode on [Page (/)](https://a.test/), at `'thing'`.");
}
// TS rounds with Math.round(n * 1000) / 1000, so 1e308 becomes Infinity and a small negative -0. The point is
// clamped to 0 to 1; the rest is kept as today's engine keeps a number JSON cannot hold, in Convex's
// `$float` form, which the app's client decodes back to Infinity or -0.
#[test]
fn huge_and_tiny_coordinates_are_kept_as_today_and_never_panic() {
    let mut p = pin();
    p["target"]["rect"] = json!({"x":1e308,"y":-1e308,"w":-0.0001,"h":32});
    p["target"]["point"] = json!({"x":1e308,"y":-1e308});
    p["page"]["scrollY"] = json!(1e308);
    p["page"]["viewport"]["w"] = json!(1e308);
    p["evidence"]["network"][0]["ms"] = json!(1e308);
    let c = clean_pin(&p);
    let (inf, minus_inf, minus_zero) =
        (json!({"$float":"AAAAAAAA8H8="}), json!({"$float":"AAAAAAAA8P8="}), json!({"$float":"AAAAAAAAAIA="}));
    assert_eq!(c["target"]["rect"], json!({"x":inf,"y":minus_inf,"w":minus_zero,"h":32}));
    assert_eq!(c["target"]["point"], json!({"x":1,"y":0}));
    assert_eq!(c["page"]["scrollY"], inf);
    assert_eq!(number_in(&inf), Some(f64::INFINITY));
    assert!(number_in(&minus_zero).is_some_and(|n| n == 0.0 && n.is_sign_negative()));
    assert_eq!(engine_number(-1.234), json!(-1.234));
    let f = Fixture::new("dev-huge");
    let t = f.connect(&f.priya);
    let filed = f.file(&t, json!({"target":p["target"],"page":p["page"],"evidence":p["evidence"]}));
    assert!(filed.get("result").is_some(), "{filed}");
    let shown = f.pins(&f.w.owner, &filed);
    assert_eq!(shown["pins"][0]["target"]["rect"]["x"], inf);
    assert_eq!(shown["pins"][0]["target"]["point"], json!({"x":1,"y":0}));
    let (agent, _) = agent_issue(&f, &filed["result"]["key"]);
    assert_eq!(agent["pins"][0]["viewport"], "Infinityx900 at 2x, dark");
    assert_eq!(agent["pins"][0]["requests"], json!(["POST /api/settings → 500 in Infinity ms"]));
}
/// The `issue` an agent reads through the dispatcher with a new workspace key, and that key's hash.
fn agent_issue(f: &Fixture, key: &Value) -> (Value, String) {
    use super::super::agent_dispatch::{dispatch, Dispatch, Reply};
    let made = f.w.ok(&f.w.owner, "keys:create", json!({"workspaceId":f.w.ws,"label":"MacBook"}));
    let hash = sha256(text(&made, "key"));
    let args = json!({"id":key});
    let read = dispatch(
        &f.w.app,
        &Dispatch {
            token_hash: &hash,
            agent: "claude@mac",
            action: "issue",
            args: &args,
            arg_keys: vec!["id".into()],
            grant_token_hash: None,
            session: None,
        },
    );
    let Reply::Result(agent) = read else { panic!("{read:?}") };
    (agent, hash)
}
#[test]
fn project_purge_removes_sites_connections_pins_and_screenshots() {
    use super::super::purge::{purge, Options, Root, RootKind};
    let f = Fixture::new("dev-purge");
    let t = f.connect(&f.priya);
    let shot = f.shot(&f.pid, "image/png", &f.site);
    let filed = f.file(&t, json!({"shots":[{"storageId":shot,"role":"page"}]}));
    assert!(filed.get("result").is_some());
    f.w.app
        .store
        .write(|w| {
            purge(
                w,
                &Root { kind: RootKind::Project, id: f.project.clone() },
                Options { by: Some(f.w.me.clone()), deletion_id: None },
            )
            .map_err(anyhow::Error::from)
        })
        .unwrap();
    for table in [Table::Sites, Table::SiteConnections, Table::Pins, Table::IssueMedia] {
        assert!(f.w.app.store.read(|r| r.first(table, &[])).unwrap().is_none(), "{}", table.name());
    }
    assert!(f.w.app.store.read(|r| r.get(Table::Storage, &shot)).unwrap().is_none());
}
// An agent reads an issue as no one: its screenshot links carry the credential the dispatcher verified,
// so they download for that agent (TS: runtime.ts:1536 puts root.credential in every link), and that
// credential opens nothing in another workspace.
#[tokio::test]
async fn an_agents_screenshot_links_download_with_its_credential() {
    use crate::storage::{StorageContext, StorageCredential, UploadRecord};
    use axum::{body::Body, extract::State, http::StatusCode};
    let f = Fixture::new("dev-agent-shot");
    let stored = |owner: &str, ws: &str, bytes: &[u8], grant: Option<UploadGrant>| -> String {
        let path = new_secret("shot-");
        f.w.app
            .store
            .write(|w| {
                storage::put_bytes(w, &path, bytes)?;
                storage::record_upload(
                    w,
                    &UploadRecord {
                        path: path.clone(),
                        store: "postgres".into(),
                        key: path.clone(),
                        workspace_id: ws.into(),
                        owner: owner.into(),
                        size: bytes.len() as u64,
                        sha256: String::new(),
                        content_type: Some("image/png".into()),
                        grant: grant.clone(),
                    },
                )
            })
            .unwrap()
    };
    let grant = UploadGrant { target: f.site.clone(), owner: f.pid.clone(), workspace: f.w.ws.clone() };
    let shot = stored(&f.pid, &f.w.ws, b"\x89PNG pixels", Some(grant));
    let t = f.connect(&f.priya);
    let filed = f.file(&t, json!({"shots":[{"storageId":shot,"role":"page"}]}));
    let (agent, hash) = agent_issue(&f, &filed["result"]["key"]);
    let url = text(&agent["screenshots"][0], "url").to_owned();
    let get = |url: String| {
        let app = f.w.app.clone();
        async move {
            let at = url.find("/api/").map_or(url.as_str(), |i| &url[i..]).to_owned();
            let req = axum::extract::Request::builder().uri(at).body(Body::empty()).unwrap();
            let answer = storage::serve_file(State(app), req).await;
            let status = answer.status();
            (status, axum::body::to_bytes(answer.into_body(), usize::MAX).await.unwrap().to_vec())
        }
    };
    assert_eq!(get(url).await, (StatusCode::OK, b"\x89PNG pixels".to_vec()));
    let outsider = person("outsider");
    f.w.ok(&outsider, "users:ensure", json!({}));
    let foreign = f.w.ok(&outsider, "workspaces:create", json!({"name":"Foreign"})).as_str().unwrap().to_owned();
    let them =
        f.w.ok(&outsider, "workspaces:get", json!({"workspaceId":foreign}))["me"]["_id"].as_str().unwrap().to_owned();
    let page = f.w.put(
        Table::Docs,
        json!({"workspaceId":foreign,"title":"Foreign","markdown":"","createdBy":them,"updatedBy":them,"updatedAt":now_ms(),"archived":false}),
    );
    let theirs = stored(&them, &foreign, b"foreign bytes", None);
    f.w.ok(&outsider, "filesAccess:attach", json!({"docId":page,"storageId":theirs,"name":"theirs.png"}));
    let path = f.row(Table::Storage, &theirs)["path"].as_str().unwrap().to_owned();
    let link = |context: StorageContext| storage::public_url(&f.w.app, &path, Some(&theirs), Some(&context));
    assert_eq!(get(link(storage::context_for(&outsider))).await, (StatusCode::OK, b"foreign bytes".to_vec()));
    let credential =
        StorageCredential { token_hash: hash.clone(), agent: "claude@mac".into(), mcp: false, grant: None };
    let (status, _) = get(link(StorageContext { identity: None, credential: Some(credential) })).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
}
// An imported issue's screenshot waits in importedRows beside its file's kept `_storage` row and bytes, as a
// page's docMedia does, until KOB-181 moves both into storage. Until then the issue's page shows its pin
// without the shot, and purging the issue takes the kept claim and the file it alone held.
#[test]
fn an_imported_screenshot_waits_beside_its_file_and_goes_with_its_issue() {
    use super::super::purge::{purge, Options, Root, RootKind};
    use krnl_core::id::new_id;
    use krnl_store::rusqlite::params;
    let f = Fixture::new("dev-kept-shot");
    let t = f.connect(&f.priya);
    let filed = f.file(&t, json!({}));
    let other = f.file(&t, json!({}));
    let issue = text(&filed["result"], "issueId").to_owned();
    let (alone, shared) = (new_id(Table::Storage), new_id(Table::Storage));
    let kept = [
        ("issueMedia", new_id(Table::IssueMedia), json!({"issueId":issue,"storageId":alone,"role":"page"})),
        ("issueMedia", new_id(Table::IssueMedia), json!({"issueId":issue,"storageId":shared,"role":"element"})),
        ("issueMedia", new_id(Table::IssueMedia), json!({"issueId":other["result"]["issueId"],"storageId":alone})),
        ("docMedia", new_id(Table::DocMedia), json!({"docId":"kept","storageId":shared})),
    ];
    let other_claim = kept[2].1.clone();
    f.w.app
        .store
        .write(|w| {
            for (tbl, id, doc) in &kept {
                w.conn().execute(
                    "insert into importedRows (id, tbl, created, doc, workspaceId) values (?1, ?2, 1.0, ?3, ?4)",
                    params![id, tbl, doc.to_string(), f.w.ws],
                )?;
            }
            for file in [&alone, &shared] {
                w.conn().execute(
                    "insert into importedRows (id, tbl, created, doc, workspaceId) values (?1, '_storage', 1.0, '{}', ?2)",
                    params![file, f.w.ws],
                )?;
                w.conn().execute(
                    "insert into importedFiles (id, workspaceId, contentType, size, sha256, content) values (?1, ?2, 'image/png', 3, '', x'010203')",
                    params![file, f.w.ws],
                )?;
            }
            Ok(())
        })
        .unwrap();
    let shown = f.pins(&f.w.owner, &filed);
    assert_eq!(shown["pins"].as_array().unwrap().len(), 1);
    assert_eq!(shown["shots"], json!([]));
    let left = |sql: &str| -> Vec<String> {
        f.w.app
            .store
            .read(|r| {
                let mut stmt = r.conn().prepare(sql)?;
                let ids = stmt.query_map([], |row| row.get(0))?.collect::<Result<Vec<String>, _>>()?;
                Ok(ids)
            })
            .unwrap()
    };
    let purge_issue = |id: &str| {
        f.w.app
            .store
            .write(|w| {
                purge(
                    w,
                    &Root { kind: RootKind::Issue, id: id.to_owned() },
                    Options { by: Some(f.w.me.clone()), deletion_id: None },
                )
                .map_err(anyhow::Error::from)
            })
            .unwrap()
    };
    purge_issue(&issue);
    let mut rows = left("select id from importedRows where tbl = '_storage' or tbl like '%Media'");
    rows.sort();
    let mut want = vec![other_claim, kept[3].1.clone(), alone.clone(), shared.clone()];
    want.sort();
    // The other issue still claims `alone`, and the kept page still claims `shared`: both files stay.
    assert_eq!(rows, want);
    assert_eq!(left("select id from importedFiles").len(), 2);
    purge_issue(text(&other["result"], "issueId"));
    assert!(left("select id from importedRows where tbl = 'issueMedia'").is_empty());
    assert_eq!(left("select id from importedFiles"), vec![shared.clone()]);
    assert_eq!(left("select id from importedRows where tbl = '_storage'"), vec![shared]);
}
#[test]
fn public_registry_leaves_frame_calls_internal() {
    use super::super::find;
    for (name, kind) in [
        ("sites", "query"),
        ("signing", "query"),
        ("saveSite", "mutation"),
        ("archiveSite", "mutation"),
        ("connectInfo", "query"),
        ("connect", "mutation"),
        ("issuePins", "query"),
    ] {
        assert!(find(&format!("devmode:{name}"), kind).is_some());
    }
    for name in ["frameSite", "frameRead", "framePass", "frameWrite"] {
        for kind in ["query", "mutation", "action"] {
            assert!(find(&format!("devmode:{name}"), kind).is_none());
        }
    }
}

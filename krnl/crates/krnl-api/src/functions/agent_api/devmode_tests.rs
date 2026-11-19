//! Agent decisions for dev mode sites.
use super::tests::{sha256, World};
use crate::access::DECIDE_IN_A_RUN;
use crate::functions::{devmode, now_ms};
use crate::{rpc::Ctx, Identity};
use krnl_core::Table;
use serde_json::{json, Value};
const BOT: &str = "codex@mac";
// TS: hub/convex/agentDecisions.test.ts:280. Nothing left out.
#[test]
fn agents_manage_sites_as_device_owner_never_in_runs() {
    let w = World::new("dev-agent");
    let s = w.studio("KRNL");
    let vale = w.project(&s, "Vale");
    w.ui("folders:create", json!({"projectId":vale,"name":"Feedback"}));
    let code = w.ui("rooms:createCode", json!({"workspaceId":s.ws}));
    let priya = Identity { token_identifier: "local|Priya".into(), name: "Priya".into(), email: String::new() };
    w.ui_as(&priya, "users:ensure", json!({})).unwrap();
    w.ui_as(&priya, "rooms:enter", json!({"code":code["display"]})).unwrap();
    let pid = w.member(&s, "Priya");
    let (kid, k) = w.key(&s, "MacBook");
    let (pk, p) = w.key(&s, "ThinkPad");
    w.patch(Table::ApiKeys, &pk, json!({"createdBy":pid}));
    let ok = |a, args| w.ok(&k, BOT, a, args);
    let no = |a, args| w.call(&k, BOT, a, args).unwrap_err().to_string();
    let made = ok(
        "devmode_site_save",
        json!({"project":"Vale","name":"Staging","origins":["https://staging.vale.example/","http://localhost:5173"],"folder":"Feedback","assignee":"Priya","priority":2}),
    );
    let id = made["id"].clone();
    assert_eq!(
        made,
        json!({"id":id,"name":"Staging","origins":["https://staging.vale.example","http://localhost:5173"],"folder":"Feedback","assignee":"Priya","priority":2})
    );
    let ui = w.ui("devmode:sites", json!({"projectId":vale}));
    assert_eq!(ui["sites"][0]["_id"], id);
    assert_eq!(ui["sites"][0]["name"], "Staging");
    assert_eq!(ui["sites"][0]["priority"], 2);
    assert_eq!(
        ok("devmode_site_save", json!({"project":"Vale","site":"staging","name":"Staging site","assignee":null})),
        json!({"id":id,"name":"Staging site","origins":["https://staging.vale.example","http://localhost:5173"],"folder":"Feedback","priority":2})
    );
    assert_eq!(
        no("devmode_site_save", json!({"project":"Vale","name":"Copy","origins":["https://staging.vale.example"]})),
        "https://staging.vale.example is already on Staging site"
    );
    assert_eq!(
        no("devmode_site_save", json!({"project":"Vale","name":"Bad","origins":["ftp://x"]})),
        "ftp://x is not an origin. Use https://host, or http://localhost:port on this machine."
    );
    assert_eq!(
        no("devmode_site_save", json!({"project":"Vale","name":"Bare"})),
        "Give origins: the addresses the site runs at"
    );
    let list = w.ok(&p, "claude@pad", "devmode_sites", json!({"project":"Vale"}));
    assert_eq!(list["canManage"], false);
    assert_eq!(list["sites"][0]["name"], "Staging site");
    assert_eq!(
        w.call(&p, "claude@pad", "devmode_site_remove", json!({"project":"Vale","site":id})).unwrap_err().to_string(),
        "Only an owner or admin can manage dev mode sites"
    );
    let run = sha256("devmode-agent-run");
    w.put(Table::Runs,json!({"workspaceId":s.ws,"agentId":w.member(&s,BOT),"deviceKeyId":kid,"requestedBy":s.owner,"starterId":s.owner,"tokenHash":run,"status":"running","heartbeatAt":now_ms()}));
    assert_eq!(w.ok(&run, BOT, "devmode_sites", json!({"project":"Vale"}))["canManage"], false);
    assert_eq!(
        w.call(&run, BOT, "devmode_site_remove", json!({"project":"Vale","site":"Staging site"}))
            .unwrap_err()
            .to_string(),
        DECIDE_IN_A_RUN
    );
    assert_eq!(
        ok("devmode_site_remove", json!({"project":"Vale","site":"Staging site"})),
        json!({"ok":true,"removed":"Staging site"})
    );
    assert_eq!(w.ui("devmode:sites", json!({"projectId":vale}))["sites"], json!([]));
    assert_eq!(
        no("devmode_site_remove", json!({"project":"Vale","site":"Staging site"})),
        "No dev mode site \"Staging site\" in this project. devmode_sites lists them."
    );
}
#[test]
fn agent_arguments_refuse_bad_shapes_and_clear_fields() {
    let w = World::new("dev-agent-args");
    let s = w.studio("KRNL");
    w.project(&s, "Vale");
    let (_, k) = w.key(&s, "Mac");
    let no = |a: Value| w.call(&k, BOT, "devmode_site_save", a).unwrap_err().to_string();
    for (a, m) in [
        (json!({"project":"Vale"}), "Give the site a name"),
        (
            json!({"project":"Vale","name":"S","origins":null}),
            "origins must be a list of addresses, like [\"https://staging.example.com\"]",
        ),
        (json!({"project":"Vale","name":null}), "name must be text"),
    ] {
        assert_eq!(no(a), m);
    }
    assert_eq!(
        no(json!({"project":"Vale","name":"S","origins":vec!["https://a.test";51]})),
        "origins has 51 items; the limit is 50"
    );
    let made = w.ok(
        &k,
        BOT,
        "devmode_site_save",
        json!({"project":"Vale","name":"S","origins":["https://a.test"],"priority":2}),
    );
    let saved = w.ok(
        &k,
        BOT,
        "devmode_site_save",
        json!({"project":"Vale","site":made["id"],"folder":null,"assignee":null,"priority":null}),
    );
    assert_eq!(saved, json!({"id":made["id"],"name":"S","origins":["https://a.test"]}));
}
#[test]
fn issue_action_reads_the_ported_pins() {
    let w = World::new("dev-agent-issue");
    let s = w.studio("KRNL");
    let p = w.project(&s, "Vale");
    let site = w.ui("devmode:saveSite", json!({"projectId":p,"name":"App","origins":["https://a.test"]}));
    let issue = w.ui("issues:create", json!({"projectId":p,"title":"Pinned"}));
    w.put(Table::Pins,json!({"workspaceId":s.ws,"projectId":p,"siteId":site,"issueId":issue["id"],"createdBy":s.owner,"url":"https://a.test/","route":"/","target":{"tag":"button","name":"Save","css":["#save"]},"page":{"viewport":{"w":100,"h":200,"dpr":1},"userAgent":""},"evidence":{"console":[],"network":[],"steps":[]}}));
    let (_, key) = w.key(&s, "Mac");
    let read = w.ok(&key, BOT, "issue", json!({"id":issue["id"]}));
    assert_eq!(read["pins"][0]["element"], "button \"Save\"");
    assert_eq!(read["pins"][0]["find_by"]["css"], json!(["#save"]));
    assert_eq!(read["screenshots"], json!([]));
    let ctx = Ctx::new(&w.app, &w.app.identity);
    let result = w
        .app
        .store
        .read(|r| {
            let i = r.get(Table::Issues, issue["id"].as_str().unwrap())?.unwrap();
            Ok(devmode::pins_for_agent(&ctx, r, &i).unwrap())
        })
        .unwrap();
    assert_eq!(read["pins"], result["pins"]);
}

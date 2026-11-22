//! Tests ported from hub/convex/databaseForms.test.ts, and the form parts of databaseDataBugs.test.ts,
//! hub/tests/tenant-isolation.test.ts and hub/tests/membership-gate.test.ts.
//!
//! The public page (hub/convex/databaseFormHttp.ts) is not in the core. Where a test goes through it, `post`
//! calls what the page calls, in its order and each in a transaction of its own (`publicForm`, then `trap`,
//! or `attempt` and `submit`), and answers the status the page would. Its HTML, headers, body parsing and
//! Turnstile check are the page's own and are left out.
use super::*;
use crate::functions::database_form_limits::{held, rate_of};
use crate::functions::database_values::valid_email;
use crate::functions::now_ms;
use crate::functions::world::{person, World};
use crate::Identity;

const HOUR: f64 = 60.0 * 60.0 * 1000.0;

fn loopback_link(token: &str) -> FormLink<'_> {
    FormLink { token, workspace: None }
}

struct Fixture {
    w: World,
    db: String,
    form: String,
}

fn fixture(name: &str) -> Fixture {
    let w = World::new(name);
    let db = w.ok(
        &w.owner,
        "databases:create",
        json!({
            "workspaceId": w.ws, "name": "Private pipeline", "properties": [
                {"id":"title","name":"Name","type":"title"}, {"id":"email","name":"Email","type":"email"},
                {"id":"status","name":"Status","type":"select","settings":{"options":[{"id":"new","name":"New","color":"blue"}]}}
            ]
        }),
    );
    let db = db.as_str().unwrap().to_owned();
    let form = w.ok(
        &w.owner,
        "databaseForms:save",
        json!({
            "databaseId": db, "name": "Contact us",
            "fields": [
                {"propertyId":"title","label":"Your name","help":"Tell us your name","required":true},
                {"propertyId":"email","label":"Email address","help":"","required":true}
            ],
            "defaults": {"status":"new"}, "thankYou": "We will be in touch."
        }),
    );
    Fixture { w, db, form: form.as_str().unwrap().to_owned() }
}

/// What the public page answered: its status, and the errors, the redirect or the thank-you it showed.
#[derive(Debug)]
struct Posted {
    status: u16,
    shown: Value,
}

impl Fixture {
    fn with_db(&self, more: Value) -> Value {
        let mut a = fields(more);
        a.insert("databaseId".into(), json!(self.db));
        Value::Object(a)
    }
    fn ui(&self, path: &str, more: Value) -> Value {
        self.w.ok(&self.w.owner, path, self.with_db(more))
    }
    fn refused(&self, path: &str, more: Value) -> String {
        self.w.refused(&self.w.owner, path, self.with_db(more))
    }
    fn forms(&self) -> Vec<Value> {
        self.ui("databaseForms:list", json!({})).as_array().unwrap().clone()
    }
    fn form(&self) -> Value {
        self.forms()[0].clone()
    }
    fn publish(&self) -> String {
        self.ui("databaseForms:publish", json!({"formId":self.form,"enabled":true}));
        self.form()["token"].as_str().unwrap().to_owned()
    }
    fn count(&self) -> i64 {
        self.ui("databases:get", json!({}))["database"]["rowCount"].as_i64().unwrap()
    }
    fn rows(&self) -> Vec<Value> {
        self.ui("databases:view", json!({"request":{}}))["rows"].as_array().unwrap().clone()
    }
    fn inbox(&self) -> Vec<Value> {
        self.w.ok(&self.w.owner, "inbox:list", json!({"workspaceId":self.w.ws})).as_array().unwrap().clone()
    }
    fn patch_database(&self, v: Value) {
        self.w.patch(Table::Databases, &self.db, v);
    }
    /// An internal call with no one signed in, as the page makes it, in a transaction of its own.
    fn internal(&self, f: impl FnOnce(&Ctx, &Write) -> AppResult<Value>) -> AppResult<Value> {
        let nobody = Identity { token_identifier: String::new(), name: String::new(), email: String::new() };
        let ctx = Ctx::new(&self.w.app, &nobody);
        self.w.app.store.write(|w| f(&ctx, w).map_err(anyhow::Error::from)).map_err(crate::rpc::app_error)
    }
    fn page(&self, token: &str) -> Value {
        let nobody = Identity { token_identifier: String::new(), name: String::new(), email: String::new() };
        let ctx = Ctx::new(&self.w.app, &nobody);
        self.w.app.store.read(|r| public_form(&ctx, r, loopback_link(token)).map_err(anyhow::Error::from)).unwrap()
    }
    fn attempt(&self, token: &str, ip: &str, now: f64) -> Value {
        self.internal(|ctx, w| attempt(ctx, w, Some(ip), loopback_link(token), now)).unwrap()
    }
    fn post(&self, token: &str, body: Value, ip: &str) -> Posted {
        self.post_at(token, body, ip, now_ms())
    }
    /// TS: hub/convex/databaseFormHttp.ts:100 page, for a POST whose body reads as `body`, with no Turnstile keys.
    fn post_at(&self, token: &str, body: Value, ip: &str, now: f64) -> Posted {
        let done = |status, shown| Posted { status, shown };
        let form = self.page(token);
        if form.is_null() {
            return done(404, Value::Null);
        }
        let success = |form: &Value| match form.get("redirect") {
            Some(location) => done(303, location.clone()),
            None => done(200, form["thankYou"].clone()),
        };
        let mut values = body.as_object().cloned().unwrap();
        if values.get("_atlas_contact").is_some_and(|v| v != "") {
            self.internal(|ctx, w| trap(ctx, w, loopback_link(token), now)).unwrap();
            return success(&form);
        }
        values.remove("_atlas_contact");
        values.remove("cf-turnstile-response");
        match self.attempt(token, ip, now).as_str().unwrap() {
            "unavailable" => return done(404, Value::Null),
            "limited" => return done(429, json!("Too many submissions from your network.")),
            _ => {}
        }
        let values = Value::Object(values);
        match self.internal(|ctx, w| submit(ctx, w, loopback_link(token), &values, now)) {
            Ok(r) if r.get("errors").is_some() => done(422, r["errors"].clone()),
            Ok(r) if r.get("invalid").is_some() => done(400, Value::Null),
            Ok(r) if r.get("full").is_some() => done(429, json!("This form has reached its limit for today.")),
            Ok(_) => success(&form),
            Err(AppError::App { code: "not_found", .. }) => done(404, Value::Null),
            Err(_) => done(503, json!("We could not save your response.")),
        }
    }
    /// `anotherForm`: the form changed to these questions, with `status` preset and a daily limit maybe.
    fn another_form(&self, daily_limit: Option<impl Into<Value>>, notes: bool, questions: &[&str]) -> AppResult<Value> {
        if notes {
            self.ui(
                "databases:properties",
                json!({"properties":[
                    {"id":"title","name":"Name","type":"title"}, {"id":"email","name":"Email","type":"email"},
                    {"id":"notes","name":"Notes","type":"text"},
                    {"id":"status","name":"Status","type":"select","settings":{"options":[{"id":"new","name":"New","color":"blue"}]}}
                ]}),
            );
        }
        let fields: Vec<Value> =
            questions.iter().map(|p| json!({"propertyId":p,"label":p,"help":"","required":*p != "notes"})).collect();
        let mut a = json!({"formId":self.form,"name":"Contact us","fields":fields,"defaults":{"status":"new"},"thankYou":"We will be in touch."});
        if let Some(n) = daily_limit {
            a["dailyLimit"] = n.into();
        }
        self.w.call(&self.w.owner, "databaseForms:save", self.with_db(a))
    }
}

// TS: hub/convex/databaseForms.test.ts:54. The page's HTML (aria attributes) is left out; what it is given is
// checked instead.
#[test]
fn public_forms_start_off_expose_only_questions_create_attributed_rows_with_templates_and_notify_watchers() {
    let f = fixture("forms-public");
    assert_eq!(f.form()["enabled"], false);
    let template = f.ui("databaseTemplates:save", json!({"name":"Inbound","values":{"title":"Preset title"}}));
    f.ui("databaseTemplates:configure", json!({"defaultId":template}));
    f.ui("databaseForms:watch", json!({"watching":true}));
    let token = f.publish();
    let page = f.page(&token);
    let shown = page.to_string();
    assert!(shown.contains("Your name"));
    for hidden in ["Private pipeline", "KRNL", "Status", f.db.as_str()] {
        assert!(!shown.contains(hidden), "{hidden} in {shown}");
    }
    assert_eq!(f.post(&token, json!({"title":"Acme","email":"lead@example.com"}), "192.0.2.1").status, 200);
    assert_eq!(f.count(), 1);
    let row = f.rows()[0].clone();
    assert_eq!((&row["values"]["title"], &row["values"]["status"]), (&json!("Acme"), &json!("new")));
    assert!(truthy(row.get("pageId")));
    let actor = f.w.app.store.read(|r| r.get(Table::Members, row["createdBy"].as_str().unwrap())).unwrap().unwrap();
    assert_eq!(actor["name"], "Form: Contact us");
    let history = f.ui("databases:history", json!({"rowId":row["_id"]}))["page"].as_array().unwrap().clone();
    assert!(history.iter().all(|c| c["author"] == "Form: Contact us"));
    assert_eq!(history.len(), 1);
    assert_eq!((&history[0]["kind"], &history[0]["propertyId"]), (&json!("created"), &json!("__created")));
    let notice = f.inbox()[0]["n"].clone();
    assert_eq!((&notice["title"], &notice["kind"]), (&json!("New response to Contact us"), &json!("form_response")));
}

// TS: hub/convex/databaseForms.test.ts:88. Nothing left out.
#[test]
fn responses_to_one_form_are_one_row_in_the_inbox_and_the_badge_counts_it_once() {
    let f = fixture("forms-inbox");
    f.ui("databaseForms:watch", json!({"watching":true}));
    let token = f.publish();
    for name in ["Acme", "Globex", "Initech"] {
        let body = json!({"title":name,"email":format!("{}@example.com", name.to_lowercase())});
        assert_eq!(f.post(&token, body, &format!("192.0.2.{}", name.len())).status, 200);
    }
    // A second form on the same database is its own row.
    let other = f.ui(
        "databaseForms:save",
        json!({"name":"Newsletter","fields":[{"propertyId":"title","label":"Your name","help":"","required":true}],"defaults":{},"thankYou":"Thanks."}),
    );
    f.ui("databaseForms:publish", json!({"formId":other,"enabled":true}));
    let other_token = f.forms().into_iter().find(|x| x["_id"] == other).unwrap()["token"].as_str().unwrap().to_owned();
    assert_eq!(f.post(&other_token, json!({"title":"Umbrella"}), "192.0.2.99").status, 200);
    let items = f.inbox();
    assert_eq!(items.len(), 4);
    assert!(items.iter().all(|i| i["n"]["kind"] == "form_response" && i["source"]["kind"] == "form"));
    assert_eq!(items.iter().filter(|i| i["source"]["name"] == "Contact us").count(), 3);
    let keys: std::collections::HashSet<_> = items.iter().map(|i| i["source"]["key"].to_string()).collect();
    assert_eq!(keys.len(), 2);
    assert_eq!(f.w.ok(&f.w.owner, "inbox:unreadCount", json!({"workspaceId":f.w.ws})), 2);
}

// TS: hub/convex/databaseForms.test.ts:115. Bodies that do not read (an array, null, broken or oversized
// JSON) are refused by the page before it calls the core, so only the trap and a body of 101 answers reach it.
#[test]
fn the_honeypot_is_the_only_silent_success_and_too_many_answers_are_an_error() {
    let f = fixture("forms-honeypot");
    let token = f.publish();
    let thanks = f.post(&token, json!({"title":"Bot","email":"ok@example.com","_atlas_contact":"bot"}), "192.0.2.1");
    assert_eq!((thanks.status, &thanks.shown), (200, &json!("We will be in touch.")));
    let again = f.post(&token, json!({"title":"No","email":"bad","_atlas_contact":"bot"}), "192.0.2.1");
    assert_eq!((again.status, &again.shown), (200, &json!("We will be in touch.")));
    let many: Map<String, Value> = (0..101).map(|i| (format!("q{i}"), json!("x"))).collect();
    let reply = f.post(&token, Value::Object(many), "192.0.2.1");
    assert_eq!(reply.status, 400);
    assert_eq!(f.count(), 0);
}

// TS: hub/convex/databaseForms.test.ts:137. The page's HTML (kept answers, escaping, aria links) is left out;
// the errors it marks are checked. The urlencoded body is given as the page reads it.
#[test]
fn visible_validation_errors_mark_the_answers_and_allow_correction() {
    let f = fixture("forms-validation");
    f.ui(
        "databases:properties",
        json!({"properties":[
            {"id":"title","name":"Private name","type":"title"}, {"id":"email","name":"Private email","type":"email"},
            {"id":"phone","name":"Private phone","type":"phone"},
            {"id":"number","name":"Private budget","type":"number","settings":{"min":10,"max":100}},
            {"id":"status","name":"Private status","type":"select","settings":{"options":[{"id":"new","name":"New","color":"blue"}]}},
            {"id":"notes","name":"Private notes","type":"text"},
            {"id":"multiple","name":"Private interests","type":"multi_select","settings":{"options":[{"id":"live","name":"Live","color":"blue"}]}},
            {"id":"checkbox","name":"Private opt in","type":"checkbox"}
        ]}),
    );
    let questions: Vec<Value> = ["title", "email", "phone", "number", "status", "notes", "multiple", "checkbox"]
        .iter()
        .map(|p| json!({"propertyId":p,"label":format!("Question {p}"),"help":if *p == "phone" {"Include your country code"} else {""},"required":*p == "email"}))
        .collect();
    f.ui(
        "databaseForms:save",
        json!({"formId":f.form,"name":"Contact us","fields":questions,"defaults":{},"thankYou":"Thanks!","redirect":"https://example.com/thanks"}),
    );
    let token = f.publish();
    let answers = json!({"title":"A & B","email":"bad","phone":"call me","number":"101","status":"removed",
        "notes":"</textarea><script>alert(1)</script>","multiple":["live","removed"],"checkbox":true});
    f.ui("databaseForms:watch", json!({"watching":true}));
    let reply = f.post(&token, answers.clone(), "192.0.2.1");
    assert_eq!(reply.status, 422);
    assert_eq!(
        reply.shown,
        json!({"email":"Enter a valid email address.","phone":"Enter a valid phone number.",
               "number":"Enter a number within the allowed range.","status":"Choose an available option.",
               "multiple":"Choose available options."})
    );
    assert!(!f.page(&token).to_string().contains("Private"));
    assert_eq!(f.count(), 0);
    assert!(f.inbox().is_empty());
    let missing = f.post(&token, json!({"title":"Kept answer"}), "192.0.2.1");
    assert_eq!((missing.status, &missing.shown["email"]), (422, &json!("Please answer this question.")));
    let encoded = json!({"title":"Kept","email":"ok@example.com","phone":"bad","number":"12","status":"new",
        "checkbox":"true","_atlas_contact":"","multiple":["live","removed"]});
    let urlencoded = f.post(&token, encoded, "192.0.2.2");
    assert_eq!(urlencoded.status, 422);
    assert_eq!(f.count(), 0);
    let mut good = answers.clone();
    for (k, v) in [
        ("email", json!("ok@example.com")),
        ("phone", json!("+1 202 555 0123")),
        ("number", json!("100")),
        ("status", json!("new")),
        ("multiple", json!(["live"])),
    ] {
        good[k] = v;
    }
    let saved = f.post(&token, good, "192.0.2.1");
    assert_eq!((saved.status, &saved.shown), (303, &json!("https://example.com/thanks")));
    assert_eq!(f.count(), 1);
    assert_eq!(f.inbox().len(), 1);
    let values = f.rows()[0]["values"].clone();
    assert_eq!(values["title"], answers["title"]);
    assert_eq!(values["number"], 100);
    assert_eq!(values["phone"], "+1 202 555 0123");
    assert_eq!(values["multiple"], json!(["live"]));
    assert_eq!(values["checkbox"], true);
    assert_eq!(values["notes"], answers["notes"]);
    // The limit check takes precedence over otherwise recoverable field errors, and says so.
    let now = now_ms();
    for _ in 0..10 {
        f.post_at(&token, json!({"email":"bad"}), "192.0.2.3", now);
    }
    let limited = f.post_at(&token, json!({"email":"bad","title":"Kept on limit"}), "192.0.2.3", now);
    assert_eq!(limited.status, 429);
    assert_eq!(f.count(), 1);
    assert!(!f.page(&token).is_null());
}

// TS: hub/convex/databaseForms.test.ts:259. The page's options (selected, disabled) are left out; the
// choices it is given are checked.
#[test]
fn an_option_removed_after_loading_the_form_is_refused_and_a_current_one_is_taken() {
    let f = fixture("forms-option");
    f.ui(
        "databaseForms:save",
        json!({"formId":f.form,"name":"Contact","fields":[{"propertyId":"status","label":"Interest","help":"","required":true}],"defaults":{},"thankYou":"Thanks"}),
    );
    let token = f.publish();
    assert_eq!(f.page(&token)["fields"][0]["options"], json!([{"id":"new","name":"New"}]));
    let mut properties = f.ui("databases:get", json!({}))["database"]["properties"].clone();
    for p in properties.as_array_mut().unwrap() {
        if p["id"] == "status" {
            p["settings"] = json!({"options":[{"id":"current","name":"Current choice","color":"blue"}]});
        }
    }
    f.ui("databases:properties", json!({"properties":properties}));
    let rejected = f.post(&token, json!({"status":"new","_atlas_contact":""}), "192.0.2.4");
    assert_eq!(rejected.status, 422);
    assert_eq!(f.page(&token)["fields"][0]["options"], json!([{"id":"current","name":"Current choice"}]));
    assert_eq!(f.count(), 0);
    assert_eq!(f.post(&token, json!({"status":"current","_atlas_contact":""}), "192.0.2.4").status, 200);
    assert_eq!(f.count(), 1);
}

// TS: hub/convex/databaseForms.test.ts:291. The refusal's page text is left out.
#[test]
fn persistent_per_ip_and_per_form_limits_refuse_excess_submissions() {
    let f = fixture("forms-limits");
    let token = f.publish();
    let now = now_ms();
    for i in 0..10 {
        assert_eq!(
            f.post_at(&token, json!({"title":format!("Lead {i}"),"email":"ok@example.com"}), "192.0.2.1", now).status,
            200
        );
    }
    let refused = f.post_at(&token, json!({"title":"Lead 10","email":"ok@example.com"}), "192.0.2.1", now);
    assert_eq!(refused.status, 429);
    assert_eq!(f.count(), 10);
    for i in 0..89 {
        assert_eq!(f.attempt(&token, &format!("198.18.0.{i}"), now), "ok");
    }
    assert_eq!(f.attempt(&token, "198.18.1.1", now), "limited");
}

// TS: hub/convex/databaseForms.test.ts:307. Nothing left out.
#[test]
fn a_form_disabled_while_a_submission_is_in_flight_saves_nothing_and_says_so() {
    let f = fixture("forms-disabled");
    let token = f.publish();
    f.ui("databaseForms:publish", json!({"formId":f.form,"enabled":false}));
    assert_eq!(f.attempt(&token, "198.18.1.2", now_ms()), "unavailable");
    let values = json!({"title":"Late","email":"ok@example.com"});
    let e = f.internal(|ctx, w| submit(ctx, w, loopback_link(&token), &values, now_ms())).unwrap_err();
    assert_eq!(e.to_string(), "This form is no longer available");
    assert_eq!(f.post(&token, values.clone(), "192.0.2.1").status, 404);
    assert_eq!(f.count(), 0);
}

// TS: hub/convex/databaseForms.test.ts:318. The page text is left out.
#[test]
fn a_full_database_shows_a_retryable_error_never_the_thank_you() {
    let f = fixture("forms-full-database");
    let token = f.publish();
    f.patch_database(json!({"rowCount":50_000}));
    let failed = f.post(&token, json!({"title":"Kept for retry","email":"ok@example.com"}), "192.0.2.1");
    assert_eq!(failed.status, 503);
    assert_eq!(f.count(), 50_000);
    f.patch_database(json!({"rowCount":0}));
    assert_eq!(f.post(&token, json!({"title":"Kept for retry","email":"ok@example.com"}), "192.0.2.1").status, 200);
    assert_eq!(f.count(), 1);
}

// TS: hub/convex/databaseForms.test.ts:333. Nothing left out.
#[test]
fn disabled_regenerated_and_deleted_links_stop_immediately_and_redirects_are_validated() {
    let f = fixture("forms-links");
    let token = f.publish();
    f.ui("databaseForms:publish", json!({"formId":f.form,"enabled":false}));
    assert_eq!(f.post(&token, json!({"title":"No","email":"ok@example.com"}), "192.0.2.1").status, 404);
    f.ui("databaseForms:publish", json!({"formId":f.form,"enabled":true,"regenerate":true}));
    assert!(f.page(&token).is_null());
    let current = f.form()["token"].as_str().unwrap().to_owned();
    assert_ne!(current, token);
    assert_eq!(current.len(), 64);
    f.ui(
        "databaseForms:save",
        json!({"formId":f.form,"name":"Contact us","fields":f.form()["fields"],"defaults":{"status":"new"},"thankYou":"Thanks","redirect":"https://example.com/thanks"}),
    );
    let saved = f.post(&current, json!({"title":"Yes","email":"ok@example.com"}), "192.0.2.1");
    assert_eq!((saved.status, &saved.shown), (303, &json!("https://example.com/thanks")));
    let e = f.refused(
        "databaseForms:save",
        json!({"formId":f.form,"name":"Bad","fields":[],"defaults":{},"thankYou":"","redirect":"javascript:alert(1)"}),
    );
    assert_eq!(e, "Use an http or https redirect");
    f.ui("databaseForms:remove", json!({"formId":f.form}));
    assert!(f.page(&current).is_null());
    assert_eq!(f.count(), 1);
}

// TS: hub/convex/databaseForms.test.ts:368. Nothing left out.
#[test]
fn all_form_writes_enforce_docs_access_database_ids_and_human_only_publication() {
    let f = fixture("forms-access");
    let stranger = person("stranger");
    f.w.ok(&stranger, "users:ensure", json!({}));
    let (viewer, viewer_id) = f.w.join("viewer");
    let grant = f.w.app.store.read(|r| r.first(Table::Grants, &[("memberId", json!(viewer_id))])).unwrap().unwrap();
    let view = json!({"docs":"view","chat":"none","issues":"none","boards":"none","agents":"none"});
    f.w.patch(Table::Grants, str_of(&grant, "_id"), json!({"perms":view}));
    let key = f.w.ok(&f.w.owner, "keys:create", json!({"workspaceId":f.w.ws,"label":"Form publisher test"}));
    let agent = person("agent");
    let agent_user = f.w.put(Table::Users, json!({"tokenIdentifier":agent.token_identifier,"name":"Agent"}));
    let agent_id = f.w.put(
        Table::Members,
        json!({"workspaceId":f.w.ws,"userId":agent_user,"name":"Agent","kind":"agent","role":"owner",
               "agent":{"runtime":"local","createdBy":f.w.me,"keyId":key["id"]}}),
    );
    let edit = json!({"docs":"edit","chat":"none","issues":"none","boards":"none","agents":"none"});
    f.w.put(Table::Grants, json!({"workspaceId":f.w.ws,"memberId":agent_id,"perms":edit}));
    for actor in [&stranger, &viewer] {
        for (path, more) in [
            ("databaseForms:save", json!({"name":"Denied","fields":[],"defaults":{},"thankYou":""})),
            ("databaseForms:publish", json!({"formId":f.form,"enabled":true})),
            ("databaseForms:remove", json!({"formId":f.form})),
        ] {
            assert!(f.w.call(actor, path, f.with_db(more)).is_err(), "{path}");
        }
    }
    assert!(f.w.call(&stranger, "databaseForms:list", f.with_db(json!({}))).is_err());
    assert!(f.w.call(&stranger, "databaseForms:watch", f.with_db(json!({"watching":true}))).is_err());
    f.w.ok(&viewer, "databaseForms:watch", f.with_db(json!({"watching":true})));
    assert_eq!(f.w.ok(&viewer, "databaseForms:watching", f.with_db(json!({}))), true);
    let e = f.w.refused(&agent, "databaseForms:publish", f.with_db(json!({"formId":f.form,"enabled":true})));
    assert_eq!(e, "Only a person can publish a form");
    let other = f.w.ok(&f.w.owner, "databases:create", json!({"workspaceId":f.w.ws,"name":"Other"}));
    let e =
        f.w.refused(&f.w.owner, "databaseForms:publish", json!({"databaseId":other,"formId":f.form,"enabled":true}));
    assert_eq!(e, "No such form");
    assert_eq!(f.form()["enabled"], false);
}

// TS: hub/convex/databaseForms.test.ts:425. The page's headers and escaping are left out: the label it is
// given is the label as saved, and the page escapes it.
#[test]
fn a_public_form_revokes_with_its_publishers_access() {
    let f = fixture("forms-revoke");
    let token = f.publish();
    let original = f.form();
    let fields: Vec<Value> = original["fields"]
        .as_array()
        .unwrap()
        .iter()
        .map(|q| {
            let mut q = q.clone();
            q["label"] = json!("<script> text");
            q
        })
        .collect();
    f.ui(
        "databaseForms:save",
        json!({"formId":f.form,"name":"<Contact>","fields":fields,"defaults":original["defaults"],"thankYou":"Thanks"}),
    );
    let page = f.page(&token);
    assert_eq!((&page["name"], &page["fields"][0]["label"]), (&json!("<Contact>"), &json!("<script> text")));
    assert!(page.get("defaults").is_none());
    let project = f.w.ok(&f.w.owner, "projects:create", json!({"workspaceId":f.w.ws,"name":"Sales"}));
    let folder = f.w.ok(&f.w.owner, "folders:create", json!({"projectId":project,"name":"Private"}));
    f.patch_database(json!({"projectId":project,"folderId":folder}));
    f.w.patch(Table::Members, &f.w.me, json!({"removed":true}));
    assert!(f.page(&token).is_null());
}

// TS: hub/convex/databaseForms.test.ts:494. Nothing left out.
#[test]
fn an_answer_to_a_question_the_form_no_longer_has_is_dropped() {
    let f = fixture("forms-dropped");
    let token = f.publish();
    let reply =
        f.post(&token, json!({"title":"Acme","email":"lead@example.com","phone":"123","status":"hacked"}), "192.0.2.1");
    assert_eq!((reply.status, &reply.shown), (200, &json!("We will be in touch.")));
    assert_eq!(f.count(), 1);
    let values = f.rows()[0]["values"].clone();
    assert_eq!((&values["title"], &values["status"]), (&json!("Acme"), &json!("new")));
    assert!(values.get("phone").is_none());
}

// TS: hub/convex/databaseForms.test.ts:506. The counts are read from the core's buckets, as the TS reads
// the limiter's rows.
#[test]
fn a_bot_trap_hit_is_counted_on_its_own_and_never_spends_the_budgets_people_share() {
    let f = fixture("forms-trap");
    let token = f.publish();
    let now = now_ms();
    for _ in 0..120 {
        let reply = f.post_at(&token, json!({"title":"Bot","email":"x","_atlas_contact":"bot"}), "192.0.2.1", now);
        assert_eq!(reply.status, 200);
    }
    for i in 0..10 {
        let body = json!({"title":format!("Real {i}"),"email":"ok@example.com"});
        assert_eq!(f.post_at(&token, body, "192.0.2.1", now).status, 200);
    }
    assert_eq!(f.count(), 10);
    f.w.app
        .store
        .read(|r| {
            let trapped = held(r, &FORM_TRAPPED, &f.form)?.unwrap();
            assert_eq!(rate_of(&FORM_TRAPPED) - trapped.value, 120.0);
            assert!(held(r, &FORM_TOTAL, &f.form)?.unwrap().value > 85.0);
            Ok(())
        })
        .unwrap();
}

// TS: hub/convex/databaseForms.test.ts:523. The page text is left out.
#[test]
fn a_form_takes_its_owners_number_of_responses_a_day() {
    let f = fixture("forms-daily");
    f.another_form(Some(3.0), false, &["title", "email"]).unwrap();
    assert_eq!(f.form()["dailyLimit"], 3);
    let token = f.publish();
    let now = now_ms();
    // Refused answers do not use up the day.
    for _ in 0..3 {
        assert_eq!(f.post_at(&token, json!({"title":"Invalid","email":"nope"}), "192.0.2.9", now).status, 422);
    }
    for i in 0..3 {
        let body = json!({"title":format!("Lead {i}"),"email":"ok@example.com"});
        assert_eq!(f.post_at(&token, body, &format!("192.0.2.{}", 10 + i), now).status, 200);
    }
    let full = f.post_at(&token, json!({"title":"Lead 3","email":"ok@example.com"}), "192.0.2.20", now);
    assert_eq!((full.status, &full.shown), (429, &json!("This form has reached its limit for today.")));
    assert_eq!(f.count(), 3);
    // A new number applies at once, up or down, to what has already been taken today.
    f.another_form(Some(4.0), false, &["title", "email"]).unwrap();
    assert_eq!(f.post_at(&token, json!({"title":"Lead 3","email":"ok@example.com"}), "192.0.2.20", now).status, 200);
    assert_eq!(f.post_at(&token, json!({"title":"Lead 4","email":"ok@example.com"}), "192.0.2.21", now).status, 429);
    assert_eq!(f.count(), 4);
    f.another_form(Some(2.0), false, &["title", "email"]).unwrap();
    assert_eq!(f.post_at(&token, json!({"title":"Lead 4","email":"ok@example.com"}), "192.0.2.21", now).status, 429);
    f.another_form(Some(4.0), false, &["title", "email"]).unwrap();
    // Saving without a number keeps the one the form has.
    let form = f.form();
    let kept = f.ui(
        "databaseForms:save",
        json!({"formId":f.form,"name":"Contact us","fields":form["fields"],"defaults":form["defaults"],"thankYou":"Thanks"}),
    );
    assert_eq!(kept, json!(f.form));
    assert_eq!(f.form()["dailyLimit"], 4);
    assert_eq!(f.post_at(&token, json!({"title":"Lead 4","email":"ok@example.com"}), "192.0.2.21", now).status, 429);
    // A new day starts a new count.
    let tomorrow = now + 25.0 * HOUR;
    assert_eq!(
        f.post_at(&token, json!({"title":"Lead 4","email":"ok@example.com"}), "192.0.2.21", tomorrow).status,
        200
    );
    assert_eq!(f.count(), 5);
}

/// A number JSON cannot hold, as the wire carries it: Convex's `$float`, the little-endian bytes in base64.
fn wire_float(n: f64) -> Value {
    use base64::Engine as _;
    json!({"$float": base64::engine::general_purpose::STANDARD.encode(n.to_le_bytes())})
}

// TS: hub/convex/databaseForms.test.ts:569. Nothing left out: NaN goes as the wire carries it, as do
// Infinity and -Infinity, which today's refuses with the same words.
#[test]
fn a_response_that_fails_to_save_does_not_use_up_the_day_and_the_owners_number_is_checked() {
    let f = fixture("forms-rollback");
    f.another_form(Some(1.0), false, &["title", "email"]).unwrap();
    let token = f.publish();
    f.patch_database(json!({"rowCount":50_000}));
    assert_eq!(f.post(&token, json!({"title":"Full","email":"ok@example.com"}), "192.0.2.1").status, 503);
    f.patch_database(json!({"rowCount":0}));
    assert_eq!(f.post(&token, json!({"title":"Saved","email":"ok@example.com"}), "192.0.2.1").status, 200);
    assert_eq!(f.count(), 1);
    assert_eq!(f.post(&token, json!({"title":"Too many","email":"ok@example.com"}), "192.0.2.1").status, 429);
    for n in [json!(0), json!(-1), json!(1.5), json!(10_001), wire_float(f64::NAN)]
        .into_iter()
        .chain([f64::INFINITY, f64::NEG_INFINITY].map(wire_float))
    {
        let e = f.another_form(Some(n.clone()), false, &["title", "email"]).unwrap_err();
        assert_eq!(e.to_string(), "Allow between 1 and 10,000 responses a day", "{n}");
    }
    assert!(f.another_form(Some(10_000.0), false, &["title", "email"]).is_ok());
    assert_eq!(f.forms()[0]["dailyLimit"], 10_000);
}

// TS: hub/convex/databaseForms.test.ts:586. Nothing left out.
#[test]
fn a_form_with_no_number_set_takes_500_responses_a_day() {
    let f = fixture("forms-default-limit");
    let token = f.publish();
    assert!(f.form().get("dailyLimit").is_none());
    let now = now_ms();
    // 499 already taken today: one more fits, then the form is full.
    f.internal(|_, w| limit(w, &FORM_DAILY, &f.form, 499.0, now).map(|taken| Value::Bool(taken.is_ok()))).unwrap();
    assert_eq!(f.post_at(&token, json!({"title":"Last","email":"ok@example.com"}), "192.0.2.1", now).status, 200);
    assert_eq!(f.post_at(&token, json!({"title":"Over","email":"ok@example.com"}), "192.0.2.1", now).status, 429);
}

// TS: hub/convex/databaseForms.test.ts:598. The page text is left out.
#[test]
fn the_server_holds_answers_to_the_lengths_the_page_promises() {
    let f = fixture("forms-lengths");
    f.another_form(None::<f64>, true, &["title", "email", "notes"]).unwrap();
    let token = f.publish();
    let with = |k: &str, v: String| {
        let mut body = json!({"title":"Long","email":"ok@example.com"});
        body[k] = json!(v);
        body
    };
    let too_long = f.post(&token, with("notes", "x".repeat(20_001)), "192.0.2.1");
    assert_eq!((too_long.status, &too_long.shown["notes"]), (422, &json!("Use at most 20,000 characters.")));
    let title = f.post(&token, with("title", "x".repeat(2001)), "192.0.2.1");
    assert_eq!((title.status, &title.shown["title"]), (422, &json!("Use at most 2,000 characters.")));
    assert_eq!(f.count(), 0);
    assert_eq!(f.post(&token, with("notes", "x".repeat(20_000)), "192.0.2.1").status, 200);
    assert_eq!(f.count(), 1);
}

// TS: hub/convex/databaseForms.test.ts:615. Nothing left out.
#[test]
fn email_addresses_with_markup_spaces_or_a_broken_domain_are_refused() {
    for good in [
        "lead@example.com",
        "a.b+tag@sub.example.co.uk",
        "o'neil@example.com",
        "user@münchen.de",
        "名前@例え.jp",
        "x@xn--mnchen-3ya.de",
    ] {
        assert!(valid_email(good), "{good}");
    }
    let long = format!("{}@b.com", "x".repeat(250));
    for bad in [
        "a@b",
        "a@b.",
        "a@.b.com",
        "a b@example.com",
        "a@exa mple.com",
        "a@b.<script>",
        "a@b.c<img src=x>",
        "a@b.com>",
        "<a@b.com>",
        "\"a\"@example.com",
        "a,b@example.com",
        "a@@b.com",
        "a..b@example.com",
        ".a@example.com",
        "a@-b.com",
        "a@b-.com",
        "a@b.com\n",
        long.as_str(),
    ] {
        assert!(!valid_email(bad), "{bad:?}");
    }
}

// TS: hub/convex/databaseForms.test.ts:648. The page's title and brand are its own HTML; what the core gives
// it is the form's name, and nothing for a link that names no form.
#[test]
fn the_page_is_given_the_forms_name_and_nothing_for_an_unknown_link() {
    let f = fixture("forms-name");
    let token = f.publish();
    assert_eq!(f.page(&token)["name"], "Contact us");
    assert!(f.page("nope").is_null());
    assert!(f.page(&"0".repeat(64)).is_null());
}

// TS: hub/convex/databaseForms.test.ts:673. Turnstile is the page's; without it the page calls attempt, then
// submit, as before.
#[test]
fn without_turnstile_keys_a_response_is_saved_as_before() {
    let f = fixture("forms-no-turnstile");
    let token = f.publish();
    assert_eq!(f.post(&token, json!({"title":"Plain","email":"ok@example.com"}), "192.0.2.1").status, 200);
    assert_eq!(f.count(), 1);
}

/// What the page sends the core when Turnstile keys are set and the check was sent: an attempt, then the
/// response only if the check passed (TS: databaseFormHttp.ts:162-186).
fn checked(f: &Fixture, token: &str, body: Value, ip: &str, passed: bool) -> Value {
    let allowed = f.attempt(token, ip, now_ms());
    if allowed != "ok" || !passed {
        return allowed;
    }
    f.internal(|ctx, w| submit(ctx, w, loopback_link(token), &body, now_ms())).unwrap()
}

// TS: hub/convex/databaseForms.test.ts:688. The check, the page and its headers are the page's; a response
// with no proof never reaches the core, and one whose check passed is saved.
#[test]
fn with_turnstile_keys_answers_are_saved_only_after_the_check_passes() {
    let f = fixture("forms-turnstile");
    let token = f.publish();
    assert_eq!(f.count(), 0);
    let body = json!({"title":"Checked","email":"ok@example.com"});
    assert_eq!(checked(&f, &token, body, "192.0.2.1", true), Value::Null);
    assert_eq!(f.count(), 1);
}

// TS: hub/convex/databaseForms.test.ts:725. The check and its logging are the page's; a failed or unreachable
// check spends an attempt and saves nothing, and a later one that passes is saved.
#[test]
fn a_failed_or_unreachable_turnstile_check_saves_nothing() {
    let f = fixture("forms-turnstile-failed");
    let token = f.publish();
    let body = json!({"title":"Kept","email":"ok@example.com"});
    assert_eq!(checked(&f, &token, body.clone(), "192.0.2.1", false), "ok");
    for _ in 0..4 {
        assert_eq!(checked(&f, &token, body.clone(), "192.0.2.77", false), "ok");
    }
    assert_eq!(f.count(), 0);
    assert_eq!(checked(&f, &token, body, "192.0.2.1", true), Value::Null);
    assert_eq!(f.count(), 1);
}

// TS: hub/convex/databaseForms.test.ts:758. The log line is the page's; a refused secret saves nothing.
#[test]
fn a_secret_cloudflare_does_not_accept_saves_nothing() {
    let f = fixture("forms-turnstile-secret");
    let token = f.publish();
    assert_eq!(checked(&f, &token, json!({"title":"Kept","email":"ok@example.com"}), "192.0.2.1", false), "ok");
    assert_eq!(f.count(), 0);
}

// TS: hub/convex/databaseForms.test.ts:772. Which codes reach the log is the page's; what the core sees is
// attempts and no response, and nothing is saved.
#[test]
fn failed_checks_whatever_their_codes_save_nothing() {
    let f = fixture("forms-turnstile-codes");
    let token = f.publish();
    let body = json!({"title":"Kept","email":"ok@example.com"});
    for ip in ["192.0.2.1", "192.0.2.78", "192.0.2.78", "192.0.2.79"] {
        assert_eq!(checked(&f, &token, body.clone(), ip, false), "ok");
    }
    assert_eq!(f.count(), 0);
}

// TS: hub/convex/databaseForms.test.ts:808. The keys are the page's: with half a pair it answers before it
// calls the core. The trap needs no check and saves nothing.
#[test]
fn the_bot_trap_does_not_need_the_check() {
    let f = fixture("forms-trap-check");
    let token = f.publish();
    let reply = f.post(&token, json!({"title":"Bot","email":"x","_atlas_contact":"bot"}), "192.0.2.1");
    assert_eq!(reply.status, 200);
    assert_eq!(f.count(), 0);
}

// TS: hub/convex/databaseDataBugs.test.ts:60. The page's text is left out.
#[test]
fn a_form_keeps_working_after_one_of_its_questions_loses_its_property() {
    let w = World::new("forms-lost-property");
    let db = w.ok(
        &w.owner,
        "databases:create",
        json!({"workspaceId":w.ws,"name":"Leads","properties":[
            {"id":"title","name":"Name","type":"title"},{"id":"email","name":"Email","type":"email"},
            {"id":"company","name":"Company","type":"text"}]}),
    );
    let form = w.ok(
        &w.owner,
        "databaseForms:save",
        json!({"databaseId":db,"name":"Contact","fields":[
            {"propertyId":"title","label":"Your name","help":"","required":true},
            {"propertyId":"company","label":"Company","help":"","required":true}],"defaults":{},"thankYou":"Thanks"}),
    );
    let f = Fixture { w, db: db.as_str().unwrap().to_owned(), form: form.as_str().unwrap().to_owned() };
    let token = f.publish();
    f.ui(
        "databases:properties",
        json!({"properties":[{"id":"title","name":"Name","type":"title"},{"id":"email","name":"Email","type":"email"}]}),
    );
    let page = f.page(&token);
    assert!(!page.is_null());
    assert!(!page.to_string().contains("Company"));
    assert_eq!(f.post(&token, json!({"title":"Asha"}), "192.0.2.50").status, 200);
    assert_eq!(f.rows().iter().map(|r| r["values"]["title"].clone()).collect::<Vec<_>>(), vec![json!("Asha")]);
    let kept: Vec<Value> = f.form()["fields"].as_array().unwrap().iter().map(|q| q["propertyId"].clone()).collect();
    assert_eq!(kept, vec![json!("title")]);
}

// TS: hub/convex/databaseDataBugs.test.ts:407. A forwarded header is the page's to ignore: the core is given
// the address the transport reports, and only that keys the bucket.
#[test]
fn public_form_limits_use_the_address_the_transport_reports() {
    let f = fixture("forms-address");
    let token = f.publish();
    let now = now_ms();
    for _ in 0..10 {
        assert_eq!(
            f.post_at(&token, json!({"title":"Spam","email":"ok@example.com"}), "198.51.100.7", now).status,
            200
        );
    }
    assert_eq!(f.post_at(&token, json!({"title":"Spam","email":"ok@example.com"}), "198.51.100.7", now).status, 429);
    assert_eq!(f.post_at(&token, json!({"title":"Spam","email":"ok@example.com"}), "198.51.100.8", now).status, 200);
}

// TS: hub/tests/tenant-isolation.test.ts:951, with the form seeded at :343. The form part: a member of another
// workspace reaches none of this workspace's form functions by its ids, is told neither its name nor its
// token, and nothing changes.
#[test]
fn a_form_is_out_of_reach_from_another_workspace() {
    let f = fixture("forms-tenant");
    let token = f.publish();
    let eve = person("eve");
    f.w.ok(&eve, "users:ensure", json!({}));
    f.w.ok(&eve, "workspaces:create", json!({"name":"Elsewhere"}));
    let before = f.forms();
    for (path, more) in [
        ("databaseForms:list", json!({})),
        ("databaseForms:watching", json!({})),
        ("databaseForms:watch", json!({"watching":true})),
        ("databaseForms:save", json!({"name":"Stolen","fields":[],"defaults":{},"thankYou":""})),
        ("databaseForms:save", json!({"formId":f.form,"name":"Stolen","fields":[],"defaults":{},"thankYou":""})),
        ("databaseForms:publish", json!({"formId":f.form,"enabled":false,"regenerate":true})),
        ("databaseForms:remove", json!({"formId":f.form})),
    ] {
        let e = f.w.call(&eve, path, f.with_db(more)).unwrap_err();
        assert!(!e.to_string().contains("Contact us") && !e.to_string().contains(&token), "{path}: {e}");
    }
    assert_eq!(f.forms(), before);
    assert_eq!(f.page(&token)["name"], "Contact us");
}

// TS: hub/tests/membership-gate.test.ts:22. Only members.rs marks a member removed through endMembership, and
// this module marks a deleted form's own actor removed, which is never a person.
#[test]
fn only_members_and_forms_mark_a_member_removed() {
    let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
    let mut writers = Vec::new();
    let mut dirs = vec![root.clone()];
    while let Some(dir) = dirs.pop() {
        for entry in std::fs::read_dir(&dir).unwrap() {
            let path = entry.unwrap().path();
            let name = path.file_name().unwrap().to_string_lossy().into_owned();
            if path.is_dir() {
                dirs.push(path);
                continue;
            }
            if !name.ends_with(".rs") || name == "tests.rs" || name.ends_with("_tests.rs") {
                continue;
            }
            let text = std::fs::read_to_string(&path).unwrap();
            // The source before its test module.
            let source = text.split("#[cfg(test)]\nmod tests").next().unwrap();
            let marks = source.split("patch(").skip(1).any(|call| {
                let call = call.split(';').next().unwrap();
                call.trim_start().starts_with("Table::Members") && call.contains("\"removed\": true")
            });
            if marks {
                writers.push(path.strip_prefix(&root).unwrap().to_string_lossy().into_owned());
            }
        }
    }
    writers.sort();
    assert_eq!(writers, ["functions/database_forms.rs", "functions/members.rs"]);
}

// Not in TS: each of saveFormFor's refusals that no TS test reaches.
#[test]
fn saving_a_form_refuses_what_it_cannot_keep() {
    let f = fixture("forms-refusals");
    let q = |p: &str| json!({"propertyId":p,"label":"Q","help":"","required":false});
    let save = |more: Value| {
        let mut a = json!({"name":"Form","fields":[q("title")],"defaults":{},"thankYou":""});
        for (k, v) in more.as_object().unwrap() {
            a[k] = v.clone();
        }
        f.refused("databaseForms:save", a)
    };
    assert_eq!(save(json!({"name":"  "})), "Invalid form");
    assert_eq!(save(json!({"name":"n".repeat(101)})), "Invalid form");
    assert_eq!(save(json!({"fields":[q("title"), q("title")]})), "Invalid form");
    assert_eq!(save(json!({"thankYou":"t".repeat(2001)})), "Invalid form");
    assert_eq!(save(json!({"fields":[q("missing")]})), "Invalid form field");
    let mut blank = q("title");
    blank["label"] = json!(" ");
    assert_eq!(save(json!({"fields":[blank]})), "Invalid form field");
    let mut help = q("title");
    help["help"] = json!("h".repeat(1001));
    assert_eq!(save(json!({"fields":[help]})), "Invalid form field");
    assert_eq!(save(json!({"defaults":{"title":"x"}})), "Defaults belong to hidden properties");
    assert_eq!(save(json!({"defaults":[]})), "Invalid values");
    assert_eq!(
        save(json!({"redirect":format!("https://example.com/{}", "r".repeat(2000))})),
        "Use an http or https redirect"
    );
    f.ui(
        "databases:properties",
        json!({"properties":[{"id":"title","name":"Name","type":"title"},{"id":"files","name":"Files","type":"files"}]}),
    );
    assert_eq!(save(json!({"defaults":{"files":["a-file"]}})), "Forms cannot preset files");
    for i in 1..50 {
        f.ui(
            "databaseForms:save",
            json!({"name":format!("Form {i}"),"fields":[q("title")],"defaults":{},"thankYou":""}),
        );
    }
    assert_eq!(save(json!({})), "Use at most 50 forms");
}

// Not in TS: the other refusals of the form functions, and that `databaseForms:list` gives the token but not
// its hash. The agent's `db_forms`, which gives neither, is checked in database_agent/tests.rs
// (`the_agents_forms_carry_neither_token_nor_hash`).
#[test]
fn the_form_functions_refuse_an_unknown_form_and_too_many_watchers() {
    let f = fixture("forms-other-refusals");
    let other = f.w.ok(&f.w.owner, "databases:create", json!({"workspaceId":f.w.ws,"name":"Other"}));
    let elsewhere = |path: &str, more: Value| {
        let mut a = fields(more);
        a.insert("databaseId".into(), other.clone());
        f.w.refused(&f.w.owner, path, Value::Object(a))
    };
    assert_eq!(elsewhere("databaseForms:remove", json!({"formId":f.form})), "No such form");
    assert_eq!(
        elsewhere("databaseForms:save", json!({"formId":f.form,"name":"X","fields":[],"defaults":{},"thankYou":""})),
        "No such form"
    );
    let watchers: Vec<Value> = (0..1000).map(|i| json!(format!("w{i}"))).collect();
    f.patch_database(json!({"watchers":watchers}));
    assert_eq!(f.refused("databaseForms:watch", json!({"watching":true})), "Watcher limit reached");
    f.ui("databaseForms:watch", json!({"watching":false}));
    f.publish();
    let listed = f.form();
    assert!(listed["token"].is_string());
    assert!(listed.get("tokenHash").is_none());
    let stored = f.w.app.store.read(|r| r.get(Table::DatabaseForms, &f.form)).unwrap().unwrap();
    assert_eq!(stored["tokenHash"], json!(sha256(listed["token"].as_str().unwrap())));
}

// Not in TS: rows that name no workspace (an import's, say) are never the same workspace, so a publisher and
// a database that both lack one answer no form rather than reaching the row writes.
#[test]
fn a_publisher_and_database_without_a_workspace_answer_no_form() {
    let f = fixture("forms-no-workspace");
    let token = f.publish();
    f.w.patch(Table::Members, &f.w.me, json!({"workspaceId":null}));
    f.patch_database(json!({"workspaceId":null}));
    assert!(f.page(&token).is_null());
    let values = json!({"title":"Lead","email":"ok@example.com"});
    let e = f.internal(|ctx, w| submit(ctx, w, loopback_link(&token), &values, now_ms())).unwrap_err();
    assert_eq!(e.to_string(), "This form is no longer available");
}

// Not in TS: save's arguments are checked as its validator checks them: an argument it does not name is
// refused, and so is `defaults` left out (`v.any()` is required).
#[test]
fn save_refuses_an_unknown_argument_and_a_missing_defaults() {
    let f = fixture("forms-save-args");
    let base = json!({"databaseId":f.db,"name":"Extra","fields":[],"defaults":{},"thankYou":""});
    let mut extra = base.clone();
    extra["colour"] = json!("blue");
    assert!(matches!(f.w.call(&f.w.owner, "databaseForms:save", extra), Err(AppError::BadArgs(_))));
    let mut missing = base.clone();
    missing.as_object_mut().unwrap().remove("defaults");
    assert!(matches!(f.w.call(&f.w.owner, "databaseForms:save", missing), Err(AppError::BadArgs(_))));
    assert_eq!(f.forms().len(), 1);
    assert!(f.w.call(&f.w.owner, "databaseForms:save", base).is_ok());
}

// Durability regression for databaseForms.ts:329-350: an error after the answer and daily debit were staged
// rolls back both. Unlike the database-ceiling control above, this proves the debit happened first.
#[test]
fn an_error_after_staging_an_answer_rolls_back_the_persisted_daily_debit_and_domain_writes() {
    let f = fixture("forms-staged-rollback");
    f.another_form(Some(1.0), false, &["title", "email"]).unwrap();
    let token = f.publish();
    let now = now_ms();
    let ops = || {
        f.w.app.store.read(|r| Ok(r.conn().query_row("select count(*) from ops", [], |r| r.get::<_, i64>(0))?)).unwrap()
    };
    let before_ops = ops();
    let error = f
        .internal(|ctx, w| {
            assert_eq!(
                submit(ctx, w, loopback_link(&token), &json!({"title":"Staged","email":"ok@example.com"}), now)?,
                Value::Null
            );
            let daily = held(w, &FORM_DAILY, &f.form)?.unwrap();
            assert_eq!(daily.value, FORM_DAILY_MAX - 1.0, "no daily debit was staged");
            let range = Index::get(Table::DatabaseRows, "by_databaseId")?.eq("databaseId", f.db.as_str());
            let staged = decide(w.walk(&range, Order::Asc, None)?, 2);
            assert_eq!(staged.len(), 1, "no answer was staged");
            assert_eq!(staged[0]["values"]["title"], "Staged");
            assert!(w.conn().query_row("select count(*) from ops", [], |r| r.get::<_, i64>(0)).unwrap() > before_ops);
            Err(fail("fixture_rollback", "Roll back the staged answer"))
        })
        .unwrap_err();
    assert_eq!(error.to_string(), "Roll back the staged answer");
    f.w.app
        .store
        .read(|r| {
            assert!(held(r, &FORM_DAILY, &f.form)?.is_none());
            Ok(())
        })
        .unwrap();
    assert_eq!(ops(), before_ops);
    assert_eq!(f.count(), 0);
    assert!(f.rows().is_empty());
    assert_eq!(f.post_at(&token, json!({"title":"Saved","email":"ok@example.com"}), "192.0.2.1", now).status, 200);
    assert_eq!(f.count(), 1);
}

// TS: databaseForms.ts:271-273: both minute buckets are taken, including the form bucket when the IP refuses.
#[test]
fn concurrent_attempts_serialize_both_persisted_minute_debits_without_saving_answers() {
    let f = fixture("forms-concurrent-attempts");
    let token = f.publish();
    let now = now_ms();
    let ip = "192.0.2.40";
    let barrier = std::sync::Barrier::new(12);
    let allowed = std::thread::scope(|scope| {
        let tasks: Vec<_> = (0..12)
            .map(|_| {
                scope.spawn(|| {
                    barrier.wait();
                    f.attempt(&token, ip, now)
                })
            })
            .collect();
        tasks.into_iter().map(|t| t.join().unwrap()).filter(|v| v == "ok").count()
    });
    assert_eq!(allowed, 10);
    f.w.app
        .store
        .read(|r| {
            assert_eq!(held(r, &FORM_IP, &caller_key(Some(ip)))?.unwrap().value, 0.0);
            assert_eq!(held(r, &FORM_TOTAL, &f.form)?.unwrap().value, 88.0);
            assert!(held(r, &FORM_DAILY, &f.form)?.is_none());
            let stored_key: String = r.conn().query_row(
                "select key from databaseFormLimits where name='formIP' and key=?1",
                [caller_key(Some(ip))],
                |r| r.get(0),
            )?;
            assert_eq!(stored_key, caller_key(Some(ip)));
            assert_ne!(stored_key, ip);
            Ok(())
        })
        .unwrap();
    assert_eq!(f.count(), 0);
}

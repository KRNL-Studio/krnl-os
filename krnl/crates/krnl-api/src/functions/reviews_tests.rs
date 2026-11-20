use super::agent_api::tests::{Studio, World};
use crate::Identity;
use krnl_core::{AppError, Table};
use serde_json::{json, Value};

pub(super) const BOT: &str = "claude-code@rog";
pub(super) const REVIEW: &str =
    "One review, one check of the fixes, then merge. Stacked PRs are fine: retarget them once the base merges.";
pub(super) struct Fixture {
    pub w: World,
    pub s: Studio,
    pub p: String,
    pub key: String,
    pub issue: Value,
    pub priya: Identity,
    pub pm: String,
}
impl Fixture {
    pub fn new(name: &str) -> Self {
        let w = World::new(name);
        let s = w.studio("KRNL");
        let p = w.project(&s, "KRNL OS Build");
        w.ui("projects:update", json!({"projectId":p,"key":"KOB"}));
        let priya = Identity { token_identifier: "test|priya".into(), name: "Priya".into(), email: String::new() };
        w.ui_as(&priya, "users:ensure", json!({})).unwrap();
        let room=w.ui("rooms:createCode",json!({"workspaceId":s.ws,"projectId":p,"perms":{"chat":"view","issues":"view","docs":"view","boards":"view","agents":"none"}}));
        w.ui_as(&priya, "rooms:enter", json!({"code":room["display"]})).unwrap();
        let pm = w.member(&s, "Priya");
        let (_, key) = w.key(&s, "ROG");
        let issue = w.ui("issues:create", json!({"projectId":p,"title":"Connect GitHub for what changed?"}));
        Self { w, s, p, key, issue, priya, pm }
    }
    pub fn agent(&self, action: &str, a: Value) -> Value {
        self.w.ok(&self.key, BOT, action, a)
    }
    pub fn no(&self, action: &str, a: Value, code: &str, message: &str) {
        let e = self.w.call(&self.key, BOT, action, a).unwrap_err();
        assert_error(e, code, message);
    }
    pub fn read(&self) -> Value {
        self.w.ui("issues:get", json!({"issueId":self.issue["id"]}))["issue"].clone()
    }
    pub fn rounds(&self) -> Value {
        self.w.ui("reviews:list", json!({"issueId":self.issue["id"]}))
    }
    pub fn round(&self, verdict: &str, findings: Value) -> Value {
        self.agent("review_add",json!({"id":self.issue["key"],"reviewer":"Terra","model":"gpt-5-codex","pr":"#187","commit":"ed3eed9","verdict":verdict,"findings":findings}))
    }
    pub fn rule_args(&self) -> Value {
        json!({"workspaceId":self.s.ws,"projectId":self.p})
    }
    pub fn ui_no(&self, who: &Identity, path: &str, a: Value, code: &str, message: &str) {
        assert_error(self.w.ui_as(who, path, a).unwrap_err(), code, message);
    }
}
pub(super) fn assert_error(e: AppError, code: &str, message: &str) {
    match e {
        AppError::App { code: c, message: m } => {
            assert_eq!(c, code);
            assert_eq!(m, message);
        }
        other => panic!("{other:?}"),
    }
}

// TS: hub/convex/reviews.test.ts:39
#[test]
fn two_rounds_then_a_person_allows_one_more() {
    let f = Fixture::new("review-rounds");
    let claimed = f.agent("issue_update", json!({"id":f.issue["key"],"claim":true}));
    assert_eq!(
        claimed["rules"]["project"]["review"],
        super::reviews::review_rules_out(&super::reviews::review_defaults())
    );
    let first=f.round("changes",json!([{"text":"The token outlives a lost answer","blocking":true},{"text":"Clock skew of a few seconds is not handled","blocking":false}]));
    assert_eq!(
        (first["round"].as_f64(), first["of"].as_f64(), first["blocking"].as_u64()),
        (Some(1.0), Some(2.0), Some(1))
    );
    assert_eq!(f.read()["review"], json!({"round":1.0,"blocking":1,"verdict":"changes"}));
    let second=f.agent("review_add",json!({"id":f.issue["key"],"reviewer":"Terra","model":"gpt-5-codex","pr":"#187","commit":"f00ba11","verdict":"approve","findings":[]}));
    assert_eq!(second["round"], 2.0);
    assert_eq!(second["of"], 2.0);
    assert_eq!(second["blocking"], 0);
    assert!(second["last"].as_str().unwrap().contains("last round allowed"));
    f.no("review_add",json!({"id":f.issue["key"],"verdict":"changes","findings":[{"text":"null for text"}]}),"conflict","KOB-1 has had 2 review rounds, the most KRNL OS Build allows (2 rounds). Stop reviewing: merge, or leave what is left as findings. A person can allow one more round on the issue's page.");
    f.ui_no(
        &f.priya,
        "reviews:allowRound",
        json!({"issueId":f.issue["id"]}),
        "forbidden",
        "You need edit access to issues here",
    );
    assert_eq!(f.w.ui("reviews:allowRound", json!({"issueId":f.issue["id"]})), 1.0);
    let third=f.agent("review_add",json!({"id":f.issue["key"],"reviewer":"Terra","model":"gpt-5-codex","pr":"#187","commit":"ed3eed9","verdict":"approve"}));
    assert_eq!(third["round"], 3.0);
    assert_eq!(third["of"], 3.0);
    f.no("review_add",json!({"id":f.issue["key"],"verdict":"approve"}),"conflict","KOB-1 has had 3 review rounds, the most KRNL OS Build allows (2 rounds, and 1 more a person allowed). Stop reviewing: merge, or leave what is left as findings. A person can allow one more round on the issue's page.");
    let list = f.agent("review_list", json!({"id":f.issue["key"]}));
    assert_eq!(list["allowed"], 3.0);
    assert_eq!(list["rules"]["max_rounds"], 2);
    let rounds = list["rounds"].as_array().unwrap();
    let got: Vec<_> = rounds
        .iter()
        .map(|r| {
            (r["round"].as_f64().unwrap(), r["verdict"].as_str().unwrap(), r["findings"].as_array().unwrap().len())
        })
        .collect();
    assert_eq!(got, vec![(1.0, "changes", 2), (2.0, "approve", 0), (3.0, "approve", 0)]);
    for (k, v) in [("reviewer", "Terra"), ("model", "gpt-5-codex"), ("pr", "#187"), ("commit", "ed3eed9")] {
        assert_eq!(rounds[0][k], v);
    }
}
// TS: hub/convex/reviews.test.ts:93
#[test]
fn only_blocking_findings_hold_up_an_agents_done() {
    let f = Fixture::new("review-done");
    f.agent("issue_update", json!({"id":f.issue["key"],"claim":true}));
    f.round("changes", json!([{"text":"Leaks the token to members","blocking":true}]));
    f.no("issue_update",json!({"id":f.issue["key"],"status":"done"}),"conflict","KOB-1's latest review round left 1 blocking finding. Fix them and record a round that approves, or ask a person to mark it done.");
    f.no(
        "review_add",
        json!({"id":f.issue["key"],"verdict":"approve","findings":[{"text":"Still leaks","blocking":true}]}),
        "bad_request",
        "A round that approves has no blocking findings. Record it as changes, or mark the findings as not blocking",
    );
    f.round("approve", json!([{"text":"Name the helper better","blocking":false}]));
    f.agent("issue_update", json!({"id":f.issue["key"],"status":"done"}));
    assert_eq!(f.read()["status"], "done");
    let other = f.w.ui("issues:create", json!({"projectId":f.p,"title":"Second"}));
    f.w.ui(
        "reviews:add",
        json!({"issueId":other["id"],"verdict":"changes","findings":[{"text":"Data loss on retry","blocking":true}]}),
    );
    f.w.ui("issues:update", json!({"issueId":other["id"],"status":"done"}));
    assert_eq!(f.w.ui("issues:get", json!({"issueId":other["id"]}))["issue"]["status"], "done");
}
// TS: hub/convex/reviews.test.ts:133
#[test]
fn people_set_the_projects_review_rules() {
    let f = Fixture::new("review-rules");
    let before = f.w.ui("workingRules:get", f.rule_args());
    assert_eq!(before["review"]["maxRounds"], 2);
    assert_eq!(before["review"]["custom"], false);
    let a = json!({"workspaceId":f.s.ws,"projectId":f.p,"maxRounds":5,"blocking":[],"expectedRevision":0});
    f.ui_no(&f.priya, "workingRules:saveReview", a, "forbidden", "Only an owner or admin can change the working rules");
    f.ui_no(
        &f.w.app.identity,
        "workingRules:saveReview",
        json!({"workspaceId":f.s.ws,"projectId":f.p,"maxRounds":0,"blocking":[],"expectedRevision":0}),
        "bad_request",
        "Allow between 1 and 10 review rounds",
    );
    assert_eq!(f.w.ui("workingRules:saveReview",json!({"workspaceId":f.s.ws,"projectId":f.p,"maxRounds":1,"blocking":["data loss"," data loss ","security"],"expectedRevision":0})),1.0);
    let claim = f.agent("issue_update", json!({"id":f.issue["key"],"claim":true}));
    assert_eq!(claim["rules"]["project"], json!({"review":{"max_rounds":1.0,"blocking":["data loss","security"]}}));
    f.agent("review_add", json!({"id":f.issue["key"],"verdict":"approve"}));
    f.no("review_add",json!({"id":f.issue["key"],"verdict":"approve"}),"conflict","KOB-1 has had 1 review round, the most KRNL OS Build allows (1 round). Stop reviewing: merge, or leave what is left as findings. A person can allow one more round on the issue's page.");
    assert_eq!(f.w.ui("issues:list", json!({"projectId":f.p}))["reviewRounds"], 1.0);
}
// TS: hub/convex/reviews.test.ts:172
#[test]
fn a_person_promotes_a_finding_and_its_key_stays_on_the_review() {
    let f = Fixture::new("review-promote");
    f.w.ui("reviews:add",json!({"issueId":f.issue["id"],"reviewer":"Sol","verdict":"approve","findings":[{"text":"Clock skew of a few seconds is not handled\nSeen with a laptop asleep overnight.","blocking":false}]}));
    let review = f.rounds()["rounds"][0]["_id"].clone();
    f.ui_no(
        &f.priya,
        "reviews:promote",
        json!({"reviewId":review,"index":0}),
        "forbidden",
        "You need edit access to issues here",
    );
    let made = f.w.ui("reviews:promote", json!({"reviewId":review,"index":0}));
    assert_eq!(made["key"], "KOB-2");
    let issue = f.w.ui("issues:get", json!({"issueId":made["id"]}))["issue"].clone();
    assert_eq!(issue["title"], "Clock skew of a few seconds is not handled");
    assert_eq!(issue["status"], "backlog");
    assert!(issue["description"].as_str().unwrap().starts_with("From review round 1 of KOB-1, by Sol."));
    assert_eq!(f.rounds()["rounds"][0]["findings"][0]["issueId"], made["id"]);
    assert_eq!(f.rounds()["rounds"][0]["findings"][0]["issueKey"], "KOB-2");
    f.ui_no(
        &f.w.app.identity,
        "reviews:promote",
        json!({"reviewId":review,"index":0}),
        "conflict",
        "That finding is an issue already",
    );
    assert_eq!(f.agent("review_list", json!({"id":f.issue["key"]}))["rounds"][0]["findings"][0]["issue"], "KOB-2");
}

#[test]
fn promotion_preserves_the_folder_and_formats_a_long_blocking_finding() {
    let f = Fixture::new("review-promote-folder");
    let folder = f.w.ui("folders:create", json!({"projectId":f.p,"name":"Findings"}));
    f.w.patch(Table::Issues, f.issue["id"].as_str().unwrap(), json!({"folderId":folder}));
    let text = format!("{}\nMore detail", "a".repeat(121));
    f.w.ui("reviews:add",json!({"issueId":f.issue["id"],"reviewer":"Sol","model":"codex","verdict":"changes","findings":[{"text":text,"blocking":true}]}));
    let made = f.w.ui("reviews:promote", json!({"reviewId":f.rounds()["rounds"][0]["_id"],"index":0}));
    let row = f.w.app.store.read(|r| r.get(Table::Issues, made["id"].as_str().unwrap())).unwrap().unwrap();
    assert_eq!(row["projectId"], f.p);
    assert_eq!(row["folderId"], folder);
    assert_eq!(row["title"], format!("{}...", "a".repeat(117)));
    assert_eq!(
        row["description"],
        format!("From review round 1 of KOB-1, by Sol (codex). It blocked that round.\n\n{text}")
    );
}

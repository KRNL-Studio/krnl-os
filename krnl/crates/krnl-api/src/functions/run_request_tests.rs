//! Real RPCs and runner calls against a fresh encrypted store.
use super::*;
use crate::functions::run_policy::{run_level_of, RunLevel};

impl Runs {
    fn requests(&self, who: &Identity) -> Vec<Value> {
        self.w.ui_as(who, "runRequests:list", json!({"workspaceId":self.s.ws})).unwrap().as_array().unwrap().clone()
    }
    fn waiting(&self) -> Vec<Value> {
        self.requests(&self.w.app.identity)
    }
    fn mention(&self, who: &Identity, root: Option<&str>) -> String {
        let mut args = json!({"channelId":self.general,"body":format!("<@{}> /new review the brief",self.lead)});
        if let Some(root) = root {
            args["parentId"] = json!(root);
        }
        self.w.ui_as(who, "messages:send", args).unwrap().as_str().unwrap().into()
    }
    fn ask(&self, who: &Identity) -> Value {
        self.w.ui_as(who, "runs:start", json!({"agentId":self.lead,"prompt":"/new <@someone> --edit"})).unwrap()
            ["requestId"]
            .clone()
    }
    fn send_request(&self, q: &Value) -> Value {
        self.w.ui("runRequests:decide", json!({"requestId":q,"decision":"send"}))
    }
    fn gone(&self, q: &Value) {
        assert!(self.waiting().is_empty());
        assert!(self
            .w
            .ui_as(&self.w.app.identity, "runRequests:decide", json!({"requestId":q,"decision":"send"}))
            .is_err());
        assert!(self.runs_of(&self.lead).is_empty());
    }
}

#[test]
fn chat_and_thread_requests_wait_separately_and_only_the_owner_can_send_once() {
    let x = Runs::new("waiting-thread");
    let (bea, member) = x.join("bea");
    let (other, _) = x.join("someone");
    let root = x.mention(&bea, None);
    let reply = x.mention(&bea, Some(&root));
    let poll = || x.runner("runner_poll", json!({"device":"mac","agents":[LEAD],"sealed":true,"levels":true}));
    assert_eq!(poll()["runs"], json!([]));
    let requests = x.waiting();
    assert_eq!(requests.len(), 2);
    assert!(x.requests(&other).is_empty());
    assert!(x.requests(&bea).iter().all(|q| q["mine"] == true));
    assert_eq!(x.w.ui("inbox:badgeCounts", json!({"workspaceId":x.s.ws}))["waiting"], 2);
    assert!(x.runs_of(&x.lead).is_empty());
    assert!(x.w.first(Table::Notifications, &[("recipientId", json!(x.lead))]).is_none());
    let q = &requests[1];
    assert_eq!(q["messageId"], reply);
    assert_eq!(q["threadId"], root);
    assert!(q["prompt"].as_str().unwrap().contains("/new review the brief"));
    for who in [&bea, &other] {
        for decision in ["send", "dismiss"] {
            assert!(x.w.ui_as(who, "runRequests:decide", json!({"requestId":q["_id"],"decision":decision})).is_err());
        }
    }
    for who in [&other, &x.w.app.identity] {
        assert!(x.w.ui_as(who, "runRequests:decide", json!({"requestId":q["_id"],"decision":"withdraw"})).is_err());
    }
    assert!(x
        .w
        .ui_as(
            &x.w.app.identity,
            "runRequests:decide",
            json!({"requestId":q["_id"],"decision":"send","prompt":"changed"})
        )
        .is_err());
    let run = x.send_request(&q["_id"]);
    let record = x.last_run(&x.lead);
    assert_eq!(record["_id"], run);
    assert_eq!(record["starterId"], x.s.owner);
    assert_eq!(record["requestedBy"], member);
    assert_eq!(record["sentBy"], x.s.owner);
    assert_eq!(record["accountableStarterIds"], json!([x.s.owner, member]));
    assert_eq!(record["prompt"], q["prompt"]);
    assert!(!record.contains_key("resume") && !record.contains_key("cwd"));
    let credit = format!("Asked by {}, sent by Rohan", bea.name);
    assert_eq!(record["attribution"], credit);
    assert!(record["preamble"].as_str().unwrap().starts_with(&credit));
    let note = x.w.first(Table::Messages, &[("runId", run.clone())]).unwrap();
    assert_eq!(note["parentId"], root);
    assert_eq!(note["body"], credit);
    assert_eq!(note["mentions"], json!([]));
    assert!(x
        .w
        .ui_as(&x.w.app.identity, "runRequests:decide", json!({"requestId":q["_id"],"decision":"send"}))
        .is_err());
    assert_eq!(x.waiting().len(), 1);
    let offered = poll();
    let prompt = offered["runs"][0]["prompt"].as_str().unwrap();
    assert!(prompt.contains(&credit) && prompt.contains("not this device's owner") && prompt.contains("<request-"));
    let claim = x.runner("run_claim", json!({"id":run,"device":"mac","runner":"r1","hold":true,"levels":true}));
    assert_eq!(claim["level"], "chat");
    assert_eq!(x.runs_of(&x.lead).len(), 1);
}

#[test]
fn assignments_and_comments_wait_even_without_chat_and_dismissal_tells_only_the_asker() {
    let x = Runs::new("waiting-issues");
    let (bea, member) = x.join("bea");
    x.w.ui("members:setAccess",json!({"memberId":member,"perms":{"chat":"none","issues":"edit","docs":"edit","boards":"edit","agents":"edit"}}));
    let issue =
        x.w.ui_as(
            &bea,
            "issues:create",
            json!({"projectId":x.res,"title":"Write the brief","description":"For Friday","assigneeId":x.lead}),
        )
        .unwrap();
    x.w.ui_as(&bea, "issues:comment", json!({"issueId":issue["id"],"body":format!("<@{}> please check",x.lead)}))
        .unwrap();
    let qs = x.waiting();
    assert_eq!(qs.len(), 2);
    assert!(qs[0]["prompt"].as_str().unwrap().contains("For Friday"));
    assert!(qs[1]["prompt"].as_str().unwrap().contains("please check"));
    assert!(qs.iter().all(|q| q["issueId"] == issue["id"] && q.get("channelId").is_none()));
    assert!(x.runs_of(&x.lead).is_empty());
    for (i, q) in qs.iter().enumerate() {
        let mut args = json!({"requestId":q["_id"],"decision":"dismiss"});
        if i == 1 {
            args["reason"] = json!("Try again tomorrow");
        }
        x.w.ui("runRequests:decide", args.clone());
        let notices = x.w.ui_as(&bea, "inbox:list", json!({"workspaceId":x.s.ws})).unwrap();
        let n = &notices[0]["n"];
        assert!(n["title"].as_str().unwrap().contains("dismissed"));
        assert_eq!(n["preview"], args["reason"]);
    }
    x.gone(&qs[0]["_id"]);
}

#[test]
fn approval_is_only_for_these_words_on_this_device_and_cannot_lift_a_standing_chat_limit() {
    let x = Runs::new("approval-scope");
    let (bea, member) = x.join("bea");
    for field in ["sentBy", "starterId", "accountableStarterIds", "level", "cwd", "requestedBy", "approvedLevel"] {
        assert!(x.w.ui_as(&bea, "runs:start", json!({"agentId":x.lead,"prompt":"go",(field):x.s.owner})).is_err());
    }
    let q = x.ask(&bea);
    x.w.ui("runRequests:decide", json!({"requestId":q,"decision":"send","level":"edit"}));
    let record = x.last_run(&x.lead);
    let key = x.row(Table::ApiKeys, record["deviceKeyId"].as_str().unwrap());
    assert_eq!(run_level_of(&key, &record), RunLevel::Edit);
    assert_eq!(record["prompt"], "/new <@someone> --edit");
    assert!(x.ask(&bea).is_string());
    let mut other = key.clone();
    other.insert("_id".into(), json!(krnl_core::new_id(Table::ApiKeys)));
    assert!(x
        .w
        .app
        .store
        .read(|r| Ok(crate::functions::run_policy::moved_run_refusal(r, &other, &record)?.is_some()))
        .unwrap());
    x.w.ui(
        "runLimits:update",
        json!({"keyId":key["_id"],"settings":{"allowed":[member],"dailyLimit":1,"overrides":[]}}),
    );
    let key = x.row(Table::ApiKeys, id(&key));
    assert_eq!(run_level_of(&key, &record), RunLevel::Chat);
    let next = x.w.ui_as(&bea, "runs:start", json!({"agentId":x.lead,"prompt":"now allowed"})).unwrap();
    assert!(next.is_string());
    assert_eq!(x.last_run(&x.lead)["starterId"], member);
}

#[test]
fn withdrawal_expiry_departure_revocation_archive_deletion_and_lost_access_prevent_send() {
    for event in [
        "withdraw",
        "expire",
        "leave",
        "revoke",
        "archive",
        "thread",
        "message",
        "channel",
        "project",
        "access",
        "issue",
        "archived issue",
    ] {
        let x = Runs::new(&format!("request-{event}"));
        let (bea, member) = x.join("bea");
        let root = x.send(json!({"channelId":x.general,"body":"Ready?"}));
        let reply = if event.contains("issue") {
            x.w.ui_as(&bea, "issues:create", json!({"projectId":x.res,"title":"Brief","assigneeId":x.lead})).unwrap()
                ["id"]
                .as_str()
                .unwrap()
                .to_owned()
        } else {
            x.mention(&bea, Some(&root))
        };
        let q = x.waiting()[0]["_id"].clone();
        match event {
            "withdraw" => {
                x.w.ui_as(&bea, "runRequests:decide", json!({"requestId":q,"decision":"withdraw"})).unwrap();
            }
            "expire" => {
                x.w.patch(Table::RunRequests, q.as_str().unwrap(), json!({"expiresAt":1}));
                x.gone(&q);
                let Some(crate::functions::Job::Mutation(expire)) = crate::functions::job("runRequests:expire") else {
                    panic!("missing expiry job")
                };
                x.w.app.store.write(|w| Ok(expire(&x.w.app, w, json!({"requestId":q}))?)).unwrap();
                assert!(x.w.first(Table::RunRequests, &[("askerId", json!(member))]).is_none());
            }
            "leave" => {
                x.w.ui_as(&bea, "members:leave", json!({"workspaceId":x.s.ws})).unwrap();
            }
            "revoke" => {
                x.w.ui("keys:revoke", json!({"keyId":x.w.id_of(Table::ApiKeys,&[("tokenHash",json!(x.hash))])}));
            }
            "archive" => {
                x.w.ui("agents:archiveAgent", json!({"memberId":x.lead}));
            }
            "thread" => {
                x.w.ui("messages:remove", json!({"id":root}));
            }
            "message" => {
                x.w.ui_as(&bea, "messages:remove", json!({"id":reply})).unwrap();
            }
            "channel" => x.w.patch(Table::Channels, &x.general, json!({"archivedAt":1})),
            "project" => {
                x.w.ui("projects:update", json!({"projectId":x.res,"status":"archived"}));
            }
            "access" => {
                x.w.ui("members:setAccess",json!({"memberId":member,"perms":{"chat":"none","issues":"edit","docs":"edit","boards":"edit","agents":"edit"}}));
            }
            "issue" => {
                x.w.app.store.write(|w| w.delete(Table::Issues, &reply)).unwrap();
            }
            "archived issue" => x.w.patch(Table::Issues, &reply, json!({"archivedAt":1})),
            _ => unreachable!(),
        }
        x.gone(&q);
    }
}

#[test]
fn caps_apply_per_asker_and_per_device_and_withdrawal_frees_a_slot() {
    let x = Runs::new("request-bounds");
    let ask = |who: &Identity| x.w.ui_as(who, "runs:start", json!({"agentId":x.lead,"prompt":"go"}));
    for name in ["one", "two", "three", "four", "five"] {
        let (who, _) = x.join(name);
        for _ in 0..5 {
            assert!(ask(&who).unwrap()["requestId"].is_string());
        }
        assert!(ask(&who).unwrap_err().to_string().contains("five requests"));
    }
    let (bea, _) = x.join("bea");
    assert!(ask(&bea).unwrap_err().to_string().contains("25 requests"));
    assert_eq!(x.waiting().len(), 25);
    let q = x.waiting()[0]["_id"].clone();
    x.w.ui_as(&person("one"), "runRequests:decide", json!({"requestId":q,"decision":"withdraw"})).unwrap();
    assert!(x.ask(&bea).is_string());
    assert!(x.runs_of(&x.lead).is_empty());
}

#[tokio::test]
async fn agent_http_and_mcp_summons_and_mentions_cannot_borrow_an_approval() {
    use crate::functions::agent_dispatch::tests::AgentRoute;
    let x = Runs::new("request-handoff");
    let (bea, member) = x.join("bea");
    let (laptop, _) = x.w.key(&x.s, "Laptop");
    x.w.patch(Table::ApiKeys, &laptop, json!({"createdBy":member,"permissions":{"agents":"allow"}}));
    let raw = x.w.raw_key("Laptop");
    let key = raw.as_str();
    let bot = "codex@laptop";
    x.w.ok(&sha256(key), bot, "checkin", json!({}));
    for route in [AgentRoute::Http, AgentRoute::Mcp] {
        let result = route.call(&x.w.app, key, bot, "summon", json!({"to":LEAD,"prompt":"start here"})).await;
        assert!(result.unwrap_err().contains("Rohan"));
    }
    assert!(x.runs_of(&x.lead).is_empty() && x.waiting().is_empty());

    // Both target agents belong to the owner who sent Bea's first request. The owner can
    // always start a run on either device, but Bea cannot hand the owner's permission on.
    let (_, hash) = x.w.key(&x.s, "Second");
    let target = "codex@second";
    x.w.ok(&hash, target, "runner_poll", json!({"device":"second","agents":[target],"sealed":true,"levels":true}));
    let agent = x.w.member(&x.s, target);
    x.send_request(&x.ask(&bea));
    let token = sha256(&x.claim(&x.last_run(&x.lead)));
    let ask = json!({"to":target,"prompt":"carry on"});
    assert!(matches!(x.w.dispatch(&token, "", "summon", ask), Reply::Refused { status: 403, .. }));
    let sent = x.w.ok(
        &token,
        "",
        "post",
        json!({"channel":"general","project":"ResumeGuru","text":format!("@{target} continue")}),
    );
    let post = x.row(Table::Messages, sent["id"].as_str().unwrap());
    assert_eq!(post["mentions"], json!([agent]));
    assert!(x.runs_of(&agent).is_empty());
    assert!(x.waiting().is_empty());
}

#[test]
fn chat_and_comment_attachments_belong_to_the_frozen_question() {
    let x = Runs::new("request-attachments");
    let (bea, member) = x.join("bea");
    let upload = |name: &str| {
        let file =
            x.w.put(Table::Storage, json!({"workspaceId":x.s.ws,"owner":member,"size":42,"contentType":"text/plain"}));
        json!({"storageId":file,"name":name})
    };
    let mention = format!("<@{}> Read this", x.lead);
    let message =
        x.w.ui_as(&bea, "messages:send", json!({"channelId":x.general,"body":mention,"files":[upload("brief.txt")]}))
            .unwrap();
    let issue = x.w.issue(&x.s, json!({"projectId":x.res,"title":"Launch"}));
    x.w.ui_as(&bea, "issues:comment", json!({"issueId":issue["id"],"body":mention,"files":[upload("notes.txt")]}))
        .unwrap();
    let questions = x.waiting();
    assert_eq!(questions[0]["files"][0]["name"], "brief.txt");
    assert_eq!(questions[1]["files"][0]["name"], "notes.txt");
    assert!(x.w.ui_as(&bea, "messages:edit", json!({"id":message,"body":"replace"})).is_err());
    assert_eq!(x.waiting(), questions);
}

#[test]
fn a_standing_grant_on_one_device_does_not_let_that_agent_start_a_run_on_another() {
    let x = Runs::new("standing-grant-handoff");
    let (bea, member) = x.join("bea");
    let key = x.w.id_of(Table::ApiKeys, &[("tokenHash", json!(x.hash))]);
    x.w.ui("runLimits:update", json!({"keyId":key,"settings":{"allowed":[member],"dailyLimit":1,"overrides":[]}}));
    let (_, hash) = x.w.key(&x.s, "Other device");
    let target = "codex@second";
    x.w.ok(&hash, target, "runner_poll", json!({"device":"second","agents":[target],"sealed":true,"levels":true}));
    let agent = x.w.member(&x.s, target);
    x.mention(&bea, None);
    let token = sha256(&x.claim(&x.last_run(&x.lead)));
    let result = x.w.dispatch(&token, "", "summon", json!({"to":target,"prompt":"carry on"}));
    assert!(matches!(result, Reply::Refused { status: 403, .. }));
    assert!(x.runs_of(&agent).is_empty() && x.waiting().is_empty());
}

#[test]
fn bulk_assignment_waits_for_a_separate_decision_on_each_issue() {
    let x = Runs::new("request-bulk");
    let (bea, _) = x.join("bea");
    let ids = ["First", "Second"].map(|title| x.w.issue(&x.s, json!({"projectId":x.res,"title":title}))["id"].clone());
    x.w.ui_as(&bea, "issueBulk:update", json!({"workspaceId":x.s.ws,"issueIds":ids,"assigneeId":x.lead})).unwrap();
    let questions = x.waiting();
    assert_eq!(questions.len(), 2);
    assert!(x.runs_of(&x.lead).is_empty());
    x.send_request(&questions[0]["_id"]);
    assert_eq!(x.last_run(&x.lead)["issueId"], questions[0]["issueId"]);
    assert_eq!(x.waiting()[0]["issueId"], questions[1]["issueId"]);
}

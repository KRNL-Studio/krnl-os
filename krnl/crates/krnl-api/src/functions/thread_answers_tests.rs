//! thread_answers.rs: a plain reply reaches the AI its box named, by the rules a tag has, and starts nothing where a
//! tag would ask the device's owner.

use super::*;

/// the owner asked lead something, and lead answered in the thread. Its run is over.
struct Thread {
    x: Runs,
    root: String,
}

impl Thread {
    fn new(name: &str) -> Thread {
        let x = Runs::new(name);
        let root = x.send(json!({ "channelId": x.general, "body": format!("<@{}> hello?", x.lead) }));
        let t = Thread { x, root };
        t.answer(&t.x.lead.clone(), "Hello. What do you need?");
        t
    }

    /// The agent's waiting run posts an answer in the thread and ends.
    fn answer(&self, agent: &str, text: &str) {
        let run = self.x.last_run(agent);
        let token = sha256(&self.x.claim(&run));
        self.x.w.ok(&token, "", "post", json!({ "reply_to": self.root, "text": text }));
        self.x.runner("run_update", json!({ "id": run["_id"], "status": "done", "exit": 0 }));
    }

    fn says(&self, who: &Identity) -> Value {
        self.x.w.ui_as(who, "messages:answers", json!({ "rootId": self.root })).unwrap()
    }

    fn mine(&self) -> Value {
        self.says(&self.x.w.app.identity)
    }

    fn reply_as(&self, who: &Identity, body: &str, more: Value) -> Value {
        let mut args = json!({ "channelId": self.x.general, "parentId": self.root, "body": body });
        args.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
        self.x.w.ui_as(who, "messages:deliver", args).unwrap()
    }

    fn reply(&self, body: &str, more: Value) -> Value {
        self.reply_as(&self.x.w.app.identity, body, more)
    }

    fn to_lead(&self) -> Value {
        json!({ "answerBy": self.x.lead })
    }

    fn lead_runs(&self) -> usize {
        self.x.runs_of(&self.x.lead).len()
    }

    fn settings(&self, settings: Value) {
        let key = self.x.w.id_of(Table::ApiKeys, &[("tokenHash", json!(self.x.hash))]);
        self.x.w.ui("runLimits:update", json!({ "keyId": key, "settings": settings }));
    }

    /// Words by an agent in the thread, as the agent API posts them.
    fn say(&self, agent: &str, kind: Kind, body: &str, session_id: Option<String>) -> String {
        let me = self.x.row(Table::Members, agent);
        let ctx = Ctx::new(&self.x.w.app, &self.x.w.app.identity);
        let a = PostArgs {
            channel_id: self.x.general.clone(),
            parent_id: Some(self.root.clone()),
            body: body.to_owned(),
            kind: Some(kind),
            session_id,
            ..PostArgs::default()
        };
        self.x.w.app.store.write(|w| Ok(post_message(&ctx, w, &me, a).unwrap().id)).unwrap()
    }

    fn told(&self, member: &str, message: &Value) -> bool {
        self.x
            .w
            .first(Table::Notifications, &[("recipientId", json!(member)), ("messageId", message["id"].clone())])
            .is_some()
    }
}

#[test]
fn a_plain_reply_goes_to_the_ai_that_answered() {
    let t = Thread::new("answers-plain");
    let who = t.mine();
    assert_eq!(
        (&who["agentId"], &who["name"], &who["state"], &who["device"], &who["level"]),
        (&json!(t.x.lead), &json!(LEAD), &json!("ready"), &json!("mac"), &json!("edit"))
    );
    assert!(who["lastSeen"].is_number());

    let sent = t.reply("what context have you been given?", t.to_lead());
    assert_eq!(sent["started"], json!([t.x.lead]));
    let run = t.x.last_run(&t.x.lead);
    assert_eq!((t.lead_runs(), &run["threadId"], &run["status"]), (2, &json!(t.root), &json!("queued")));
    assert_eq!(t.x.task(&run), "what context have you been given?");
    // The words stay as typed, and nothing in the message says who it went to.
    let message = t.x.row(Table::Messages, sent["id"].as_str().unwrap());
    assert_eq!((&message["body"], &message["mentions"]), (&json!("what context have you been given?"), &json!([])));
    assert!(!message.contains_key("answerBy"));
}

#[test]
fn a_reply_that_names_no_answerer_starts_nothing_as_an_old_app_sends_it() {
    let t = Thread::new("answers-old-app");
    let sent = t.reply("thanks", json!({}));
    assert_eq!((t.lead_runs(), &sent["started"]), (1, &Value::Null));
    // It is told of the reply in its inbox, as before.
    assert!(t.told(&t.x.lead, &sent));
}

#[test]
fn the_ai_that_spoke_last_answers_and_the_one_the_box_named_is_the_one_asked() {
    let t = Thread::new("answers-last");
    let codex = t.x.w.member(&t.x.s, CODEX);
    t.reply(&format!("<@{codex}> and you?"), t.to_lead());
    assert_eq!((t.lead_runs(), t.x.runs_of(&codex).len()), (1, 1), "a reply that names someone goes to them only");
    t.answer(&codex, "Here too.");
    assert_eq!(t.mine()["agentId"], json!(codex));
    // The box said lead before codex had spoken.
    t.reply("go on", t.to_lead());
    assert_eq!((t.lead_runs(), t.x.runs_of(&codex).len()), (2, 1));
    // Naming a person sends it to them.
    let (_, bea) = t.x.join("bea");
    let sent = t.reply(&format!("<@{bea}> can you look?"), json!({ "answerBy": codex }));
    assert_eq!((t.x.runs_of(&codex).len(), &sent["started"]), (1, &Value::Null));
}

#[test]
fn a_note_for_people_tells_no_ai() {
    let t = Thread::new("answers-people");
    let (bea, bea_id) = t.x.join("bea");
    t.reply_as(&bea, "Seen", json!({}));
    let sent = t.reply("just between us", json!({ "peopleOnly": true, "answerBy": t.x.lead }));
    assert_eq!((t.lead_runs(), &sent["started"]), (1, &Value::Null));
    assert!(!t.told(&t.x.lead, &sent), "the AI is not told");
    assert!(t.told(&bea_id, &sent), "people are");
    // A tag is a tag, whatever the box was set to.
    t.reply(&format!("<@{}> now you", t.x.lead), json!({ "peopleOnly": true }));
    assert_eq!(t.lead_runs(), 2);
}

#[test]
fn a_teammates_plain_reply_never_sets_off_or_asks_for_somebody_elses_ai() {
    let t = Thread::new("answers-teammate");
    let (sam, sam_id) = t.x.join("sam");
    let who = t.says(&sam);
    assert_eq!((&who["state"], &who["owner"], &who["device"]), (&json!("owner"), &json!("Rohan"), &json!("mac")));
    assert!(who.get("level").is_none());
    let sent = t.reply_as(&sam, "do it again", t.to_lead());
    assert_eq!((t.lead_runs(), &sent["started"]), (1, &Value::Null));
    let asked = || t.x.w.ui("runRequests:list", json!({ "workspaceId": t.x.s.ws })).as_array().unwrap().len();
    assert_eq!(asked(), 0, "the owner is not asked");
    // The same words with a tag ask him.
    let sent = t.reply_as(&sam, &format!("<@{}> do it again", t.x.lead), json!({}));
    assert_eq!((t.lead_runs(), asked(), &sent["started"]), (1, 1, &Value::Null));

    // Someone the owner lets start runs replies as they tag: at their reach, and within their limit.
    t.settings(json!({ "allowed": [sam_id], "dailyLimit": 1, "overrides": [], "levels": [{ "memberId": sam_id, "level": "chat" }] }));
    let who = t.says(&sam);
    assert_eq!((&who["state"], &who["level"]), (&json!("ready"), &json!("chat")));
    t.reply_as(&sam, "once more", t.to_lead());
    assert_eq!((t.lead_runs(), &t.x.last_run(&t.x.lead)["starterId"]), (2, &json!(sam_id)));
    let who = t.says(&sam);
    assert_eq!(who["state"], "limit");
    assert!(who["reason"].as_str().unwrap().starts_with("You have used your 1 run"), "{who}");
    t.reply_as(&sam, "and again", t.to_lead());
    assert_eq!(t.lead_runs(), 2);
}

#[test]
fn a_teammates_plain_reply_rings_no_doorbell_and_the_owners_does() {
    let t = Thread::new("answers-doorbell");
    let (sam, _) = t.x.join("sam");
    let status = t.x.w.id_of(Table::AgentStatus, &[("memberId", json!(t.x.lead))]);
    t.x.w.patch(Table::AgentStatus, &status, json!({ "runner": false }));
    let wake = t.x.w.put(
        Table::AgentWakes,
        json!({ "workspaceId": t.x.s.ws, "memberId": t.x.lead, "url": "https://wake.example.test/", "secret": "sealed" }),
    );
    let rung = || t.x.row(Table::AgentWakes, &wake).contains_key("pendingSince");
    assert_eq!(t.says(&sam)["state"], "owner");
    t.reply_as(&sam, "are you there?", t.to_lead());
    assert!(!rung());
    assert_eq!(t.mine()["state"], "inbox");
    let sent = t.reply("are you there?", t.to_lead());
    assert!(rung() && t.told(&t.x.lead, &sent));
    assert_eq!((t.lead_runs(), &sent["started"]), (1, &Value::Null));
}

#[test]
fn an_ais_words_set_no_other_ai_off() {
    let t = Thread::new("answers-ai");
    let codex = t.x.w.member(&t.x.s, CODEX);
    t.say(&codex, Kind::Note, "I think so too", None);
    assert_eq!(t.lead_runs(), 1);
    // Not even one that says who should answer.
    let me = t.x.row(Table::Members, &codex);
    let ctx = Ctx::new(&t.x.w.app, &t.x.w.app.identity);
    let a = PostArgs {
        channel_id: t.x.general.clone(),
        parent_id: Some(t.root.clone()),
        body: "over to you".into(),
        answer_by: Some(t.x.lead.clone()),
        ..PostArgs::default()
    };
    t.x.w.app.store.write(|w| post_message(&ctx, w, &me, a).map(|_| ()).map_err(anyhow::Error::from)).unwrap();
    assert_eq!(t.lead_runs(), 1);
}

#[test]
fn only_an_ai_that_spoke_in_the_thread_can_be_named() {
    let t = Thread::new("answers-stranger");
    let codex = t.x.w.member(&t.x.s, CODEX);
    t.reply("hello", json!({ "answerBy": codex }));
    assert!(t.x.runs_of(&codex).is_empty());
    // What the app wrote in its name, that it could not start, is not it speaking.
    t.x.w.put(
        Table::Messages,
        json!({ "workspaceId": t.x.s.ws, "channelId": t.x.general, "parentId": t.root, "authorId": codex,
                "kind": "system", "body": "Run not started. The requester was notified.", "mentions": [] }),
    );
    assert_eq!(t.mine()["agentId"], json!(t.x.lead));
    t.reply("hello", json!({ "answerBy": codex }));
    assert!(t.x.runs_of(&codex).is_empty());
    // A thread only people are in has no one to answer, and neither has a person's name in the argument.
    let quiet = t.x.send(json!({ "channelId": t.x.general, "body": "Lunch?" }));
    assert_eq!(t.x.w.ui("messages:answers", json!({ "rootId": quiet })), Value::Null);
    t.reply("hello", json!({ "answerBy": t.x.s.owner }));
    // An AI that started the thread has spoken in it.
    let post = t.x.w.ok(&t.x.hash, CODEX, "post", json!({ "channel": "general", "text": "Standup notes are up" }));
    let root = post["message"]["id"].as_str().or_else(|| post["id"].as_str()).unwrap().to_owned();
    assert_eq!(t.x.w.ui("messages:answers", json!({ "rootId": root }))["agentId"], json!(codex));
}

#[test]
fn an_archived_ai_or_one_outside_the_folder_or_a_person_without_ais_gets_nothing_started() {
    let t = Thread::new("answers-refused");
    let (sam, sam_id) = t.x.join("sam");
    t.settings(json!({ "allowed": [sam_id], "dailyLimit": 20, "overrides": [] }));
    t.x.w.set_access(
        &sam_id,
        None,
        json!({ "chat": "edit", "issues": "edit", "docs": "edit", "boards": "edit", "agents": "view" }),
    );
    assert_eq!(t.says(&sam)["state"], "denied");
    t.reply_as(&sam, "go on", t.to_lead());
    assert_eq!(t.lead_runs(), 1);

    // The channel moves into a folder lead is not in.
    let admin = t.x.w.ui("folders:create", json!({ "projectId": t.x.res, "name": "Admin" }));
    t.x.w.ui("folders:setAccess", json!({ "folderId": admin, "members": [] }));
    t.x.w.patch(Table::Channels, &t.x.general, json!({ "folderId": admin }));
    assert_eq!(t.mine()["state"], "unseen");
    t.reply("go on", t.to_lead());
    assert_eq!(t.lead_runs(), 1);
    t.x.w.patch(Table::Channels, &t.x.general, json!({ "folderId": null }));
    assert_eq!(t.mine()["state"], "ready");

    t.x.w.patch(Table::Members, &t.x.lead, json!({ "archivedAt": 1 }));
    assert_eq!(t.mine()["state"], "archived");
    let sent = t.reply("go on", t.to_lead());
    assert_eq!((t.lead_runs(), &sent["started"]), (1, &Value::Null));
}

#[test]
fn a_reply_while_it_works_joins_the_run_that_waits_or_follows_the_one_going() {
    let t = Thread::new("answers-busy");
    t.reply("first", t.to_lead());
    let sent = t.reply("second", t.to_lead());
    assert_eq!((t.lead_runs(), &sent["started"]), (2, &json!([t.x.lead])));
    let waiting = t.x.last_run(&t.x.lead);
    let prompt = waiting["prompt"].as_str().unwrap();
    assert!(prompt.contains("first") && prompt.ends_with("added:\n\nsecond"), "{prompt}");
    t.x.claim(&waiting);
    t.reply("third", t.to_lead());
    t.reply("fourth", t.to_lead());
    let runs = t.x.runs_of(&t.x.lead);
    assert_eq!(runs.len(), 3, "never two at once, and one follow-up");
    assert_eq!((&runs[2]["afterRunId"], &runs[2]["status"]), (&waiting["_id"], &json!("queued")));
    let prompt = runs[2]["prompt"].as_str().unwrap();
    assert!(prompt.contains("third") && prompt.contains("fourth"), "{prompt}");
}

#[test]
fn an_open_session_that_spoke_last_hears_the_reply_and_no_run_starts_beside_it() {
    let t = Thread::new("answers-session");
    let (sam, _) = t.x.join("sam");
    let key = t.x.w.id_of(Table::ApiKeys, &[("tokenHash", json!(t.x.hash))]);
    let session = t.x.w.put(
        Table::LiveSessions,
        json!({ "workspaceId": t.x.s.ws, "agentId": t.x.lead, "keyId": key, "ownerId": t.x.s.owner, "cli": "claude",
                "cliSessionId": "7f3a0000-0000", "handle": "7f3a", "startedAt": crate::functions::now_ms(),
                "lastSeenAt": crate::functions::now_ms() }),
    );
    t.say(&t.x.lead, Kind::Note, "I have it open here", Some(session.clone()));
    assert_eq!(t.mine()["state"], "open");
    // Its owner has not let Sam push into it.
    assert_eq!(t.says(&sam)["state"], "owner");
    let sent = t.reply("good", t.to_lead());
    assert_eq!((t.lead_runs(), &sent["started"]), (1, &Value::Null));
    assert!(t.told(&t.x.lead, &sent));
    // Closed, the next reply starts a run as a tag does.
    t.x.w.patch(Table::LiveSessions, &session, json!({ "endedAt": 1 }));
    assert_eq!(t.mine()["state"], "ready");
    t.reply("still there?", t.to_lead());
    assert_eq!(t.lead_runs(), 2);
}

#[test]
fn editing_a_plain_reply_or_sending_it_twice_starts_nothing_more() {
    let t = Thread::new("answers-edit");
    let send = json!({ "answerBy": t.x.lead, "sendId": "reply-0000000000000001" });
    let sent = t.reply("shorter please", send.clone());
    assert_eq!(t.reply("shorter please", send)["id"], sent["id"]);
    let run = t.x.last_run(&t.x.lead);
    assert_eq!(t.lead_runs(), 2);
    t.x.w.ui("messages:edit", json!({ "id": sent["id"], "body": "shorter, please" }));
    assert_eq!((t.lead_runs(), &t.x.last_run(&t.x.lead)["prompt"]), (2, &run["prompt"]));
}

#[test]
fn a_message_that_starts_a_thread_has_no_one_to_answer_it() {
    let t = Thread::new("answers-root");
    let args = json!({ "channelId": t.x.general, "body": "New topic", "answerBy": t.x.lead });
    assert_eq!(t.x.w.ui("messages:deliver", args)["started"], Value::Null);
    assert_eq!(t.lead_runs(), 1);
}

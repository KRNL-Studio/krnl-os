//! lib/agentHooks.ts `onAgentAddressed`, as messages and issues reach it: the cases of agentRuns.test.ts and
//! runLimits.test.ts where a mention, a comment or an assignment puts an agent to work, and a hand-off a
//! run makes with the agent API's `summon`.

use krnl_core::access::{Viewer, Visible};
use krnl_core::Table;
use krnl_store::{Doc, Order, Read};
use serde_json::{json, Value};

use super::agent_api::tests::{Studio, World};
use super::agent_dispatch::Reply;
use crate::access::Perms;
use crate::functions::chat::{post_message, Kind, PostArgs};
use crate::functions::keys::sha256;
use crate::functions::world::person;
use crate::rpc::Ctx;
use crate::Identity;

/// Every row with `field` equal to `value`, read as the test (no viewer to check).
fn every(r: &Read, table: Table, field: &str, value: Value) -> anyhow::Result<Vec<Doc>> {
    let anyone = Viewer { user_id: String::new(), memberships: Default::default() };
    Ok(r.scan(table, &[(field, value)], Order::Asc, None)?
        .visible_take(&anyone, &|_: &Viewer, _: &Doc| true, usize::MAX)
        .into_iter()
        .map(Visible::into_inner)
        .collect())
}

const LEAD: &str = "claude-code@mac";
const SCOUT: &str = "cursor@mac";
const CODEX: &str = "codex@mac";

/// Rohit owns the workspace and the MacBook, whose runner hosts lead, scout and codex.
// TS: hub/convex/agentRuns.test.ts:10
struct Runs {
    w: World,
    s: Studio,
    res: String,
    hash: String,
    lead: String,
    general: String,
}

impl Runs {
    fn new(name: &str) -> Runs {
        let w = World::new(name);
        let s = w.studio("KRNL");
        let res = w.project(&s, "ResumeGuru");
        let made = w.ui("keys:create", json!({ "workspaceId": s.ws, "label": "MacBook" }));
        let hash = sha256(made["key"].as_str().unwrap());
        w.ok(
            &hash,
            LEAD,
            "runner_poll",
            json!({ "device": "mac", "agents": [LEAD, SCOUT, CODEX], "sealed": true, "levels": true }),
        );
        let lead = w.member(&s, LEAD);
        let general = w.id_of(
            Table::Channels,
            &[("workspaceId", json!(s.ws)), ("projectId", json!(res)), ("name", json!("general"))],
        );
        Runs { w, s, res, hash, lead, general }
    }

    fn row(&self, table: Table, id: &str) -> Doc {
        self.w.app.store.read(|r| r.get(table, id)).unwrap().unwrap()
    }

    /// An issue's key, `${project.key}-${issue.number}`.
    fn key(&self, issue: &Value) -> String {
        let issue = self.row(Table::Issues, issue["id"].as_str().unwrap());
        let project = self.row(Table::Projects, issue["projectId"].as_str().unwrap());
        format!("{}-{}", project["key"].as_str().unwrap(), issue["number"])
    }

    fn runner(&self, action: &str, args: Value) -> Value {
        self.w.ok(&self.hash, LEAD, action, args)
    }

    fn send(&self, args: Value) -> String {
        self.w.ui("messages:send", args).as_str().unwrap().to_owned()
    }

    /// Every run of an agent, oldest first.
    fn runs_of(&self, agent: &str) -> Vec<Doc> {
        let mut runs: Vec<Doc> = self.w.app.store.read(|r| every(r, Table::Runs, "agentId", json!(agent))).unwrap();
        runs.sort_by(|a, b| a["_creationTime"].as_f64().partial_cmp(&b["_creationTime"].as_f64()).unwrap());
        runs
    }

    fn last_run(&self, agent: &str) -> Doc {
        self.runs_of(agent).pop().expect("a run")
    }

    fn claim(&self, run: &Doc) -> String {
        let won = self.runner(
            "run_claim",
            json!({ "id": run["_id"], "device": "mac", "runner": "r1", "hold": true, "levels": true }),
        );
        assert_eq!(won["won"], true);
        won["token"].as_str().unwrap().to_owned()
    }

    fn inbox_titles(&self, who: &Identity) -> Vec<String> {
        let items = self.w.ui_as(who, "inbox:list", json!({ "workspaceId": self.s.ws })).unwrap();
        items.as_array().unwrap().iter().map(|i| i["n"]["title"].as_str().unwrap().to_owned()).collect()
    }

    /// A person let in with a room code to edit everything, as runLimits.test.ts's Manmeet.
    fn join(&self, letters: &str) -> (Identity, String) {
        let code = self.w.ui("rooms:createCode", json!({ "workspaceId": self.s.ws, "perms": Perms::ALL_EDIT }));
        let who = person(letters);
        self.w.ui_as(&who, "users:ensure", json!({})).unwrap();
        self.w.ui_as(&who, "rooms:enter", json!({ "code": code["display"] })).unwrap();
        let id = self.w.member(&self.s, &who.name);
        (who, id)
    }
}

fn id(d: &Doc) -> &str {
    d["_id"].as_str().unwrap()
}

// TS: hub/convex/agentRuns.test.ts:51
#[test]
fn a_hand_off_from_a_run_stays_inside_the_folders_the_run_is_in() {
    let x = Runs::new("hooks-hand-off");
    let scout = x.w.member(&x.s, SCOUT);
    let admin = x.w.ui("folders:create", json!({ "projectId": x.res, "name": "Admin" })).as_str().unwrap().to_owned();
    x.w.ui("folders:setAccess", json!({ "folderId": admin, "members": [x.lead] }));
    let channel = x.w.ui(
        "channels:create",
        json!({ "workspaceId": x.s.ws, "projectId": x.res, "folderId": admin, "name": "admin" }),
    );
    x.send(json!({ "channelId": channel, "body": format!("<@{}> the salary bands are in the sheet", x.lead) }));
    let run = x.last_run(&x.lead);
    let token = sha256(&x.claim(&run));
    let ask = json!({ "to": SCOUT, "prompt": "Summarise the salary bands" });

    // scout is not in Admin, so lead cannot hand it work from there.
    match x.w.dispatch(&token, "", "summon", ask.clone()) {
        Reply::Refused { code, status, .. } => assert_eq!((code.as_str(), status), ("forbidden", 403)),
        other => panic!("{other:?}"),
    }
    assert!(x.runs_of(&scout).is_empty());

    // Let in, scout gets the run, filed where lead's run is, so it reports nowhere wider.
    x.w.ui("folders:setAccess", json!({ "folderId": admin, "members": [x.lead, scout] }));
    match x.w.dispatch(&token, "", "summon", ask) {
        Reply::Result(v) => assert!(v["run"].is_string(), "{v}"),
        other => panic!("{other:?}"),
    }
    let handed = x.last_run(&scout);
    assert_eq!((&handed["channelId"], &handed["threadId"]), (&channel, &run["threadId"]));

    // A refusal summon answers as a result reaches the agent as a refusal, with its status: a run three
    // hand-offs deep may not hand on again. TS: hub/convex/agentDispatch.ts:120
    x.w.patch(Table::Runs, id(&run), json!({ "depth": 3 }));
    match x.w.dispatch(&token, "", "summon", json!({ "to": SCOUT, "prompt": "Once more" })) {
        Reply::Refused { code, message, status, .. } => {
            assert_eq!((code.as_str(), status), ("forbidden", 403));
            assert!(message.starts_with("This chain of agents has handed off 3 times."), "{message}");
        }
        other => panic!("{other:?}"),
    }
    assert_eq!(x.runs_of(&scout).len(), 1);
}

// TS: hub/convex/agentRuns.test.ts:71
#[test]
fn a_mention_while_the_agent_is_busy_in_that_thread_is_queued_or_merged_and_the_sender_hears() {
    let x = Runs::new("hooks-busy");
    let root = x.send(json!({ "channelId": x.general, "body": format!("<@{}> draft the launch note", x.lead) }));
    // Still queued: a second mention joins the queued run.
    x.send(json!({ "channelId": x.general, "parentId": root, "body": format!("<@{}> and keep it short", x.lead) }));
    let runs = x.runs_of(&x.lead);
    assert_eq!(runs.len(), 1);
    assert!(runs[0]["prompt"].as_str().unwrap().contains("keep it short"));
    assert!(x.inbox_titles(&x.w.app.identity).contains(&"claude-code@mac has your message".to_owned()));

    // Running: a third mention waits for it, as a follow-up run, and is not offered until it ends.
    x.claim(&runs[0]);
    x.send(json!({ "channelId": x.general, "parentId": root, "body": format!("<@{}> also add the date", x.lead) }));
    let runs = x.runs_of(&x.lead);
    assert_eq!(runs.len(), 2);
    assert_eq!((&runs[1]["status"], &runs[1]["afterRunId"]), (&json!("queued"), &runs[0]["_id"]));
    assert!(runs[1]["prompt"].as_str().unwrap().contains("also add the date"));
    let offered = || {
        let polled =
            x.runner("runner_poll", json!({ "device": "mac", "agents": [LEAD], "sealed": true, "levels": true }));
        polled["runs"].as_array().unwrap().iter().map(|r| r["id"].as_str().unwrap().to_owned()).collect::<Vec<_>>()
    };
    assert!(!offered().contains(&id(&runs[1]).to_owned()));
    let second = x.runner(
        "run_claim",
        json!({ "id": runs[1]["_id"], "device": "mac", "runner": "r1", "hold": true, "levels": true }),
    );
    assert_eq!(second["won"], false);
    x.runner("run_update", json!({ "id": runs[0]["_id"], "status": "done", "exit": 0 }));
    assert!(offered().contains(&id(&runs[1]).to_owned()));
}

// TS: hub/convex/agentRuns.test.ts:126
#[test]
fn a_mention_in_an_issue_comment_hands_the_agent_the_comment() {
    let x = Runs::new("hooks-comment");
    let issue = x.w.ui("issues:create", json!({ "projectId": x.res, "title": "Pricing page" }));
    let body = format!("<@{}> please check the copy deck against the FAQ", x.lead);
    x.w.ui("issues:comment", json!({ "issueId": issue["id"], "body": body }));
    let run = x.last_run(&x.lead);
    let prompt = run["prompt"].as_str().unwrap();
    assert!(prompt.contains("please check the copy deck against the FAQ"));
    let key = x.key(&issue);
    assert!(prompt.contains(&format!("Rohit mentioned you in a comment on {key}: Pricing page")), "{prompt}");
    assert!(prompt.contains("The issue says:\n(no description)"), "{prompt}");
}

// TS: hub/convex/issues.ts:527 (tellAssignee), with lib/agentHooks.ts:91
#[test]
fn an_agent_given_an_issue_gets_a_run_about_it_and_one_given_it_by_itself_does_not() {
    let x = Runs::new("hooks-assigned");
    let issue = x.w.ui(
        "issues:create",
        json!({ "projectId": x.res, "title": "Pricing page", "description": "  Use the new tiers.  ", "assigneeId": x.lead }),
    );
    let run = x.last_run(&x.lead);
    assert_eq!(run["issueId"], issue["id"]);
    let key = x.key(&issue);
    let asked = format!("Rohit assigned you {key}: Pricing page\n\n  Use the new tiers.");
    assert_eq!(run["prompt"], json!(asked));
    // Given it again while that run waits: that run is told so, and no second run starts.
    x.w.ui("issues:update", json!({ "issueId": issue["id"], "assigneeId": null }));
    x.w.ui("issues:update", json!({ "issueId": issue["id"], "assigneeId": x.lead }));
    assert_eq!(x.runs_of(&x.lead).len(), 1);
    let runs = x.runs_of(&x.lead);
    assert_eq!(runs.len(), 1);
    assert_eq!(runs[0]["prompt"], json!(format!("{asked}\n\nRohit added:\n\n{key}: Pricing page")));
    assert!(x.inbox_titles(&x.w.app.identity).contains(&"claude-code@mac has your message".to_owned()));
}

// TS: hub/convex/agentRuns.test.ts:96 (KOB-491).
#[test]
fn a_queued_mention_respects_run_policy_and_accountable_starters() {
    let x = Runs::new("hooks-queued-policy");
    let (sam, sam_id) = x.join("sam");
    let root = x.send(json!({ "channelId": x.general, "body": format!("<@{}> first request", x.lead) }));
    let ask = |body| {
        x.w.ui_as(
            &sam,
            "messages:send",
            json!({
                "channelId": x.general, "parentId": root, "body": format!("<@{}> {body}", x.lead),
            }),
        )
        .unwrap();
    };
    let own = x.last_run(&x.lead);
    ask("denied request");
    assert_eq!(x.runs_of(&x.lead).len(), 1);
    let run_of = |r: &Doc| x.row(Table::Runs, r["_id"].as_str().unwrap());
    assert_eq!(run_of(&own)["prompt"], own["prompt"]);
    let key = x.w.id_of(Table::ApiKeys, &[("tokenHash", json!(x.hash))]);
    x.w.ui(
        "runLimits:update",
        json!({ "keyId": key, "settings": { "allowed": [sam_id], "dailyLimit": 1, "overrides": [] } }),
    );
    ask("allowed request");
    let runs = x.runs_of(&x.lead);
    assert_eq!(runs.len(), 2);
    let hers = runs.iter().find(|r| r["starterId"] == sam_id).unwrap();
    assert_eq!(hers["afterRunId"], own["_id"]);
    assert_eq!(hers["accountableStarterIds"], json!([sam_id]));
    assert!(hers["prompt"].as_str().unwrap().contains("allowed request"));
    ask("over quota");
    assert_eq!(x.runs_of(&x.lead).len(), 2);
    assert_eq!(run_of(hers)["prompt"], hers["prompt"]);
}

// TS: hub/convex/agentRuns.test.ts:120 (summon records its reply thread).
#[test]
fn a_summon_records_the_root_and_later_mentions_wait_for_it() {
    let x = Runs::new("hooks-explicit-thread");
    let scout = x.w.member(&x.s, SCOUT);
    let root = x.send(json!({ "channelId": x.general, "body": "Launch notes" }));
    let reply = x.send(json!({ "channelId": x.general, "parentId": root, "body": "Add the date" }));
    let run_id = x.runner("summon", json!({ "to": SCOUT, "prompt": "Draft the release notes", "thread": reply }))
        ["run"]
        .as_str()
        .unwrap()
        .to_owned();
    let run = x.row(Table::Runs, &run_id);
    assert_eq!(run["threadId"], root);
    assert_eq!(run["channelId"], x.general);
    x.send(json!({ "channelId": x.general, "parentId": root, "body": format!("<@{scout}> send a summary too") }));
    let follow_up = x.runs_of(&scout).into_iter().find(|r| r.get("afterRunId") == Some(&json!(run_id))).unwrap();
    assert_eq!(follow_up["threadId"], root);
}

// TS: hub/convex/agentRuns.test.ts:137 (a mention finds a legacy summon).
#[test]
fn a_legacy_thread_in_a_prompt_is_found_past_unrelated_queued_runs() {
    for with_channel in [true, false] {
        let x = Runs::new("hooks-legacy-thread");
        let scout = x.w.member(&x.s, SCOUT);
        let root = x.send(json!({ "channelId": x.general, "body": "Launch notes" }));
        let legacy =
            x.w.app
                .store
                .write(|w| {
                    let insert = |prompt: String| {
                        let mut run = crate::functions::fields(json!({
                            "workspaceId": x.s.ws, "agentId": scout, "requestedBy": x.s.owner,
                            "status": "queued", "expiresAt": crate::functions::now_ms() + 60_000.0, "prompt": prompt,
                        }));
                        if with_channel {
                            run.insert("channelId".into(), json!(x.general));
                        }
                        w.insert(Table::Runs, run)
                    };
                    for n in 0..51 {
                        insert(format!("Unrelated request {n}"))?;
                    }
                    let id = insert(format!("Reply in thread {root}"))?;
                    for n in 0..51 {
                        insert(format!("Other request {n}"))?;
                    }
                    Ok(id)
                })
                .unwrap();
        x.send(json!({ "channelId": x.general, "parentId": root, "body": format!("<@{scout}> send a summary too") }));
        let follow_up = x.runs_of(&scout).into_iter().find(|r| r.get("threadId") == Some(&json!(root))).unwrap();
        assert_eq!(follow_up["afterRunId"], legacy);
    }
}

// TS: hub/convex/runLimits.test.ts:42 (the mention)
#[test]
fn a_mention_a_person_may_not_start_leaves_a_readable_refusal_in_the_thread() {
    let x = Runs::new("hooks-refused-mention");
    let (manmeet, _) = x.join("manmeet");
    let channel = x.w.channel(&x.s, None);
    let message = x
        .w
        .ui_as(&manmeet, "messages:send", json!({ "channelId": channel, "body": format!("<@{}> please work", x.lead) }))
        .unwrap();
    let replies: Vec<Doc> = x.w.app.store.read(|r| every(r, Table::Messages, "parentId", message.clone())).unwrap();
    assert_eq!(replies.len(), 1);
    assert_eq!((&replies[0]["kind"], &replies[0]["authorId"]), (&json!("system"), &json!(x.lead)));
    assert_eq!(replies[0]["body"], "Run not started. The requester was notified.");
    let root = x.row(Table::Messages, message.as_str().unwrap());
    assert_eq!((&root["body"], &root["replyCount"]), (&json!(format!("<@{}> please work", x.lead)), &json!(1)));
    assert!(x.runs_of(&x.lead).is_empty());
    let items = x.w.ui_as(&manmeet, "inbox:list", json!({ "workspaceId": x.s.ws })).unwrap();
    let refused = items.as_array().unwrap().iter().find(|i| i["n"]["title"] == "claude-code@mac could not start");
    assert!(refused.is_some_and(|i| i["n"]["preview"].as_str().unwrap().contains("Ask Rohit")), "{items}");
}

// TS: hub/convex/runLimits.test.ts:218
#[test]
fn issue_assignments_are_gated_and_leave_a_readable_refusal() {
    let x = Runs::new("hooks-refused-issue");
    let (manmeet, _) = x.join("manmeet");
    let project = x.w.ui("projects:create", json!({ "workspaceId": x.s.ws, "name": "Website" }));
    let issue =
        x.w.ui_as(
            &manmeet,
            "issues:create",
            json!({ "projectId": project, "title": "Write the brief", "assigneeId": x.lead }),
        )
        .unwrap();
    assert!(x.runs_of(&x.lead).is_empty());
    let items = x.w.ui_as(&manmeet, "inbox:list", json!({ "workspaceId": x.s.ws })).unwrap();
    let told = items.as_array().unwrap().iter().any(|i| {
        i["n"]["issueId"] == issue["id"] && i["n"]["preview"].as_str().is_some_and(|p| p.contains("Ask Rohit"))
    });
    assert!(told, "{items}");
}

// TS: hub/convex/runLimits.test.ts:227
#[test]
fn an_assignment_refusal_reaches_the_asker_with_issues_access_and_no_chat_access() {
    let x = Runs::new("hooks-refused-issue-quiet");
    let (manmeet, member) = x.join("manmeet");
    let project = x.w.ui("projects:create", json!({ "workspaceId": x.s.ws, "name": "Website" }));
    x.w.ui(
        "members:setAccess",
        json!({ "memberId": member, "perms": {
            "chat": "none", "issues": "edit", "docs": "edit", "boards": "edit", "agents": "edit"
        }}),
    );
    let issue =
        x.w.ui_as(
            &manmeet,
            "issues:create",
            json!({ "projectId": project, "title": "Write the brief", "assigneeId": x.lead }),
        )
        .unwrap();
    let said: Vec<Doc> = x.w.app.store.read(|r| every(r, Table::Messages, "workspaceId", json!(x.s.ws))).unwrap();
    assert!(!said
        .iter()
        .any(|m| m["kind"] == "system" && m["body"].as_str().is_some_and(|body| body.starts_with("Run not started"))));
    let items = x.w.ui_as(&manmeet, "inbox:list", json!({ "workspaceId": x.s.ws })).unwrap();
    let refusal = items
        .as_array()
        .unwrap()
        .iter()
        .map(|row| &row["n"])
        .find(|n| n["issueId"] == issue["id"] && n["preview"].as_str().is_some_and(|p| p.contains("Ask Rohit")))
        .unwrap();
    assert!(refusal.get("channelId").is_none());
    assert!(refusal.get("messageId").is_none());
}

// TS: hub/convex/runLimits.test.ts:276
#[test]
fn legacy_refusals_lose_their_issue_ids_in_channel_and_thread_reads() {
    let x = Runs::new("legacy-refusals");
    let (person, _) = x.join("person");
    let channel = x.w.channel(&x.s, None);
    let issue = x.w.ui("issues:create", json!({ "projectId": x.res, "title": "Private issue" }));
    let root = x.w.ui_as(&person, "messages:send", json!({ "channelId": channel, "body": "Public thread" })).unwrap();
    let make = |parent: Option<&str>| {
        let mut doc = json!({ "workspaceId": x.s.ws, "channelId": channel, "issueId": issue["id"],
            "authorId": x.lead, "kind": "system", "body": "Run not started: old reason", "mentions": [] });
        if let Some(parent) = parent {
            doc["parentId"] = json!(parent);
        }
        x.w.put(Table::Messages, doc)
    };
    let top = make(None);
    let reply = make(root.as_str());
    let page =
        x.w.ui_as(
            &person,
            "messages:list",
            json!({ "channelId": channel, "paginationOpts": { "numItems": 20, "cursor": null } }),
        )
        .unwrap();
    let thread = x.w.ui_as(&person, "messages:thread", json!({ "rootId": root })).unwrap();
    for (items, id) in [(&page["page"], top), (&thread["replies"], reply)] {
        let entry = items.as_array().unwrap().iter().find(|item| item["message"]["_id"] == id).unwrap();
        assert!(entry["message"].get("issueId").is_none());
        assert_eq!(entry["message"]["body"], "Run not started. The requester was notified.");
    }
}

// TS: hub/convex/messages.ts:227 (addressAgents) and lib/agentHooks.ts:38
#[test]
fn an_agents_own_result_and_mentions_of_itself_start_no_run() {
    let x = Runs::new("hooks-result");
    let codex = x.w.member(&x.s, CODEX);
    let me = x.row(Table::Members, &codex);
    let say = |kind: Kind, body: String| {
        let ctx = Ctx::new(&x.w.app, &x.w.app.identity);
        let a = PostArgs { channel_id: x.general.clone(), body, kind: Some(kind), ..PostArgs::default() };
        x.w.app.store.write(|w| post_message(&ctx, w, &me, a).map(|_| ()).map_err(anyhow::Error::from)).unwrap();
    };
    say(Kind::Result, format!("<@{}> done", x.lead));
    assert!(x.runs_of(&x.lead).is_empty(), "a result is a report, not a hand-off");
    say(Kind::Note, format!("<@{}> over to you", x.lead));
    assert_eq!(x.runs_of(&x.lead).len(), 1, "a note is a hand-off");
    say(Kind::Note, format!("<@{codex}> a note to myself"));
    assert!(x.runs_of(&codex).is_empty());
}

// TS: hub/convex/lib/agentHooks.ts:79
#[test]
fn a_restart_is_the_first_mention_followed_by_new_as_a_word() {
    let at = |body: &str| super::agent_hooks::restart_at(body, "abc");
    assert_eq!(at("<@abc> /new draft it"), Some((6, 11)));
    assert_eq!(at("<@abc>/new"), Some((6, 10)));
    assert_eq!(at("<@abc> /newer"), None);
    assert_eq!(at("<@abc> /new_"), None);
    assert_eq!(at("<@abc> /new-x"), Some((6, 11)));
    // JavaScript's \s takes in a no-break space, and the first mention that fits is the one.
    assert_eq!(at("<@abc> hi <@abc>\u{a0}/new"), Some((16, 22)));
    assert_eq!(at("<@abd> /new"), None);
}

#[test]
fn shared_run_links_survive_missing_parents_and_terminal_cut_repair() {
    use krnl_core::sync_types::{
        BatchProvenance, Change, Feature, Field, Operation, Place, Placement, RowMutation, RowOrigin, Scope,
        TransactionId, TypedRowId, WriteKind,
    };
    use krnl_core::{new_id, Hlc};
    use krnl_store::sync_rebuild::BatchEligibilityV2;
    use std::collections::BTreeMap;

    use super::agent_hooks::shared_live_links;
    use crate::functions::doc_content::tests::activate_shared_baseline;
    use crate::functions::world::World as ApiWorld;
    let world = ApiWorld::new("shared-run-link");
    let agent = new_id(Table::Members);
    // Cut repair withdraws a link when its issue is missing.
    let issue = world.put(Table::Issues, json!({ "workspaceId": world.ws, "title": "Linked issue" }));
    let parent = new_id(Table::Runs);
    world.put(
        Table::RunIssues,
        json!({
            "workspaceId": world.ws, "agentId": agent, "issueId": issue, "runId": parent, "runOrder": 1,
        }),
    );
    world
        .app
        .store
        .write(|w| {
            activate_shared_baseline(w, &world.ws, None, [], [8; 32])?;
            let read = || shared_live_links(w, &world.ws, &agent, &issue, None, 10);
            assert!(read()?.is_empty());
            assert_eq!(w.count(Table::RunIssues, &[("issueId", json!(issue))])?, 1);

            let scope = Scope {
                workspace: TypedRowId::new(Table::Workspaces, world.ws.clone())?,
                place: Place::Workspace,
                feature: Feature::Issues,
                epoch: 1,
            };
            let creation = TransactionId([8; 16]);
            let row = TypedRowId::new(Table::Runs, parent.clone())?;
            let origin = RowOrigin::Created { device: [7; 32], transaction: creation };
            let change = |millis, field: &str, value| Operation {
                kind: WriteKind::User,
                hlc: Hlc { millis, counter: 0, device: 2 },
                change: Change::Set { field: Field::Column(field.into()), value },
            };
            w.apply_batch_v2(
                &BatchProvenance { scope: scope.clone(), author: [7; 32], sequence: 1, batch_hash: [1; 32] },
                &[RowMutation {
                    transaction: creation,
                    row: row.clone(),
                    origin: origin.clone(),
                    placement: Placement { before: None, after: Some(scope.clone()) },
                    operations: vec![
                        change(1, "_creationTime", json!(1)),
                        change(1, "workspaceId", json!(world.ws)),
                        change(1, "agentId", json!(agent)),
                        change(1, "status", json!("queued")),
                    ],
                }],
            )?;
            assert_eq!(read()?[0]["_id"], parent);
            w.apply_batch_v2(
                &BatchProvenance { scope: scope.clone(), author: [7; 32], sequence: 2, batch_hash: [2; 32] },
                &[RowMutation {
                    transaction: TransactionId([9; 16]),
                    row: row.clone(),
                    origin: origin.clone(),
                    placement: Placement { before: Some(scope.clone()), after: Some(scope.clone()) },
                    operations: vec![change(2, "status", json!("done"))],
                }],
            )?;
            assert!(read()?.is_empty());
            w.repair_sync_batches_v2(&BTreeMap::from([([2; 32], BatchEligibilityV2::Excluded)]))?;
            assert_eq!(read()?[0]["_id"], parent);
            w.apply_batch_v2(
                &BatchProvenance { scope: scope.clone(), author: [7; 32], sequence: 3, batch_hash: [3; 32] },
                &[RowMutation {
                    transaction: TransactionId([10; 16]),
                    row,
                    origin,
                    placement: Placement { before: Some(scope), after: None },
                    operations: vec![Operation {
                        hlc: Hlc { millis: 3, counter: 0, device: 2 },
                        kind: WriteKind::User,
                        change: Change::Delete,
                    }],
                }],
            )?;
            assert!(read()?.is_empty());
            assert!(w.sync_outbox_v2(0, 10)?.is_empty());
            Ok(())
        })
        .unwrap();
}

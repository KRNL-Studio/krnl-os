//! The public MCP route, a second connection and a fake device runner.
use super::*;
use crate::functions::agent_dispatch::tests::{mcp_result, mcp_tool};

impl Runs {
    /// A connection its person lets start agents, which is asked about first otherwise (connection_tests.rs).
    fn connect(&self, member: &str, name: &str, scope: &str) -> String {
        self.w.app.set_mcp_origin("http://127.0.0.1:5173");
        let token = uuid::Uuid::new_v4().to_string();
        let client = uuid::Uuid::new_v4().to_string();
        self.w.put(Table::McpClients, json!({"clientId":client,"name":name}));
        let grant = self.w.put(
            Table::McpGrants,
            json!({"clientId":client,"memberId":member,"workspaceId":self.s.ws,
            "userId":self.row(Table::Members,member)["userId"],"scope":scope,"resource":"http://127.0.0.1:5173/api/mcp",
            "permissions":{"agents":"allow"}}),
        );
        self.w.put(Table::McpTokens, json!({"tokenHash":sha256(&token),"grantId":grant,"kind":"access"}));
        token
    }

    async fn tool(&self, token: &str, action: &str, args: Value) -> Result<Value, String> {
        let (status, body) = mcp_tool(&self.w.app, token, None, action, args).await;
        mcp_result(status, &body)
    }

    async fn ask_mcp(&self, token: &str) -> Value {
        self.tool(token, "post", json!({"channel_id":self.general,"text":format!("@{LEAD} is it ready?")}))
            .await
            .unwrap()
    }
}

#[tokio::test]
async fn chat_members_hears_a_runner_stop_before_the_next_heartbeat() {
    let x = Runs::new("mcp-offline");
    let token = x.connect(&x.s.owner, "Reader", "read");
    for online in [false, true] {
        let poll =
            if online { json!({"device":"mac", "agents":[LEAD]}) } else { json!({"device":"mac", "stopped":[LEAD]}) };
        x.runner("runner_poll", poll);
        let members = x.tool(&token, "chat_members", json!({"channel_id":x.general})).await.unwrap();
        let agent = members.as_array().unwrap().iter().find(|m| m["handle"] == format!("@{LEAD}")).unwrap();
        assert_eq!(agent["reachable"], online);
    }
}

#[tokio::test]
async fn mcp_wakes_a_runner_and_wait_hears_its_thread_reply() {
    let x = Runs::new("mcp-wake");
    let token = x.connect(&x.s.owner, "<Clau\u{202e}de>", "write");
    let other = x.connect(&x.s.owner, "Codex", "write");
    let members = x.tool(&token, "chat_members", json!({"channel_id":x.general})).await.unwrap();
    assert!(members.as_array().unwrap().iter().any(|m| m["handle"] == format!("@{LEAD}") && m["reachable"] == true));
    let post = x.ask_mcp(&token).await;
    assert!(post.get("status").is_none());
    let run = x.last_run(&x.lead);
    assert_eq!(run["starterId"], x.s.owner);
    assert_eq!(run["threadId"], post["thread"]);
    assert!(run["prompt"].as_str().unwrap().contains("Claude via Rohan"));
    let held = x.claim(&run);
    let args = json!({"thread":post["thread"],"cursor":post["cursor"]});
    let waiter = x.tool(&token, "wait", args);
    tokio::pin!(waiter);
    let runner = async {
        while !x.w.app.hub.has_subscribers() {
            tokio::task::yield_now().await;
        }
        assert!(x.tool(&token, "wait", json!({"seconds":0})).await.unwrap_err().contains("already waiting"));
        let messages = x.tool(&other, "messages", json!({"channel_id":x.general})).await.unwrap();
        assert_eq!(messages[0]["mcpClient"], "Claude");
        assert_eq!(messages[0]["by"], "Rohan");
        assert!(matches!(
            x.w.dispatch(&sha256(&held), "", "post", json!({"reply_to":post["id"],"text":"Ready","kind":"result"})),
            Reply::Result(_)
        ));
    };
    tokio::select! {
        result = &mut waiter => panic!("Wait ended before the runner posted: {result:?}"),
        () = runner => {}
    }
    let answer = waiter.await.unwrap();
    assert_eq!(answer["messages"][0]["text"], "Ready");
    assert_eq!(answer["messages"][0]["by"], LEAD);
    let inbox = x.tool(&token, "inbox", json!({"cursor":post["cursor"]})).await.unwrap();
    assert_eq!(inbox["messages"], answer["messages"]);
    let thread = x.tool(&other, "thread", json!({"id":post["id"]})).await.unwrap();
    assert_eq!(thread[1]["text"], "Ready");
    let empty =
        x.tool(&token, "wait", json!({"thread":post["thread"],"cursor":answer["cursor"],"seconds":0})).await.unwrap();
    assert_eq!(empty["status"], "nothing yet");
    let reply = x.tool(&other, "post", json!({"reply_to":post["id"],"text":"Thanks"})).await.unwrap();
    let next =
        x.tool(&token, "wait", json!({"thread":post["thread"],"cursor":empty["cursor"],"seconds":0})).await.unwrap();
    assert_eq!(next["messages"][0]["id"], reply["id"]);
    assert_eq!(next["messages"][0]["mcpClient"], "Codex");
}

#[tokio::test]
async fn mcp_waits_for_the_same_owner_decision_as_typing_and_cannot_forge_a_sender() {
    let x = Runs::new("mcp-device-access");
    let (who, id) = x.join("marlene");
    let token = x.connect(&id, "Assistant", "write");
    let typed =
        x.w.ui_as(&who, "messages:send", json!({"channelId":x.general,"body":format!("<@{}> is it ready?",x.lead)}))
            .unwrap();
    let post = x.ask_mcp(&token).await;
    assert_eq!(post["status"], "waiting for owner approval");
    let waiting = x.w.ui("runRequests:list", json!({"workspaceId":x.s.ws}));
    let requests = waiting.as_array().unwrap();
    assert_eq!(requests.len(), 2);
    for (request, root) in requests.iter().zip([&typed, &post["id"]]) {
        assert_eq!(request["messageId"], *root);
        let row = x.row(Table::RunRequests, request["_id"].as_str().unwrap());
        assert_eq!(row["askerId"], id);
        assert_eq!(row["ownerId"], x.s.owner);
        assert_eq!(x.row(Table::Messages, root.as_str().unwrap())["authorId"], id);
    }
    assert!(requests[1]["prompt"].as_str().unwrap().contains("Assistant via "));
    let approve = json!({"requestId":requests[1]["_id"], "decision":"send"});
    assert!(x.w.ui_as(&who, "runRequests:decide", approve.clone()).is_err());
    x.w.ui("runRequests:decide", json!({"requestId":requests[0]["_id"],"decision":"dismiss"}));
    assert!(x.runs_of(&x.lead).is_empty());
    x.w.ui("runRequests:decide", approve);
    let run = x.last_run(&x.lead);
    assert_eq!(run["threadId"], post["thread"]);
    assert_eq!(run["accountableStarterIds"], json!([x.s.owner, id]));
    assert_eq!(run["prompt"], requests[1]["prompt"]);
    let args = json!({"channel_id":x.general,"text":"Hello","authorId":x.s.owner,"mcpClient":"Other"});
    assert!(x.tool(&token, "post", args).await.is_err());
    let read = x.connect(&id, "Reader", "read");
    assert_eq!(mcp_tool(&x.w.app, &read, None, "post", json!({"channel_id":x.general,"text":"hello"})).await.0, 403);
    let channels = x.tool(&read, "channels", json!({})).await.unwrap();
    assert!(channels["channels"].as_array().unwrap().iter().any(|c| c["channel_id"] == x.general));
    let too_many = format!("@{LEAD} ").repeat(11);
    assert!(x
        .tool(&token, "post", json!({"channel_id":x.general,"text":too_many}))
        .await
        .unwrap_err()
        .contains("10 mentions"));
    assert!(x.tool(&token, "post", json!({"channel_id":x.general,"text":"a".repeat(20001)})).await.is_err());
}

#[tokio::test]
async fn mcp_question_stops_after_three_agent_handoffs() {
    let x = Runs::new("mcp-chain");
    let token = x.connect(&x.s.owner, "Claude", "write");
    let post = x.ask_mcp(&token).await;
    let scout = x.w.member(&x.s, SCOUT);
    for depth in 0..=3 {
        let (agent, next) = if depth % 2 == 0 { (&x.lead, SCOUT) } else { (&scout, LEAD) };
        let run = x.last_run(agent);
        assert_eq!(run.get("depth").and_then(Value::as_f64).unwrap_or_default(), depth as f64);
        let held = x.claim(&run);
        x.w.ok(&sha256(&held), "", "post", json!({"reply_to":post["id"],"text":format!("@{next} please check")}));
        x.runner("run_update", json!({"id":run["_id"],"status":"done","exit":0}));
    }
    assert_eq!(x.runs_of(&x.lead).len() + x.runs_of(&scout).len(), 4);
    let thread = x.tool(&token, "thread", json!({"id":post["id"]})).await.unwrap();
    assert!(
        thread.as_array().unwrap().iter().any(|m| m["text"].as_str().unwrap().contains("handed off 3 times")),
        "{thread}"
    );
}

#[tokio::test]
async fn mcp_key_label_and_mentions_come_from_the_workspace() {
    let x = Runs::new("mcp-key");
    let token = x.connect(&x.s.owner, "Reader", "read");
    let before = x.tool(&token, "wait", json!({"seconds":0})).await.unwrap();
    let label = "Build helper";
    let (key_id, _) = x.w.key(&x.s, label);
    let key = x.w.raw_key(label);
    let args = json!({"text":"@Rohan ready","channel_id":x.general});
    let (status, body) = mcp_tool(&x.w.app, &key, Some("worker@mac"), "post", args).await;
    let post = mcp_result(status, &body).unwrap();
    let row = x.row(Table::Messages, post["id"].as_str().unwrap());
    assert_eq!(row["mcpClient"], label);
    assert_eq!(row["mcpVia"], "Rohan");
    assert_ne!(row["authorId"], x.s.owner);
    let result = x.tool(&token, "wait", json!({"seconds":0,"cursor":before["cursor"]})).await.unwrap();
    assert_eq!(result["messages"][0]["id"], post["id"]);
    x.w.patch(Table::ApiKeys, &key_id, json!({"scope":{"projects":[x.res],"level":"read"}}));
    let (status, body) = mcp_tool(&x.w.app, &key, None, "post", json!({"text":"no","channel_id":x.general})).await;
    assert_eq!(
        mcp_result(status, &body).unwrap_err(),
        "level: this workspace API key is read-only, so it cannot use post"
    );
}

#[tokio::test]
async fn mcp_follows_current_access_to_private_channels() {
    let x = Runs::new("mcp-private");
    let (_, id) = x.join("alex");
    let token = x.connect(&id, "Assistant", "write");
    let other = x.w.studio("Other");
    let elsewhere = x.w.channel(&other, None);
    let folder = x.w.ui("folders:create", json!({"projectId":x.res,"name":"Restricted"}));
    let private =
        x.w.ui("channels:create", json!({"workspaceId":x.s.ws,"projectId":x.res,"folderId":folder,"name":"private"}));
    let post = x.send(json!({"channelId":private,"body":format!("<@{id}> sent before access changed")}));
    x.w.ui("folders:setAccess", json!({"folderId":folder,"members":[x.lead]}));
    let channels = x.tool(&token, "channels", json!({})).await.unwrap();
    for c in [private, json!(elsewhere)] {
        assert!(channels["channels"].as_array().unwrap().iter().all(|row| row["channel_id"] != c));
        for action in ["messages", "chat_members"] {
            assert!(x.tool(&token, action, json!({"channel_id":c})).await.is_err());
        }
        assert!(x.tool(&token, "post", json!({"channel_id":c,"text":"hello"})).await.is_err());
    }
    assert!(x.tool(&token, "thread", json!({"id":post})).await.is_err());
    assert!(x.tool(&token, "wait", json!({"thread":post,"seconds":0})).await.is_err());
    assert_eq!(x.tool(&token, "inbox", json!({})).await.unwrap()["messages"], json!([]));
}

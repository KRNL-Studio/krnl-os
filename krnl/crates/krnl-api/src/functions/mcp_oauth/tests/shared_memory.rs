//! The promise: tell one AI something, close it, open another, and it already knows. Each test here signs in
//! real MCP connections and speaks to them over a socket, as clients do.
use super::*;

struct Desk {
    w: World,
    s: Studio,
    port: u16,
    server: tokio::task::JoinHandle<()>,
}

impl Drop for Desk {
    fn drop(&mut self) {
        self.server.abort();
    }
}

impl Desk {
    async fn new(name: &str) -> Desk {
        let w = World::new(name);
        let s = w.studio("Northwind");
        let listener = crate::bind(0).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let (_, server) = crate::pair::tests::desktop_core(w.app.clone(), listener);
        Desk { w, s, port, server }
    }

    /// `who` connects a new AI to this workspace.
    async fn connect(&self, who: &Identity, client: &str, scope: &str) -> Value {
        let register = json!({ "client_name": client, "redirect_uris": [REDIRECT] }).to_string();
        let json_type = [("content-type", "application/json")];
        let (status, made) =
            crate::pair::tests::send(self.port, "POST", "/api/mcp/register", &json_type, &register).await;
        assert_eq!(status, 201, "{made}");
        connected_over(&self.w, self.port, who, &self.s.ws, made["client_id"].as_str().unwrap(), scope).await
    }

    async fn tool(&self, tokens: &Value, name: &str, args: Value) -> Value {
        person_tool_over(self.port, tokens, name, args).await
    }

    async fn brief(&self, tokens: &Value) -> String {
        self.tool(tokens, "brief", json!({})).await.as_str().unwrap().to_owned()
    }

    /// Another person in the workspace, let into everything as a workspace code lets them.
    fn teammate(&self, name: &str) -> (Identity, String) {
        let who = Identity { token_identifier: format!("local|{name}"), name: name.into(), email: String::new() };
        let user = self.w.put(Table::Users, json!({ "tokenIdentifier": who.token_identifier, "name": name }));
        let me = self.w.put(
            Table::Members,
            json!({ "workspaceId": self.s.ws, "kind": "human", "userId": user, "name": name, "role": "member" }),
        );
        let all = json!({ "chat": "edit", "issues": "edit", "docs": "edit", "boards": "edit", "agents": "edit" });
        self.w.set_access(&me, None, all);
        (who, me)
    }
}

/// The text with what changes from run to run given a name.
fn steady(text: &str, port: u16, names: &[(&str, &str)]) -> String {
    let mut text = text.replace(&format!("127.0.0.1:{port}"), "krnl.example");
    for (id, name) in names {
        text = text.replace(id, &format!("<{name}>"));
    }
    let time = regex::Regex::new(r"\d{4}-\d\d-\d\d \d\d:\d\d").unwrap();
    let day = regex::Regex::new(r"\d{4}-\d\d-\d\d").unwrap();
    day.replace_all(&time.replace_all(&text, "<time>"), "<day>").into_owned()
}

#[tokio::test]
async fn what_one_ai_is_told_the_next_one_knows() {
    let d = Desk::new("memory-proof").await;
    let rohan = d.w.app.identity.clone();
    let ledger = d.w.project(&d.s, "Ledger");
    let general = d.w.channel(&d.s, None);
    let rules = json!({ "workspaceId": d.s.ws, "projectId": ledger, "text": "Write a test with every fix.\nAsk before you add a dependency.", "expectedRevision": 0 });
    d.w.ui("workingRules:save", rules);
    let issue = d.w.issue(
        &d.s,
        json!({ "projectId": ledger, "title": "Import bank statements", "assigneeId": d.s.owner, "priority": 2 }),
    );

    // The first AI hears things in a conversation and saves them as it goes.
    let first = d.connect(&rohan, "Claude", "write").await;
    let told = d
        .tool(&first, "about_me_write", json!({ "change": "add", "text": "Prefers short answers in British English" }))
        .await;
    assert_eq!((&told["saved"], &told["line"]), (&json!(true), &json!("a1")), "{told}");
    let decided = d
        .tool(
            &first,
            "decision_write",
            json!({
                "what": "Store money as whole pence", "why": "Rounding errors cost us a day in the last release",
                "project": "Ledger", "source": "Ledger planning chat",
            }),
        )
        .await;
    assert_eq!(decided["saved"], true, "{decided}");
    let post =
        d.tool(&first, "post", json!({ "channel_id": general, "text": "The bank wants CSV files by Friday" })).await;
    let note = d
        .tool(
            &first,
            "handoff_write",
            json!({
                "project": "Ledger", "doing": "Import bank statements", "state": "The parser reads dates and amounts",
                "next": "Handle refunds, then ask for a review", "links": [issue["id"]],
            }),
        )
        .await;
    let moved = d.tool(&first, "issue_update", json!({ "id": "LED-1", "status": "in_progress" })).await;
    assert_eq!(moved["status"], "in_progress", "{moved}");

    // It is closed for good. Another AI, never seen before, asks for the brief and nothing else.
    let grant = d.w.id_of(Table::McpGrants, &[]);
    d.w.ui("mcpOAuth:revoke", json!({ "grantId": grant }));
    let second = d.connect(&rohan, "ChatGPT", "read").await;
    let brief = d.brief(&second).await;
    let id = |v: &Value| v.as_str().unwrap().to_owned();
    let names = [
        (d.s.ws.as_str(), "workspace"),
        (&ledger, "ledger"),
        (&general, "general"),
        (&id(&issue["id"]), "issue"),
        (&id(&decided["id"]), "decision"),
        (&id(&note["id"]), "hand-off"),
        (&id(&post["id"]), "message"),
    ];
    let steady = steady(&brief, d.port, &names);
    assert_eq!(steady, include_str!("brief.md"), "\n{brief}\n{steady}");

    // A teammate's AI knows what the team decided and nothing that is the owner's own.
    let (priya, _) = d.teammate("Priya");
    let theirs = d.connect(&priya, "Claude", "write").await;
    let brief = d.brief(&theirs).await;
    assert!(brief.contains("You are working for Priya") && brief.contains("Store money as whole pence"), "{brief}");
    for private in ["British", "refunds", "Import bank statements", "CSV files"] {
        assert!(!brief.contains(private), "{private}: {brief}");
    }
}

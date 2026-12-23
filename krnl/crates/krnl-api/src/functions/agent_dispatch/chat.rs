//! Subscribe before the first snapshot so a reply between the read and
//! suspension cannot be lost. No transaction stays open while waiting.

use std::collections::HashSet;
use std::sync::{LazyLock, Mutex};
use std::time::Duration;

use krnl_mcp::{CallError, Principal};
use serde_json::{json, Map, Value};
use tokio::sync::broadcast::{error::RecvError, Receiver};
use tokio::time::{timeout_at, Instant};

use super::{action_ctx, agent_api::talk, agent_limits, mcp_post, Connections, Limit};
use crate::live::Notice;

static WAITING: LazyLock<Mutex<HashSet<String>>> = LazyLock::new(Mutex::default);

struct Waiting(String);

fn error(message: &str) -> CallError {
    CallError { code: Some("bad_request".into()), message: message.into() }
}

impl Waiting {
    fn start(key: &str) -> Result<Self, CallError> {
        if !WAITING.lock().unwrap().insert(key.to_owned()) {
            return Err(error("This connection is already waiting"));
        }
        Ok(Self(key.to_owned()))
    }
}

impl Drop for Waiting {
    fn drop(&mut self) {
        WAITING.lock().unwrap().remove(&self.0);
    }
}

impl Connections {
    pub(super) async fn chat(
        &self,
        p: &Principal,
        action: &str,
        mut args: Map<String, Value>,
    ) -> Result<Value, CallError> {
        let key = talk::connection(p);
        let limit = if action == "post" { Limit::AgentWrite } else { Limit::AgentRead };
        agent_limits::limit(limit, key).map_err(|_| error("Too many chat calls. Try again in a minute."))?;
        if action == "post" {
            let p = p.clone();
            return self.blocking(move |app| mcp_post(app, &p, &Value::Object(args), false)).await;
        }
        let look = |action: &str, args: &Map<String, Value>| {
            let (p, action, args) = (p.clone(), action.to_owned(), args.clone());
            self.blocking(move |app| {
                action_ctx(app, |call| call.query(|ctx, r| talk::read(ctx, r, &p, &action, &args)))
            })
        };
        if action != "wait" {
            return look(action, &args).await;
        }
        let deadline = deadline(&args).map_err(error)?;
        let _permit = Waiting::start(key)?;
        let mut changes = self.agents.app.hub.subscribe();
        loop {
            let mut page = look("wait", &args).await?;
            if page["messages"].as_array().is_some_and(|m| !m.is_empty()) {
                return Ok(page);
            }
            args.insert("cursor".into(), page["cursor"].clone());
            // Catch up through intervening messages before waiting for a new change.
            if page["more"] == true && Instant::now() < deadline {
                continue;
            }
            if !changed(&mut changes, deadline, "messages").await {
                page["status"] = json!("nothing yet");
                return Ok(page);
            }
        }
    }
}

/// When a waiting tool answers anyway, from its `seconds`.
pub(super) fn deadline(args: &Map<String, Value>) -> Result<Instant, &'static str> {
    let seconds = match args.get("seconds") {
        None => 25,
        Some(s) => s.as_u64().ok_or("Use a whole number of seconds from 0 to 25")?.min(25),
    };
    Ok(Instant::now() + Duration::from_secs(seconds))
}

/// A person who leaves or an AI that is ended is told at once, not when the wait is over.
const LOSES: [&str; 2] = ["members", "mcpGrants"];

/// Wait until a table, or who may read it, may have changed. False once the deadline has passed, or the core
/// is stopping.
pub(super) async fn changed(changes: &mut Receiver<Notice>, deadline: Instant, table: &str) -> bool {
    loop {
        if Instant::now() >= deadline {
            return false;
        }
        match timeout_at(deadline, changes.recv()).await {
            Ok(Ok(n))
                if n.from.is_none()
                    && n.event == "changed"
                    && n.payload["tables"]
                        .as_array()
                        .is_some_and(|tables| tables.iter().any(|t| t == table || LOSES.iter().any(|l| t == l))) =>
            {
                return true
            }
            Ok(Ok(_)) => {}
            Ok(Err(RecvError::Lagged(_))) => return true,
            Ok(Err(RecvError::Closed)) | Err(_) => return false,
        }
    }
}

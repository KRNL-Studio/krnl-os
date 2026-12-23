//! The `approval` tool: the answer to a call a person is asked about, waited for as chat's `wait` waits.

use std::sync::Arc;

use krnl_core::{AppError, AppResult};
use serde_json::{Map, Value};
use tokio::time::Instant;

use super::chat::{changed, deadline};
use super::{action_ctx, agent_limits, approvals, By, Limit};
use crate::App;

fn bad(message: impl Into<String>) -> AppError {
    AppError::app("bad_request", message)
}

/// The answer as soon as there is one, or the request still waiting after `seconds`.
pub(super) async fn wait(app: &Arc<App>, by: By, args: &Value) -> AppResult<Value> {
    let empty = Map::new();
    let args = args.as_object().unwrap_or(&empty);
    if let Some(k) = args.keys().find(|k| !matches!(k.as_str(), "id" | "seconds" | "agent")) {
        return Err(bad(format!("approval takes id and seconds, not {k}")));
    }
    let request = args.get("id").and_then(Value::as_str).ok_or_else(|| bad("Give the request id"))?.to_owned();
    let deadline = deadline(args).map_err(bad)?;
    let (By::Person { token_hash } | By::Agent { token_hash, .. }) = &by;
    agent_limits::limit(Limit::AgentRead, token_hash)
        .map_err(|_| AppError::app("rate_limited", "Too many calls. Try again in a minute."))?;
    // Subscribed before the first look, so an answer between the two is not missed.
    let mut changes = app.hub.subscribe();
    loop {
        let (core, by, request) = (app.clone(), by.clone(), request.clone());
        let look = move || action_ctx(&core, |ctx| ctx.query(|ctx, r| approvals::answer(ctx, r, &by, &request)));
        let answer = tokio::task::spawn_blocking(look).await.map_err(anyhow::Error::from)??;
        if answer["status"] != "waiting"
            || Instant::now() >= deadline
            || !changed(&mut changes, deadline, "runRequests").await
        {
            return Ok(answer);
        }
    }
}

//! An agent may request retirement only under the verified authority owner's device key.
use super::batch::{stage_batch, Selection, AGENT_PATH};
use super::*;
use crate::functions::{agent_api, agent_dispatch::Dispatch};

pub(crate) fn remove_agent_member(app: &App, call: &Dispatch<'_>) -> AppResult<Value> {
    let host = app.sync.0.lock().unwrap().upgrade().ok_or_else(authority_unavailable)?;
    let _membership = host.membership.lock().unwrap();
    host.finish_member_change(app)?;
    let mut args = call.args.clone();
    args.sort_all_objects();
    let op = Hash32::of(&serde_json::to_vec(&args)?).hex();
    let result = host
        .sync
        .with_active_policy(|state| {
            let ctx = Ctx::new(app, &app.identity);
            let workspace = host.removal_owner(&ctx, state)?;
            let (_, user) = state.shared_principal(&host.profile.device.id()).ok_or(AppError::Unauthenticated)?;
            let request = app.store.read(|r| {
                let principal = peer_member(r, workspace, user)?;
                let caller = agent_api::caller_for(&ctx, r, call.token_hash, call.agent, false)?;
                ensure!(
                    caller.key.get("workspaceId").and_then(Value::as_str) == Some(workspace)
                        && caller.key.get("createdBy") == principal.get("_id"),
                    AppError::forbidden()
                );
                let agent =
                    caller.me.ok_or_else(|| AppError::app("unavailable", "Check in before removing a member"))?;
                ensure!(
                    caller.run.is_none(),
                    AppError::app("forbidden", "Only the device owner can make this change, outside a run")
                );
                let owner = format!(
                    "sync:agent-retirement:{}:{}",
                    crate::functions::str_of(&caller.key, "_id"),
                    crate::functions::str_of(&agent, "_id")
                );
                if member_receipt(r, &owner, &op, AGENT_PATH)? {
                    let raw: String = r.conn().query_row(
                        "select result from receipts where owner = ?1 and op_id = ?2",
                        (&owner, &op),
                        |row| row.get(0),
                    )?;
                    return Ok(Err(serde_json::from_str(&raw)?));
                }
                let target = agent_api::authorize_removal_target(&ctx, r, &agent, &args)?;
                let mut selected = Selection::default();
                selected.add(state, &target)?;
                Ok(Ok((owner, selected, json!({"ok":true,"removed":target["name"]}))))
            })?;
            let (owner, selected, result) = match request {
                Ok(planned) => planned,
                Err(receipt) => return Ok(receipt),
            };
            stage_batch(app, state, &owner, Some(&op), AGENT_PATH, selected, &result)?;
            Ok(result)
        })
        .map_err(crate::rpc::app_error)?;
    host.finish_removal_batch(app)?;
    Ok(result)
}

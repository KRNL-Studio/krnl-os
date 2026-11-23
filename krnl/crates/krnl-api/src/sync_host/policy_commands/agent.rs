//! Shared membership tools use the verified owner of a checked-in device key.
use super::*;
use crate::access::{decider_for, Decision};
use crate::functions::{agent_api, agent_dispatch::Dispatch, str_of};
use krnl_store::Doc;
use serde_json::json;

pub(crate) fn shared_agent_policy(app: &App, call: &Dispatch<'_>) -> bool {
    app.store
        .read(|r| {
            if !super::super::is_hosted(app, r)? {
                return Ok(false);
            }
            let ctx = Ctx::new(app, &app.identity);
            let Ok(caller) = agent_api::caller_for(&ctx, r, call.token_hash, call.agent, false) else {
                return Ok(false);
            };
            Ok(super::super::doc_content::shared_workspace(r, str_of(&caller.key, "workspaceId"))?)
        })
        .unwrap_or(false)
}

pub(crate) fn change_agent_member_policy(app: &App, call: &Dispatch<'_>) -> AppResult<Value> {
    let host = app.sync.0.lock().unwrap().upgrade().ok_or_else(authority_unavailable)?;
    let _membership = host.membership.lock().unwrap();
    host.finish_member_change(app)?;
    let op = match call.args.get("operationId") {
        None => None,
        Some(Value::String(op)) if valid_op_id(op) => Some(op.as_str()),
        Some(_) => return Err(AppError::app("bad_request", "Invalid operation ID")),
    };
    let reply = host
        .sync
        .with_active_policy(|state| {
            let (pin, workspace) = authority(state)?;
            let ctx = Ctx::new(app, &app.identity);
            let (person, row, role, agent) = app.store.read(|r| agent_principal(&ctx, r, state, workspace, call))?;
            ensure!(
                pin.device == host.profile.device.id().0 .0,
                AppError::app(
                    "unavailable",
                    "Use an agent signed in on the workspace's authority device to change members."
                )
            );
            let mut args = call.args.clone();
            if let Some(args) = args.as_object_mut() {
                args.remove("operationId");
            }
            let path = match call.action {
                "member_role" => "agent:member_role",
                "member_access" => "agent:member_access",
                _ => unreachable!("registered member policy action"),
            };
            let mut canonical = json!([str_of(&agent, "_id"), args]);
            canonical.sort_all_objects();
            let (operation, command) = policy_command(pin, person, op, path, &canonical)?;
            if let Some(saved) = app.store.read(|r| r.authority_receipt(pin.workspace, &command))? {
                let saved: PermissionReply = serde_json::from_value(saved.reply.result)?;
                return saved.authorized(state, role);
            }
            let ctx = ctx.with_signed_user(row);
            let (effect, reply) = member_access::plan_agent_policy(state, &ctx, row, &agent, call.action, &args)?;
            let pending = Pending { pin, operation, effect: Effect::Member(effect) };
            let saved = save_plan(app, &command, pending, serde_json::to_value(reply)?)?;
            let saved: PermissionReply = serde_json::from_value(saved)?;
            saved.authorized(state, role)
        })
        .map_err(refused)?;
    host.finish_policy_change(app)?;
    Ok(reply)
}

fn agent_principal<'a>(
    ctx: &Ctx,
    r: &Read,
    state: &'a State,
    workspace: &'a str,
    call: &Dispatch<'_>,
) -> Result<(UserId, &'a str, Role, Doc)> {
    let caller = agent_api::caller_for(ctx, r, call.token_hash, call.agent, false)?;
    let agent = caller.me.ok_or_else(|| AppError::app("unavailable", "Check in before changing a member."))?;
    let owner = decider_for(ctx, r, &agent, Decision::Decide)?;
    ensure!(agent["workspaceId"] == workspace && caller.key["createdBy"] == owner["_id"], AppError::forbidden());
    let user = str_of(&owner, "userId");
    let person = super::super::signed_user(state, user)?;
    let role = state.member(&person).ok_or(AppError::Unauthenticated)?.role;
    ensure!(owner["role"] == role_name(role) && role.can_admin(), AppError::forbidden());
    let row = state.controls.bindings.get(&person).expect("verified signed principal");
    Ok((person, row, role, agent))
}

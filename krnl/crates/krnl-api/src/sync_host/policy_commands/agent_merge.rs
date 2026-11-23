//! The internal agent-name migration signs the alias and retirement on the owner.
use super::*;
use crate::functions::prepare_signed_agent_merge;
use krnl_identity::{Control, ControlRecord, SignedEntry};

pub(crate) const JOB: &str = "members:mergeAgentNames";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct MergeArgs {
    workspace_id: String,
    into: String,
    from: Vec<String>,
    operation_id: String,
    #[serde(default)]
    dry_run: bool,
}

pub(crate) fn merge(ctx: &crate::rpc::ActionCtx, mut args: Value) -> AppResult<Value> {
    args.sort_all_objects();
    let MergeArgs { workspace_id, into, from, operation_id, dry_run } = serde_json::from_value(args.clone())?;
    if !valid_op_id(&operation_id) {
        return Err(AppError::BadArgs("Invalid operation ID".into()));
    }
    let app = ctx.app;
    let host = app.sync.0.lock().unwrap().upgrade().ok_or_else(authority_unavailable)?;
    let _membership = host.membership.lock().unwrap();
    host.finish_member_change(app)?;
    let reply = host
        .sync
        .with_active_policy(|state| {
            let (pin, workspace) = authority(state)?;
            let identity = Ctx::new(app, &app.identity);
            ensure!(
                host.removal_owner(&identity, state)? == workspace && workspace == workspace_id,
                AppError::forbidden()
            );
            let (person, user) = state.shared_principal(&host.profile.device.id()).ok_or(AppError::Unauthenticated)?;
            let (operation, command) = policy_command(pin, person, Some(&operation_id), JOB, &args)?;
            if let Some(saved) = app.store.read(|r| r.authority_receipt(pin.workspace, &command))? {
                return Ok(saved.reply.result);
            }
            let (into, from, reply) = super::super::trial_member_change(&identity, user, |w| {
                Ok(prepare_signed_agent_merge(w, workspace, &into, &from, dry_run)?)
            })?;
            if dry_run {
                return Ok(reply);
            }
            let change = if from.is_empty() {
                MemberChange::default()
            } else {
                draft_aliases(&host, state, into, from, operation)?
            };
            save_plan(app, &command, Pending { pin, operation, effect: Effect::AgentMerge(change) }, reply)
        })
        .map_err(refused)?;
    host.finish_policy_change(app)?;
    Ok(reply)
}

fn draft_aliases(
    host: &SyncHost,
    state: &State,
    into: String,
    from: Vec<String>,
    operation: Hash32,
) -> Result<MemberChange> {
    let at = super::super::now_ms();
    let following = state.follow_all(&host.profile.device, at);
    let entry = SignedEntry::sign_control(
        state.workspace,
        following.parents,
        at,
        &ControlRecord {
            predecessor: state.controls.head.ok_or_else(authority_unavailable)?,
            change: Control::MergeAgentAliases { into, from, operation },
        },
        &host.profile.device,
    );
    ensure!(
        entry.bytes.len() + 128 <= krnl_sync::net::framing::MAX_LOGICAL_ITEM,
        AppError::app("bad_request", "Merge fewer agent names at once")
    );
    let head = entry.hash();
    let entries: Vec<_> = following.merges.into_iter().chain([entry]).collect();
    let mut log = host.profile.entries()?;
    log.extend(entries.iter().cloned());
    let next = krnl_identity::replay(&state.workspace, &log)?;
    ensure!(
        next.shared_controls().is_some_and(|controls| controls.head == Some(head)),
        "signed agent merge was refused"
    );
    Ok(MemberChange { entries, keys: vec![] })
}

use std::sync::Arc;

use anyhow::ensure;
use iroh::EndpointId;
use krnl_core::{AppError, AppResult};
use krnl_store::sync_authority_store::Action;
use krnl_store::Read;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::authority_transport::Command;
use super::{authority, authority_unavailable, is_hosted, peer_member, role_name, SyncHost};
use crate::functions::agent_dispatch::{self, Dispatch, Reply, Session};
use crate::functions::{live_key, str_of};
use crate::rpc::Ctx;
use crate::{scheduler, sync_authority, App};

#[derive(Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum AgentOperation {
    RunnerPoll,
    RunClaim,
    RunUpdate,
    QueueClaim,
    QueueResult,
}

impl AgentOperation {
    fn of(action: &str, args: &Value) -> Option<Self> {
        match action {
            "runner_poll" => Some(Self::RunnerPoll),
            "run_claim" => Some(Self::RunClaim),
            "run_update" => Some(Self::RunUpdate),
            "issue_update" if Self::queue_claim(args) => Some(Self::QueueClaim),
            "work_result" => Some(Self::QueueResult),
            _ => None,
        }
    }

    fn queue_claim(args: &Value) -> bool {
        args["claim"] == true
            && args.get("revision").is_some()
            && args
                .as_object()
                .is_some_and(|args| args.keys().all(|key| matches!(key.as_str(), "id" | "key" | "claim" | "revision")))
    }

    fn runner(self) -> bool {
        !matches!(self, Self::QueueClaim | Self::QueueResult)
    }

    fn path(self) -> &'static str {
        match self {
            Self::RunnerPoll => "runner_poll",
            Self::RunClaim => "run_claim",
            Self::RunUpdate => "run_update",
            Self::QueueClaim => "issue_update",
            Self::QueueResult => "work_result",
        }
    }
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct AgentCall {
    action: AgentOperation,
    bearer_hash: String,
    agent: String,
    args: Value,
    session: Option<Session>,
}

pub(crate) fn accept_shared_queue_revision(app: &App, args: &Value) -> bool {
    AgentOperation::queue_claim(args) && app.store.read(|r| Ok(is_hosted(app, r)?)).unwrap_or(false)
}

pub(crate) async fn forward(app: &Arc<App>, call: Dispatch<'_>) -> Option<Reply> {
    let action = AgentOperation::of(call.action, call.args)?;
    let host = app.sync.0.lock().unwrap().upgrade()?;
    if call.grant_token_hash.is_some() || !app.store.read(|r| Ok(is_hosted(app, r)?)).ok()? {
        return None;
    }
    let agent_call = AgentCall {
        action,
        bearer_hash: call.token_hash.to_owned(),
        agent: call.agent.to_owned(),
        args: call.args.clone(),
        session: call.session,
    };
    let caller = app.identity.clone();
    let check = host.clone();
    let token = agent_call.bearer_hash.clone();
    let forwarded = tokio::task::spawn_blocking(move || {
        check.sync.with_active_policy(|state| {
            let (pin, workspace) = authority(state)?;
            let local = check.profile.device.id();
            if pin.device == local.0 .0 {
                return Ok(false);
            }
            let (_, user) = state.shared_principal(&local).ok_or(AppError::Unauthenticated)?;
            if action.runner() {
                check.profile.store.read(|r| Ok(check_runner_key(r, workspace, user, &token)?))?;
            }
            Ok(true)
        })
    })
    .await;
    match forwarded {
        Ok(Ok(false)) => return None,
        Ok(Ok(true)) => {}
        Ok(Err(error)) => return Some(agent_dispatch::reply_of(crate::rpc::app_error(error))),
        Err(error) => return Some(agent_dispatch::reply_of(AppError::Internal(error.into()))),
    }
    let answer = host.forward_command(caller, Command::Agent { call: agent_call }, rand::random()).await;
    Some(match answer {
        Ok(value) if value["status"] == "success" => {
            serde_json::from_value(value["value"].clone()).unwrap_or(Reply::Crashed)
        }
        Ok(value) => Reply::Refused {
            code: value["errorData"]["code"].as_str().unwrap_or("unavailable").into(),
            message: value["errorData"]["message"].as_str().unwrap_or("Authority refused the agent call").into(),
            status: 503,
            retry_after: None,
        },
        Err(error) => agent_dispatch::reply_of(error),
    })
}

fn check_runner_key(read: &Read, workspace: &str, user: &str, hash: &str) -> AppResult<()> {
    let member = peer_member(read, workspace, user)?;
    live_key(read, hash)?
        .filter(|key| str_of(key, "workspaceId") == workspace && str_of(key, "createdBy") == str_of(&member, "_id"))
        .filter(|key| key.get("scope").is_none_or(Value::is_null))
        .map(|_| ())
        .ok_or(AppError::Unauthenticated)
}

impl SyncHost {
    pub(super) fn agent_on_authority(&self, peer: EndpointId, epoch: u64, agent_call: AgentCall) -> AppResult<Value> {
        let app = self.app.upgrade().ok_or_else(authority_unavailable)?;
        self.sync
            .with_active_policy(|state| {
                let (pin, workspace) = authority(state)?;
                ensure!(pin.device == self.profile.device.id().0 .0 && epoch == pin.epoch, authority_unavailable());
                let device = state.device_by_endpoint(peer.as_bytes()).ok_or(AppError::Unauthenticated)?;
                let (_, user) = state.shared_principal(&device.card.device).ok_or(AppError::Unauthenticated)?;
                app.store.read(|r| {
                    if agent_call.action.runner() {
                        check_runner_key(r, workspace, user, &agent_call.bearer_hash)?;
                    } else {
                        let member = peer_member(r, workspace, user)?;
                        let ctx = Ctx::new(&app, &app.identity);
                        let actor = crate::functions::agent_api::caller_for(
                            &ctx,
                            r,
                            &agent_call.bearer_hash,
                            &agent_call.agent,
                            false,
                        )?;
                        ensure!(
                            actor.key.get("workspaceId") == member.get("workspaceId")
                                && actor.key.get("createdBy") == member.get("_id"),
                            AppError::Unauthenticated
                        );
                        ensure!(
                            !matches!(agent_call.action, AgentOperation::QueueClaim)
                                || AgentOperation::queue_claim(&agent_call.args),
                            AppError::BadArgs("Send a shared queue claim separately from other issue changes".into())
                        );
                    }
                    Ok(())
                })?;
                let arg_keys = agent_call.args.as_object().map(|a| krnl_mcp::keys_as_run(a.keys())).unwrap_or_default();
                let call = Dispatch {
                    token_hash: &agent_call.bearer_hash,
                    agent: &agent_call.agent,
                    action: agent_call.action.path(),
                    args: &agent_call.args,
                    arg_keys,
                    grant_token_hash: None,
                    session: agent_call.session,
                };
                // The existing R3 ledger owns retry and launch-permit semantics. The transport
                // never replays a cached permit after the authority stops returning it.
                Ok(serde_json::to_value(agent_dispatch::dispatch(&app, &call))?)
            })
            .map_err(crate::rpc::app_error)
    }
}

impl SyncHost {
    pub(super) fn release_on_authority(
        &self,
        peer: EndpointId,
        id: [u8; 16],
        epoch: u64,
        args: Value,
        all: bool,
    ) -> AppResult<Value> {
        let app = self.app.upgrade().ok_or_else(authority_unavailable)?;
        let local = self.profile.device.id().0 .0;
        let committed = self
            .sync
            .with_active_policy(|state| {
                let (pin, workspace) = authority(state)?;
                let device = state.device_by_endpoint(peer.as_bytes()).ok_or(AppError::Unauthenticated)?;
                let (principal, user) = state.shared_principal(&device.card.device).ok_or(AppError::Unauthenticated)?;
                let role = state.member(&principal).ok_or(AppError::Unauthenticated)?.role;
                let ctx = Ctx::new(&app, &app.identity);
                let resource = if all { b"runner-device-release".as_slice() } else { b"runner-release".as_slice() };
                let parameters = json!(&args);
                let check = |read: &Read| -> AppResult<krnl_store::Doc> {
                    let member = peer_member(read, workspace, user)?;
                    if member["role"] != json!(role_name(role)) {
                        return Err(AppError::Unauthenticated);
                    }
                    Ok(member)
                };
                sync_authority::execute(
                    &app.store,
                    local,
                    sync_authority::Request {
                        workspace: pin.workspace,
                        epoch,
                        id,
                        resource,
                        action: Action::Control,
                        parameters: &parameters,
                    },
                    |read, _| {
                        check(read)?;
                        Ok(sync_authority::Authorized { pin, claimant: device.card.device.0 .0 })
                    },
                    |read, _, _| {
                        crate::functions::authorize_signed_release(&ctx, read, args.clone(), &check(read)?, all)?;
                        Ok(())
                    },
                    |write, _| {
                        Ok(crate::functions::release_from_signed_member(
                            &ctx,
                            write,
                            args.clone(),
                            &check(write)?,
                            all,
                        )?)
                    },
                )
            })
            .map_err(crate::rpc::app_error)?;
        scheduler::announce(&app, &committed.writes);
        Ok(committed.receipt.reply.result)
    }
}

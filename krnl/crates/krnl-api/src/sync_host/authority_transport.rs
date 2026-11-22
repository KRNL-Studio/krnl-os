use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, Weak};
use std::time::Duration;

use anyhow::{ensure, Context, Result};
use iroh::{EndpointAddr, EndpointId};
use krnl_core::sync_types::{Feature, TypedRowId};
use krnl_core::{AppError, AppResult, Table};
use krnl_sync::net::framing::{AdmissionChannel, AdmissionKind, V2Admission};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::{authority, authority_unavailable, feature_scope, peer_member, role_name, AuthorityCommand, Net, SyncHost};
use crate::access::{Access, Place};
use crate::functions::{args, knowledge, str_of};
use crate::rpc::{ActionCtx, Ctx};
use crate::Identity;

const PROTOCOL: &str = "atlas-authority/1";
const PART: usize = 128 * 1024;
const LIMIT: usize = krnl_sync::store::V2_ROUND_BYTES / 2 - PART;

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Header {
    protocol: String,
    bytes: usize,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Request {
    pub(super) epoch: u64,
    pub(super) id: [u8; 16],
    pub(super) command: Command,
}

#[derive(Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub(super) enum Command {
    Repository { operation: AuthorityCommand },
    Import { args: Value },
    Agent { call: super::runner_forward::AgentCall },
    RunnerHostMove { args: Value },
    Release { args: Value, all: bool },
    Move { args: Value, plan: super::knowledge_moves::MovePlan },
    Queue { args: Value, intent: crate::functions::QueueIntent },
    GithubImport { args: Value },
    GithubLink { args: Value },
    ReleaseProject { operation: super::release_feeds::Operation, args: Value },
    ReleaseLink { args: Value, unlink: bool },
    Policy { intent: super::policy_commands::PolicyIntent, op: Option<String>, args: Value },
}

async fn write<T: Serialize>(channel: &mut AdmissionChannel, value: &T) -> Result<()> {
    write_bytes(channel, &serde_json::to_vec(value)?).await
}

async fn write_bytes(channel: &mut AdmissionChannel, bytes: &[u8]) -> Result<()> {
    ensure!((1..=LIMIT).contains(&bytes.len()), "authority message exceeds its size limit");
    channel.write(serde_json::to_vec(&Header { protocol: PROTOCOL.into(), bytes: bytes.len() })?).await?;
    for part in bytes.chunks(PART) {
        channel.write(part.to_vec()).await?;
    }
    Ok(())
}

async fn retry_busy<T, F: Future<Output = Result<T>>>(mut admit: impl FnMut() -> F) -> Result<T> {
    for delay in [25, 50, 100, 200, 400, 800] {
        let result = admit().await;
        // The admission dialler emits this exact error before opening a connection. Once a
        // command could have reached the authority, only its caller may choose to replay it.
        if !matches!(&result, Err(error) if error.to_string() == "v2 round capacity exceeded") {
            return result;
        }
        tokio::time::sleep(Duration::from_millis(delay)).await;
    }
    admit().await
}

async fn read<T: serde::de::DeserializeOwned>(channel: &mut AdmissionChannel) -> Result<T> {
    let header: Header = serde_json::from_slice(&channel.read().await?)?;
    ensure!(header.protocol == PROTOCOL && (1..=LIMIT).contains(&header.bytes), "invalid authority message header");
    let mut bytes = Vec::with_capacity(header.bytes);
    while bytes.len() < header.bytes {
        let part = channel.read().await?;
        ensure!(part.len() == (header.bytes - bytes.len()).min(PART), "invalid authority message part");
        bytes.extend_from_slice(&part);
    }
    Ok(serde_json::from_slice(&bytes)?)
}

struct LocalAdmissionCommands(Weak<SyncHost>);

impl V2Admission for LocalAdmissionCommands {
    fn serve<'a>(
        &'a self,
        kind: AdmissionKind,
        peer: EndpointId,
        channel: &'a mut AdmissionChannel,
    ) -> Pin<Box<dyn Future<Output = Result<()>> + Send + 'a>> {
        Box::pin(async move {
            ensure!(kind == AdmissionKind::Pair, "this host uses local enrollment");
            let host = self.0.upgrade().context("sync host is closed")?;
            // Only a current workspace endpoint can send an authority body. Execution repeats
            // this check against the current signed frontier and authority epoch.
            let check = host.clone();
            tokio::task::spawn_blocking(move || check.check_command_endpoint(peer)).await??;
            let request = read(channel).await?;
            let answer = tokio::task::spawn_blocking(move || host.execute_command(peer, request)).await?;
            write(channel, &answer).await
        })
    }
}

impl SyncHost {
    /// Start the command endpoint for a shell that handles both enrollment operations locally.
    /// Existing network admission handlers keep using `start` and their original ALPNs.
    pub async fn start_local_admission(self: &Arc<Self>, net: Net) -> Result<EndpointAddr> {
        self.start(net, Arc::new(LocalAdmissionCommands(Arc::downgrade(self)))).await
    }

    fn check_command_endpoint(&self, peer: EndpointId) -> Result<()> {
        self.sync.with_active_policy(|state| {
            let (pin, _) = authority(state)?;
            ensure!(pin.device == self.profile.device.id().0 .0, authority_unavailable());
            let d = state.device_by_endpoint(peer.as_bytes()).ok_or(AppError::Unauthenticated)?;
            ensure!(state.shared_principal(&d.card.device).is_some(), AppError::Unauthenticated);
            Ok(())
        })
    }

    fn execute_command(&self, peer: EndpointId, request: Request) -> Value {
        let result = match request.command {
            Command::Repository { operation } => self.authority_rpc(peer, request.id, request.epoch, operation),
            Command::Import { args } => self.import_at_authority(peer, request.epoch, args),
            Command::Agent { call } => self.agent_on_authority(peer, request.epoch, call),
            Command::RunnerHostMove { args } => self.move_runner_on_authority(peer, request.epoch, args),
            Command::Release { args, all } => self.release_on_authority(peer, request.id, request.epoch, args, all),
            Command::Move { args, plan } => self.move_on_authority(peer, request.id, request.epoch, args, plan),
            Command::Queue { args, intent } => self.queue_on_authority(peer, request.id, request.epoch, intent, args),
            Command::GithubImport { args } => self.import_github_on_authority(peer, request.id, request.epoch, args),
            Command::GithubLink { args } => self.link_github_on_authority(peer, request.id, request.epoch, args),
            Command::ReleaseProject { operation, args } => {
                self.release_project_on_authority(peer, request.id, request.epoch, operation, args)
            }
            Command::ReleaseLink { args, unlink } => self.release_link_on_authority(peer, request.epoch, args, unlink),
            Command::Policy { intent, op, args } => self.signed_policy_change(peer, request.epoch, intent, op, args),
        };
        match result {
            Ok(value) => json!({"status":"success", "value":value, "writes":[]}),
            Err(error) => error.to_result(),
        }
    }

    fn import_at_authority(&self, peer: EndpointId, epoch: u64, value: Value) -> AppResult<Value> {
        let app = self.app.upgrade().ok_or_else(authority_unavailable)?;
        let args: knowledge::ImportArgs = args::args(value)?;
        self.sync
            .with_active_policy(|state| {
                let (pin, workspace) = authority(state)?;
                ensure!(pin.device == self.profile.device.id().0 .0 && epoch == pin.epoch, authority_unavailable());
                ensure!(args.workspace_id == workspace, AppError::forbidden());
                let d = state.device_by_endpoint(peer.as_bytes()).ok_or(AppError::Unauthenticated)?;
                let (person, user) = state.shared_principal(&d.card.device).ok_or(AppError::Unauthenticated)?;
                let role = state.member(&person).ok_or(AppError::Unauthenticated)?.role;
                let member = app.store.read(|r| {
                    let member = peer_member(r, workspace, user)?;
                    ensure!(member["role"] == json!(role_name(role)), AppError::Unauthenticated);
                    let place = if let Some(parent) = &args.parent_id {
                        let doc = r.get(Table::Docs, parent)?.ok_or_else(AppError::forbidden)?;
                        ensure!(str_of(&doc, "workspaceId") == workspace, AppError::forbidden());
                        Access::resolve_doc_place(r, &doc, None)?
                    } else {
                        Place { project_id: args.project_id.clone(), folder_id: args.folder_id.clone(), row_id: None }
                    };
                    let workspace = TypedRowId::new(Table::Workspaces, workspace.to_owned())?;
                    let scope = feature_scope(r, state, &workspace, &place, Feature::Docs)?;
                    ensure!(
                        state.scope_right(&d.card.device, &krnl_sync::scope::v2_address(&scope), scope.epoch)
                            == Some(krnl_identity::ScopeRight::Edit),
                        AppError::forbidden()
                    );
                    Ok(member)
                })?;
                let identity = Identity { token_identifier: String::new(), name: String::new(), email: String::new() };
                let ctx = ActionCtx::new(&app, Some(&identity));
                Ok(knowledge::transfer::import_document_from_signed_member(&ctx, args, str_of(&member, "_id"))?)
            })
            .map_err(crate::rpc::app_error)
    }

    pub(super) async fn forward_command(
        self: &Arc<Self>,
        caller: Identity,
        command: Command,
        request: [u8; 16],
    ) -> AppResult<Value> {
        let host = self.clone();
        let (authority_endpoint, epoch) = tokio::task::spawn_blocking(move || {
            let app = host.app.upgrade().ok_or_else(authority_unavailable)?;
            host.sync.with_active_policy(|state| {
                let local = host.profile.device.id();
                let (_, principal) = state.shared_principal(&local).ok_or(AppError::Unauthenticated)?;
                let ctx = Ctx::new(&app, &caller);
                let confirmed = app.store.read(|r| {
                    Ok(ctx.user(r)?.as_ref().and_then(|row| row.get("_id")).and_then(Value::as_str) == Some(principal))
                })?;
                ensure!(confirmed, AppError::Unauthenticated);
                let (pin, _) = authority(state)?;
                let device = state
                    .shared_controls()
                    .and_then(|controls| controls.authority)
                    .and_then(|authority| state.live_device(&authority.device))
                    .ok_or_else(authority_unavailable)?
                    .0;
                Ok((EndpointId::from_bytes(&device.card.endpoint)?, pin.epoch))
            })
        })
        .await
        .map_err(|e| AppError::Internal(e.into()))?
        .map_err(crate::rpc::app_error)?;

        let envelope = Request { epoch, id: request, command };
        let local = EndpointId::from_bytes(&self.profile.endpoint_id()).map_err(|e| AppError::Internal(e.into()))?;
        if authority_endpoint == local {
            let host = self.clone();
            return tokio::task::spawn_blocking(move || host.execute_command(local, envelope))
                .await
                .map_err(|e| AppError::Internal(e.into()));
        }
        let message = Arc::new(serde_json::to_vec(&envelope)?);
        retry_busy(|| {
            let message = message.clone();
            async move {
                let node = self.node.lock().await;
                let node = node.as_ref().ok_or_else(authority_unavailable)?;
                let address = self
                    .command_peers
                    .lock()
                    .unwrap()
                    .get(&authority_endpoint)
                    .cloned()
                    .unwrap_or_else(|| EndpointAddr::new(authority_endpoint));
                node.admit(address, AdmissionKind::Pair, move |channel| {
                    Box::pin(async move {
                        write_bytes(channel, &message).await?;
                        read(channel).await
                    })
                })
                .await
            }
        })
        .await
        .map_err(|e| {
            tracing::warn!("authority command failed: {e:#}");
            authority_unavailable()
        })
    }
}

#[cfg(test)]
mod tests {
    use std::future::ready;

    use super::*;

    #[tokio::test]
    async fn authority_retries_a_busy_dial_and_leaves_a_lost_reply_to_its_caller() {
        let mut attempts = 0;
        let answer = retry_busy(|| {
            attempts += 1;
            ready(if attempts < 3 { Err(anyhow::anyhow!("v2 round capacity exceeded")) } else { Ok("receipt") })
        })
        .await
        .unwrap();
        assert_eq!((attempts, answer), (3, "receipt"));

        let mut attempts = 0;
        let lost = retry_busy(|| {
            attempts += 1;
            ready(Err::<(), _>(anyhow::anyhow!("v2 admission did not finish: connection lost")))
        })
        .await;
        assert!(lost.is_err());
        assert_eq!(attempts, 1);
    }
}

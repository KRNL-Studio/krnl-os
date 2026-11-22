use anyhow::ensure;
use iroh::EndpointId;
use krnl_core::{AppError, AppResult};
use krnl_store::sync_authority_store::{Action, Refusal};
use serde_json::{json, Value};

use super::{authority, authority_unavailable, peer_member, role_name, SyncHost};
use crate::rpc::Ctx;
use crate::{scheduler, sync_authority};

pub(super) const PATH: &str = "agents:updateAgent";

pub(super) fn is_host_move(call: &Value) -> bool {
    call["kind"] == "mutation" && call["path"] == PATH && call["args"]["hostId"].is_string()
}

impl SyncHost {
    pub(super) fn move_runner_on_authority(
        &self,
        peer: EndpointId,
        request: [u8; 16],
        epoch: u64,
        args: Value,
    ) -> AppResult<Value> {
        use crate::functions::agents::{authorize_signed_runner_move, move_runner_from_signed_member};

        let app = self.app.upgrade().ok_or_else(authority_unavailable)?;
        let agent = args["memberId"].as_str().ok_or_else(|| AppError::BadArgs("Missing agent ID".into()))?;
        let resource = format!("runner-host-move/1/{agent}");
        let local = self.profile.device.id().0 .0;
        let committed = self
            .sync
            .with_active_policy(|state| {
                let (pin, workspace) = authority(state)?;
                let device = state.device_by_endpoint(peer.as_bytes()).ok_or(AppError::Unauthenticated)?;
                let (principal, user) = state.shared_principal(&device.card.device).ok_or(AppError::Unauthenticated)?;
                let role = state.member(&principal).ok_or(AppError::Unauthenticated)?.role;
                let ctx = Ctx::new(&app, &app.identity);
                sync_authority::execute(
                    &app.store,
                    local,
                    sync_authority::Request {
                        workspace: pin.workspace,
                        epoch,
                        id: request,
                        resource: resource.as_bytes(),
                        action: Action::Control,
                        parameters: &args,
                    },
                    |_, _| Ok(sync_authority::Authorized { pin, claimant: principal.0 .0 }),
                    |read, _, _| {
                        let member = peer_member(read, workspace, user)?;
                        ensure!(member["role"] == json!(role_name(role)), AppError::Unauthenticated);
                        Ok(authorize_signed_runner_move(&ctx, read, agent, &member)?)
                    },
                    |write, _| {
                        let member = peer_member(write, workspace, user)?;
                        // Keep the original host-change request ID as a receipt for older callers.
                        Ok(move_runner_from_signed_member(&ctx, write, args.clone(), &member)?)
                    },
                )
            })
            .map_err(|error| match error.downcast_ref::<Refusal>() {
                Some(Refusal::RequestConflict) => {
                    AppError::app("bad_request", "This operation id was already used for a different change.")
                }
                Some(Refusal::Unavailable) => authority_unavailable(),
                _ => crate::rpc::app_error(error),
            })?;
        scheduler::announce(&app, &committed.writes);
        Ok(committed.receipt.reply.result)
    }
}

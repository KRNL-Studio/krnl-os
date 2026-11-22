use anyhow::ensure;
use iroh::EndpointId;
use krnl_core::{AppError, AppResult};
use serde_json::{json, Value};

use super::{authority, authority_unavailable, peer_member, role_name, SyncHost};
use crate::rpc::Ctx;
use crate::scheduler;

pub(super) const PATH: &str = "agents:updateAgent";

pub(super) fn is_host_move(call: &Value) -> bool {
    call["kind"] == "mutation" && call["path"] == PATH && call["args"]["hostId"].is_string()
}

impl SyncHost {
    pub(super) fn move_runner_on_authority(&self, peer: EndpointId, epoch: u64, args: Value) -> AppResult<Value> {
        let app = self.app.upgrade().ok_or_else(authority_unavailable)?;
        let (value, writes) = self
            .sync
            .with_active_policy(|state| {
                let (pin, workspace) = authority(state)?;
                ensure!(pin.device == self.profile.device.id().0 .0 && pin.epoch == epoch, authority_unavailable());
                let device = state.device_by_endpoint(peer.as_bytes()).ok_or(AppError::Unauthenticated)?;
                let (principal, user) = state.shared_principal(&device.card.device).ok_or(AppError::Unauthenticated)?;
                let role = state.member(&principal).ok_or(AppError::Unauthenticated)?.role;
                let ctx = Ctx::new(&app, &app.identity);
                app.store.write_tracked(|write| {
                    let member = peer_member(write, workspace, user)?;
                    ensure!(member["role"] == json!(role_name(role)), AppError::Unauthenticated);
                    Ok(crate::functions::agents::move_runner_from_signed_member(&ctx, write, args, &member)?)
                })
            })
            .map_err(crate::rpc::app_error)?;
        scheduler::announce(&app, &writes);
        Ok(value)
    }
}

use anyhow::{ensure, Result};
use iroh::EndpointId;
use krnl_core::{AppError, AppResult};
use krnl_identity::{DeviceId, State};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::{
    authority, authority_unavailable, folder_access, member_receipt, peer_member, role_name, SyncHost, ACCESS_PATH,
    ROLE_PATH,
};
use crate::rpc::Ctx;
use crate::App;

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum PolicyIntent {
    Role,
    ProjectAccess,
    FolderAccess,
}

impl PolicyIntent {
    pub(super) fn of(path: &str) -> Option<Self> {
        match path {
            ROLE_PATH => Some(Self::Role),
            ACCESS_PATH => Some(Self::ProjectAccess),
            folder_access::PATH => Some(Self::FolderAccess),
            _ => None,
        }
    }

    fn path(self) -> &'static str {
        match self {
            Self::Role => ROLE_PATH,
            Self::ProjectAccess => ACCESS_PATH,
            Self::FolderAccess => folder_access::PATH,
        }
    }
}

pub(super) fn valid_op_id(op: &str) -> bool {
    (16..=64).contains(&op.len()) && op.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

struct PolicyCaller<'a> {
    workspace: &'a str,
    row: &'a str,
    device: DeviceId,
    receipt_owner: String,
}

impl SyncHost {
    fn authorize_policy_caller<'a>(
        &self,
        app: &App,
        state: &'a State,
        peer: EndpointId,
        epoch: u64,
        path: &str,
        op: Option<&str>,
    ) -> Result<Option<PolicyCaller<'a>>> {
        let (pin, workspace) = authority(state)?;
        let local = self.profile.device.id();
        ensure!(pin.device == local.0 .0 && pin.epoch == epoch, authority_unavailable());
        let peer = state.device_by_endpoint(peer.as_bytes()).ok_or(AppError::Unauthenticated)?;
        let device = peer.card.device;
        let (actor, row) = state.shared_principal(&device).ok_or(AppError::Unauthenticated)?;
        let role = state.member(&actor).ok_or(AppError::Unauthenticated)?.role;
        ensure!(role.can_admin(), AppError::forbidden());
        let receipt_owner = if device == local {
            app.identity.token_identifier.clone()
        } else {
            format!("signed-control:{}", hex::encode(device.0 .0))
        };
        let found = app.store.read(|read| {
            let member = peer_member(read, workspace, row)?;
            ensure!(member["role"] == json!(role_name(role)), AppError::Unauthenticated);
            op.map_or(Ok(false), |op| member_receipt(read, &receipt_owner, op, path))
        })?;
        Ok((!found).then_some(PolicyCaller { workspace, row, device, receipt_owner }))
    }

    fn reduce_folder_grant(
        &self,
        app: &App,
        peer: EndpointId,
        epoch: u64,
        op: Option<&str>,
        args: Value,
    ) -> AppResult<bool> {
        let mut owner = None;
        let changed = self
            .sync
            .author_scope_reduction(|state| {
                let Some(caller) = self.authorize_policy_caller(app, state, peer, epoch, folder_access::PATH, op)?
                else {
                    return Ok(Vec::new());
                };
                let ctx = Ctx::new(app, &app.identity).with_signed_user(caller.row);
                let policies =
                    folder_access::folder_policies(state, &ctx, caller.workspace, caller.row, caller.device, args)?;
                owner = Some(caller.receipt_owner);
                Ok(policies.into_iter().map(|(_, policy)| policy).collect())
            })
            .map_err(crate::rpc::app_error)?;
        let Some(owner) = owner else { return Ok(true) };
        if changed {
            self.policy.publish(krnl_store::Scopes::default())?;
            super::save_member_change(app, super::MemberChange::default(), &owner, folder_access::PATH, op)?;
        }
        Ok(changed)
    }

    pub(super) fn signed_policy_change(
        &self,
        peer: EndpointId,
        epoch: u64,
        intent: PolicyIntent,
        op: Option<String>,
        args: Value,
    ) -> AppResult<Value> {
        if op.as_deref().is_some_and(|op| !valid_op_id(op)) {
            return Err(AppError::BadArgs("Invalid operation ID".into()));
        }
        let app = self.app.upgrade().ok_or_else(authority_unavailable)?;
        let _membership = self.membership.lock().unwrap();
        self.finish_member_change(&app)?;
        if matches!(intent, PolicyIntent::ProjectAccess) {
            let is_local = self
                .sync
                .with_active_policy(|state| {
                    let (pin, _) = authority(state)?;
                    let local = self.profile.device.id();
                    Ok(pin.device == local.0 .0
                        && pin.epoch == epoch
                        && state.device_by_endpoint(peer.as_bytes()).is_some_and(|peer| peer.card.device == local))
                })
                .map_err(crate::rpc::app_error)?;
            if is_local {
                let owner = &app.identity.token_identifier;
                let found = app
                    .store
                    .read(|r| op.as_deref().map_or(Ok(false), |op| member_receipt(r, owner, op, ACCESS_PATH)))?;
                let ctx = Ctx::new(&app, &app.identity);
                if found {
                    return Ok(Value::Null);
                }
                if self.reduce_project_grant(&ctx, args.clone(), epoch)? {
                    super::save_member_change(&app, super::MemberChange::default(), owner, ACCESS_PATH, op.as_deref())?;
                    return Ok(Value::Null);
                }
            }
        }
        if matches!(intent, PolicyIntent::FolderAccess)
            && self.reduce_folder_grant(&app, peer, epoch, op.as_deref(), args.clone())?
        {
            return Ok(Value::Null);
        }
        self.sync
            .with_active_policy(|state| {
                let path = intent.path();
                let Some(caller) = self.authorize_policy_caller(&app, state, peer, epoch, path, op.as_deref())? else {
                    return Ok(());
                };
                let ctx = Ctx::new(&app, &app.identity).with_signed_user(caller.row);
                let change = match intent {
                    PolicyIntent::Role => self.draft_role(state, &ctx, caller.workspace, caller.row, args)?,
                    PolicyIntent::ProjectAccess => self.draft_grant(state, &ctx, caller.workspace, caller.row, args)?,
                    PolicyIntent::FolderAccess => {
                        self.draft_folder_access(state, &ctx, caller.workspace, caller.row, caller.device, args)?
                    }
                };
                super::save_member_change(&app, change, &caller.receipt_owner, path, op.as_deref())
            })
            .map_err(crate::rpc::app_error)?;
        self.finish_member_change(&app)?;
        Ok(Value::Null)
    }
}

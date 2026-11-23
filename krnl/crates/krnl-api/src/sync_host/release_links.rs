use anyhow::{ensure, Result};
use iroh::EndpointId;
use krnl_core::sync_types::{Feature, TypedRowId};
use krnl_core::{AppError, AppResult, Table};
use krnl_identity::{DeviceId, Hash32, ScopeRight, State};
use krnl_store::sync_authority_store::{Action, Command};
use krnl_store::Read;
use krnl_sync::scope::v2_address;
use serde_json::{json, Value};

use super::{authority, authority_unavailable, feature_scope, peer_member, role_name, SyncHost};
use crate::access::Place;
use crate::functions::{str_of, what_changed};
use crate::rpc::ActionCtx;

pub(super) const LINK: &str = "whatChanged:link";
pub(super) const UNLINK: &str = "whatChanged:unlink";

/// The connection's signed actor and target project. The lease, recheck and save
/// each authenticate with the current policy. Provider I/O holds no profile lock.
pub(crate) struct SignedReleaseAction<'a> {
    host: &'a SyncHost,
    peer: EndpointId,
    epoch: u64,
    project: TypedRowId,
}

impl SignedReleaseAction<'_> {
    pub(crate) fn with_policy<T>(&self, run: impl FnOnce(&State, &str, DeviceId, &str) -> Result<T>) -> AppResult<T> {
        self.host
            .sync
            .with_active_policy(|state| {
                let (pin, workspace) = authority(state)?;
                ensure!(
                    pin.device == self.host.profile.device.id().0 .0 && pin.epoch == self.epoch,
                    authority_unavailable()
                );
                let endpoint = state.device_by_endpoint(self.peer.as_bytes()).ok_or(AppError::Unauthenticated)?;
                let device = endpoint.card.device;
                let (_, user) = state.shared_principal(&device).ok_or(AppError::Unauthenticated)?;
                run(state, workspace, device, user)
            })
            .map_err(crate::rpc::app_error)
    }

    pub(crate) fn authorize(
        &self,
        read: &Read,
        state: &State,
        workspace: &str,
        device: DeviceId,
        user: &str,
    ) -> Result<()> {
        let (principal, _) = state.shared_principal(&device).ok_or(AppError::Unauthenticated)?;
        let role = state.member(&principal).ok_or(AppError::Unauthenticated)?.role;
        let member = peer_member(read, workspace, user)?;
        ensure!(role.can_admin() && member["role"] == json!(role_name(role)), AppError::forbidden());
        let project = read.get(Table::Projects, self.project.id())?.ok_or_else(|| AppError::not_found("Project"))?;
        ensure!(str_of(&project, "workspaceId") == workspace, AppError::forbidden());
        let scope = feature_scope(
            read,
            state,
            &TypedRowId::new(Table::Workspaces, workspace.to_owned())?,
            &Place { project_id: Some(self.project.id().to_owned()), ..Place::default() },
            Feature::Workspace,
        )?;
        ensure!(
            state.scope_right(&device, &v2_address(&scope), scope.epoch) == Some(ScopeRight::Edit),
            AppError::forbidden()
        );
        Ok(())
    }
}

impl SyncHost {
    pub(super) fn release_link_on_authority(
        &self,
        peer: EndpointId,
        request: [u8; 16],
        epoch: u64,
        args: Value,
        unlink: bool,
    ) -> AppResult<Value> {
        let app = self.app.upgrade().ok_or_else(authority_unavailable)?;
        let project = args["projectId"].as_str().ok_or_else(|| AppError::BadArgs("Missing project ID".into()))?;
        let signed = SignedReleaseAction {
            host: self,
            peer,
            epoch,
            project: TypedRowId::new(Table::Projects, project.to_owned())?,
        };
        let (pin, principal) = signed.with_policy(|state, _, device, _| {
            let principal = state.shared_principal(&device).ok_or(AppError::Unauthenticated)?.0;
            Ok((authority(state)?.0, principal))
        })?;
        let resource = format!("release-link/1/{project}");
        let mut parameters = args.clone();
        parameters.sort_all_objects();
        let intent = Hash32::of(&serde_json::to_vec(&(&resource, unlink, parameters))?).0;
        let operation = what_changed::LinkOperation::Signed {
            pin,
            command: Command {
                request,
                claimant: principal.0 .0,
                resource: resource.as_bytes(),
                intent,
                action: Action::Control,
            },
        };
        let action = ActionCtx::new_signed_release(&app, &signed);
        what_changed::edit_project_link(&action, args, unlink, &operation)
    }
}

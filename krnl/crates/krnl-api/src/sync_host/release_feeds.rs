use anyhow::ensure;
use iroh::EndpointId;
use krnl_core::sync_types::{Feature, TypedRowId};
use krnl_core::{AppError, AppResult, Table};
use krnl_identity::ScopeRight;
use krnl_store::sync_authority_store::Action;
use krnl_store::Read;
use krnl_sync::scope::v2_address;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::{authority, authority_unavailable, feature_scope, peer_member, role_name, SyncHost};
use crate::access::Place;
use crate::functions::{delete_forever, release_feeds, str_of, what_changed};
use crate::rpc::Ctx;
use crate::{scheduler, sync_authority};

pub(super) const SET_PATH: &str = "releaseFeeds:set";
pub(super) const PURGE_PATH: &str = "deleteForever:remove";

#[derive(Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) enum Operation {
    SetFeed,
    PurgeProject,
}

pub(super) fn is_project_purge(call: &Value) -> bool {
    call["kind"] == "mutation" && call["path"] == PURGE_PATH && call["args"]["target"]["kind"] == "project"
}

impl SyncHost {
    pub(super) fn release_project_on_authority(
        &self,
        peer: EndpointId,
        id: [u8; 16],
        epoch: u64,
        operation: Operation,
        args: Value,
    ) -> AppResult<Value> {
        let app = self.app.upgrade().ok_or_else(authority_unavailable)?;
        let local = self.profile.device.id().0 .0;
        let project = match operation {
            Operation::SetFeed => args["projectId"].as_str(),
            Operation::PurgeProject => args["target"]["id"].as_str(),
        }
        .ok_or_else(|| AppError::BadArgs("Missing project ID".into()))?;
        let project = TypedRowId::new(Table::Projects, project.to_owned())?;
        let committed = self
            .sync
            .with_active_policy(|state| {
                let (pin, workspace) = authority(state)?;
                let device = state.device_by_endpoint(peer.as_bytes()).ok_or(AppError::Unauthenticated)?;
                let (principal, user) = state.shared_principal(&device.card.device).ok_or(AppError::Unauthenticated)?;
                let role = state.member(&principal).ok_or(AppError::Unauthenticated)?.role;
                ensure!(role.can_admin(), AppError::forbidden());
                let ctx = Ctx::new(&app, &app.identity);
                let resource = format!("host-release-feeds:{}", project.id());
                let parameters = json!({"operation":operation, "args":&args});
                let member = |r: &Read| peer_member(r, workspace, user);
                sync_authority::execute(
                    &app.store,
                    local,
                    sync_authority::Request {
                        workspace: pin.workspace,
                        epoch,
                        id,
                        resource: resource.as_bytes(),
                        action: Action::Control,
                        parameters: &parameters,
                    },
                    |read, _| {
                        ensure!(member(read)?["role"] == json!(role_name(role)), AppError::Unauthenticated);
                        Ok(sync_authority::Authorized { pin, claimant: device.card.device.0 .0 })
                    },
                    |read, _, _| {
                        if matches!(operation, Operation::SetFeed) {
                            let rights = what_changed::rights(&ctx, read, project.id(), Some(&member(read)?))?;
                            ensure!(str_of(&rights.project, "workspaceId") == workspace, AppError::forbidden());
                            what_changed::must_manage(
                                &ctx,
                                read,
                                &rights,
                                "Only an owner or admin can choose what GitHub sends",
                            )?;
                        }
                        let scope = feature_scope(
                            read,
                            state,
                            &TypedRowId::new(Table::Workspaces, workspace.to_owned())?,
                            &Place { project_id: Some(project.id().to_owned()), ..Place::default() },
                            Feature::Workspace,
                        )?;
                        ensure!(
                            state.scope_right(&device.card.device, &v2_address(&scope), scope.epoch)
                                == Some(ScopeRight::Edit),
                            AppError::forbidden()
                        );
                        Ok(())
                    },
                    |write, _| {
                        let member = member(write)?;
                        Ok(match operation {
                            Operation::SetFeed => release_feeds::set_from_member(&ctx, write, args, Some(&member))?,
                            Operation::PurgeProject => {
                                delete_forever::remove_project_from_signed_member(&ctx, write, args, &member)?
                            }
                        })
                    },
                )
            })
            .map_err(crate::rpc::app_error)?;
        scheduler::announce(&app, &committed.writes);
        Ok(committed.receipt.reply.result)
    }
}

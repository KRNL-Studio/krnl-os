use anyhow::ensure;
use iroh::EndpointId;
use krnl_core::sync_types::{Feature, TypedRowId};
use krnl_core::{AppError, AppResult, Table};
use krnl_identity::{DeviceId, ScopeRight, State};
use krnl_store::sync_authority_store::Action;
use krnl_store::{Doc, Read};
use krnl_sync::scope::v2_address;
use serde_json::{json, Value};

use super::{authority, authority_unavailable, feature_scope, peer_member, role_name, SyncHost};
use crate::access::Place;
use crate::functions::{github, github_actions};
use crate::rpc::{ActionCtx, Ctx};
use crate::{scheduler, sync_authority};

pub(super) const LINK_PATH: &str = "github:linkRepo";

fn author(
    read: &Read,
    state: &State,
    peer: EndpointId,
    workspace: &TypedRowId,
    project: &TypedRowId,
) -> AppResult<(DeviceId, Doc)> {
    let d = state.device_by_endpoint(peer.as_bytes()).ok_or(AppError::Unauthenticated)?;
    let (user, row) = state.shared_principal(&d.card.device).ok_or(AppError::Unauthenticated)?;
    let role = state.member(&user).ok_or(AppError::Unauthenticated)?.role;
    let member = peer_member(read, workspace.id(), row)?;
    if !role.can_admin() || member["role"] != json!(role_name(role)) {
        return Err(AppError::forbidden());
    }
    let project_row = read.get(Table::Projects, project.id())?.ok_or_else(|| AppError::not_found("Project"))?;
    if project_row.get("workspaceId").and_then(Value::as_str) != Some(workspace.id()) {
        return Err(AppError::forbidden());
    }
    let scope = feature_scope(
        read,
        state,
        workspace,
        &Place { project_id: Some(project.id().to_owned()), ..Place::default() },
        Feature::Workspace,
    )?;
    if state.scope_right(&d.card.device, &v2_address(&scope), scope.epoch) != Some(ScopeRight::Edit) {
        return Err(AppError::forbidden());
    }
    Ok((d.card.device, member))
}

impl SyncHost {
    pub(super) fn link_github_on_authority(
        &self,
        peer: EndpointId,
        id: [u8; 16],
        epoch: u64,
        raw: Value,
    ) -> AppResult<Value> {
        use github::authority::Mutation;
        let app = self.app.upgrade().ok_or_else(authority_unavailable)?;
        let args: github_actions::LinkArgs = crate::functions::args::args(raw.clone())?;
        let project = TypedRowId::new(Table::Projects, args.project_id.clone())?;
        let local = self.profile.device.id().0 .0;
        self.sync
            .with_active_policy(|state| {
                let (pin, workspace) = authority(state)?;
                ensure!(pin.device == local && pin.epoch == epoch, authority_unavailable());
                let workspace = TypedRowId::new(Table::Workspaces, workspace.to_owned())?;
                app.store.read(|r| Ok(author(r, state, peer, &workspace, &project)?))?;
                Ok(())
            })
            .map_err(crate::rpc::app_error)?;
        let action = ActionCtx::new(&app, Some(&app.identity));
        github_actions::link_with_authority(&action, &args, |proof, validate| {
            let ctx = Ctx::new(&app, &app.identity);
            let committed = self
                .sync
                .with_active_policy(|state| {
                    let (pin, workspace) = authority(state)?;
                    ensure!(pin.device == local && pin.epoch == epoch, authority_unavailable());
                    ensure!(workspace == proof.installed.workspace_id, AppError::forbidden());
                    let workspace_row = TypedRowId::new(Table::Workspaces, workspace.to_owned())?;
                    let check = |read: &Read| author(read, state, peer, &workspace_row, &project);
                    let install = Mutation::Install {
                        installation: proof.installed.installation_id as u64,
                        account: proof.installed.account.to_owned(),
                        account_type: proof.installed.account_type.to_owned(),
                    };
                    let connect = Mutation::Connect {
                        project: project.id().to_owned(),
                        repo: proof.repository.repo_id as u64,
                        installation: proof.repository.installation_id as u64,
                        full_name: proof.repository.full_name.to_owned(),
                        default_branch: proof.repository.default_branch.to_owned(),
                        private: proof.repository.private,
                    };
                    let resource = connect.resource(workspace)?;
                    sync_authority::execute(
                        &app.store,
                        local,
                        sync_authority::Request {
                            workspace: pin.workspace,
                            epoch,
                            id,
                            resource: &resource,
                            action: Action::Control,
                            parameters: &raw,
                        },
                        |read, _| {
                            let (device, _) = check(read)?;
                            Ok(sync_authority::Authorized { pin, claimant: device.0 .0 })
                        },
                        |read, _, _| {
                            validate(&ctx, read)?;
                            let (_, member) = check(read)?;
                            connect.authorize(&ctx, read, workspace, Some(&member))?;
                            Ok(())
                        },
                        |write, _| {
                            let (_, member) = check(write)?;
                            Mutation::Preflight.apply(&ctx, write, workspace, Some(&member), proof.verified)?;
                            install.apply(&ctx, write, workspace, Some(&member), &[])?;
                            let result = connect.apply(&ctx, write, workspace, Some(&member), &[])?;
                            let id = result["id"]
                                .as_str()
                                .ok_or_else(|| anyhow::anyhow!("missing connected repository ID"))?;
                            if result["created"] == true {
                                write.patch(
                                    Table::GithubRepos,
                                    id,
                                    crate::functions::fields(json!({"automation":false})),
                                )?;
                                github::save_proposals(write, id, proof.proposals)?;
                            }
                            Ok(json!(id))
                        },
                    )
                })
                .map_err(crate::rpc::app_error)?;
            scheduler::announce(&app, &committed.writes);
            committed.receipt.reply.result.as_str().map(str::to_owned).ok_or_else(authority_unavailable)
        })
    }
}

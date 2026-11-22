use anyhow::ensure;
use iroh::EndpointId;
use krnl_core::sync_types::{Feature, TypedRowId};
use krnl_core::{AppError, AppResult, Table};
use krnl_identity::{Hash32, ScopeRight, State};
use krnl_store::sync_authority_store::Action;
use krnl_store::{Doc, Read};
use serde::Deserialize;
use serde_json::Value;

use super::{authority, authority_unavailable, feature_scope, peer_member, role_name, SyncHost};
use crate::access::Place;
use crate::functions::{github, github_actions, str_of};
use crate::rpc::{ActionCtx, Ctx};
use crate::{scheduler, sync_authority};

pub(super) const IMPORT_PATH: &str = "github:importIssues";

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ImportArgs {
    id: String,
}

fn source(
    app: &crate::App,
    read: &Read,
    state: &State,
    peer: EndpointId,
    workspace: &str,
    row: &TypedRowId,
) -> AppResult<(Doc, github::authority::Mutation)> {
    let device = state.device_by_endpoint(peer.as_bytes()).ok_or(AppError::Unauthenticated)?;
    let (principal, user) = state.shared_principal(&device.card.device).ok_or(AppError::Unauthenticated)?;
    let member = peer_member(read, workspace, user)?;
    let role = state.member(&principal).ok_or(AppError::Unauthenticated)?.role;
    let expected = role_name(role);
    if member.get("role").and_then(Value::as_str) != Some(expected) {
        return Err(AppError::Unauthenticated);
    }
    let repo = read
        .get(Table::GithubRepos, row.id())?
        .filter(|repo| str_of(repo, "workspaceId") == workspace)
        .ok_or_else(|| AppError::not_found("Repository"))?;
    let project = str_of(&repo, "projectId").to_owned();
    let repo_id = repo
        .get("repoId")
        .and_then(Value::as_f64)
        .filter(|number| (1.0..=9_007_199_254_740_991.0).contains(number) && number.fract() == 0.0)
        .ok_or_else(|| AppError::BadArgs("Invalid GitHub repository ID".into()))? as u64;
    let location = Place { project_id: Some(project.clone()), ..Place::default() };
    let workspace_row = TypedRowId::new(Table::Workspaces, workspace.to_owned())?;
    let scope = feature_scope(read, state, &workspace_row, &location, Feature::Issues)?;
    if state.scope_right(&device.card.device, &krnl_sync::scope::v2_address(&scope), scope.epoch)
        != Some(ScopeRight::Edit)
    {
        return Err(AppError::forbidden());
    }
    let intent =
        github::authority::Mutation::Import { project, repo: repo_id, row: row.id().to_owned(), issues: Vec::new() };
    intent.authorize(&Ctx::new(app, &app.identity), read, workspace, Some(&member))?;
    Ok((member, intent))
}

impl SyncHost {
    pub(super) fn import_github_on_authority(
        &self,
        peer: EndpointId,
        request: [u8; 16],
        epoch: u64,
        args: Value,
    ) -> AppResult<Value> {
        let app = self.app.upgrade().ok_or_else(authority_unavailable)?;
        let ImportArgs { id } = crate::functions::args::args(args)?;
        let row = TypedRowId::new(Table::GithubRepos, id.clone())?;
        let local = self.profile.device.id().0 .0;
        self.sync
            .with_active_policy(|state| {
                let (pin, workspace) = authority(state)?;
                ensure!(pin.device == local && pin.epoch == epoch, authority_unavailable());
                app.store.read(|r| Ok(source(&app, r, state, peer, workspace, &row)?))?;
                Ok(())
            })
            .map_err(crate::rpc::app_error)?;
        let action = ActionCtx::new(&app, Some(&app.identity));
        github_actions::import_with_authority(&action, &id, |repo, issues, validate| {
            let ctx = Ctx::new(&app, &app.identity);
            let committed = self
                .sync
                .with_active_policy(|state| {
                    let (pin, workspace) = authority(state)?;
                    ensure!(pin.device == local && pin.epoch == epoch, authority_unavailable());
                    let device = state.device_by_endpoint(peer.as_bytes()).ok_or(AppError::Unauthenticated)?;
                    let (_, mut intent) = app.store.read(|r| Ok(source(&app, r, state, peer, workspace, &row)?))?;
                    let github::authority::Mutation::Import { issues: page, project, .. } = &mut intent else {
                        unreachable!("the source always constructs an import");
                    };
                    ensure!(project == str_of(repo, "projectId"), AppError::forbidden());
                    *page = issues.to_vec();
                    let resource = intent.resource(workspace)?;
                    let mut parameters = serde_json::to_value(&intent)?;
                    parameters.sort_all_objects();
                    let hash = Hash32::of(&serde_json::to_vec(&("github-import-page", request, &parameters))?);
                    let id = hash.0[..16].try_into().expect("16-byte request ID");
                    sync_authority::execute(
                        &app.store,
                        local,
                        sync_authority::Request {
                            workspace: pin.workspace,
                            epoch,
                            id,
                            resource: &resource,
                            action: Action::Control,
                            parameters: &parameters,
                        },
                        |_, _| Ok(sync_authority::Authorized { pin, claimant: device.card.device.0 .0 }),
                        |read, _, _| {
                            validate(&ctx, read)?;
                            source(&app, read, state, peer, workspace, &row)?;
                            Ok(())
                        },
                        |write, _| {
                            let (member, _) = source(&app, write, state, peer, workspace, &row)?;
                            Ok(intent.apply(&ctx, write, workspace, Some(&member), &[])?)
                        },
                    )
                })
                .map_err(crate::rpc::app_error)?;
            scheduler::announce(&app, &committed.writes);
            let value = committed.receipt.reply.result;
            let count = |key| value[key].as_u64().unwrap_or_default() as usize;
            Ok((count("created"), count("skipped")))
        })
    }
}

//! Place creation goes through the pinned authority while sync is active.

use anyhow::ensure;
use iroh::EndpointId;
use krnl_core::sync_types::{Feature, Place, Scope, TypedRowId};
use krnl_core::{new_id, AppError, AppResult, Table};
use krnl_identity::{ControlPlace, PolicyAddress, Role, ScopePolicy, ScopeRight, State};
use krnl_store::sync_authority_store::Action;
use krnl_sync::scope::v2_address;
use serde_json::{json, Value};

use super::{authority, authority_unavailable, peer_member, role_name, SyncHost, SCOPED_LEVELS};
use crate::{functions::create_reserved_project, rpc::Ctx, scheduler, sync_authority};

pub(super) const PATH: &str = "projects:create";

fn project_policies(state: &State, workspace: TypedRowId, project: TypedRowId) -> Vec<(Scope, ScopePolicy)> {
    const FEATURES: [Feature; 5] = [Feature::Workspace, Feature::Chat, Feature::Issues, Feature::Docs, Feature::Boards];
    FEATURES
        .into_iter()
        .map(|feature| {
            let scope =
                Scope { workspace: workspace.clone(), place: Place::Project(project.clone()), feature, epoch: 1 };
            let address = v2_address(&scope);
            let workspace_right = |user, feature| {
                let address = PolicyAddress { place: ControlPlace::Workspace, feature };
                state.controls.policies.get(&address)?.grants.get(user).copied()
            };
            let grants = state
                .controls
                .bindings
                .keys()
                .filter_map(|user| {
                    let member = state.member(user)?;
                    let right = if member.role.can_admin() {
                        Some(ScopeRight::Edit)
                    } else if feature == Feature::Workspace {
                        SCOPED_LEVELS
                            .iter()
                            .any(|(feature, _)| workspace_right(user, *feature).is_some())
                            .then_some(ScopeRight::View)
                    } else {
                        workspace_right(user, address.feature)
                    };
                    right.map(|right| (*user, right))
                })
                .collect();
            (scope, ScopePolicy { address, epoch: 1, grants })
        })
        .collect()
}

impl SyncHost {
    pub(super) fn create_project_on_authority(
        &self,
        endpoint: EndpointId,
        request_id: [u8; 16],
        epoch: u64,
        args: Value,
    ) -> AppResult<Value> {
        let app = self.app.upgrade().ok_or_else(authority_unavailable)?;
        let local = self.profile.device.id().0 .0;
        let result = self
            .with_native_authority(|state| {
                let (pin, workspace) = authority(state)?;
                let connection = state.device_by_endpoint(endpoint.as_bytes()).ok_or(AppError::Unauthenticated)?;
                let device = connection.card.device;
                let (person, user) = state.shared_principal(&device).ok_or(AppError::Unauthenticated)?;
                let role = state.member(&person).ok_or(AppError::Unauthenticated)?.role;
                let ctx = Ctx::new(&app, &app.identity).with_signed_user(user);
                let project = TypedRowId::new(Table::Projects, new_id(Table::Projects))?;
                let policies =
                    project_policies(state, TypedRowId::new(Table::Workspaces, workspace.into())?, project.clone());
                self.sync.commit_new_place(state, policies, |place| {
                    sync_authority::execute(
                        &app.store,
                        local,
                        sync_authority::Request {
                            workspace: pin.workspace,
                            epoch,
                            id: request_id,
                            resource: b"project:create",
                            action: Action::Control,
                            parameters: &args,
                        },
                        |_, _| Ok(sync_authority::Authorized { pin, claimant: device.0 .0 }),
                        |read, _, _| {
                            ensure!(
                                read.get(Table::Users, user)?
                                    .is_some_and(|row| { !crate::functions::js::truthy(row.get("deletion")) }),
                                AppError::Unauthenticated
                            );
                            let member = peer_member(read, workspace, user)?;
                            ensure!(member["role"] == json!(role_name(role)), AppError::Unauthenticated);
                            ensure!(role != Role::Guest, AppError::app("forbidden", "Guests cannot create projects"));
                            Ok(())
                        },
                        |write, _| {
                            let value = create_reserved_project(&ctx, write, args.clone(), &project)?;
                            place.stage(write)?;
                            Ok(value)
                        },
                    )
                })
            })
            .map_err(crate::rpc::app_error)?;
        scheduler::announce(&app, &result.writes);
        Ok(result.receipt.reply.result)
    }
}

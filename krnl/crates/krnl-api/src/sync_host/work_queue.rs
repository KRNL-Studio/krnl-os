use anyhow::ensure;
use iroh::EndpointId;
use krnl_core::sync_types::{Feature, TypedRowId};
use krnl_core::{AppError, AppResult, Table};
use krnl_identity::ScopeRight;
use krnl_store::sync_authority_store::Action;
use krnl_store::Read;
use krnl_sync::scope::v2_address;
use serde_json::{json, Value};

use super::{authority, authority_unavailable, feature_scope, peer_member, role_name, SyncHost};
use crate::access::Place;
use crate::functions::{str_of, QueueIntent};
use crate::rpc::Ctx;
use crate::{scheduler, sync_authority};

impl SyncHost {
    pub(super) fn queue_on_authority(
        &self,
        peer: EndpointId,
        id: [u8; 16],
        epoch: u64,
        intent: QueueIntent,
        args: Value,
    ) -> AppResult<Value> {
        let app = self.app.upgrade().ok_or_else(authority_unavailable)?;
        let local = self.profile.device.id().0 .0;
        let issue = args["issueId"].as_str().ok_or_else(|| AppError::BadArgs("Missing issue ID".into()))?;
        let issue = TypedRowId::new(Table::Issues, issue.to_owned())?;
        let committed = self
            .sync
            .with_active_policy(|state| {
                let (pin, workspace) = authority(state)?;
                let device = state.device_by_endpoint(peer.as_bytes()).ok_or(AppError::Unauthenticated)?;
                let (principal, user) = state.shared_principal(&device.card.device).ok_or(AppError::Unauthenticated)?;
                let role = state.member(&principal).ok_or(AppError::Unauthenticated)?.role;
                let workspace_row = TypedRowId::new(Table::Workspaces, workspace.to_owned())?;
                let ctx = Ctx::new(&app, &app.identity);
                let member = |r: &Read| peer_member(r, workspace, user);
                let resource = format!("host-work-queue:{}", issue.id());
                let parameters = json!({"intent":intent, "args":&args});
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
                        let current =
                            read.get(Table::Issues, issue.id())?.ok_or_else(|| AppError::not_found("Issue"))?;
                        ensure!(str_of(&current, "workspaceId") == workspace, AppError::forbidden());
                        let place = Place::of(&current);
                        let scope = feature_scope(read, state, &workspace_row, &place, Feature::Issues)?;
                        ensure!(
                            state.scope_right(&device.card.device, &v2_address(&scope), scope.epoch)
                                == Some(ScopeRight::Edit),
                            AppError::forbidden()
                        );
                        crate::access::assert_can_at(
                            &ctx,
                            read,
                            &member(read)?,
                            &place,
                            crate::access::Feature::Issues,
                            crate::access::Level::Edit,
                            "issue",
                        )?;
                        Ok(())
                    },
                    |write, _| Ok(intent.execute(&ctx, write, args, &member(write)?)?),
                )
            })
            .map_err(crate::rpc::app_error)?;
        scheduler::announce(&app, &committed.writes);
        Ok(committed.receipt.reply.result)
    }
}

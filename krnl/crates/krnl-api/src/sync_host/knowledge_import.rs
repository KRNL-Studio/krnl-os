use anyhow::{ensure, Result};
use iroh::EndpointId;
use krnl_core::sync_types::{Feature, TypedRowId};
use krnl_core::{AppError, AppResult, Table};
use krnl_identity::{DeviceId, Hash32, ScopeRight, State};
use krnl_store::sync_authority_store::Action;
use krnl_store::{Doc, Index, Order, Read};
use krnl_sync::scope::v2_address;
use serde_json::{json, Value};

use super::{authority, authority_unavailable, feature_scope, peer_member, role_name, SyncHost};
use crate::access::{Access, Place};
use crate::functions::{args, knowledge, str_of};
use crate::rpc::ActionCtx;
use crate::{scheduler, sync_authority, Identity};

fn can_edit(read: &Read, state: &State, device: DeviceId, workspace: &TypedRowId, place: &Place) -> AppResult<bool> {
    let scope = feature_scope(read, state, workspace, place, Feature::Docs)?;
    Ok(state.scope_right(&device, &v2_address(&scope), scope.epoch) == Some(ScopeRight::Edit))
}

fn verify_page(read: &Read, state: &State, device: DeviceId, workspace: &TypedRowId, doc: &Doc) -> Result<()> {
    ensure!(
        str_of(doc, "workspaceId") == workspace.id()
            && can_edit(read, state, device, workspace, &Access::resolve_doc_place(read, doc, None)?)?,
        AppError::app("not_found", "No such document")
    );
    Ok(())
}

impl SyncHost {
    pub(super) fn import_reply_on_authority(
        &self,
        peer: EndpointId,
        request: [u8; 16],
        epoch: u64,
        value: Value,
    ) -> AppResult<Value> {
        let app = self.app.upgrade().ok_or_else(authority_unavailable)?;
        let args: knowledge::ImportArgs = args::args(value.clone())?;
        let local = self.profile.device.id().0 .0;
        let (reply, writes) = self
            .sync
            .with_active_policy(|state| {
                let (pin, workspace) = authority(state)?;
                ensure!(pin.device == local && epoch == pin.epoch, authority_unavailable());
                ensure!(args.workspace_id == workspace, AppError::forbidden());
                let device = state.device_by_endpoint(peer.as_bytes()).ok_or(AppError::Unauthenticated)?.card.device;
                let (person, user) = state.shared_principal(&device).ok_or(AppError::Unauthenticated)?;
                let role = state.member(&person).ok_or(AppError::Unauthenticated)?.role;
                let workspace = TypedRowId::new(Table::Workspaces, workspace.to_owned())?;
                let resource =
                    format!("host-knowledge-source/2/{}", hex::encode(Hash32::of(args.source_id.as_bytes()).0));
                let committed = sync_authority::execute(
                    &app.store,
                    local,
                    sync_authority::Request {
                        workspace: pin.workspace,
                        epoch,
                        id: request,
                        resource: resource.as_bytes(),
                        action: Action::Control,
                        parameters: &value,
                    },
                    |_, _| Ok(sync_authority::Authorized { pin, claimant: device.0 .0 }),
                    |read, _, authorization| {
                        let member = peer_member(read, workspace.id(), user)?;
                        ensure!(member["role"] == json!(role_name(role)), AppError::Unauthenticated);
                        if let Some(parent) = &args.parent_id {
                            let doc = read.get(Table::Docs, parent)?.ok_or_else(AppError::forbidden)?;
                            verify_page(read, state, device, &workspace, &doc)?;
                        } else {
                            let place = Place {
                                project_id: args.project_id.clone(),
                                folder_id: args.folder_id.clone(),
                                row_id: None,
                            };
                            ensure!(can_edit(read, state, device, &workspace, &place)?, AppError::forbidden());
                        }
                        if authorization == sync_authority::Authorization::Execute {
                            let source = Index::get(Table::Docs, "by_workspaceId_and_sourceId")?
                                .eq("workspaceId", workspace.id())
                                .eq("sourceId", args.source_id.as_str());
                            for doc in crate::access::take(read.walk(&source, Order::Asc, None)?, usize::MAX, |_| true)
                            {
                                verify_page(read, state, device, &workspace, &doc)?;
                            }
                        }
                        Ok(())
                    },
                    |write, _| {
                        let member = peer_member(write, workspace.id(), user)?;
                        let identity =
                            Identity { token_identifier: String::new(), name: String::new(), email: String::new() };
                        let ctx = ActionCtx::in_transaction(&app, &identity, write);
                        match knowledge::transfer::import_document_from_signed_member(
                            &ctx,
                            args.clone(),
                            str_of(&member, "_id"),
                        ) {
                            Ok(value) => Ok(json!({"status":"success", "value":value, "writes":[]})),
                            Err(
                                error @ (AppError::App { code: "conflict", .. }
                                | AppError::AppWithData { code: "conflict", .. }),
                            ) => Ok(error.to_result()),
                            Err(error) => Err(error.into()),
                        }
                    },
                )?;
                let reply = committed.receipt.reply.result;
                if committed.receipt.replayed {
                    app.store.read(|read| {
                        for id in [
                            reply["value"]["docId"].as_str(),
                            reply["errorData"]["docId"].as_str(),
                            reply["errorData"]["conflictDocId"].as_str(),
                        ]
                        .into_iter()
                        .flatten()
                        {
                            if let Some(doc) = read.get(Table::Docs, id)? {
                                verify_page(read, state, device, &workspace, &doc)?;
                            }
                        }
                        Ok(())
                    })?;
                }
                Ok((reply, committed.writes))
            })
            .map_err(crate::rpc::app_error)?;
        scheduler::announce(&app, &writes);
        Ok(reply)
    }
}

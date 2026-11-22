use std::cell::Cell;
use std::sync::Arc;

use anyhow::ensure;
use iroh::EndpointId;
use krnl_core::sync_types::{Feature, Scope, TypedRowId};
use krnl_core::{AppError, AppResult, Table};
use krnl_identity::{Hash32, ScopeRight};
use krnl_store::rusqlite::OptionalExtension;
use krnl_store::sync_authority_store::Action;
use krnl_sync::scope::v2_address;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::authority_transport::Command;
use super::{authority, authority_unavailable, doc_scope, ensure_app, peer_member, role_name, SyncHost};
use crate::functions::knowledge;
use crate::rpc::Ctx;
use crate::{scheduler, sync_authority, Identity};

pub(super) const MOVE_PATH: &str = "knowledge:move";
pub(super) const NEEDS_AUTHORITY: &str = "shared_move_requires_authority";

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct MovePlan {
    from: Scope,
    to: Scope,
}

impl MovePlan {
    pub(super) fn refusal(from: Scope, to: Scope) -> AppError {
        AppError::AppWithData {
            code: NEEDS_AUTHORITY,
            message: "Moving a page to another audience uses the workspace authority".into(),
            data: vec![("plan", json!(Self { from, to }))],
        }
    }
}

impl SyncHost {
    pub(super) async fn move_from_rpc(self: &Arc<Self>, caller: Identity, call: Value, op: Option<&str>) -> Value {
        self.route_move(caller, call, op).await.unwrap_or_else(|error| error.to_result())
    }

    async fn route_move(self: &Arc<Self>, caller: Identity, call: Value, op: Option<&str>) -> AppResult<Value> {
        let app = self.app.upgrade().ok_or_else(authority_unavailable)?;
        let args = call.get("args").cloned().unwrap_or_else(|| json!({}));
        let request = op
            .map_or_else(rand::random, |op| Hash32::of(op.as_bytes()).0[..16].try_into().expect("16-byte request ID"));
        let owner = format!("sync:move/2:{}", caller.token_identifier);
        let mut canonical = args.clone();
        canonical.sort_all_objects();
        let parameters = Hash32::of(&serde_json::to_vec(&canonical)?);
        let previous = if let Some(op) = op {
            app.store.read(|r| {
                let data: Option<String> = r
                    .conn()
                    .query_row("select result from receipts where owner = ?1 and op_id = ?2", (&owner, op), |row| {
                        row.get(0)
                    })
                    .optional()?;
                data.map(|text| serde_json::from_str::<(Hash32, MovePlan)>(&text).map_err(anyhow::Error::from))
                    .transpose()
            })?
        } else {
            None
        };
        let plan = if let Some((digest, plan)) = previous {
            ensure_app(digest == parameters, AppError::app("bad_request", "This operation id named another move"))?;
            plan
        } else {
            let received = crate::rpc::handle_as(app.clone(), caller.clone(), json!({"calls":[call]})).await;
            let result = &received["results"][0];
            if result["errorData"]["code"] != NEEDS_AUTHORITY {
                return Ok(result.clone());
            }
            let plan = serde_json::from_value(result["errorData"]["plan"].clone())?;
            if let Some(op) = op {
                let record = serde_json::to_string(&(parameters, &plan))?;
                app.store
                    .write(|w| {
                        let now = crate::functions::now_ms();
                        w.conn().execute("delete from receipts where at < ?1", [now - 24.0 * 3600.0 * 1000.0])?;
                        w.conn().execute(
                            "insert into receipts (owner, op_id, path, result, writes, at)
                         values (?1, ?2, ?3, ?4, '[]', ?5) on conflict(owner, op_id) do nothing",
                            (&owner, op, MOVE_PATH, &record, now),
                        )?;
                        let saved: String = w.conn().query_row(
                            "select result from receipts where owner = ?1 and op_id = ?2",
                            (&owner, op),
                            |row| row.get(0),
                        )?;
                        ensure!(saved == record, AppError::app("bad_request", "This operation id named another move"));
                        Ok(())
                    })
                    .map_err(crate::rpc::app_error)?;
            }
            plan
        };
        self.forward_command(caller, Command::Move { args, plan }, request).await
    }

    pub(super) fn move_on_authority(
        &self,
        peer: EndpointId,
        request: [u8; 16],
        epoch: u64,
        args: Value,
        plan: MovePlan,
    ) -> AppResult<Value> {
        let app = self.app.upgrade().ok_or_else(authority_unavailable)?;
        let local = self.profile.device.id().0 .0;
        let doc = args["docId"].as_str().ok_or_else(|| AppError::BadArgs("Missing document ID".into()))?;
        let doc = TypedRowId::new(Table::Docs, doc.to_owned())?;
        let committed = self
            .sync
            .with_active_policy(|state| {
                let (pin, workspace) = authority(state)?;
                let device = state.device_by_endpoint(peer.as_bytes()).ok_or(AppError::Unauthenticated)?;
                let (principal, user) = state.shared_principal(&device.card.device).ok_or(AppError::Unauthenticated)?;
                let role = state.member(&principal).ok_or(AppError::Unauthenticated)?.role;
                ensure!(role.can_admin() && plan.from != plan.to, AppError::forbidden());
                for scope in [&plan.from, &plan.to] {
                    scope.validate()?;
                    ensure!(
                        scope.workspace.id() == workspace
                            && scope.feature == Feature::Docs
                            && state.scope_right(&device.card.device, &v2_address(scope), scope.epoch)
                                == Some(ScopeRight::Edit),
                        AppError::forbidden()
                    );
                }
                let resource = format!("host-knowledge-move:{}", doc.id());
                let parameters = json!({"args": &args, "plan": &plan});
                let ctx = Ctx::new(&app, &app.identity);
                let workspace_row = TypedRowId::new(Table::Workspaces, workspace.to_owned())?;
                sync_authority::execute(
                    &app.store,
                    local,
                    sync_authority::Request {
                        workspace: pin.workspace,
                        epoch,
                        id: request,
                        resource: resource.as_bytes(),
                        action: Action::Control,
                        parameters: &parameters,
                    },
                    |_, _| Ok(sync_authority::Authorized { pin, claimant: device.card.device.0 .0 }),
                    |read, _, _| {
                        ensure!(
                            peer_member(read, workspace, user)?["role"] == json!(role_name(role)),
                            AppError::Unauthenticated
                        );
                        Ok(())
                    },
                    |write, _| {
                        let member = peer_member(write, workspace, user)?;
                        let seen_origin = Cell::new(false);
                        Ok(knowledge::move_in_signed_scope_for_member(&ctx, write, &member, args, &|place| {
                            let scope = doc_scope(write, state, &workspace_row, place)?;
                            let expected = if seen_origin.replace(true) { &plan.to } else { &plan.from };
                            ensure_app(
                                scope == *expected,
                                AppError::app("conflict", "The shared document scope changed"),
                            )?;
                            Ok(scope)
                        })?)
                    },
                )
            })
            .map_err(crate::rpc::app_error)?;
        scheduler::announce(&app, &committed.writes);
        Ok(committed.receipt.reply.result)
    }
}

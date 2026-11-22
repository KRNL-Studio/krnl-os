use std::collections::BTreeSet;

use anyhow::{ensure, Context, Result};
use krnl_core::sync_types::{Feature, Place, Scope, TypedRowId};
use krnl_core::{AppError, Table};
use krnl_identity::{
    Control, ControlFeature, ControlPlace, ControlRecord, DeviceId, PolicyAddress, ScopeRight, SignedEntry, State,
    UserId,
};
use krnl_store::Write;
use krnl_sync::scope::v2_address;
use serde_json::{json, Value};

use super::{authority_unavailable, feature_scope, signed_user, trial_member_change, MemberChange, SyncHost};
use crate::functions::{fields, str_of};
use crate::rpc::Ctx;

pub(super) const PATH: &str = "folders:setAccess";
const FEATURES: [Feature; 5] = [Feature::Workspace, Feature::Chat, Feature::Issues, Feature::Docs, Feature::Boards];

fn address(folder: &str) -> PolicyAddress {
    PolicyAddress { place: ControlPlace::RestrictedFolder(folder.to_owned()), feature: ControlFeature::Workspace }
}

fn current_right(state: &State, user: UserId, address: &PolicyAddress, epoch: u64) -> Option<ScopeRight> {
    state
        .devices
        .values()
        .filter(|device| device.card.user == user)
        .filter_map(|device| state.scope_right(&device.card.device, address, epoch))
        .max()
}

impl SyncHost {
    pub(super) fn draft_folder_access(
        &self,
        state: &State,
        ctx: &Ctx,
        workspace: &str,
        actor: &str,
        device: DeviceId,
        args: Value,
    ) -> Result<MemberChange> {
        let folder = args["folderId"].as_str().ok_or_else(|| AppError::BadArgs("Missing folder ID".into()))?;
        let folder = TypedRowId::new(Table::Folders, folder.to_owned())?;
        let workspace = TypedRowId::new(Table::Workspaces, workspace.to_owned())?;
        let address = address(folder.id());
        let metadata = state.controls.policies.get(&address);
        if let Some(policy) = metadata {
            ensure!(
                state.scope_right(&device, &address, policy.epoch) == Some(ScopeRight::Edit),
                AppError::forbidden()
            );
        }
        let changes = trial_member_change(ctx, actor, |w| {
            crate::functions::validate_shared_folder_access(ctx, w, args.clone())?;
            let row = w.get(Table::Folders, folder.id())?.ok_or_else(|| AppError::not_found("Folder"))?;
            ensure!(str_of(&row, "workspaceId") == workspace.id(), AppError::forbidden());
            let requested = row.get("restrictedTo").and_then(Value::as_array).ok_or_else(|| {
                AppError::app("unavailable", "Opening a shared folder requires moving its signed audience")
            })?;
            let selected = requested
                .iter()
                .map(|value| {
                    let id = value.as_str().context("invalid folder member ID")?;
                    let member = w.get(Table::Members, id)?.ok_or_else(|| AppError::not_found("Member"))?;
                    let user = member.get("userId").and_then(Value::as_str).ok_or_else(|| {
                        AppError::app("unavailable", "A shared folder grant requires a signed person")
                    })?;
                    let principal = signed_user(state, user)?;
                    ensure!(state.member(&principal).is_some(), AppError::not_found("Member"));
                    Ok(principal)
                })
                .collect::<Result<BTreeSet<_>>>()?;
            let metadata = metadata.ok_or_else(|| {
                AppError::app("unavailable", "Restricting a shared folder requires moving its signed audience")
            })?;
            for user in metadata.grants.keys() {
                if state.member(user).is_some_and(|member| !member.role.can_admin()) {
                    ensure!(
                        selected.contains(user),
                        AppError::app("unavailable", "Reducing folder access requires signed stream cuts")
                    );
                }
            }

            let location = crate::access::Place {
                project_id: row.get("projectId").and_then(Value::as_str).map(str::to_owned),
                folder_id: row.get("parentId").and_then(Value::as_str).map(str::to_owned),
                row_id: None,
            };
            let mut changes = Vec::new();
            for feature in FEATURES {
                let mut scope = Scope {
                    workspace: workspace.clone(),
                    place: Place::RestrictedFolder(folder.clone()),
                    feature,
                    epoch: 1,
                };
                let mut policy =
                    state.controls.policies.get(&v2_address(&scope)).cloned().ok_or_else(authority_unavailable)?;
                scope.epoch = policy.epoch;
                let previous = policy.grants.clone();
                let parent = feature_scope(w, state, &workspace, &location, feature)?;
                for user in &selected {
                    if let Some(right) = current_right(state, *user, &v2_address(&parent), parent.epoch) {
                        policy.grants.entry(*user).and_modify(|old| *old = (*old).max(right)).or_insert(right);
                    } else if feature == Feature::Workspace {
                        return Err(AppError::app("forbidden", "That member cannot read the folder's parent").into());
                    }
                }
                if policy.grants != previous {
                    changes.push((scope, policy));
                }
            }
            Ok(changes)
        })?;

        let mut drafted = MemberChange::default();
        let mut entries = self.profile.entries()?;
        let mut state = state.clone();
        for (scope, policy) in changes {
            let at = krnl_sync::profile::now_ms();
            let following = state.follow_all(&self.profile.device, at);
            let signed = SignedEntry::sign_control(
                state.workspace,
                following.parents,
                at,
                &ControlRecord {
                    predecessor: state.controls.head.ok_or_else(authority_unavailable)?,
                    change: Control::SetPolicy { policy, cuts: vec![] },
                },
                &self.profile.device,
            );
            let head = signed.hash();
            for entry in following.merges.into_iter().chain(std::iter::once(signed)) {
                entries.push(entry.clone());
                drafted.entries.push(entry);
            }
            state = krnl_identity::replay(&state.workspace, &entries)?;
            ensure!(state.controls.head == Some(head), authority_unavailable());
            drafted.keys.push(scope);
        }
        Ok(drafted)
    }
}

pub(super) fn project_folder(w: &Write, state: &State, workspace: &str, folder: &str) -> Result<()> {
    let Some(row) = w.get(Table::Folders, folder)?.filter(|row| str_of(row, "workspaceId") == workspace) else {
        return Ok(());
    };
    let Some(policy) = state.controls.policies.get(&address(folder)) else {
        return Ok(());
    };
    let mut members = BTreeSet::new();
    for user in policy.grants.keys() {
        if current_right(state, *user, &policy.address, policy.epoch).is_none() {
            continue;
        }
        if let Some(user_row) = state.controls.bindings.get(user) {
            if let Some(member) =
                w.first(Table::Members, &[("workspaceId", json!(workspace)), ("userId", json!(user_row))])?
            {
                members.insert(str_of(&member, "_id").to_owned());
            }
        }
    }
    let audience = json!(members);
    if row.get("restrictedTo") != Some(&audience) {
        w.project_locally(|w| w.patch(Table::Folders, folder, fields(json!({"restrictedTo":audience}))))?;
    }
    Ok(())
}

pub(super) fn project_folders(w: &Write, state: &State, workspace: &str) -> Result<()> {
    for address in state.controls.policies.keys().filter(|address| address.feature == ControlFeature::Workspace) {
        if let ControlPlace::RestrictedFolder(folder) = &address.place {
            project_folder(w, state, workspace, folder)?;
        }
    }
    Ok(())
}

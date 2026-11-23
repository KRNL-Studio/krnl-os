use std::collections::BTreeSet;

use anyhow::{ensure, Context, Result};
use krnl_core::sync_types::{Feature, Place, Scope, TypedRowId};
use krnl_core::{AppError, Table};
use krnl_identity::{
    Control, ControlFeature, ControlPlace, ControlRecord, DeviceId, PolicyAddress, ScopePolicy, ScopeRight,
    SignedEntry, State, UserId,
};
use krnl_store::{Read, Write};
use krnl_sync::scope::v2_address;
use serde_json::{json, Value};

use super::{authority_unavailable, feature_scope, signed_user, trial_member_change, MemberChange, SyncHost};
use crate::functions::{fields, str_of};
use crate::rpc::Ctx;

pub(super) const PATH: &str = "folders:setAccess";

fn audience_move_required() -> AppError {
    AppError::app(
        "folder_audience_move_required",
        "Create a folder with the access you want and copy the items you need there.",
    )
}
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

fn descendant_of(read: &Read, child: &str, ancestor: &str, workspace: &str) -> Result<bool> {
    let mut current = child.to_owned();
    for _ in 0..crate::access::MAX_DEPTH {
        let row = read.get(Table::Folders, &current)?.filter(|row| row["workspaceId"] == workspace);
        let Some(row) = row else { return Ok(false) };
        let Some(parent) = row.get("parentId").and_then(Value::as_str) else { return Ok(false) };
        if parent == ancestor {
            return Ok(true);
        }
        current = parent.to_owned();
    }
    Ok(false)
}

pub(super) fn folder_feature(feature: ControlFeature) -> Feature {
    match feature {
        ControlFeature::Workspace => Feature::Workspace,
        ControlFeature::Chat => Feature::Chat,
        ControlFeature::Issues => Feature::Issues,
        ControlFeature::Docs => Feature::Docs,
        ControlFeature::Boards => Feature::Boards,
    }
}

pub(super) fn authorize_scope(state: &State, device: DeviceId, args: &Value) -> Result<()> {
    let id = args["folderId"].as_str().ok_or_else(|| AppError::BadArgs("Missing folder ID".into()))?;
    let folder = TypedRowId::new(Table::Folders, id.to_owned())?;
    let address = address(folder.id());
    if let Some(policy) = state.controls.policies.get(&address) {
        ensure!(state.scope_right(&device, &address, policy.epoch) == Some(ScopeRight::Edit), AppError::forbidden());
    }
    Ok(())
}

pub(super) fn folder_policies(
    state: &State,
    ctx: &Ctx,
    workspace: &str,
    actor: &str,
    device: DeviceId,
    args: Value,
) -> Result<Vec<(Scope, ScopePolicy)>> {
    let folder = args["folderId"].as_str().ok_or_else(|| AppError::BadArgs("Missing folder ID".into()))?;
    let folder = TypedRowId::new(Table::Folders, folder.to_owned())?;
    let workspace = TypedRowId::new(Table::Workspaces, workspace.to_owned())?;
    let address = address(folder.id());
    let metadata = state.controls.policies.get(&address);
    authorize_scope(state, device, &args)?;
    trial_member_change(ctx, actor, |w| {
        let before = w.get(Table::Folders, folder.id())?;
        crate::functions::validate_shared_folder_access(ctx, w, args.clone())?;
        let row = w.get(Table::Folders, folder.id())?.ok_or_else(|| AppError::not_found("Folder"))?;
        ensure!(str_of(&row, "workspaceId") == workspace.id(), AppError::forbidden());
        let requested = row.get("restrictedTo").and_then(Value::as_array);
        if metadata.is_none()
            && requested.is_none()
            && before.as_ref().is_some_and(|row| row.get("restrictedTo").is_none_or(Value::is_null))
        {
            return Ok(vec![]);
        }
        let (metadata, requested) = metadata.zip(requested).ok_or_else(audience_move_required)?;
        let selected = requested
            .iter()
            .map(|value| {
                let id = value.as_str().context("invalid folder member ID")?;
                let member = w.get(Table::Members, id)?.ok_or_else(|| AppError::not_found("Member"))?;
                let user = member
                    .get("userId")
                    .and_then(Value::as_str)
                    .ok_or_else(|| AppError::app("unavailable", "A shared folder grant requires a signed person"))?;
                let principal = signed_user(state, user)?;
                ensure!(state.member(&principal).is_some(), AppError::not_found("Member"));
                Ok(principal)
            })
            .collect::<Result<BTreeSet<_>>>()?;
        let removed: BTreeSet<_> = metadata
            .grants
            .keys()
            .copied()
            .filter(|user| {
                !selected.contains(user) && state.member(user).is_some_and(|member| !member.role.can_admin())
            })
            .collect();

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
            policy.grants.retain(|user, _| !removed.contains(user));
            let parent = feature_scope(w, state, &workspace, &location, feature)?;
            for user in &selected {
                let address = v2_address(&parent);
                if let Some(right) = current_right(state, *user, &address, parent.epoch)
                    .and_then(|right| super::member_access::inherited_folder_right(state, *user, &address, right))
                {
                    policy.grants.entry(*user).and_modify(|old| *old = (*old).max(right)).or_insert(right);
                } else if feature == Feature::Workspace {
                    return Err(AppError::app("forbidden", "That member cannot read the folder's parent").into());
                }
            }
            if policy.grants != previous {
                changes.push((scope, policy));
            }
        }
        if !removed.is_empty() {
            let mut descendants = BTreeSet::new();
            for address in state.controls.policies.keys() {
                if let ControlPlace::RestrictedFolder(id) = &address.place {
                    if id != folder.id()
                        && address.feature == ControlFeature::Workspace
                        && descendant_of(w, id, folder.id(), workspace.id())?
                    {
                        descendants.insert(id.as_str());
                    }
                }
            }
            // A descendant with its own scope still inherits its ancestor's audience.
            for policy in state.controls.policies.values() {
                let ControlPlace::RestrictedFolder(id) = &policy.address.place else { continue };
                if descendants.contains(id.as_str()) && removed.iter().any(|user| policy.grants.contains_key(user)) {
                    let mut policy = policy.clone();
                    policy.grants.retain(|user, _| !removed.contains(user));
                    let scope = Scope {
                        workspace: workspace.clone(),
                        place: Place::RestrictedFolder(TypedRowId::new(Table::Folders, id.clone())?),
                        feature: folder_feature(policy.address.feature),
                        epoch: policy.epoch,
                    };
                    changes.push((scope, policy));
                }
            }
        }
        Ok(changes)
    })
}

impl SyncHost {
    pub(super) fn draft_folder_access(
        &self,
        state: &State,
        changes: Vec<(Scope, ScopePolicy)>,
    ) -> Result<MemberChange> {
        ensure!(
            changes.iter().all(|(_, policy)| {
                state.controls.policies[&policy.address]
                    .grants
                    .iter()
                    .all(|(user, right)| policy.grants.get(user) >= Some(right))
            }),
            AppError::app("unavailable", "Reducing folder access requires signed stream cuts")
        );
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

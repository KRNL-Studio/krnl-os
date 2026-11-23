//! Durable admission of a distinct signed person on the pinned authority.
use super::{
    Body, Control, ControlRecord, MemberChange, Role, Scope, ScopeRight, SignedEntry, State, SyncHost, PENDING_CHANGE,
};
use anyhow::{ensure, Context, Result};
use krnl_core::{new_id, sync_types::TypedRowId, Table};
use krnl_identity::{
    replay, ControlFeature, ControlPlace, DeviceId, Hash32, Join, PolicyAddress, Signer, UserId, WorkspaceId,
};
use krnl_store::{rusqlite::OptionalExtension, Write};
use krnl_sync::{profile::now_ms, scope::v2_address};
use serde::{Deserialize, Serialize};

mod historical;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum AdmissionError {
    Invalid,
    WrongWorkspace,
    Revoked,
    Expired,
    Spent,
    WrongDevice,
    DeviceReplay,
    Role,
    Authority,
    Scope,
    HistoricalMember,
    Unavailable,
}

impl AdmissionError {
    pub(crate) fn code(self) -> &'static str {
        match self {
            Self::Invalid => "invalid_join_request",
            Self::WrongWorkspace => "wrong_workspace",
            Self::Revoked => "invitation_revoked",
            Self::Expired => "invitation_expired",
            Self::Spent => "invitation_spent",
            Self::WrongDevice => "invitation_wrong_device",
            Self::DeviceReplay => "join_device_replay",
            Self::Role => "invitation_role_forbidden",
            Self::Authority => "admission_authority_required",
            Self::Scope => "admission_scope_unavailable",
            Self::HistoricalMember => "historical_member_unavailable",
            Self::Unavailable => "unavailable",
        }
    }
}

impl std::fmt::Display for AdmissionError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.code())
    }
}
impl std::error::Error for AdmissionError {}

#[derive(Deserialize, Serialize)]
struct Receipt {
    request: Hash32,
    user: UserId,
    user_row: TypedRowId,
    welcome: String,
    pending: Option<Pending>,
}

#[derive(Deserialize, Serialize)]
struct Pending {
    scopes: Vec<Scope>,
    user_created: bool,
}

struct AdmissionTarget {
    request: Hash32,
    user_row: TypedRowId,
    historical: bool,
}

impl Receipt {
    fn save(&self, w: &Write, key: &str) -> Result<()> {
        w.conn().execute(
            "insert into meta (key, value) values (?1, ?2)
             on conflict(key) do update set value = excluded.value",
            (key, serde_json::to_string(self)?),
        )?;
        Ok(())
    }
}

impl SyncHost {
    pub(crate) fn check_invite_authority(&self, state: &State) -> Result<()> {
        can_invite(state, self.profile.device.id())
    }

    /// Journal the exact signed admission and encrypted welcome before app or sync state changes.
    /// The authority issues the welcome only after the bound display row commits and keys are ready.
    pub(crate) fn admit_person(
        &self,
        workspace: WorkspaceId,
        join: &Join,
        baseline_scopes: &[Scope],
        historical_member: Option<&str>,
        welcome: impl FnOnce(&State, Vec<SignedEntry>, DeviceId) -> Result<String>,
    ) -> Result<String> {
        self.admit_with_checkpoint(workspace, join, baseline_scopes, historical_member, welcome, |_| Ok(()))
    }

    pub(crate) fn admit_with_checkpoint(
        &self,
        workspace: WorkspaceId,
        join: &Join,
        baseline_scopes: &[Scope],
        historical_member: Option<&str>,
        welcome: impl FnOnce(&State, Vec<SignedEntry>, DeviceId) -> Result<String>,
        checkpoint: impl Fn(Stage) -> Result<()>,
    ) -> Result<String> {
        ensure!(join.workspace == workspace, AdmissionError::WrongWorkspace);
        join.check(&workspace).map_err(|_| AdmissionError::Invalid)?;
        let name = &join.user.name;
        ensure!(
            !name.is_empty() && name.trim() == name && !name.contains('\0') && name.chars().count() <= 100,
            AdmissionError::Invalid
        );

        let app = self.app.upgrade().context("sync App has closed")?;
        let _membership = self.membership.lock().unwrap();
        self.finish_member_change(&app)?;
        let local = self.profile.device.id();
        let recipient = join.device.card.device;
        let request = if let Some(member) = historical_member {
            Hash32::of(&serde_json::to_vec(&(join, member))?)
        } else {
            Hash32::of(&serde_json::to_vec(join)?)
        };
        let key = format!("sync:admission/2/{}", hex::encode(join.invite.0));
        let previous = app.store.read(|r| {
            let raw: Option<String> =
                r.conn().query_row("select value from meta where key = ?1", [&key], |r| r.get(0)).optional()?;
            Ok(raw.map(|raw| serde_json::from_str::<Receipt>(&raw)).transpose()?)
        })?;
        let mut receipt = self.sync.with_active_policy(|state| {
            ensure!(state.workspace == workspace, AdmissionError::WrongWorkspace);
            let entries = self.profile.entries()?;
            check_inviter(state, &entries, local, join)?;
            if let Some(previous) = previous {
                ensure!(previous.request == request, replay_error(Some(previous.user), join));
                return Ok(previous);
            }
            let invite = &state.invites[&join.invite];
            ensure!(invite.used_by.is_none(), replay_error(invite.used_by, join));
            ensure!(invite.expires_ms >= now_ms(), AdmissionError::Expired);
            ensure!(
                !state.devices.contains_key(&recipient) && state.member(&join.user.user).is_none(),
                AdmissionError::DeviceReplay
            );
            let rejoining = state.controls.bindings.get(&join.user.user);
            let user_row = match (historical_member, rejoining) {
                (None, Some(row)) => TypedRowId::new(Table::Users, row.clone())?,
                (Some(member), None) => app.store.read(|r| historical::user_row(r, state, member))?,
                (None, None) => TypedRowId::new(Table::Users, new_id(Table::Users))?,
                (Some(_), Some(_)) => return Err(AdmissionError::HistoricalMember.into()),
            };
            let target =
                AdmissionTarget { request, user_row, historical: historical_member.is_some() || rejoining.is_some() };
            let scopes = current_baseline_scopes(state, baseline_scopes)?;
            let (receipt, change) = self.draft_admission(state, entries, join, &scopes, target, welcome)?;
            app.store.write(|w| {
                receipt.save(w, &key)?;
                w.conn().execute(
                    "insert into meta (key, value) values (?1, ?2)",
                    (PENDING_CHANGE, serde_json::to_string(&change)?),
                )?;
                Ok(())
            })?;
            Ok(receipt)
        })?;
        if receipt.pending.is_some() {
            checkpoint(Stage::Journaled)?;
            self.finish_member_change(&app)?;
            checkpoint(Stage::ControlsRetained)?;
        }
        let (_, writes) = self.sync.with_active_policy(|state| {
            ensure!(
                state.shared_principal(&recipient) == Some((join.user.user, receipt.user_row.id())),
                AdmissionError::Revoked
            );
            ensure!(
                current_baseline_scopes(state, baseline_scopes)?
                    .iter()
                    .all(|scope| { state.scope_right(&recipient, &v2_address(scope), scope.epoch).is_some() }),
                AdmissionError::Scope
            );
            app.store.write_tracked(|w| {
                if receipt.pending.as_ref().is_some_and(|p| !p.user_created) {
                    w.insert_admitted_user(&receipt.user_row, name)?;
                    receipt.pending.as_mut().expect("pending capture").user_created = true;
                    receipt.save(w, &key)?;
                } else {
                    ensure!(w.get(Table::Users, receipt.user_row.id())?.is_some(), "admitted user row is missing");
                }
                Ok(())
            })
        })?;
        self.policy.publish(writes)?;
        checkpoint(Stage::UserCommitted)?;
        if let Some(pending) = receipt.pending.take() {
            self.publish_admission_keys(&pending.scopes)?;
            checkpoint(Stage::KeysPublished)?;
            app.store.write(|w| receipt.save(w, &key))?;
        }
        Ok(receipt.welcome)
    }

    /// An admitted reader may need the original snapshot as well as the current epoch.
    pub(crate) fn publish_admission_keys(&self, scopes: &[Scope]) -> Result<()> {
        for scope in scopes {
            for epoch in 1..=scope.epoch {
                self.sync.publish_keys(&Scope { epoch, ..scope.clone() })?;
            }
        }
        Ok(())
    }

    fn draft_admission(
        &self,
        state: &State,
        mut entries: Vec<SignedEntry>,
        join: &Join,
        scopes: &[Scope],
        target: AdmissionTarget,
        welcome: impl FnOnce(&State, Vec<SignedEntry>, DeviceId) -> Result<String>,
    ) -> Result<(Receipt, MemberChange)> {
        let device = &self.profile.device;
        let recipient = join.device.card.device;
        let role = state.invites[&join.invite].role;
        let AdmissionTarget { user_row, request, historical } = target;
        let original = entries.len();
        let at = now_ms();
        ensure!(at <= state.invites[&join.invite].expires_ms, AdmissionError::Expired);
        let following = state.follow_all(device, at);
        entries.extend(following.merges);
        let admit = SignedEntry::sign(
            Some(state.workspace),
            following.parents,
            at,
            &Body::Admit { join: Box::new(join.clone()) },
            device,
        );
        let admission = admit.hash();
        entries.push(admit);
        let mut previous_entry = admission;
        let mut predecessor = state.controls.head.context("missing control head")?;
        let mut append = |change| {
            let signed = SignedEntry::sign_control(
                state.workspace,
                vec![previous_entry],
                at,
                &ControlRecord { predecessor, change },
                device,
            );
            previous_entry = signed.hash();
            predecessor = previous_entry;
            entries.push(signed);
        };
        if !state.controls.bindings.contains_key(&join.user.user) {
            append(Control::BindPrincipal { user: join.user.user, user_row: user_row.id().to_owned() });
        }
        for scope in scopes {
            let address = v2_address(scope);
            ensure!(
                state.controls.bootstrap.as_ref().is_some_and(|pin| pin.workspace_row == scope.workspace.id())
                    && !matches!(address.place, ControlPlace::RestrictedFolder(_)),
                AdmissionError::Scope
            );
            let right = state.scope_right(&device.id(), &address, scope.epoch).ok_or(AdmissionError::Scope)?;
            let maximum = match (role, &address.place, address.feature) {
                (Role::Guest, ..) | (Role::Member, ControlPlace::Workspace, _) => ScopeRight::View,
                (Role::Member, ControlPlace::Project(project), ControlFeature::Workspace) => {
                    // Issue numbers claim slots in the project's metadata stream. The normal
                    // project API also allows issue editors to update the project descriptor.
                    let issues = PolicyAddress {
                        place: ControlPlace::Project(project.clone()),
                        feature: ControlFeature::Issues,
                    };
                    state
                        .controls
                        .policies
                        .get(&issues)
                        .and_then(|policy| state.scope_right(&device.id(), &issues, policy.epoch))
                        .unwrap_or(ScopeRight::View)
                }
                _ => ScopeRight::Edit,
            };
            let mut policy = state.controls.policies[&address].clone();
            policy.grants.insert(join.user.user, right.min(maximum));
            append(Control::SetPolicy { policy, cuts: vec![] });
        }
        let next = replay(&state.workspace, &entries)?;
        ensure!(
            next.live_device(&recipient).is_some_and(|(_, m)| m.admitted_by == admission),
            AdmissionError::DeviceReplay
        );
        ensure!(
            next.controls.head == Some(predecessor)
                && next.shared_principal(&recipient) == Some((join.user.user, user_row.id())),
            AdmissionError::Scope
        );
        let retained = entries[original..].to_vec();
        let artifact = welcome(&next, entries, recipient)?;
        let receipt = Receipt {
            request,
            user: join.user.user,
            user_row,
            welcome: artifact,
            pending: Some(Pending { scopes: scopes.to_vec(), user_created: historical }),
        };
        Ok((receipt, MemberChange { entries: retained, keys: vec![] }))
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum Stage {
    Journaled,
    ControlsRetained,
    UserCommitted,
    KeysPublished,
}

/// The immutable baseline records scope addresses at creation. A later admission
/// uses the current policy for those addresses after any signed rotation.
pub(crate) fn current_baseline_scopes(state: &State, scopes: &[Scope]) -> Result<Vec<Scope>> {
    scopes
        .iter()
        .map(|scope| {
            let policy = state.controls.policies.get(&v2_address(scope)).ok_or(AdmissionError::Scope)?;
            Ok(Scope { epoch: policy.epoch, ..scope.clone() })
        })
        .collect()
}

fn can_invite(state: &State, local: DeviceId) -> Result<()> {
    let (_, member) = state.live_device(&local).ok_or(AdmissionError::Revoked)?;
    ensure!(member.role.can_admin(), AdmissionError::Role);
    ensure!(state.controls.authority.is_some_and(|pin| pin.device == local), AdmissionError::Authority);
    Ok(())
}

fn check_inviter(state: &State, entries: &[SignedEntry], local: DeviceId, join: &Join) -> Result<()> {
    let Some(invite) = state.invites.get(&join.invite) else {
        let excluded = entries.iter().find_map(|signed| {
            let entry = signed.open().ok()?;
            match entry.body {
                Body::Invite { key, role, .. }
                    if key == join.invite
                        && entry.workspace == Some(state.workspace)
                        && entry.signer == Signer::Device(local) =>
                {
                    Some(role)
                }
                _ => None,
            }
        });
        let error = match excluded {
            Some(Role::Owner) => AdmissionError::Role,
            Some(_) => AdmissionError::Revoked,
            None => AdmissionError::Invalid,
        };
        return Err(error.into());
    };
    ensure!(invite.device == local, AdmissionError::WrongDevice);
    let (_, member) = state.live_device(&local).ok_or(AdmissionError::Revoked)?;
    ensure!(member.role <= invite.role && invite.role != Role::Owner, AdmissionError::Role);
    ensure!(member.role.can_admin(), AdmissionError::Revoked);
    can_invite(state, local)
}

fn replay_error(admitted: Option<UserId>, join: &Join) -> AdmissionError {
    if admitted == Some(join.user.user) {
        AdmissionError::DeviceReplay
    } else {
        AdmissionError::Spent
    }
}

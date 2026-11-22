//! Core-side onboarding shared by native invite, pairing, and recovery. The app store
//! activates capture and the local sign-in together after admitted history is materialized.

use anyhow::{ensure, Context, Result};
use krnl_core::sync_types::{ImportOrigin, TypedRowId, FORMAT};
use krnl_core::Table;
use krnl_identity::{
    crypto::SignSecret, log::replay, Asking, DeviceId, DeviceKeys, Hash32, Join, PairApproval, SignedEntry, State,
    UserId, WorkspaceId,
};
use krnl_store::rusqlite::OptionalExtension;
use krnl_store::sign_in::{self, Binding, Via};
use krnl_store::sync_rebuild::SyncRowStateV2;
use krnl_store::{Read, Store};
use serde::{Deserialize, Serialize};

use crate::invite::InviteLink;
use crate::store::SyncDb;

const JOURNAL: &str = "onboarding/2";

/// Hints carried separately from the paged signed log. All fields must match replay.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WelcomeV2 {
    #[serde(deserialize_with = "format_v2")]
    format: u16,
    pub workspace: WorkspaceId,
    pub workspace_row: TypedRowId,
    pub user: UserId,
    pub user_row: TypedRowId,
    #[serde(deserialize_with = "Option::deserialize")]
    pub origin: Option<ImportOrigin>,
    pub baseline: Hash32,
}

fn format_v2<'de, D: serde::Deserializer<'de>>(de: D) -> std::result::Result<u16, D::Error> {
    let format = u16::deserialize(de)?;
    if format == FORMAT {
        Ok(format)
    } else {
        Err(serde::de::Error::custom("unsupported onboarding format"))
    }
}

impl WelcomeV2 {
    pub fn from_state(state: &State, recipient: DeviceId) -> Result<Self> {
        let controls = state.shared_controls().context("shared workspace policy is not ready")?;
        let pin = controls.bootstrap.as_ref().context("no shared workspace pin")?;
        let (user, user_row) = state.shared_principal(&recipient).context("no live signed principal binding")?;
        Ok(Self {
            format: FORMAT,
            workspace: state.workspace,
            workspace_row: TypedRowId::new(Table::Workspaces, pin.workspace_row.clone())?,
            user,
            user_row: TypedRowId::new(Table::Users, user_row.into())?,
            origin: pin.origin.as_ref().map(|origin| ImportOrigin {
                archive_sha256: origin.archive_sha256,
                importer_plan: origin.importer_plan,
            }),
            baseline: pin.baseline,
        })
    }
}

/// The profile's existing workspace, established from local import provenance. An empty
/// profile can accept an imported workspace by installing its signed baseline.
pub enum LocalWorkspace<'a> {
    Empty,
    VerifiedImport { row: &'a TypedRowId, origin: &'a ImportOrigin },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Onboarding {
    NotStarted,
    AwaitingLog,
    CatchingUp,
    Active,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Journal {
    pin: WelcomeV2,
    log_complete: bool,
}

/// The host holds its profile gate for calls on this adapter and for changes to the
/// signed log, and gates shared app writes until onboarding reports Active.
pub struct WelcomeOnboarding<'a> {
    store: &'a Store,
    db: &'a SyncDb,
    device: &'a DeviceKeys,
    token: String,
}

impl<'a> WelcomeOnboarding<'a> {
    pub fn new(store: &'a Store, db: &'a SyncDb, device: &'a DeviceKeys) -> Self {
        Self { store, db, device, token: format!("local|{}", store.device()) }
    }
    pub fn accept_join_v2(
        &self,
        link: &InviteLink,
        request: &Join,
        welcome: &WelcomeV2,
        entries: &[SignedEntry],
        local: LocalWorkspace<'_>,
    ) -> Result<Onboarding> {
        request.check(&link.workspace)?;
        ensure!(request.invite == link.key().public(), "join request names a different invite");
        self.begin_onboarding_v2(link.workspace, welcome, entries, local, |state| {
            let (device, member) = state.live_device(&self.device.id()).context("join device is not enrolled")?;
            let invite = state.invites.get(&request.invite).context("welcome lacks the signed invite")?;
            let inviter = state.devices.get(&invite.device).context("welcome lacks the inviting device")?;
            ensure!(
                device.card == request.device.card
                    && member.card == request.user
                    && invite.used_by == Some(member.card.user)
                    && inviter.card.endpoint == link.admit_by,
                "welcome does not confirm this join request"
            );
            Ok(())
        })
    }

    pub fn accept_pair_v2(
        &self,
        asking: &Asking,
        approval: &PairApproval,
        welcome: &WelcomeV2,
        entries: &[SignedEntry],
        local: LocalWorkspace<'_>,
    ) -> Result<Onboarding> {
        let workspaces = asking.check(approval)?;
        let [workspace] = workspaces.as_slice() else { anyhow::bail!("pairing must name exactly one workspace") };
        let entries = entries.iter().chain(&approval.merges).chain(&approval.enrols).cloned().collect::<Vec<_>>();
        self.begin_onboarding_v2(*workspace, welcome, &entries, local, |state| {
            ensure!(asking.joined(state), "welcome does not confirm this pairing");
            Ok(())
        })
    }

    /// The caller used the local recovery words to make the signed device enrollment.
    pub fn accept_recovery_v2(
        &self,
        workspace: WorkspaceId,
        recovered: UserId,
        welcome: &WelcomeV2,
        entries: &[SignedEntry],
        local: LocalWorkspace<'_>,
    ) -> Result<Onboarding> {
        self.begin_onboarding_v2(workspace, welcome, entries, local, |state| {
            let (device, member) = state.live_device(&self.device.id()).context("recovery device is not enrolled")?;
            ensure!(device.by_words && member.card.user == recovered, "welcome does not confirm this recovery");
            Ok(())
        })
    }

    fn begin_onboarding_v2(
        &self,
        workspace: WorkspaceId,
        welcome: &WelcomeV2,
        entries: &[SignedEntry],
        local: LocalWorkspace<'_>,
        confirm_enrollment: impl FnOnce(&State) -> Result<()>,
    ) -> Result<Onboarding> {
        ensure!(welcome.workspace == workspace, "welcome names another workspace");
        if let Some(existing) = self.db.kv_get("workspace")? {
            ensure!(
                postcard::from_bytes::<WorkspaceId>(&existing)? == workspace,
                "another workspace is already pinned"
            );
        }
        let previous = self.v2_journal()?;
        ensure!(previous.as_ref().is_none_or(|j| j.pin == *welcome), "a different onboarding pin is already recorded");

        let mut combined = self.db.entries()?;
        combined.extend_from_slice(entries);
        let state = replay(&workspace, &combined)?;
        self.verify_welcome_v2(welcome, &state)?;
        confirm_enrollment(&state)?;
        self.store.read(|r| {
            self.check_sign_in_v2(r, &welcome.user_row)?;
            self.check_baseline_v2(r, welcome)?;
            if previous.is_none() {
                match local {
                    LocalWorkspace::Empty => check_workspace(r, None)?,
                    LocalWorkspace::VerifiedImport { row, origin } => {
                        ensure!(
                            row == &welcome.workspace_row
                                && welcome.origin.as_ref() == Some(origin)
                                && r.get(Table::Workspaces, row.id())?.is_some(),
                            "local workspace does not match the signed import origin"
                        );
                        check_workspace(r, Some(row.id()))?;
                    }
                }
            }
            Ok(())
        })?;

        if previous.is_none() {
            self.save_v2_journal(welcome, false)?;
        }
        for signed in entries {
            if signed.open().is_ok_and(|entry| entry.workspace == Some(workspace) || signed.hash() == workspace.0) {
                self.db.add_entry(signed)?;
            }
        }
        self.save_v2_journal(welcome, true)?;
        self.activate_welcome_v2(welcome)
    }

    /// Retry after catch-up or a restart. Once the signed log is complete, a normal receive
    /// can call this after applying a baseline page or the bound user row.
    pub fn resume_onboarding_v2(&self) -> Result<Onboarding> {
        let Some(journal) = self.v2_journal()? else { return Ok(Onboarding::NotStarted) };
        if !journal.log_complete {
            return Ok(Onboarding::AwaitingLog);
        }
        self.activate_welcome_v2(&journal.pin)
    }

    /// The persisted routing hint for fetching the remaining log or baseline after restart.
    /// Shared writes still require a successful current activation check.
    pub fn pending_welcome(&self) -> Result<Option<WelcomeV2>> {
        Ok(self.v2_journal()?.map(|journal| journal.pin))
    }

    fn v2_journal(&self) -> Result<Option<Journal>> {
        self.db.kv_get(JOURNAL)?.map(|bytes| serde_json::from_slice(&bytes).map_err(Into::into)).transpose()
    }

    fn save_v2_journal(&self, pin: &WelcomeV2, log_complete: bool) -> Result<()> {
        self.db.kv_set(JOURNAL, &serde_json::to_vec(&Journal { pin: pin.clone(), log_complete })?)
    }

    fn verify_welcome_v2(&self, welcome: &WelcomeV2, current: &State) -> Result<()> {
        ensure!(current.waiting.is_empty(), "welcome is missing signed log ancestors");
        ensure!(
            *welcome == WelcomeV2::from_state(current, self.device.id())?,
            "welcome differs from the signed binding or origin"
        );
        let (device, _) = current.live_device(&self.device.id()).context("device is no longer enrolled")?;
        ensure!(
            device.card.endpoint == SignSecret::from_seed(&self.device.endpoint_seed()).public().0
                && device.card.clock == u64::from_str_radix(self.store.device(), 16)?,
            "welcome names another local device card"
        );
        Ok(())
    }

    fn check_sign_in_v2(&self, r: &Read<'_>, row: &TypedRowId) -> Result<()> {
        ensure!(
            !sign_in::needs_shared_reselection(r, &self.token)?,
            "select the local sign-in again before onboarding"
        );
        if let Binding::Bound { user_id, via } = sign_in::bound_user(r, &self.token)? {
            ensure!(user_id == row.id() || via == Via::Ensure, "this device already signs in as another person");
        }
        Ok(())
    }

    fn check_baseline_v2(&self, r: &Read<'_>, pin: &WelcomeV2) -> Result<()> {
        if r.baseline_progress_v2()?.is_some() {
            ensure!(
                r.baseline_matches_policy_v2(pin.baseline.0, &pin.workspace_row, pin.origin.as_ref())?,
                "installed baseline differs from the signed workspace or import origin"
            );
        }
        Ok(())
    }

    fn activate_welcome_v2(&self, pin: &WelcomeV2) -> Result<Onboarding> {
        let current = replay(&pin.workspace, &self.db.entries()?)?;
        self.verify_welcome_v2(pin, &current)?;
        self.store.write(|w| {
            self.check_sign_in_v2(w, &pin.user_row)?;
            check_workspace(w, Some(pin.workspace_row.id()))?;
            self.check_baseline_v2(w, pin)?;
            let ready = w.baseline_progress_v2()?.is_some_and(|b| b.manifest_id == pin.baseline.0 && b.complete())
                && matches!(w.sync_row_state_v2(&pin.workspace_row)?, SyncRowStateV2::Live(_))
                && matches!(w.sync_row_state_v2(&pin.user_row)?, SyncRowStateV2::Live(_))
                && w.get(Table::Users, pin.user_row.id())?.is_some();
            if !ready {
                return Ok(Onboarding::CatchingUp);
            }
            w.activate_baseline_v2(pin.baseline.0, self.device.id().0 .0)?;
            sign_in::bind(w, &self.token, pin.user_row.id(), Via::Sync)?;
            Ok(Onboarding::Active)
        })
    }
}

/// Reject mixing historical workspaces, including one whose row is now deleted.
fn check_workspace(read: &Read<'_>, own: Option<&str>) -> Result<()> {
    let other = read
        .conn()
        .query_row(
            "select id from ops where tbl = ?1 and (?2 is null or id != ?2) limit 1",
            (Table::Workspaces.number(), own),
            |row| row.get::<_, String>(0),
        )
        .optional()?;
    ensure!(other.is_none(), "this device holds another workspace");
    Ok(())
}

//! Core-side onboarding shared by native invite, pairing, and recovery. The app store
//! activates capture and the local sign-in together after admitted history is materialized.

use anyhow::{ensure, Context, Result};
use krnl_core::sync_types::{Change, Field, ImportOrigin, Operation, TypedRowId, FORMAT};
use krnl_core::Table;
use krnl_identity::{
    crypto::SignSecret, log::replay, Asking, DeviceId, DeviceKeys, Hash32, Join, PairApproval, SignedEntry, State,
    UserId, WorkspaceId,
};
use krnl_store::rusqlite::OptionalExtension;
use krnl_store::sign_in::{self, Binding, Via};
use krnl_store::sync_rebuild::SyncRowStateV2;
use krnl_store::sync_seed::{
    BaselineManifestV2, BaselineOriginV2, BaselinePageV2, BaselineProgressV2, BaselineRowV2, BaselineSha256,
    BaselineTargetV2,
};
use krnl_store::Write;
use krnl_store::{Read, Store};
use serde::{Deserialize, Serialize};

use crate::invite::InviteLink;
use crate::scope::v2_export_operation;
use crate::store::SyncDb;

mod import_people;
pub(super) mod native_people;
pub(super) use import_people::has_pinned_member;
pub(crate) use import_people::validate_historical_member;

/// The shared welcome carries the workspace descriptor, bound public user profiles and native owner projection.
pub fn common_baseline_row(
    read: &Read<'_>,
    row: TypedRowId,
    origin: BaselineOriginV2,
) -> Result<Option<BaselineRowV2>> {
    if !matches!(row.table(), Table::Workspaces | Table::Users | Table::Members) {
        return Ok(None);
    }
    let Some(mut row) = read.baseline_row_v2(row, origin, |_| true)? else { return Ok(None) };
    row.operations.retain(|op| common_field(row.row.table(), op));
    Ok(Some(row))
}

fn common_field(table: Table, op: &Operation) -> bool {
    if table == Table::Members {
        return match &op.change {
            Change::Set { field: Field::Column(field), value } => match field.as_str() {
                "_creationTime" => value.as_f64().is_some_and(|time| time >= 0.0),
                "workspaceId" | "userId" | "kind" | "role" | "name" => value.is_string(),
                "archivedAt" => value.as_f64().is_some_and(|time| time >= 0.0),
                "removed" => value.is_boolean(),
                _ => false,
            },
            _ => false,
        };
    }
    v2_export_operation(table, op).as_ref() == Some(op)
        && match &op.change {
            Change::Set { field: Field::Column(field), value } => match (table, field.as_str()) {
                (Table::Workspaces | Table::Users, "_creationTime") => value.as_f64().is_some_and(|time| time >= 0.0),
                (Table::Workspaces | Table::Users, "name")
                | (Table::Workspaces, "color" | "createdBy")
                | (Table::Users, "avatarUrl") => value.is_string(),
                (Table::Workspaces, "agentTriage") => value.is_boolean(),
                _ => false,
            },
            _ => false,
        }
}

pub(super) fn validate_common_baseline(
    read: &Read<'_>,
    state: &State,
    pin: &WelcomeV2,
    page: &BaselinePageV2,
) -> Result<()> {
    let portable = |row: &BaselineRowV2, column: &str| {
        row.operations.iter().any(|op| {
            matches!(&op.change,
            Change::Set { field: Field::Column(field), .. } if field == column)
        })
    };
    let manifest = read.baseline_manifest_v2()?;
    let archive_people = manifest.as_ref().is_some_and(BaselineManifestV2::archive_people_format);
    let native = manifest.as_ref().filter(|manifest| manifest.native_people_format());
    let mut saw_member = false;
    for row in &page.rows {
        ensure!(
            row.origin != BaselineOriginV2::ImportedPerson
                || manifest.as_ref().and_then(|manifest| manifest.archive_for_person(&row.row)).is_some(),
            "common row has no signed secondary archive"
        );
        let common = match row.row.table() {
            Table::Workspaces => row.row == pin.workspace_row,
            Table::Users => {
                import_people::is_display_row(pin, row, archive_people)
                    || state.controls.bindings.values().any(|bound| bound == row.row.id())
                    || (row.origin == BaselineOriginV2::Legacy
                        && native.is_some_and(|manifest| native_people::carries_user(manifest, &row.row)))
            }
            Table::Members if import_people::is_display_row(pin, row, archive_people) => {
                import_people::validate_member(read, pin, page, row, archive_people)?;
                true
            }
            Table::Members if native.is_some() && native_people::is_extra_member(state, row) => {
                native_people::validate_member(native.expect("native display manifest"), pin, row)?;
                true
            }
            Table::Members => {
                ensure!(!saw_member, "common baseline repeats the native owner projection");
                saw_member = true;
                check_native_owner_projection(read, state, pin, row)?;
                true
            }
            _ => false,
        };
        ensure!(common, "row is outside the common onboarding scope");
        ensure!(
            !row.operations.is_empty() && row.operations.iter().all(|op| common_field(row.row.table(), op)),
            "baseline row contains a nonportable onboarding field"
        );
        if row.row.table() != Table::Workspaces {
            continue;
        }
        for op in &row.operations {
            let Change::Set { field: Field::Column(field), value } = &op.change else { continue };
            if field == "createdBy" {
                let id =
                    TypedRowId::new(Table::Users, value.as_str().context("invalid typed baseline parent")?.into())?;
                let on_page =
                    page.rows.iter().any(|candidate| candidate.row == id && portable(candidate, "_creationTime"));
                ensure!(
                    on_page
                        || matches!(read.sync_row_state_v2(&id)?, SyncRowStateV2::Live(_))
                        || native.is_some_and(|manifest| native_people::carries_user(manifest, &id)),
                    "baseline workspace creator has no admitted live user row"
                );
            }
        }
    }
    Ok(())
}

// Projects and data use encrypted scope seeds. The original owner's Members ID must travel
// with the common descriptor: existing issue authors and assignees already reference it.
fn check_native_owner_projection(read: &Read<'_>, state: &State, pin: &WelcomeV2, row: &BaselineRowV2) -> Result<()> {
    let user = check_native_owner_fields(state, &pin.workspace_row, row)?;
    let local = read.first(
        Table::Members,
        &[("workspaceId", serde_json::json!(pin.workspace_row.id())), ("userId", serde_json::json!(user))],
    )?;
    ensure!(local.is_none_or(|doc| doc["_id"] == row.row.id()), "common baseline repeats the native owner projection");
    Ok(())
}

/// Check the native founder projection carried by the signed common baseline.
pub(crate) fn check_native_owner_fields<'a>(
    state: &'a State,
    workspace: &TypedRowId,
    row: &BaselineRowV2,
) -> Result<&'a str> {
    ensure!(
        state.controls.bootstrap.is_some()
            && row.origin == BaselineOriginV2::Legacy
            && row.row.table() == Table::Members,
        "owner projection must be native"
    );
    let user = native_people::genesis_user_row(state).context("genesis owner has no signed binding")?;
    let field = |name: &str| {
        row.operations.iter().find_map(|op| match &op.change {
            Change::Set { field: Field::Column(field), value } if field == name => value.as_str(),
            _ => None,
        })
    };
    ensure!(
        field("workspaceId") == Some(workspace.id())
            && field("userId") == Some(user)
            && field("kind") == Some("human")
            && field("role") == Some("owner")
            && field("name").is_some(),
        "common owner projection differs from the signed workspace or owner"
    );
    ensure!(row.operations.iter().all(|op| common_field(Table::Members, op)), "owner projection has a private field");
    Ok(user)
}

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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    enrollment: Option<Vec<SignedEntry>>,
    #[serde(default)]
    verified_import: bool,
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

        let mut journal = previous.unwrap_or(Journal {
            pin: welcome.clone(),
            log_complete: false,
            enrollment: None,
            verified_import: matches!(local, LocalWorkspace::VerifiedImport { .. }),
        });
        journal.log_complete = false;
        journal.enrollment = Some(
            entries
                .iter()
                .filter(|signed| {
                    signed.open().is_ok_and(|entry| entry.workspace == Some(workspace) || signed.hash() == workspace.0)
                })
                .cloned()
                .collect(),
        );
        self.save_v2_journal(&journal)?;
        self.complete_enrollment(journal)
    }

    /// Retry after catch-up or a restart. Once the signed log is complete, a normal receive
    /// can call this after applying a baseline page or the bound user row.
    pub fn resume_onboarding_v2(&self) -> Result<Onboarding> {
        let Some(journal) = self.v2_journal()? else { return Ok(Onboarding::NotStarted) };
        if journal.log_complete {
            return self.activate_welcome_v2(&journal.pin);
        }
        self.complete_enrollment(journal)
    }

    fn complete_enrollment(&self, mut journal: Journal) -> Result<Onboarding> {
        if let Some(verified) = journal.enrollment.take() {
            self.db.keep_v2_controls(&verified)?;
        } else {
            // Earlier v2 journals persisted the verified pin before the entries and may
            // already have the complete graph. An incomplete graph still needs admission.
            let state = replay(&journal.pin.workspace, &self.db.entries()?)?;
            if self.verify_welcome_v2(&journal.pin, &state).is_err() {
                return Ok(Onboarding::AwaitingLog);
            }
        }
        let state = replay(&journal.pin.workspace, &self.db.entries()?)?;
        self.verify_welcome_v2(&journal.pin, &state)?;
        journal.log_complete = true;
        self.save_v2_journal(&journal)?;
        self.activate_welcome_v2(&journal.pin)
    }

    pub fn begin_baseline(&self, manifest: &BaselineManifestV2, sha256: BaselineSha256) -> Result<BaselineProgressV2> {
        let journal = self.baseline_journal()?;
        self.store
            .write(|tx| Self::begin_pinned_baseline(tx, &journal.pin, manifest, BaselineTargetV2::Replica, sha256))
    }

    /// Source and replica use the same pin check before either can materialize a page.
    pub fn begin_pinned_baseline(
        tx: &Write<'_>,
        pin: &WelcomeV2,
        manifest: &BaselineManifestV2,
        target: BaselineTargetV2,
        sha256: BaselineSha256,
    ) -> Result<BaselineProgressV2> {
        ensure!(
            manifest.workspace == pin.workspace_row && manifest.import == pin.origin,
            "baseline workspace or import origin differs from the signed pin"
        );
        tx.begin_baseline_v2(pin.baseline.0, manifest, target, sha256)
    }

    pub fn install_baseline_page(&self, page: &BaselinePageV2, sha256: BaselineSha256) -> Result<BaselineProgressV2> {
        let journal = self.baseline_journal()?;
        page.digest(sha256)?;
        let state = replay(&journal.pin.workspace, &self.db.entries()?)?;
        self.store.write(|tx| {
            validate_common_baseline(tx, &state, &journal.pin, page)?;
            if journal.verified_import && tx.baseline_progress_v2()?.is_some_and(|p| p.next_page == page.index) {
                // Adopt a matching imported row through the replica reducer. Temporarily
                // remove only its materialized copy, inside the same app transaction as
                // the hash-checked replacement. The legacy journal and tombstones remain.
                for signed in &page.rows {
                    let Some(local) = common_baseline_row(tx, signed.row.clone(), signed.origin)? else {
                        continue;
                    };
                    let mut verified = signed.origin == BaselineOriginV2::Imported;
                    if signed.origin == BaselineOriginV2::ImportedPerson {
                        let manifest = tx.baseline_manifest_v2()?.context("baseline is missing")?;
                        verified = krnl_store::import_provenance::row_origin(tx, &signed.row)?.as_ref()
                            == manifest.archive_for_person(&signed.row);
                    }
                    ensure!(
                        verified && local == *signed,
                        "baseline import row differs from the verified local snapshot"
                    );
                    tx.conn().execute(
                        &format!("delete from {} where id = ?1", signed.row.table().name()),
                        [signed.row.id()],
                    )?;
                }
            }
            let progress = tx.install_baseline_page_v2(journal.pin.baseline.0, page, sha256)?;
            if progress.complete() {
                native_people::complete(tx, &journal.pin)?;
            }
            Ok(progress)
        })
    }

    pub(super) fn verified_import(&self) -> Result<bool> {
        Ok(self.v2_journal()?.is_some_and(|journal| journal.log_complete && journal.verified_import))
    }

    fn baseline_journal(&self) -> Result<Journal> {
        let journal = self.v2_journal()?.context("no onboarding pin")?;
        ensure!(journal.log_complete, "onboarding log is incomplete");
        self.verify_welcome_v2(&journal.pin, &replay(&journal.pin.workspace, &self.db.entries()?)?)?;
        Ok(journal)
    }

    /// The persisted routing hint for fetching the remaining log or baseline after restart.
    /// Shared writes still require a successful current activation check.
    pub fn pending_welcome(&self) -> Result<Option<WelcomeV2>> {
        Ok(self.v2_journal()?.map(|journal| journal.pin))
    }

    pub(super) fn pending_workspace(db: &SyncDb) -> Result<Option<WorkspaceId>> {
        db.kv_get(JOURNAL)?.map(|bytes| Ok(serde_json::from_slice::<Journal>(&bytes)?.pin.workspace)).transpose()
    }

    fn v2_journal(&self) -> Result<Option<Journal>> {
        self.db.kv_get(JOURNAL)?.map(|bytes| serde_json::from_slice(&bytes).map_err(Into::into)).transpose()
    }

    fn save_v2_journal(&self, journal: &Journal) -> Result<()> {
        self.db.kv_set(JOURNAL, &serde_json::to_vec(journal)?)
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
            let activating = w.sync_capture_device_v2()?.is_none();
            w.activate_baseline_v2(pin.baseline.0, self.device.id().0 .0)?;
            if activating {
                native_people::label_private_actors(w, &pin.workspace_row)?;
            }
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

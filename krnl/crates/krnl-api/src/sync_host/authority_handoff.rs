//! Device-bound transfer of a retired authority ledger, with a restart-safe publication journal.
use anyhow::{ensure, Context, Result};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use iroh::EndpointId;
use krnl_core::{AppError, AppResult};
use krnl_identity::crypto::{seal_to, Sealed};
use krnl_identity::{
    AuthorityEpoch, Control, ControlRecord, DeviceId, Domain, Hash32, Role, Sig, SignPub, SignedEntry, Signer, State,
};
use krnl_store::rusqlite::OptionalExtension;
use krnl_store::sync_authority_store::{AuthorityPin, AuthorityTransfer};
use krnl_store::{Read, Scopes};
use serde::{Deserialize, Serialize};

use super::{authority, authority_unavailable, peer_member, role_name, SyncHost};
use crate::rpc::Ctx;
use crate::App;

const OUTGOING: &str = "sync:authority-handoff/outgoing/2";
const INCOMING: &str = "sync:authority-handoff/incoming/2";
const COMPLETE: &str = "sync:authority-handoff/accepted/2";
const TRANSCRIPT: &[u8] = b"KRNL OS retired authority ledger/2";
const MAX_ARTIFACT: usize = 3 * 1024 * 1024;
const MAX_CONTENT: usize = 2 * 1024 * 1024;
const X25519_ENCAPSULATION_BYTES: usize = 32;
const ED25519_SIGNATURE_BYTES: usize = 64;

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Transfer {
    ledger: AuthorityTransfer,
    controls: Vec<SignedEntry>,
    runners: super::runner_handoff::RunnerRows,
}

#[derive(Serialize, Deserialize)]
struct Outgoing {
    from_epoch: u64,
    recipient: DeviceId,
    controls: Vec<SignedEntry>,
    artifact: String,
}

fn message(contents: &[u8]) -> Vec<u8> {
    [TRANSCRIPT, Hash32::of(contents).0.as_slice()].concat()
}

fn meta(read: &Read, key: &str) -> Result<Option<String>> {
    Ok(read.conn().query_row("select value from meta where key = ?1", [key], |row| row.get(0)).optional()?)
}

fn authorize_local(app: &App, state: &State, local: DeviceId, workspace: &str, owner_only: bool) -> Result<()> {
    let (person, user) = state.shared_principal(&local).ok_or(AppError::Unauthenticated)?;
    let role = state.member(&person).ok_or(AppError::Unauthenticated)?.role;
    ensure!(role.can_admin() && (!owner_only || role == Role::Owner), AppError::forbidden());
    let ctx = Ctx::new(app, &app.identity);
    app.store.read(|read| {
        let signer = ctx.user(read)?.ok_or(AppError::Unauthenticated)?;
        let member = peer_member(read, workspace, user)?;
        ensure!(signer["_id"] == user && member["role"] == role_name(role), AppError::Unauthenticated);
        Ok(())
    })
}

fn transition(transfer: &Transfer) -> Result<Hash32> {
    let from = transfer.ledger.predecessor();
    let to = transfer.ledger.successor();
    let entry = transfer.controls.last().context("missing signed authority transition")?;
    let opened = entry.open()?;
    let expected = AuthorityEpoch { device: DeviceId(SignPub(to.device)), epoch: to.epoch };
    ensure!(
        opened.signer == Signer::Device(DeviceId(SignPub(from.device)))
            && opened.control.is_some_and(|record| record.change == Control::AdvanceAuthority(expected)),
        "transfer does not contain its signed authority transition"
    );
    Ok(entry.hash())
}

/// Require the ticket's transition on the accepted control chain, including on replay
/// after the successor has already authored a newer policy.
fn accepted_transition(state: &State, entries: &[SignedEntry], wanted: Hash32) -> Result<()> {
    let by_hash: std::collections::BTreeMap<_, _> = entries.iter().map(|entry| (entry.hash(), entry)).collect();
    let mut next = state.shared_controls().and_then(|controls| controls.head);
    for _ in 0..=entries.len() {
        let Some(hash) = next else { break };
        if hash == wanted {
            return Ok(());
        }
        next = by_hash
            .get(&hash)
            .and_then(|entry| entry.open().ok())
            .and_then(|entry| entry.control)
            .map(|record| record.predecessor);
    }
    anyhow::bail!("authority transition is absent from the accepted control chain")
}

impl SyncHost {
    pub(crate) fn handoff_authority(&self, successor: EndpointId, expected_epoch: u64) -> AppResult<String> {
        let app = self.app.upgrade().ok_or_else(authority_unavailable)?;
        let _membership = self.membership.lock().unwrap();
        self.finish_member_change(&app)?;
        let outgoing = self
            .sync
            .with_active_policy(|state| {
                let local = self.profile.device.id();
                let (from, workspace) = authority(state)?;
                authorize_local(&app, state, local, workspace, true)?;
                let recipient =
                    state.device_by_endpoint(successor.as_bytes()).ok_or(AppError::Unauthenticated)?.card.device;
                if let Some(text) = app.store.read(|read| meta(read, OUTGOING))? {
                    let saved: Outgoing = serde_json::from_str(&text)?;
                    if saved.from_epoch == expected_epoch {
                        ensure!(saved.recipient == recipient, authority_unavailable());
                        return Ok(saved);
                    }
                }
                ensure!(from.device == local.0 .0 && from.epoch == expected_epoch, authority_unavailable());
                let (device, member) = state.live_device(&recipient).ok_or(AppError::Unauthenticated)?;
                ensure!(
                    recipient != local && member.role.can_admin() && state.shared_principal(&recipient).is_some(),
                    AppError::forbidden()
                );
                let to = AuthorityPin {
                    device: recipient.0 .0,
                    epoch: from.epoch.checked_add(1).context("authority epoch overflow")?,
                    ..from
                };
                // Drain and retire under one writer. A live reservation rolls both back so its
                // existing holder can still report, release, or expire through the old authority.
                let (ledger, runners) = app.store.write(|write| {
                    ensure!(
                        write.count(
                            krnl_core::Table::ReleaseFeedQueue,
                            &[("workspaceId", serde_json::json!(workspace))]
                        )? == 0
                            && write.count(
                                krnl_core::Table::ReleaseSends,
                                &[("workspaceId", serde_json::json!(workspace))]
                            )? == 0,
                        AppError::app("conflict", "Resolve pending release sends before transferring authority")
                    );
                    ensure!(
                        super::policy_commands::account::Schedules::load(write)?.is_empty(),
                        AppError::app("conflict", "Cancel pending account deletions before transferring authority.")
                    );
                    let ledger = write.prepare_authority_transfer(from, to)?;
                    let runners = super::runner_handoff::RunnerRows::capture(write, workspace, local)?;
                    ensure!(
                        serde_json::to_vec(&(&ledger, &runners))?.len() <= MAX_CONTENT,
                        AppError::app("bad_request", "The retired authority data exceeds the native transfer limit")
                    );
                    Ok((ledger, runners))
                })?;
                let at = krnl_sync::profile::now_ms();
                let following = state.follow_all(&self.profile.device, at);
                let mut controls = following.merges;
                controls.push(SignedEntry::sign_control(
                    state.workspace,
                    following.parents,
                    at,
                    &ControlRecord {
                        predecessor: state.controls.head.ok_or_else(authority_unavailable)?,
                        change: Control::AdvanceAuthority(AuthorityEpoch { device: recipient, epoch: to.epoch }),
                    },
                    &self.profile.device,
                ));
                let transfer = Transfer { ledger, controls, runners };
                let wanted = transition(&transfer)?;
                let mut entries = self.profile.entries()?;
                entries.extend(transfer.controls.iter().cloned());
                let checked = krnl_identity::replay(&state.workspace, &entries)?;
                ensure!(authority(&checked)?.0 == to, authority_unavailable());
                accepted_transition(&checked, &entries, wanted)?;
                let contents = serde_json::to_vec(&transfer)?;
                let signature = self.profile.device.sign(Domain::PairApproval, &message(&contents));
                let plain = [signature.0.as_slice(), &contents].concat();
                let sealed = seal_to(&device.card.kem, Domain::ScopeKey, TRANSCRIPT, &plain)?;
                ensure!(sealed.enc.len() == X25519_ENCAPSULATION_BYTES, "unexpected authority transfer encapsulation");
                let artifact = URL_SAFE_NO_PAD.encode([sealed.enc, sealed.ct].concat());
                ensure!(artifact.len() <= MAX_ARTIFACT, "authority handoff exceeds the native transfer limit");
                let saved = Outgoing { from_epoch: from.epoch, recipient, controls: transfer.controls, artifact };
                app.store.write(|write| {
                    write.conn().execute(
                        "insert or replace into meta (key, value) values (?1, ?2)",
                        (OUTGOING, serde_json::to_string(&saved)?),
                    )?;
                    Ok(())
                })?;
                Ok(saved)
            })
            .map_err(crate::rpc::app_error)?;
        self.sync.retain_controls(&outgoing.controls)?;
        self.policy.publish(Scopes::default())?;
        Ok(outgoing.artifact)
    }

    fn open_authority_transfer(&self, artifact: &str) -> Result<Transfer> {
        ensure!(artifact.len() <= MAX_ARTIFACT, "authority handoff exceeds the native transfer limit");
        let wire = URL_SAFE_NO_PAD.decode(artifact)?;
        let (enc, ct) = wire.split_at_checked(X25519_ENCAPSULATION_BYTES).context("short authority transfer")?;
        let plain =
            self.profile.device.open(Domain::ScopeKey, TRANSCRIPT, &Sealed { enc: enc.to_vec(), ct: ct.to_vec() })?;
        let (signature, contents) =
            plain.split_at_checked(ED25519_SIGNATURE_BYTES).context("short signed authority transfer")?;
        let transfer: Transfer = serde_json::from_slice(contents)?;
        let from = transfer.ledger.predecessor();
        let to = transfer.ledger.successor();
        ensure!(
            to.device == self.profile.device.id().0 .0
                && from.workspace == to.workspace
                && from.epoch.checked_add(1) == Some(to.epoch),
            "authority handoff is for another profile"
        );
        SignPub(from.device).verify(Domain::PairApproval, &message(contents), &Sig(signature.try_into()?))?;
        Ok(transfer)
    }

    pub(crate) fn accept_authority_handoff(&self, artifact: &str) -> AppResult<u64> {
        let app = self.app.upgrade().ok_or_else(authority_unavailable)?;
        let _membership = self.membership.lock().unwrap();
        let transfer = self.open_authority_transfer(artifact).map_err(crate::rpc::app_error)?;
        self.sync
            .with_active_policy(|state| {
                let (current, workspace) = authority(state)?;
                authorize_local(&app, state, self.profile.device.id(), workspace, false)?;
                let from = transfer.ledger.predecessor();
                let to = transfer.ledger.successor();
                ensure!(current == from || current == to, authority_unavailable());
                let mut entries = self.profile.entries()?;
                entries.extend(transfer.controls.iter().cloned());
                let checked = krnl_identity::replay(&state.workspace, &entries)?;
                ensure!(authority(&checked)?.0 == to, authority_unavailable());
                accepted_transition(&checked, &entries, transition(&transfer)?)?;
                app.store.write(|write| {
                    write
                        .conn()
                        .execute("insert or replace into meta (key, value) values (?1, ?2)", (INCOMING, artifact))?;
                    Ok(())
                })
            })
            .map_err(crate::rpc::app_error)?;
        let epoch = transfer.ledger.successor().epoch;
        self.install_authority_handoff(&app, transfer).map_err(crate::rpc::app_error)?;
        Ok(epoch)
    }

    fn install_authority_handoff(&self, app: &App, transfer: Transfer) -> Result<()> {
        self.sync.retain_controls(&transfer.controls)?;
        let from = transfer.ledger.predecessor();
        let to = transfer.ledger.successor();
        let completed = transition(&transfer)?.hex();
        let (_, writes) = self.sync.with_active_policy(|state| {
            let (pin, workspace) = authority(state)?;
            ensure!(pin == to, authority_unavailable());
            accepted_transition(state, &self.profile.entries()?, transition(&transfer)?)?;
            app.store.write_tracked(|write| {
                if meta(write, COMPLETE)?.as_deref() != Some(&completed) {
                    write.accept_authority_transfer(from, to, self.profile.device.id().0 .0, &transfer.ledger)?;
                    transfer.runners.install(write, workspace)?;
                    write
                        .conn()
                        .execute("insert or replace into meta (key, value) values (?1, ?2)", (COMPLETE, &completed))?;
                }
                write.conn().execute("delete from meta where key = ?1", [INCOMING])?;
                Ok(())
            })
        })?;
        self.policy.publish(writes)
    }

    pub(super) fn resume_authority_handoffs(&self, app: &App) -> Result<()> {
        if let Some(text) = app.store.read(|read| meta(read, OUTGOING))? {
            let saved: Outgoing = serde_json::from_str(&text)?;
            self.sync.retain_controls(&saved.controls)?;
        }
        if let Some(artifact) = app.store.read(|read| meta(read, INCOMING))? {
            self.install_authority_handoff(app, self.open_authority_transfer(&artifact)?)?;
        }
        Ok(())
    }
}

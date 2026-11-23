//! Signed profile bootstrap and explicit, device-bound enrollment handoffs.
use crate::sync_host::admission::AdmissionError;

use super::{read_meta, write_meta, Control as ProfileControl, Settings, SyncState, SETTINGS};
use anyhow::{bail, ensure, Context, Result};
use axum::http::StatusCode;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use iroh::{EndpointAddr, EndpointId};
use krnl_core::sync_types::{Feature, Place, Scope, TypedRowId, FORMAT};
use krnl_core::Table;
use krnl_identity::crypto::{seal_to, Sealed};
use krnl_identity::{
    Asking, Body, Bootstrap, Challenged, Control, ControlRecord, DeviceId, Domain, Hash32, PairAnswer, PairApproval,
    PairRequest, Pairing, PairingOffer, Pending, RecoveryWords, ScopePolicy, ScopeRight, SignedEntry, State, UserKeys,
    WorkspaceId,
};
use krnl_store::sync_seed::{BaselineManifestV2, BaselinePageV2};
use krnl_sync::profile::welcome_v2::{LocalWorkspace, Onboarding, WelcomeV2};
use krnl_sync::profile::{now_ms, Profile};
use krnl_sync::scope::v2_address;
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::sync::Arc;

mod import_source;
mod source_refusal;

use source_refusal::SourceRefusal;

const SOURCE: &str = "sync-shell/source/2";
const BASELINE: &str = "sync-shell/baseline/2";
const REPLICA: &str = "sync-shell/replica/2";
const EXPIRY_MS: u64 = 15 * 60 * 1000;
const ARTIFACT_LIMIT: usize = 768 * 1024;
const HANDOFF: &[u8] = b"KRNL OS v2 profile enrollment";

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", rename_all_fields = "camelCase", deny_unknown_fields)]
pub(super) enum Action {
    Status,
    OptIn,
    Create {
        workspace_id: String,
        device_name: String,
    },
    RepairImport {
        workspace_id: String,
        archive_path: std::path::PathBuf,
    },
    Invite,
    Accept {
        invitation: Option<String>,
        person_name: Option<String>,
        device_name: Option<String>,
        request: Option<String>,
        welcome: Option<String>,
    },
    AcceptHistorical {
        request: String,
        member_id: String,
    },
    PairOffer,
    PairRequest {
        offer: String,
        device_name: String,
    },
    PairChallenge {
        request: String,
    },
    PairAnswer {
        challenge: String,
    },
    PairCompare {
        answer: String,
    },
    PairApprove {
        code: String,
    },
    PairAccept {
        approval: String,
    },
    RecoveryInfo,
    Recover {
        recovery: Option<String>,
        recovery_words: Option<String>,
        device_name: Option<String>,
        request: Option<String>,
        welcome: Option<String>,
    },
    ReadPendingWords,
    AcknowledgeWords,
    Pause {
        paused: bool,
    },
    Leave,
    HandoffAuthority {
        successor: EndpointId,
        expected_epoch: u64,
    },
    AcceptAuthority {
        transfer: String,
    },
    Peer {
        address: EndpointAddr,
    },
}

#[derive(Default)]
pub(super) struct Exchange {
    offering: Option<Offering>,
    asking: Option<Asking>,
    recovering: Option<(WorkspaceId, krnl_identity::UserId)>,
    joining: Option<(krnl_sync::invite::InviteLink, krnl_identity::Join)>,
}

enum Offering {
    Open(Pairing),
    Challenged(Challenged),
    Pending(Pending),
    Approved(String, String),
}

#[derive(Clone, Serialize, Deserialize)]
struct Source {
    workspace: String,
    device: String,
}

#[derive(Clone, Serialize, Deserialize)]
struct Baseline {
    manifest: BaselineManifestV2,
    pages: Vec<BaselinePageV2>,
    scopes: Vec<Scope>,
}

#[derive(Serialize, Deserialize)]
struct Welcome {
    pin: WelcomeV2,
    entries: Vec<SignedEntry>,
    baseline: Baseline,
    address: EndpointAddr,
}

#[derive(Serialize, Deserialize)]
struct PairWelcome {
    approval: PairApproval,
    welcome: Welcome,
}

#[derive(Serialize, Deserialize)]
struct RecoveryInfo {
    workspace: WorkspaceId,
    entries: Vec<SignedEntry>,
}

#[derive(Serialize, Deserialize)]
struct RecoveryRequest {
    workspace: WorkspaceId,
    entries: Vec<SignedEntry>,
}

type Failure = (StatusCode, &'static str);
const CONFLICT: Failure = (StatusCode::CONFLICT, "profile_conflict");
const UNAVAILABLE: Failure = (StatusCode::SERVICE_UNAVAILABLE, "unavailable");
const WORKSPACE_ALREADY_ENROLLED: &str = "workspace_already_enrolled";
const PROFILE_LEFT: &str = "profile_left";
const WORKSPACE_ALREADY_ENROLLED_MESSAGE: &str =
    "This profile is already enrolled for another workspace. Use a separate profile to sync this workspace.";

pub(super) fn rejection_message(code: &str) -> Option<&'static str> {
    match code {
        WORKSPACE_ALREADY_ENROLLED => Some(WORKSPACE_ALREADY_ENROLLED_MESSAGE),
        PROFILE_LEFT => Some("This profile has permanently left device sync. Use a separate profile to turn on sync."),
        _ => source_refusal::message(code),
    }
}

#[derive(Debug)]
struct WorkspaceAlreadyEnrolled;

impl std::fmt::Display for WorkspaceAlreadyEnrolled {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(WORKSPACE_ALREADY_ENROLLED_MESSAGE)
    }
}

impl std::error::Error for WorkspaceAlreadyEnrolled {}

impl ProfileControl {
    pub(super) async fn execute(self: &Arc<Self>, action: Action) -> std::result::Result<Value, Failure> {
        if matches!(action, Action::Status) {
            return Ok(json!({}));
        }
        let mut session = self.session.lock().await;
        if session.settings.backup_restoring {
            return Err(CONFLICT);
        }
        if matches!(action, Action::OptIn) {
            if !self.status().rollout_enabled {
                return Err((StatusCode::FORBIDDEN, "rollout_disabled"));
            }
            if session.settings.left {
                return Err(CONFLICT);
            }
            session.settings.opted_in = true;
            write_meta(&self.app.store, SETTINGS, &session.settings).map_err(|_| UNAVAILABLE)?;
            self.status.send_modify(|s| {
                s.opted_in = true;
                s.restart_required = self.host.is_none();
            });
            return Ok(json!({}));
        }
        if matches!(action, Action::Leave) && session.settings.left {
            return Ok(json!({}));
        }
        if matches!(action, Action::Create { .. }) && session.settings.left {
            return Err((StatusCode::CONFLICT, PROFILE_LEFT));
        }
        if self.host.is_none() || session.settings.left {
            return Err(CONFLICT);
        }
        match action {
            Action::ReadPendingWords | Action::AcknowledgeWords => {
                let read = matches!(action, Action::ReadPendingWords);
                let job = self.clone();
                tokio::task::spawn_blocking(move || {
                    let profile = job.host()?.profile();
                    if read {
                        let words = profile.pending_words()?;
                        job.set_words_pending(words.is_some());
                        return Ok(json!({"recoveryWords": words.map(|words| words.phrase().to_string())}));
                    }
                    profile.words_shown()?;
                    job.set_words_pending(false);
                    Ok::<_, anyhow::Error>(json!({}))
                })
                .await
                .map_err(|_| UNAVAILABLE)?
                .map_err(|_| UNAVAILABLE)
            }
            Action::Pause { paused } => {
                session.settings.paused = paused;
                write_meta(&self.app.store, SETTINGS, &session.settings).map_err(|_| UNAVAILABLE)?;
                self.status.send_modify(|s| s.paused = paused);
                if paused {
                    self.stop(&mut session).await.map_err(|_| UNAVAILABLE)?;
                } else {
                    self.start(&mut session).await.map_err(|_| UNAVAILABLE)?;
                }
                Ok(json!({}))
            }
            Action::Leave => {
                // A round using its old settings must finish refreshing local readiness
                // before leave publishes the terminal state.
                let work = self.work.lock().await;
                let requests = self.requests.write().await;
                session.settings.left = true;
                write_meta(&self.app.store, SETTINGS, &session.settings).map_err(|_| UNAVAILABLE)?;
                self.set_words_pending(false);
                self.status.send_modify(|status| {
                    status.state = SyncState::Removed;
                    status.address = None;
                    status.active = false;
                });
                drop(requests);
                self.withdraw();
                self.stop(&mut session).await.map_err(|_| UNAVAILABLE)?;
                drop(work);
                self.stopped(SyncState::Removed, false);
                session.exchange = Exchange::default();
                Ok(json!({}))
            }
            Action::Peer { address } => {
                if !self.loopback {
                    return Err(CONFLICT);
                }
                let state = self.signed(&session.settings).map_err(|_| UNAVAILABLE)?.ok_or(CONFLICT)?;
                if state
                    .device_by_endpoint(address.id.as_bytes())
                    .is_none_or(|device| state.live_device(&device.card.device).is_none())
                    || address.ip_addrs().any(|addr| !addr.ip().is_loopback())
                    || address.relay_urls().next().is_some()
                {
                    return Err(CONFLICT);
                }
                session.settings.peers.insert(address.id, address);
                write_meta(&self.app.store, SETTINGS, &session.settings).map_err(|_| UNAVAILABLE)?;
                Ok(json!({}))
            }
            action => {
                let creating_source = matches!(&action, Action::Create { .. });
                if !self.status().rollout_enabled {
                    return Err((StatusCode::FORBIDDEN, "rollout_disabled"));
                }
                if matches!(self.status().state, SyncState::Removed | SyncState::UpgradeRequired) {
                    return Err(CONFLICT);
                }
                // The blocking action may take the app gate to install a profile or
                // hand off authority, after this round has released its work lock.
                let work = self.work.lock().await;
                let job = self.clone();
                let mut exchange = std::mem::take(&mut session.exchange);
                let mut settings = session.settings.clone();
                let outcome = tokio::task::spawn_blocking(move || {
                    let result = job.enrollment_action(action, &mut settings, &mut exchange);
                    let refreshed = job.refresh_pending_words();
                    (result.and_then(|value| refreshed.map(|()| value)), settings, exchange)
                })
                .await
                .map_err(|_| UNAVAILABLE)?;
                (session.settings, session.exchange) = (outcome.1, outcome.2);
                drop(work);
                let result = outcome.0.map_err(|error| {
                    if error.is::<super::import_repair::RepairRequired>() {
                        (StatusCode::CONFLICT, "import_provenance_required")
                    } else if error.is::<WorkspaceAlreadyEnrolled>() {
                        (StatusCode::CONFLICT, WORKSPACE_ALREADY_ENROLLED)
                    } else if let Some(refusal) = error.downcast_ref::<SourceRefusal>() {
                        refusal.response()
                    } else if let Some(error) = error.downcast_ref::<AdmissionError>() {
                        let status = match error {
                            AdmissionError::Invalid => StatusCode::BAD_REQUEST,
                            AdmissionError::Authority | AdmissionError::Role => StatusCode::FORBIDDEN,
                            AdmissionError::Unavailable => StatusCode::SERVICE_UNAVAILABLE,
                            _ => StatusCode::CONFLICT,
                        };
                        (status, error.code())
                    } else if creating_source {
                        tracing::warn!("sync source enrollment could not commit: {error:#}");
                        source_refusal::UNAVAILABLE.response()
                    } else {
                        CONFLICT
                    }
                })?;
                self.start(&mut session).await.map_err(|_| UNAVAILABLE)?;
                Ok(result)
            }
        }
    }

    pub(super) fn refresh_pending_words(&self) -> Result<()> {
        let pending = self.host()?.profile().pending_words()?.is_some();
        self.set_words_pending(pending);
        Ok(())
    }

    fn set_words_pending(&self, pending: bool) {
        self.status.send_modify(|status| status.recovery_words_pending = pending);
    }

    pub(super) fn resume(&self, settings: &mut Settings) -> Result<()> {
        if self.terminal(settings)?.is_some() {
            return Ok(());
        }
        self.host()?.enrollment().recover()?;
        if let Some(source) = read_meta::<Source>(&self.app.store, SOURCE)? {
            if settings.workspace.is_none() {
                self.create(&source, settings)?;
            }
        }
        if let Some(welcome) = read_meta::<Welcome>(&self.app.store, REPLICA)? {
            // Idempotently finish the baseline only after the identity layer has verified the pin.
            if self.pending_pin()?.as_ref() == Some(&welcome.pin) {
                self.finish_replica(&welcome, settings)?;
            }
        }
        Ok(())
    }

    fn enrollment_action(&self, action: Action, settings: &mut Settings, exchange: &mut Exchange) -> Result<Value> {
        let sync = self.host()?.enrollment();
        let profile = self.host()?.profile();
        match action {
            Action::HandoffAuthority { successor, expected_epoch } => {
                let _requests = self.requests.blocking_write();
                let transfer = self.host()?.handoff_authority(successor, expected_epoch)?;
                Ok(json!({"transfer": transfer}))
            }
            Action::AcceptAuthority { transfer } => {
                let _requests = self.requests.blocking_write();
                let epoch = self.host()?.accept_authority_handoff(&transfer)?;
                Ok(json!({"authorityEpoch": epoch}))
            }
            Action::Create { workspace_id, device_name } => {
                let source = Source { workspace: workspace_id, device: name(device_name)? };
                self.create(&source, settings)?;
                Ok(json!({"recoveryWords": profile.pending_words()?.map(|words| words.phrase().to_string())}))
            }
            Action::Invite => {
                let state = self.active_graph(settings)?;
                self.host()?.check_invite_authority(&state)?;
                let link = krnl_sync::invite::InviteLink::new(
                    state.workspace,
                    &state.name,
                    profile.endpoint_id(),
                    now_ms() + EXPIRY_MS,
                );
                sync.retain_controls(&signed_body(
                    profile,
                    &state,
                    Body::Invite {
                        key: link.key().public(),
                        role: krnl_identity::Role::Member,
                        expires_ms: link.expires_ms,
                        license: None,
                    },
                ))?;
                Ok(json!({"invitation":link.encode().as_str()}))
            }
            Action::Accept {
                invitation: Some(invitation),
                person_name: Some(person),
                device_name: Some(device),
                request: None,
                welcome: None,
            } => {
                ensure!(settings.workspace.is_none(), "receiving profile is already enrolled");
                let link = krnl_sync::invite::InviteLink::parse(&invitation)?;
                ensure!(link.expires_ms >= now_ms(), "invitation expired");
                let (request, words) = profile.join_request(&link, &name(person)?, &name(device)?)?;
                let artifact = encode(&request)?;
                exchange.joining = Some((link, request));
                Ok(json!({"request":artifact, "recoveryWords": words.phrase().as_str()}))
            }
            Action::Accept {
                invitation: None,
                person_name: None,
                device_name: None,
                request: None,
                welcome: Some(welcome),
            } => {
                let (invite, request) = exchange.joining.as_ref().context("no active invitation request")?;
                let welcome: Welcome = open(profile, &welcome)?;
                let _requests = self.stage_replica(&welcome)?;
                sync.accept_onboarding(|o| {
                    o.accept_join_v2(invite, request, &welcome.pin, &welcome.entries, LocalWorkspace::Empty)
                })?;
                self.finish_replica(&welcome, settings)?;
                exchange.joining = None;
                Ok(json!({}))
            }
            Action::Accept {
                invitation: None,
                person_name: None,
                device_name: None,
                request: Some(request),
                welcome: None,
            } => self.complete_admission(settings, &request, None),
            Action::AcceptHistorical { request, member_id } => {
                self.complete_admission(settings, &request, Some(&member_id))
            }
            Action::PairOffer => {
                let state = self.active_graph(settings)?;
                let (user, _) = state.shared_principal(&profile.device.id()).context("device is not bound")?;
                let pairing = Pairing::new(user, profile.device.id(), now_ms(), EXPIRY_MS);
                let offer = URL_SAFE_NO_PAD.encode(pairing.offer().encode().as_slice());
                exchange.offering = Some(Offering::Open(pairing));
                Ok(json!({"offer":offer}))
            }
            Action::PairRequest { offer, device_name } => {
                ensure!(settings.workspace.is_none(), "receiving profile is already enrolled");
                let offer = PairingOffer::decode(&URL_SAFE_NO_PAD.decode(offer)?)?;
                ensure!(offer.expires_ms >= now_ms(), "pairing offer expired");
                let card = profile.pairing_card(offer.user, &name(device_name)?)?;
                let (asking, request) = Asking::new(offer, card);
                exchange.asking = Some(asking);
                Ok(json!({"request": encode(&request)?}))
            }
            Action::PairChallenge { request } => {
                self.active_graph(settings)?;
                let request: PairRequest = decode(&request)?;
                let Some(Offering::Open(mut pairing)) = exchange.offering.take() else {
                    bail!("no open pairing offer")
                };
                let challenge = pairing.receive(&request, now_ms())?;
                let result = encode(challenge.challenge())?;
                exchange.offering = Some(Offering::Challenged(challenge));
                Ok(json!({"challenge": result}))
            }
            Action::PairAnswer { challenge } => {
                let asking = exchange.asking.as_mut().context("no pairing request")?;
                let (answer, code) = asking.answer(&decode(&challenge)?)?;
                Ok(json!({"answer": encode(&answer)?, "code":code}))
            }
            Action::PairCompare { answer } => {
                let answer: PairAnswer = decode(&answer)?;
                let Some(Offering::Challenged(challenge)) = exchange.offering.take() else {
                    bail!("no pairing challenge")
                };
                let pending = challenge.reveal(&answer)?;
                let code = pending.code().to_owned();
                exchange.offering = Some(Offering::Pending(pending));
                Ok(json!({"code":code}))
            }
            Action::PairApprove { code } => {
                let state = self.active_graph(settings)?;
                if let Some(Offering::Approved(previous, artifact)) = &exchange.offering {
                    ensure!(*previous == code, "pairing code differs");
                    return Ok(json!({"approval":artifact}));
                }
                let Some(Offering::Pending(mut pending)) = exchange.offering.take() else {
                    bail!("no pairing comparison")
                };
                if pending.code() != code {
                    exchange.offering = Some(Offering::Pending(pending));
                    bail!("pairing code differs");
                }
                let recipient = pending.card().card.device;
                let approval = pending.approve(&profile.device, &[&state], now_ms())?;
                let entries: Vec<_> = approval.merges.iter().chain(&approval.enrols).cloned().collect();
                let state = self.enroll_device(profile, state.workspace, &entries, recipient)?;
                let welcome = self.welcome(&state, recipient)?;
                let artifact = seal(recipient, &state, &PairWelcome { approval, welcome })?;
                exchange.offering = Some(Offering::Approved(code, artifact.clone()));
                Ok(json!({"approval":artifact}))
            }
            Action::PairAccept { approval } => {
                let asking = exchange.asking.as_ref().context("no current pairing request")?;
                let PairWelcome { approval, welcome } = open(profile, &approval)?;
                let _requests = self.stage_replica(&welcome)?;
                sync.accept_onboarding(|o| {
                    o.accept_pair_v2(asking, &approval, &welcome.pin, &welcome.entries, LocalWorkspace::Empty)
                })?;
                self.finish_replica(&welcome, settings)?;
                exchange.asking = None;
                Ok(json!({}))
            }
            Action::RecoveryInfo => {
                let state = self.active_graph(settings)?;
                Ok(
                    json!({"recovery": encode(&RecoveryInfo { workspace: state.workspace, entries: profile.entries()? })?}),
                )
            }
            Action::Recover {
                recovery: Some(recovery),
                recovery_words: Some(words),
                device_name: Some(device),
                request: None,
                welcome: None,
            } => {
                ensure!(settings.workspace.is_none(), "receiving profile is already enrolled");
                let info: RecoveryInfo = decode(&recovery)?;
                let state = replay_workspace(&info)?;
                let keys = UserKeys::from_words(&RecoveryWords::parse(&words)?);
                let card = profile.pairing_card(keys.id(), &name(device)?)?;
                let entries = krnl_identity::recover(&state, &keys, card, now_ms())?;
                exchange.recovering = Some((info.workspace, keys.id()));
                Ok(json!({"request": encode(&RecoveryRequest { workspace: info.workspace, entries })?}))
            }
            Action::Recover {
                recovery: None,
                recovery_words: None,
                device_name: None,
                request: Some(request),
                welcome: None,
            } => {
                let request: RecoveryRequest = decode(&request)?;
                let state = self.active_graph(settings)?;
                ensure!(state.workspace == request.workspace, "recovery names another workspace");
                let last = request.entries.last().context("missing recovery enrollment")?.open()?;
                let Body::EnrolDevice { device } = last.body else { bail!("recovery does not enroll a device") };
                ensure!(
                    last.signer == krnl_identity::Signer::Person(device.card.user),
                    "recovery needs the person's signature"
                );
                ensure!(
                    request.entries.len() <= 64
                        && request.entries[..request.entries.len() - 1].iter().all(|entry| {
                            entry
                                .open()
                                .is_ok_and(|entry| matches!(entry.body, Body::Merge) && entry.signer == last.signer)
                        }),
                    "unexpected recovery entries"
                );
                let recipient = device.card.device;
                let state = self.enroll_device(profile, state.workspace, &request.entries, recipient)?;
                let welcome = self.welcome(&state, recipient)?;
                Ok(json!({"welcome": seal(recipient, &state, &welcome)?}))
            }
            Action::Recover {
                recovery: None,
                recovery_words: None,
                device_name: None,
                request: None,
                welcome: Some(welcome),
            } => {
                let (workspace, person) = exchange.recovering.context("no current recovery request")?;
                let welcome: Welcome = open(profile, &welcome)?;
                let _requests = self.stage_replica(&welcome)?;
                sync.accept_onboarding(|o| {
                    o.accept_recovery_v2(workspace, person, &welcome.pin, &welcome.entries, LocalWorkspace::Empty)
                })?;
                self.finish_replica(&welcome, settings)?;
                exchange.recovering = None;
                Ok(json!({}))
            }
            _ => bail!("incomplete sync control request"),
        }
    }

    fn active_graph(&self, settings: &Settings) -> Result<State> {
        ensure!(self.status().active && !settings.paused && self.status().address.is_some(), "profile is inactive");
        let state = self.signed(settings)?.context("workspace is not enrolled")?;
        ensure!(state.shared_controls().is_some() && state.waiting.is_empty(), "shared policy is not ready");
        let profile = self.host()?.profile();
        let (_, user_id) = state.shared_principal(&profile.device.id()).context("no active signed person")?;
        let ctx = crate::rpc::Ctx::new(&self.app, &self.app.identity);
        ensure!(
            profile.store.read(|r| Ok(ctx.user(r)?.is_some_and(|user| user["_id"] == user_id)))?,
            "local sign-in differs from signed person"
        );
        Ok(state)
    }

    fn complete_admission(&self, settings: &Settings, request: &str, historical_member: Option<&str>) -> Result<Value> {
        let request: krnl_identity::Join = decode(request).map_err(|_| AdmissionError::Invalid)?;
        let state = self.active_graph(settings)?;
        let baseline: Baseline = read_meta(&self.app.store, BASELINE)?.ok_or(AdmissionError::Scope)?;
        let scopes: Vec<_> =
            baseline.scopes.into_iter().filter(|scope| !matches!(scope.place, Place::RestrictedFolder(_))).collect();
        let _requests = self.requests.blocking_write();
        let welcome = self
            .host()?
            .admit_person(state.workspace, &request, &scopes, historical_member, |next, entries, recipient| {
                let welcome = self.welcome_from_entries(next, recipient, entries)?;
                seal(recipient, next, &welcome)
            })
            .map_err(|error| {
                if error.is::<AdmissionError>() {
                    error
                } else {
                    tracing::warn!("shared admission remains unavailable: {error:#}");
                    AdmissionError::Unavailable.into()
                }
            })?;
        Ok(json!({"welcome": welcome}))
    }

    fn create(&self, source: &Source, settings: &mut Settings) -> Result<()> {
        let host = self.host()?;
        let profile = host.profile();
        let workspace = TypedRowId::new(Table::Workspaces, source.workspace.clone())?;
        if let Some(pinned) = settings.workspace {
            let state = self.signed(settings)?.context("missing signed workspace")?;
            ensure!(state.workspace == pinned, "enrolled workspace differs from the profile settings");
            let current = state.controls.bootstrap.as_ref().context("missing enrolled baseline")?;
            ensure!(current.workspace_row == source.workspace, WorkspaceAlreadyEnrolled);
            return Ok(());
        }
        let ctx = crate::rpc::Ctx::new(&self.app, &self.app.identity);
        let (owner, person, title, head, baseline) = profile.store.read(|r| {
            use krnl_store::sign_in::needs_shared_reselection;
            let origin = import_source::verified_origin(r, &workspace, &self.app.identity.token_identifier)?;
            ensure!(!needs_shared_reselection(r, &self.app.identity.token_identifier)?, source_refusal::SIGN_IN);
            let user = ctx.user(r)?.ok_or(source_refusal::SIGN_IN)?;
            let workspace_row = r.get(Table::Workspaces, workspace.id())?.ok_or(source_refusal::MISSING)?;
            let member = crate::access::member_of(&ctx, r, workspace.id())?.ok_or(source_refusal::OWNER)?;
            ensure!(member.get("role").and_then(Value::as_str) == Some("owner"), source_refusal::OWNER);
            let mut places = vec![Place::Workspace];
            let mut rows = Vec::new();
            let mut people = Vec::new();
            let mut native_users = Vec::new();
            let mut native_display_members = false;
            let private_form_actors =
                if origin.is_none() { import_source::private_form_actors(r, &workspace)? } else { Default::default() };
            for row in r.baseline_workspace_rows_v2(&workspace)? {
                let table = row.table();
                let Some(doc) = r.baseline_source_document_v2(&row)? else {
                    ensure!(table != Table::Users, "a live member refers to a deleted sign-in");
                    continue;
                };
                // Channel audiences derived from a restricted folder have a signed place.
                // A legacy audience attached to the channel itself has no such place.
                if table == Table::Channels && doc.get("restrictedTo").is_some_and(|members| !members.is_null()) {
                    return Err(source_refusal::CHANNEL_AUDIENCE.into());
                }
                if table == Table::Projects {
                    places.push(Place::Project(row.clone()));
                } else if table == Table::Folders && doc.get("restrictedTo").is_some_and(|members| !members.is_null()) {
                    places.push(Place::RestrictedFolder(row.clone()));
                }
                if origin.is_none() {
                    if table == Table::Members && doc["_id"] != member["_id"] {
                        if !import_source::portable_native_member(&doc) {
                            continue;
                        }
                        native_display_members = true;
                    } else if table == Table::Users {
                        native_users.push(row.clone());
                    }
                }
                if let Some(mut common) = import_source::common(r, row, origin.as_ref(), &mut people)? {
                    import_source::hide_private_form_actor_name(&mut common, &private_form_actors);
                    rows.push(common);
                }
            }
            let pages = rows
                .chunks(64)
                .enumerate()
                .map(|(index, rows)| BaselinePageV2::new(index as u32, rows.to_vec()))
                .collect::<Vec<_>>();
            let hashes = pages.iter().map(|page| page.digest(sha)).collect::<Result<Vec<_>>>()?;
            let manifest = if origin.is_none() && (native_display_members || native_users.len() > 1) {
                BaselineManifestV2::with_native_people(workspace.clone(), hashes, native_users)?
            } else {
                import_source::manifest(r, workspace.clone(), origin, hashes, people)?
            };
            let scopes = places
                .into_iter()
                .flat_map(|place| {
                    [Feature::Workspace, Feature::Chat, Feature::Issues, Feature::Docs, Feature::Boards]
                        .into_iter()
                        .map({
                            let workspace = workspace.clone();
                            move |feature| Scope {
                                workspace: workspace.clone(),
                                place: place.clone(),
                                feature,
                                epoch: 1,
                            }
                        })
                })
                .collect();
            let baseline = Baseline { manifest, pages, scopes };
            ensure!(serde_json::to_vec(&baseline)?.len() < ARTIFACT_LIMIT / 2, source_refusal::HANDOFF_SIZE);
            Ok((
                user["_id"].as_str().context("user has no ID")?.to_owned(),
                user.get("name").and_then(Value::as_str).unwrap_or("Owner").to_owned(),
                workspace_row.get("name").and_then(Value::as_str).unwrap_or("Workspace").to_owned(),
                r.baseline_legacy_head_v2()?,
                baseline,
            ))
        })?;
        let _requests = self.requests.blocking_write();
        profile.store.read(|r| {
            ensure!(r.baseline_legacy_head_v2()? == head, source_refusal::CHANGED);
            ensure!(
                ctx.user(r)?.is_some_and(|user| user["_id"].as_str() == Some(owner.as_str())),
                source_refusal::CHANGED
            );
            Ok(())
        })?;
        write_meta(&profile.store, SOURCE, source)?;
        if profile.workspace()?.is_none() {
            if baseline.manifest.archive_people_format() {
                profile.create_imported_source(&title, &person, &source.device, workspace.id())?;
            } else {
                profile.create_workspace(&title, &person, &source.device, None, Some(workspace.id()))?;
            }
        }
        let state = profile.state()?;
        let (device, _) = state.live_device(&profile.device.id()).context("source device is missing")?;
        let workspace_id = state.workspace;
        if state.controls.bootstrap.is_none() {
            let mut entries = profile.entries()?;
            let owner_id = device.card.user;
            let pin = Control::Bootstrap(Bootstrap {
                workspace_row: source.workspace.clone(),
                origin: import_source::pin(baseline.manifest.import.as_ref()),
                baseline: Hash32(baseline.manifest.digest(sha)?),
                authority: profile.device.id(),
                protocol_floor: FORMAT,
            });
            sign_control(profile, workspace_id, &mut entries, pin)?;
            sign_control(
                profile,
                workspace_id,
                &mut entries,
                Control::BindPrincipal { user: owner_id, user_row: owner },
            )?;
            for scope in &baseline.scopes {
                let policy =
                    ScopePolicy { address: v2_address(scope), epoch: 1, grants: [(owner_id, ScopeRight::Edit)].into() };
                sign_control(profile, workspace_id, &mut entries, Control::SetPolicy { policy, cuts: vec![] })?;
            }
            write_meta(&profile.store, BASELINE, &baseline)?;
            host.enrollment().enable_source(workspace_id, &entries, &baseline.manifest, &baseline.pages, head)?;
        }
        let baseline: Baseline = read_meta(&profile.store, BASELINE)?.context("source baseline is missing")?;
        for scope in &baseline.scopes {
            host.enrollment().publish_keys(scope)?;
        }
        settings.workspace = Some(workspace_id);
        write_meta(&profile.store, SETTINGS, settings)?;
        Ok(())
    }

    fn enroll_device(
        &self,
        profile: &Profile,
        workspace: WorkspaceId,
        entries: &[SignedEntry],
        device: DeviceId,
    ) -> Result<State> {
        let mut proposed = profile.entries()?;
        proposed.extend_from_slice(entries);
        let state = krnl_identity::replay(&workspace, &proposed)?;
        ensure!(state.waiting.is_empty() && state.shared_principal(&device).is_some(), "device was refused");
        let baseline = self.baseline_for(&state, device)?;
        let host = self.host()?;
        host.enrollment().retain_controls(entries)?;
        let readable = baseline
            .scopes
            .into_iter()
            .filter(|scope| state.scope_right(&profile.device.id(), &v2_address(scope), scope.epoch).is_some())
            .collect::<Vec<_>>();
        host.publish_admission_keys(&readable)?;
        Ok(state)
    }

    fn baseline_for(&self, state: &State, device: DeviceId) -> Result<Baseline> {
        let mut baseline: Baseline = read_meta(&self.app.store, BASELINE)?.context("baseline is not on this device")?;
        baseline.scopes = crate::sync_host::admission::current_baseline_scopes(state, &baseline.scopes)?;
        // The manifest covers the common rows. Restricted rows and keys are pulled separately
        // under their signed scopes, so an ordinary invitation need not grant those audiences.
        baseline.scopes.retain(|scope| {
            !matches!(scope.place, Place::RestrictedFolder(_))
                || state.scope_right(&device, &v2_address(scope), scope.epoch).is_some()
        });
        ensure!(
            baseline
                .scopes
                .iter()
                .all(|scope| { state.scope_right(&device, &v2_address(scope), scope.epoch).is_some() }),
            "device cannot read the entire pinned baseline"
        );
        Ok(baseline)
    }

    fn welcome(&self, state: &State, device: DeviceId) -> Result<Welcome> {
        self.welcome_from_entries(state, device, self.host()?.profile().entries()?)
    }

    fn welcome_from_entries(&self, state: &State, device: DeviceId, entries: Vec<SignedEntry>) -> Result<Welcome> {
        Ok(Welcome {
            pin: WelcomeV2::from_state(state, device)?,
            entries,
            address: {
                let address = self.status().address.context("sync endpoint is stopped")?;
                if self.loopback {
                    address
                } else {
                    EndpointAddr::new(address.id)
                }
            },
            baseline: self.baseline_for(state, device)?,
        })
    }

    fn stage_replica(&self, welcome: &Welcome) -> Result<tokio::sync::RwLockWriteGuard<'_, ()>> {
        let state = krnl_identity::replay(&welcome.pin.workspace, &welcome.entries)?;
        ensure!(
            state
                .device_by_endpoint(welcome.address.id.as_bytes())
                .is_some_and(|device| state.live_device(&device.card.device).is_some()),
            "address does not name a signed workspace device"
        );
        ensure!(welcome.pin.baseline.0 == welcome.baseline.manifest.digest(sha)?, "baseline differs from signed pin");
        ensure!(welcome.baseline.pages.len() == welcome.baseline.manifest.pages.len(), "baseline pages are incomplete");
        for (page, hash) in welcome.baseline.pages.iter().zip(&welcome.baseline.manifest.pages) {
            ensure!(page.digest(sha)? == *hash, "baseline page differs from signed pin");
        }
        ensure!(
            welcome.address.relay_urls().next().is_none()
                && welcome.address.ip_addrs().all(|addr| self.loopback && addr.ip().is_loopback()),
            "welcome contains untrusted transport addresses"
        );
        let requests = self.requests.blocking_write();
        ensure!(
            self.pending_pin()?.is_none_or(|previous| previous == welcome.pin),
            "another enrollment is already staged"
        );
        write_meta(&self.app.store, REPLICA, welcome)?;
        Ok(requests)
    }

    fn pending_pin(&self) -> Result<Option<WelcomeV2>> {
        let mut pin = None;
        self.host()?.enrollment().accept_onboarding(|onboarding| {
            pin = onboarding.pending_welcome()?;
            Ok(Onboarding::NotStarted)
        })?;
        Ok(pin)
    }

    fn finish_replica(&self, welcome: &Welcome, settings: &mut Settings) -> Result<()> {
        ensure!(
            settings.workspace.is_none_or(|workspace| workspace == welcome.pin.workspace),
            "profile already pins another workspace"
        );
        settings.workspace = Some(welcome.pin.workspace);
        settings.peers.insert(welcome.address.id, welcome.address.clone());
        write_meta(&self.app.store, SETTINGS, settings)?;
        self.status.send_modify(|s| s.active = false);
        self.host()?.enrollment().accept_onboarding(|o| {
            o.begin_baseline(&welcome.baseline.manifest, sha)?;
            for page in &welcome.baseline.pages {
                o.install_baseline_page(page, sha)?;
            }
            o.resume_onboarding_v2()
        })?;
        write_meta(&self.app.store, BASELINE, &welcome.baseline)?;
        self.app.store.write(|w| {
            w.conn().execute("delete from meta where key = ?1", [REPLICA])?;
            Ok(())
        })?;
        Ok(())
    }
}

fn name(text: String) -> Result<String> {
    let name = text.trim();
    ensure!(!name.is_empty() && name.chars().count() <= 100, "use a name from 1 to 100 characters");
    Ok(name.to_owned())
}

fn sha(bytes: &[u8]) -> [u8; 32] {
    Sha256::digest(bytes).into()
}

fn encode(data: &impl Serialize) -> Result<String> {
    let bytes = serde_json::to_vec(data)?;
    ensure!(bytes.len() <= ARTIFACT_LIMIT, "sync handoff is too large");
    Ok(URL_SAFE_NO_PAD.encode(bytes))
}

fn decode<T: DeserializeOwned>(artifact: &str) -> Result<T> {
    ensure!(artifact.len() <= ARTIFACT_LIMIT.div_ceil(3) * 4, "sync handoff is too large");
    Ok(serde_json::from_slice(&URL_SAFE_NO_PAD.decode(artifact)?)?)
}

fn seal(recipient: DeviceId, state: &State, data: &impl Serialize) -> Result<String> {
    let (device, _) = state.live_device(&recipient).context("recipient is not enrolled")?;
    let bytes = serde_json::to_vec(data)?;
    ensure!(bytes.len() <= ARTIFACT_LIMIT / 4, "sync handoff is too large");
    encode(&seal_to(&device.card.kem, Domain::ScopeKey, HANDOFF, &bytes)?)
}

fn open<T: DeserializeOwned>(profile: &Profile, artifact: &str) -> Result<T> {
    let sealed: Sealed = decode(artifact)?;
    let bytes = profile.device.open(Domain::ScopeKey, HANDOFF, &sealed)?;
    Ok(serde_json::from_slice(&bytes)?)
}

fn signed_body(profile: &Profile, state: &State, body: Body) -> Vec<SignedEntry> {
    let at = now_ms();
    let mut following = state.follow_all(&profile.device, at);
    following.merges.push(SignedEntry::sign(Some(state.workspace), following.parents, at, &body, &profile.device));
    following.merges
}

fn sign_control(
    profile: &Profile,
    workspace: WorkspaceId,
    entries: &mut Vec<SignedEntry>,
    change: Control,
) -> Result<()> {
    let state = krnl_identity::replay(&workspace, entries)?;
    let at = now_ms();
    let following = state.follow_all(&profile.device, at);
    entries.extend(following.merges);
    entries.push(SignedEntry::sign_control(
        workspace,
        following.parents,
        at,
        &ControlRecord { predecessor: state.controls.head.unwrap_or(workspace.0), change },
        &profile.device,
    ));
    Ok(())
}

fn replay_workspace(info: &RecoveryInfo) -> Result<State> {
    let state = krnl_identity::replay(&info.workspace, &info.entries)?;
    ensure!(state.waiting.is_empty() && state.shared_controls().is_some(), "recovery log is not current");
    Ok(state)
}

#[cfg(test)]
mod admission_tests;

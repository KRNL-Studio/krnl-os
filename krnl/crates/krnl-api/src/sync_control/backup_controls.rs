//! Authenticated local controls for the desktop's backup and restore workflow.

use std::net::SocketAddr;
use std::sync::Arc;

use anyhow::{ensure, Context, Result};
use axum::extract::{ConnectInfo, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::Response;
use krnl_identity::{DeviceId, RecoveryWords, SignedEntry};
use krnl_store::sync_authority_store::BackupWorkDecision;
use krnl_sync::backup::client::{Locator, ServiceError};
use krnl_sync::backup::format::Reference;
use krnl_sync::backup::kit::{LocalBackupKeys, RecoveryKit};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::backup_tasks::Progress;
use super::{write_meta, Control, Settings, SETTINGS};
use crate::backup_host::recovered_copy::{RecoveredCopy, SnapshotRead};
use crate::backup_host::{acknowledgements, keys, receipt_pin, BackupHost, HostedTransport};

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", rename_all_fields = "camelCase", deny_unknown_fields)]
enum Action {
    Status,
    Enable {
        recovery_words: String,
        #[serde(default)]
        approvals: String,
    },
    ApproveBackup {
        request: String,
    },
    ShowKit {
        recovery_words: String,
    },
    AcknowledgeKit,
    Checkpoint,
    RecoveryWork,
    RecordRecoveryWork {
        epoch: u64,
        index: usize,
        decision: BackupWorkDecision,
    },
    Disable {
        recovery_words: String,
    },
    PreviewRestore {
        kit: String,
    },
    OpenRecoveredCopy {
        kit: String,
        checkpoint: Reference,
    },
    ReadRecoveredCopy {
        read: SnapshotRead,
    },
    CloseRecoveredCopy,
    DeclareTotalLoss {
        kit: String,
        device_name: String,
        checkpoint: Reference,
    },
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Status {
    state: &'static str,
    configured: bool,
    can_enable: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    devices: Option<Vec<acknowledgements::BackupDevice>>,
    can_approve_backup: bool,
    can_restore: bool,
    can_review_work: bool,
    kit_pending: bool,
    restart_required: bool,
    workspace_id: Option<String>,
    checkpoint_at: Option<u64>,
}

impl Control {
    /// A crash may land just after the staged profile's workspace pin is written.
    pub(super) fn resume_backup_shell(&self, settings: &mut Settings) -> Result<()> {
        if !settings.backup_restoring {
            return Ok(());
        }
        let Some(host) = self.host.as_ref() else { return Ok(()) };
        let Some(workspace) = host.profile().workspace()? else { return Ok(()) };
        let state = host.profile().state()?;
        ensure!(
            state.shared_controls().is_some_and(|controls| {
                controls.authority.is_some_and(|a| a.device == host.profile().device.id())
                    && controls.backup.as_ref().is_some_and(|w| w.enabled() && w.recovered)
            }),
            "backup staging profile has not completed recovery"
        );
        let mut opened = settings.clone();
        opened.workspace = Some(workspace);
        opened.backup_restored = true;
        opened.backup_restoring = false;
        write_meta(&self.app.store, SETTINGS, &opened)?;
        *settings = opened;
        Ok(())
    }

    fn backup_status(&self, settings: &Settings) -> Result<Status> {
        let configured = self.backup.entry.get().is_some();
        let mut status = Status {
            state: if settings.backup_restoring { "restoring" } else { "off" },
            configured,
            can_enable: false,
            devices: None,
            can_approve_backup: false,
            can_restore: false,
            can_review_work: false,
            kit_pending: false,
            restart_required: settings.backup_restoring && self.host.is_none(),
            workspace_id: None,
            checkpoint_at: None,
        };
        if !configured || settings.left {
            return Ok(status);
        }
        let Some(signed) = self.signed(settings)? else {
            status.can_restore = settings.backup_restoring || self.empty_for_backup_restore()?;
            return Ok(status);
        };
        let Some(controls) = signed.shared_controls() else { return Ok(status) };
        let Some(host) = self.host.as_ref() else { return Ok(status) };
        let workspace = controls.bootstrap.as_ref().context("backup workspace is unavailable")?;
        status.workspace_id = Some(workspace.workspace_row.clone());
        let local = host.profile().device.id();
        if signed.devices.get(&local).is_some_and(|device| device.removed_by.is_some()) {
            status.state = if removed_by_backup_recovery(&signed, local, &host.profile().entries()?) {
                "superseded"
            } else {
                "removed"
            };
            return Ok(status);
        }
        let local_owner = controls.authority.is_some_and(|a| a.device == local)
            && signed.live_device(&local).is_some_and(|(_, owner)| owner.role == krnl_identity::Role::Owner);
        let Some(witness) = controls.backup.as_ref().filter(|w| w.enabled()) else {
            let single_person = signed.members.values().filter(|member| !member.removed).count() == 1;
            status.can_enable = self.status().active && local_owner && single_person;
            if status.can_enable {
                status.devices = Some(acknowledgements::devices(&signed, local, &Default::default()));
            }
            status.can_approve_backup = self.status().active
                && single_person
                && controls.authority.is_some_and(|a| a.device != local)
                && signed.live_device(&local).is_some_and(|(_, member)| member.role == krnl_identity::Role::Owner);
            if controls.backup.is_some() {
                status.state = "disabled";
            }
            return Ok(status);
        };
        status.can_review_work = settings.backup_restored && local_owner && witness.recovered;
        status.kit_pending = local_owner && host.enrollment().backup_kit_pending(witness.activation)?;
        status.checkpoint_at = host.enrollment().backup_checkpoint_progress()?.1;
        status.state = match *self.backup.progress.borrow() {
            Progress::Idle if settings.backup_restored => "restored",
            Progress::Idle => "ready",
            Progress::Uploading => "uploading",
            Progress::Retrying => "retrying",
        };
        Ok(status)
    }

    fn empty_for_backup_restore(&self) -> Result<bool> {
        self.app.store.read(|read| {
            Ok(!read.conn().query_row("select exists (select 1 from workspaces)", [], |row| row.get::<_, bool>(0))?)
        })
    }

    async fn run_backup_control(self: &Arc<Self>, action: Action) -> Result<Value> {
        if matches!(action, Action::Status) {
            let settings = self.session.lock().await.settings.clone();
            return Ok(json!({"status": self.backup_status(&settings)?}));
        }
        let entry = self.backup.entry.get().context("backup is unavailable for this profile")?;
        let reply = if matches!(action, Action::Checkpoint) {
            self.backup_checkpoint().await?;
            json!({})
        } else {
            let _work = self.backup.work.lock().await;
            match action {
                Action::Enable { recovery_words, approvals } => {
                    ensure!(self.status().active, "backup profile is closed");
                    let host = self.host()?;
                    let words = parse_words(&recovery_words)?;
                    match keys::enable(host, entry, words, acknowledgements::decode_approvals(&approvals)?).await? {
                        keys::EnableOutcome::Kit(kit) => json!({"kit": kit.encode().as_str()}),
                        keys::EnableOutcome::Approvals(draft) => json!({"approvalDraft": draft}),
                    }
                }
                Action::ApproveBackup { request } => {
                    ensure!(self.status().active, "backup profile is closed");
                    let approval = acknowledgements::approve(self.host()?, &request, receipt_pin()?)?;
                    json!({"signedApproval": approval})
                }
                Action::ShowKit { recovery_words } => {
                    let kit = keys::show_kit(self.host()?, entry, parse_words(&recovery_words)?)?;
                    json!({"kit": kit.encode().as_str()})
                }
                Action::AcknowledgeKit => {
                    let host = self.host()?;
                    let witness = host
                        .enrollment()
                        .backup_state()?
                        .and_then(|state| state.controls.backup)
                        .context("backup is off")?;
                    host.enrollment().acknowledge_backup_kit(witness.activation)?;
                    json!({})
                }
                Action::Disable { recovery_words } => {
                    keys::disable(self.host()?, entry, &parse_words(&recovery_words)?).await?;
                    json!({})
                }
                Action::RecoveryWork => json!({"recoveryWork": self.recovery_review()?}),
                Action::RecordRecoveryWork { epoch, index, decision } => {
                    self.record_recovery_review(epoch, index, decision)?;
                    json!({"recoveryWork": self.recovery_review()?})
                }
                Action::OpenRecoveredCopy { kit, checkpoint } => self.open_recovered_copy(kit, checkpoint).await?,
                Action::ReadRecoveredCopy { read } => {
                    ensure!(!self.status().active, "the recovered copy is closed");
                    let saved = self.backup.recovered_copy.lock().unwrap();
                    let copy = saved.as_ref().context("the recovered copy is closed")?;
                    json!({"recoveredValue": copy.read(read)?})
                }
                Action::CloseRecoveredCopy => {
                    self.backup.recovered_copy.lock().unwrap().take();
                    json!({})
                }
                Action::PreviewRestore { kit } => self.restore_backup(kit, None, entry).await?,
                Action::DeclareTotalLoss { kit, device_name, checkpoint } => {
                    self.restore_backup(kit, Some((&device_name, checkpoint)), entry).await?
                }
                Action::Status | Action::Checkpoint => unreachable!("handled before acquiring the operation gate"),
            }
        };
        let settings = self.session.lock().await.settings.clone();
        let mut result = reply;
        result["status"] = json!(self.backup_status(&settings)?);
        Ok(result)
    }

    async fn open_recovered_copy(&self, text: String, checkpoint: Reference) -> Result<Value> {
        ensure!(text.len() <= 4096, "invalid backup kit");
        let kit = RecoveryKit::parse(&text).context("invalid backup kit")?;
        ensure!(kit.pin == receipt_pin()?, "invalid backup kit receipt key");
        let session = self.session.lock().await;
        ensure!(
            session.settings.backup_restoring
                && !session.settings.left
                && session.settings.workspace.is_none()
                && !self.status().active,
            "review the signed backup checkpoint before opening a copy"
        );
        drop(session);
        let host = self.host()?;
        let locator = Locator::from_kit(&kit.locator.kit_value())?;
        let client = BackupHost::<HostedTransport>::hosted(host, locator, kit.workspace)?;
        let checkpoint = client.read_only_checkpoint(kit.activation, &kit.words, checkpoint).await?;
        let parent = self.app.store.path().parent().context("backup profile has no data directory")?.to_owned();
        let copy = tokio::task::spawn_blocking(move || RecoveredCopy::open(&parent, checkpoint, &kit.words)).await??;
        let reply = json!({"recoveredCopy": copy.info});
        self.backup.recovered_copy.lock().unwrap().replace(copy);
        Ok(reply)
    }

    async fn restore_backup(
        self: &Arc<Self>,
        text: String,
        declaration: Option<(&str, Reference)>,
        entry: &krnl_keys::BackupEntry,
    ) -> Result<Value> {
        if let Some((device_name, _)) = declaration {
            ensure!(!device_name.trim().is_empty() && device_name.len() <= 160, "invalid recovery device name");
        }
        ensure!(text.len() <= 4096, "invalid backup kit");
        let kit = RecoveryKit::parse(&text).context("invalid backup kit")?;
        ensure!(kit.pin == receipt_pin()?, "invalid backup kit receipt key");
        // The ordinary app router holds requests.read(). The restore acquires its write lock
        // before deciding the profile is empty and withdrawing the profile across restarts.
        let mut session = self.session.lock().await;
        let _requests = self.requests.write().await;
        ensure!(
            !session.settings.left
                && session.settings.workspace.is_none()
                && (session.settings.backup_restoring || self.empty_for_backup_restore()?),
            "restore requires an empty profile"
        );
        if let Some(host) = self.host.as_ref() {
            if session.settings.backup_restoring && host.profile().workspace()? == Some(kit.workspace) {
                self.resume_backup_shell(&mut session.settings)?;
                self.start(&mut session).await?;
                return Ok(json!({}));
            }
            host.enrollment().check_backup_restore_target()?;
        }
        let mut staging = session.settings.clone();
        staging.backup_restoring = true;
        staging.opted_in = true;
        write_meta(&self.app.store, SETTINGS, &staging)?;
        session.settings = staging;
        self.status.send_modify(|status| {
            status.active = false;
            status.restart_required = self.host.is_none();
        });
        let Some(host) = self.host.as_ref() else { return Ok(json!({})) };
        drop(session);
        let locator = Locator::from_kit(&kit.locator.kit_value())?;
        let client = BackupHost::<HostedTransport>::hosted(host, locator, kit.workspace)?;
        let Some((device_name, checkpoint)) = declaration else {
            let preview = client.preview_restore(kit.activation, &kit.words).await?;
            return Ok(json!({"recoveryPreview": preview}));
        };
        // Prepare separate local encryption keys before enabling app capture. They remain in the
        // local keychain after interruption and can be replaced safely on an exact staged retry.
        let keys = LocalBackupKeys::after_restore(&kit);
        keys.save(|record| entry.save(record)).context("backup keychain is unavailable")?;
        client.restore_checkpoint(kit.activation, &kit.words, device_name, checkpoint).await?;
        self.backup.recovered_copy.lock().unwrap().take();
        let mut session = self.session.lock().await;
        self.resume_backup_shell(&mut session.settings)?;
        ensure!(session.settings.workspace == Some(kit.workspace), "backup profile did not finish restoring");
        self.start(&mut session).await?;
        Ok(json!({}))
    }
}

pub(crate) fn removed_by_backup_recovery(
    state: &krnl_identity::State,
    local: DeviceId,
    entries: &[SignedEntry],
) -> bool {
    let Some(removal) = state.devices.get(&local).and_then(|device| device.removed_by) else { return false };
    entries
        .iter()
        .find(|entry| entry.hash() == removal)
        .and_then(|entry| entry.open().ok())
        .and_then(|entry| entry.control)
        .is_some_and(|record| {
            matches!(record.change, krnl_identity::Control::Backup(change)
            if matches!(change.as_ref(), krnl_identity::backup::Change::Recover { .. }))
        })
}

fn parse_words(text: &str) -> Result<RecoveryWords> {
    ensure!(text.len() <= 1024, "invalid recovery words");
    RecoveryWords::parse(text).context("invalid recovery words")
}

fn error_code(error: &anyhow::Error, restoring: bool) -> (StatusCode, &'static str) {
    if let Some(service) = error.downcast_ref::<ServiceError>() {
        let code = match service.error.as_str() {
            "invalid_signature" | "not_found" if restoring => "wrong_kit",
            "recovery_busy" => "recovery_reserved",
            "recovery_incomplete" => "restore_incomplete",
            "object_mismatch" => "damaged_backup",
            "disabled" => "disabled",
            "invalid_signature" | "stale_state" | "request_conflict" | "expired" => "changed_backup",
            _ => "unavailable",
        };
        return (StatusCode::CONFLICT, code);
    }
    let why = error.to_string();
    let code = if why.contains("invalid backup kit")
        || why.contains("kit activation anchor")
        || why.contains("backup kit differs")
    {
        "wrong_kit"
    } else if why.contains("recovery words") || why.contains("words do not match") {
        "wrong_words"
    } else if why.contains("empty profile") || why.contains("staging profile") {
        "profile_conflict"
    } else if why.contains("requires the restored owner") || why.contains("work item is no longer available") {
        "review_unavailable"
    } else if why.contains("backup approval") || why.contains("backup device approvals") {
        "backup_approval"
    } else if why.contains("behind the witnessed") || why.contains("no complete backup checkpoint") {
        "restore_incomplete"
    } else if why.contains("the recovered copy is closed") {
        "copy_closed"
    } else if why.contains("review the signed backup checkpoint") {
        "review_checkpoint"
    } else if why.contains("required backup attachment") {
        "missing_attachment"
    } else if why.contains("checkpoint part") {
        "damaged_backup"
    } else if why.contains("keychain") {
        "keychain_unavailable"
    } else if why.contains("stale")
        || why.contains("superseded")
        || why.contains("would roll back")
        || why.contains("backup checkpoint changed")
        || why.contains("backup control head changed")
    {
        "changed_backup"
    } else {
        "unavailable"
    };
    (StatusCode::CONFLICT, code)
}

pub(super) async fn request(
    State(control): State<Arc<Control>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    body: axum::body::Bytes,
) -> Response {
    let answer = if !peer.ip().is_loopback()
        || headers.contains_key(crate::PERSON)
        || !crate::authorized(&control.app, &headers)
    {
        crate::json_answer(StatusCode::UNAUTHORIZED, json!({"error":"unauthorized"}))
    } else if let Ok(action) = serde_json::from_slice::<Action>(&body) {
        let restoring = matches!(
            action,
            Action::PreviewRestore { .. } | Action::DeclareTotalLoss { .. } | Action::OpenRecoveredCopy { .. }
        );
        match tokio::spawn(async move { control.run_backup_control(action).await }).await {
            Ok(Ok(reply)) => crate::json_answer(StatusCode::OK, reply),
            Ok(Err(error)) => {
                let (status, code) = error_code(&error, restoring);
                crate::json_answer(status, json!({"error":code}))
            }
            Err(_) => crate::json_answer(StatusCode::SERVICE_UNAVAILABLE, json!({"error":"unavailable"})),
        }
    } else {
        crate::json_answer(StatusCode::BAD_REQUEST, json!({"error":"invalid_request"}))
    };
    let mut answer = answer;
    answer.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    answer
}

#[cfg(test)]
mod tests {
    use super::*;
    use krnl_core::{new_id, Table};
    use krnl_store::Store;
    use krnl_sync::net::Net;

    #[test]
    fn backup_controls_report_hosted_refusals_to_the_correct_action() {
        let failure = |code: &str| anyhow::Error::new(ServiceError { error: code.to_owned(), message: "test".into() });
        let refused = [
            ("invalid_signature", true, "wrong_kit"),
            ("invalid_signature", false, "changed_backup"),
            ("not_found", true, "wrong_kit"),
            ("recovery_busy", true, "recovery_reserved"),
            ("object_mismatch", true, "damaged_backup"),
            ("stale_state", true, "changed_backup"),
            ("recovery_incomplete", true, "restore_incomplete"),
            ("disabled", true, "disabled"),
        ];
        for (code, restoring, rendered) in refused {
            assert_eq!(error_code(&failure(code), restoring), (StatusCode::CONFLICT, rendered));
        }
        assert_eq!(error_code(&anyhow::anyhow!("checkpoint part 0 did not verify"), true).1, "damaged_backup");
        assert_eq!(
            error_code(&anyhow::anyhow!("hosted backup control floor would roll back"), false).1,
            "changed_backup"
        );
    }

    #[tokio::test]
    async fn backup_controls_require_loopback_launch_authentication_and_never_cache() -> Result<()> {
        let dir = std::env::temp_dir().join(format!("krnl-backup-controls-{}", new_id(Table::Users)));
        std::fs::create_dir_all(&dir)?;
        let store = Store::open(&dir.join("app.db"), &krnl_identity::crypto::random32())?;
        let caller = crate::Identity {
            token_identifier: format!("local|{}", store.device()),
            name: "Backup controls".into(),
            email: String::new(),
        };
        let app = Arc::new(crate::App::new(store, caller, None));
        let control = Control::open(app.clone(), Net::loopback(), false, false).await?;
        control.install_backup("smoke-backup-loopback")?;
        let status = || axum::body::Bytes::from_static(br#"{"action":"status"}"#);
        let local = "127.0.0.1:41001".parse()?;
        let remote = "192.0.2.1:41001".parse()?;
        let mut headers = HeaderMap::new();
        let refused = request(State(control.clone()), ConnectInfo(local), headers.clone(), status()).await;
        assert_eq!(refused.status(), StatusCode::UNAUTHORIZED);
        headers.insert(header::AUTHORIZATION, HeaderValue::from_str(&format!("Bearer {}", app.token))?);
        let refused = request(State(control.clone()), ConnectInfo(remote), headers.clone(), status()).await;
        assert_eq!(refused.status(), StatusCode::UNAUTHORIZED);
        let allowed = request(State(control.clone()), ConnectInfo(local), headers, status()).await;
        assert_eq!(allowed.status(), StatusCode::OK);
        assert_eq!(allowed.headers()[header::CACHE_CONTROL], "no-store");
        let bytes = axum::body::to_bytes(allowed.into_body(), 4096).await?;
        let reply: Value = serde_json::from_slice(&bytes)?;
        assert_eq!(reply["status"]["configured"], false);
        assert_eq!(reply["status"]["state"], "off");
        control.shutdown().await
    }
}

use std::io::{BufRead, BufReader};
use std::net::Ipv4Addr;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::time::Duration;

use krnl_core::sync_types::{Feature, ImportOrigin, Place, Scope, TypedRowId, FORMAT};
use krnl_identity::log::ImportPin;
use krnl_identity::{replay, Bootstrap, ControlRecord, ScopePolicy, ScopeRight, SignedEntry};
use krnl_store::import_provenance::{record_archive, record_row};
use krnl_store::sync_authority_store::{Action, AuthorityPin, Command as AuthorityCommand, Phase};
use krnl_store::sync_seed::{BaselineManifestV2, BaselineOriginV2, BaselinePageV2};
use krnl_sync::scope::v2_address;
use serde::Deserialize;
use serde_json::json;
use sha2::{Digest, Sha256};

use super::*;
use crate::functions::fields;
use crate::storage;

struct Hosted {
    child: Child,
    port: u16,
    pin: SignPub,
}

impl Hosted {
    fn start() -> Result<Self> {
        let hub = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../hub");
        let child = Command::new("node")
            .current_dir(hub)
            .args([
                "--import",
                "tsx",
                "--input-type=module",
                "-e",
                include_str!("../../../../krnl-sync/tests/backup-service.mjs"),
            ])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()?;
        let mut hosted = Self { child, port: 0, pin: SignPub([0; 32]) };
        let mut output = String::new();
        BufReader::new(hosted.child.stdout.as_mut().context("missing fixture output")?).read_line(&mut output)?;
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Ready {
            port: u16,
            receipt_key: Hex<32>,
        }
        let ready: Ready = serde_json::from_str(&output).context("backup service test fixture failed to start")?;
        hosted.port = ready.port;
        hosted.pin = SignPub(ready.receipt_key.0);
        Ok(hosted)
    }
}

impl Drop for Hosted {
    fn drop(&mut self) {
        drop(self.child.stdin.take());
        let _ = self.child.wait();
    }
}

type CommitHook = Box<dyn FnOnce() -> Result<()> + Send>;

struct LocalTransport {
    port: u16,
    lose_reply: Mutex<Option<&'static str>>,
    before_commit: Mutex<Option<CommitHook>>,
    truncate_download: Mutex<bool>,
}

impl Transport for &LocalTransport {
    async fn send(&self, request: HttpRequest) -> Result<HttpResponse> {
        let lose = { self.lose_reply.lock().unwrap().is_some_and(|path| request.path.ends_with(path)) };
        if request.path.ends_with("/checkpoint/commit") {
            if let Some(write) = self.before_commit.lock().unwrap().take() {
                write()?;
            }
        }
        let truncate =
            request.path.ends_with("/download") && std::mem::take(&mut *self.truncate_download.lock().unwrap());
        let mut received = tokio::time::timeout(Duration::from_secs(20), async {
            let socket = tokio::net::TcpStream::connect((Ipv4Addr::LOCALHOST, self.port)).await?;
            transport::exchange(socket, "127.0.0.1", request).await
        })
        .await??;
        if truncate && received.status == 200 {
            received.body.pop();
        }
        if lose && received.status == 200 && self.lose_reply.lock().unwrap().take().is_some() {
            anyhow::bail!("simulated lost response");
        }
        Ok(received)
    }
}

struct Disk {
    dir: PathBuf,
    database_key: [u8; 32],
    device_root: [u8; 32],
}

impl Disk {
    fn new() -> Result<Self> {
        let dir = std::env::temp_dir().join(format!("krnl-backup-hosted-{}", new_id(Table::Users)));
        std::fs::create_dir_all(&dir)?;
        Ok(Self { dir, database_key: *random32(), device_root: *random32() })
    }

    fn open(&self) -> Result<(Arc<App>, Arc<SyncHost>)> {
        let store = Store::open(&self.dir.join("app.db"), &self.database_key)?;
        let identity = Identity {
            token_identifier: format!("local|{}", store.device()),
            name: "Backup Test".into(),
            email: String::new(),
        };
        let root = DeviceRoot::from_bytes(self.device_root);
        let app = Arc::new(App::with_sync(store, identity, None, &self.dir.join("sync"), root)?);
        let host = SyncHost::prepare(&app)?;
        Ok((app, host))
    }
}

fn sha(bytes: &[u8]) -> [u8; 32] {
    Sha256::digest(bytes).into()
}

struct Source {
    workspace: WorkspaceId,
    words: RecoveryWords,
    board: String,
    storage: String,
    path: String,
    historical_member: Option<String>,
}

fn source(host: &SyncHost, import: Option<ImportOrigin>) -> Result<Source> {
    let profile = host.profile();
    let data = b"verified board file";
    let path = crate::storage::new_path();
    let (workspace_row, user, board, storage, mut ids, historical_member) = profile.store.write(|write| {
        let workspace = write.insert(Table::Workspaces, fields(json!({"name": "Restored workspace"})))?;
        let user = write.insert(Table::Users, fields(json!({"name": "Owner"})))?;
        let member = write.insert(
            Table::Members,
            fields(json!({
                "workspaceId": workspace, "userId": user, "kind": "human", "name": "Owner", "role": "owner"
            })),
        )?;
        let board = write.insert(Table::Boards, fields(json!({"workspaceId": workspace, "name": "Original"})))?;
        let storage = write.insert(
            Table::Storage,
            fields(json!({
                "workspaceId": workspace, "owner": member, "key": path, "path": path, "store": "postgres",
                "size": data.len(), "sha256": hex::encode(sha(data)), "contentType": "text/plain"
            })),
        )?;
        write.conn().execute("insert into fileChunks (id, n, bytes) values (?1, 0, ?2)", (&path, &data[..]))?;
        let mut ids = [(Table::Workspaces, &workspace), (Table::Users, &user), (Table::Members, &member)]
            .into_iter()
            .map(|(table, id)| TypedRowId::new(table, id.to_owned()))
            .collect::<Result<Vec<_>, _>>()?;
        let mut historical_member = None;
        if let Some(origin) = &import {
            let past_user = write.insert(Table::Users, fields(json!({"name":"Historical Person"})))?;
            let past_member = write.insert(
                Table::Members,
                fields(json!({
                    "workspaceId": workspace, "userId": past_user, "kind": "human",
                    "name": "Historical Person", "role": "member",
                })),
            )?;
            ids.push(TypedRowId::new(Table::Users, past_user)?);
            ids.push(TypedRowId::new(Table::Members, past_member.clone())?);
            record_archive(write, &workspace, origin)?;
            for row in &ids {
                record_row(write, &workspace, row.table().name(), row.id(), true, None)?;
            }
            record_row(write, &workspace, Table::Storage.name(), &storage, true, None)?;
            historical_member = Some(past_member);
        }
        Ok((workspace, user, board, storage, ids, historical_member))
    })?;
    let words = profile.create_workspace("Restored workspace", "Owner", "Old device", None, Some(&workspace_row))?;
    let owner = UserKeys::from_words(&words);
    let workspace = profile.workspace()?.context("fixture is not pinned")?;
    ids.sort();
    let row_origin = if import.is_some() { BaselineOriginV2::Imported } else { BaselineOriginV2::Legacy };
    let (legacy_head, page) = profile.store.read(|read| {
        let mut rows = Vec::new();
        for row in ids {
            rows.push(
                krnl_sync::profile::welcome_v2::common_baseline_row(read, row, row_origin)?
                    .context("fixture row disappeared")?,
            );
        }
        Ok((read.baseline_legacy_head_v2()?, BaselinePageV2::new(0, rows)))
    })?;
    let workspace_id = TypedRowId::new(Table::Workspaces, workspace_row.clone())?;
    let import_pin = import
        .as_ref()
        .map(|origin| ImportPin { archive_sha256: origin.archive_sha256, importer_plan: origin.importer_plan });
    let manifest = BaselineManifestV2::new(workspace_id.clone(), import, vec![page.digest(sha)?]);
    let scope = Scope { workspace: workspace_id, place: Place::Workspace, feature: Feature::Boards, epoch: 1 };
    let mut log = profile.entries()?;
    for change in [
        Control::Bootstrap(Bootstrap {
            workspace_row,
            origin: import_pin,
            baseline: Hash32(manifest.digest(sha)?),
            authority: profile.device.id(),
            protocol_floor: FORMAT,
        }),
        Control::BindPrincipal { user: owner.id(), user_row: user },
        Control::SetPolicy {
            policy: ScopePolicy {
                address: v2_address(&scope),
                epoch: 1,
                grants: [(owner.id(), ScopeRight::Edit)].into(),
            },
            cuts: vec![],
        },
    ] {
        let state = replay(&workspace, &log)?;
        let following = state.follow_all(&profile.device, now_ms());
        log.extend(following.merges);
        log.push(SignedEntry::sign_control(
            workspace,
            following.parents,
            now_ms(),
            &ControlRecord { predecessor: state.controls.head.unwrap_or(workspace.0), change },
            &profile.device,
        ));
    }
    host.enrollment().enable_source(workspace, &log, &manifest, &[page], legacy_head)?;
    host.enrollment().publish_keys(&scope)?;
    while host.enrollment().seal_outbox()?.is_some() {}
    profile.store.write(|write| {
        // Board claims inherit the board's workspace and carry no workspaceId of their own.
        write.insert(Table::BoardMedia, fields(json!({"boardId": board, "storageId": storage, "name": "evidence"})))?;
        Ok(())
    })?;

    Ok(Source { workspace, words, board, storage, path, historical_member })
}

async fn query(app: &Arc<App>, path: &str, args: serde_json::Value) -> Result<serde_json::Value> {
    let result = crate::sync_host::dispatch_rpc(
        app.clone(),
        app.identity.clone(),
        json!({"calls": [{"kind": "query", "path": path, "args": args}]}),
    )
    .await;
    let result = &result["results"][0];
    ensure!(result["status"] == "success", "normal app query {path} failed: {result}");
    Ok(result["value"].clone())
}

#[tokio::test]
async fn backup_hosted_resume_and_restore_admitted_attachment() -> Result<()> {
    hosted_restore(None).await
}

#[tokio::test]
async fn backup_hosted_restores_signed_archive_members_and_attachment() -> Result<()> {
    hosted_restore(Some(ImportOrigin { archive_sha256: *random32(), importer_plan: 2 })).await
}

async fn hosted_restore(import: Option<ImportOrigin>) -> Result<()> {
    let service = Hosted::start()?;
    let transport = LocalTransport {
        port: service.port,
        lose_reply: Mutex::new(None),
        before_commit: Mutex::new(None),
        truncate_download: Mutex::new(false),
    };
    let disk = Disk::new()?;
    let (app, host) = disk.open()?;
    let source = source(&host, import)?;
    let pin = AuthorityPin { workspace: source.workspace.0 .0, device: host.profile().device.id().0 .0, epoch: 1 };
    let command = |id, action| AuthorityCommand {
        request: [id; 16],
        intent: [id; 32],
        claimant: pin.device,
        resource: b"run:backup:fixture",
        action,
    };
    app.store.write(|write| {
        let run = |id, action| write.execute_authority(pin, &command(id, action), |_, _| Ok(json!(null)));
        let reservation = run(1, Action::Reserve { expected_generation: 0 })?.reply.reservation.unwrap();
        run(2, Action::Start(reservation.fence))?;
        run(3, Action::FinishConfirmed(reservation.fence))?;
        Ok(())
    })?;
    let locator = Locator::generate().kit_value();
    let client = BackupHost::new(&host, &transport, Locator::from_kit(&locator)?, source.workspace, service.pin);
    let activation = client.activate(&source.words, vec![]).await?;
    assert!(host.enrollment().backup_kit_pending(activation.successor)?);
    assert!(host.enrollment().acknowledge_backup_kit(Hash32([0; 32])).is_err());
    host.enrollment().acknowledge_backup_kit(activation.successor)?;
    assert!(!host.enrollment().backup_kit_pending(activation.successor)?);
    client.with_authority(|_| Ok(())).await?;
    assert!(app
        .store
        .write(|write| write.execute_authority(pin, &command(4, Action::Control), |_, _| {
            panic!("native command ran without the provisioned receipt key")
        }))
        .is_err());
    let keys = BackupKeys::generate(&source.words, source.workspace);
    app.store.write(|write| write.patch(Table::Boards, &source.board, fields(json!({"name":"Checkpoint name"}))))?;
    let board_args = json!({"boardId": source.board});
    let expected = query(&app, "boards:load", board_args.clone()).await?;
    assert!(expected["me"].is_string());
    let me = query(&app, "users:me", json!({})).await?;
    assert!(me["_id"].is_string());
    *transport.lose_reply.lock().unwrap() = Some("/checkpoint/commit");
    let writer = app.clone();
    let board = source.board.clone();
    *transport.before_commit.lock().unwrap() = Some(Box::new(move || {
        writer.store.write(|write| {
            write.patch(Table::Boards, &board, fields(json!({"name":"After capture"})))?;
            Ok(())
        })
    }));
    let lost_checkpoint = client.checkpoint(&keys).await.err().context("checkpoint response was not interrupted")?;
    assert_eq!(lost_checkpoint.to_string(), "hosted backup transport unavailable");
    assert!(transport.before_commit.lock().unwrap().is_none());
    assert!(host.enrollment().pending_backup_upload()?.is_some());
    drop(client);
    drop(host);
    drop(app);

    let (app, host) = disk.open()?;
    let client = BackupHost::new(&host, &transport, Locator::from_kit(&locator)?, source.workspace, service.pin);
    let checkpoint = client.checkpoint(&keys).await?.context("upload did not resume")?;
    assert_eq!(checkpoint.checkpoint.generation, 1);
    assert!(host.enrollment().pending_backup_upload()?.is_none());
    let (completed_outbox, _, checkpoint_needed) = host.enrollment().backup_checkpoint_progress()?;
    assert!(!checkpoint_needed);
    assert!(completed_outbox < app.store.read(|read| read.backup_outbox_head_v2())?);
    app.store.write(|write| {
        write.conn().execute("delete from fileChunks where id = ?1", [&source.path])?;
        Ok(())
    })?;
    let error = client.checkpoint(&keys).await.err().context("missing attachment was accepted")?;
    assert!(error.to_string().contains("required backup attachment"));

    let staging = Disk::new()?;
    let (stage_app, stage_host) = staging.open()?;
    let mistyped = BackupHost::new(&stage_host, &transport, Locator::generate(), source.workspace, service.pin);
    let unknown = mistyped
        .preview_restore(activation.successor, &source.words)
        .await
        .err()
        .context("unknown locator was accepted")?;
    assert!(unknown.downcast_ref::<ServiceError>().is_some_and(|error| error.error == "not_found"));
    let restore = BackupHost::new(&stage_host, &transport, Locator::from_kit(&locator)?, source.workspace, service.pin);
    let (_, wrong_words) = UserKeys::create();
    let wrong = restore
        .preview_restore(activation.successor, &wrong_words)
        .await
        .err()
        .context("different owner words were accepted")?;
    assert!(wrong.downcast_ref::<ServiceError>().is_some_and(|error| error.error == "invalid_signature"));
    let no_review = restore
        .restore_checkpoint(activation.successor, &source.words, "Fresh device", checkpoint.checkpoint)
        .await
        .unwrap_err();
    assert!(no_review.to_string().contains("review the signed backup checkpoint"));
    let preview = restore.preview_restore(activation.successor, &source.words).await?;
    let contender_disk = Disk::new()?;
    let (_contender_app, contender_host) = contender_disk.open()?;
    let contender =
        BackupHost::new(&contender_host, &transport, Locator::from_kit(&locator)?, source.workspace, service.pin);
    let busy = contender
        .preview_restore(activation.successor, &source.words)
        .await
        .err()
        .context("competing recovery reserved the checkpoint")?;
    assert!(busy.downcast_ref::<ServiceError>().is_some_and(|error| error.error == "recovery_busy"));
    assert!(preview.can_declare_loss);
    assert_eq!(preview.checkpoint.generation, checkpoint.checkpoint.generation);
    assert_eq!(preview.checkpoint_at, checkpoint.at_ms);
    client.refresh().await?;
    let retired = host.profile().device.id();
    drop(client);
    drop(host);
    drop(app);
    let offline = disk.dir.with_extension("offline");
    std::fs::rename(&disk.dir, &offline)?;
    let changed =
        krnl_sync::backup::format::Reference { generation: preview.checkpoint.generation + 1, ..preview.checkpoint };
    let refused =
        restore.restore_checkpoint(activation.successor, &source.words, "Fresh device", changed).await.unwrap_err();
    assert!(refused.to_string().contains("confirmed backup checkpoint changed"));
    assert!(stage_app.store.read(|read| read.sync_capture_device_v2())?.is_none());
    *transport.truncate_download.lock().unwrap() = true;
    let truncated = restore
        .restore_checkpoint(activation.successor, &source.words, "Fresh device", preview.checkpoint)
        .await
        .unwrap_err();
    assert!(truncated.to_string().contains("checkpoint part"));
    assert!(stage_app.store.read(|read| read.sync_capture_device_v2())?.is_none());
    *transport.lose_reply.lock().unwrap() = Some("/recovery/finalize");
    let lost = restore
        .restore_checkpoint(activation.successor, &source.words, "Fresh device", preview.checkpoint)
        .await
        .unwrap_err();
    assert_eq!(lost.to_string(), "hosted backup transport unavailable");
    assert!(transport.lose_reply.lock().unwrap().is_none());
    assert!(stage_app.store.read(|read| read.sync_capture_device_v2())?.is_none());
    drop(restore);
    drop(stage_host);
    drop(stage_app);

    let (stage_app, stage_host) = staging.open()?;
    let restore = BackupHost::new(&stage_host, &transport, Locator::from_kit(&locator)?, source.workspace, service.pin);
    restore.restore_checkpoint(activation.successor, &source.words, "Fresh device", preview.checkpoint).await?;
    assert!(!stage_host.enrollment().backup_kit_pending(activation.successor)?);
    assert!(stage_host.enrollment().backup_checkpoint_progress()?.2);
    let board =
        stage_app.store.read(|read| read.get(Table::Boards, &source.board))?.context("restored board missing")?;
    assert_eq!(board["name"], json!("Checkpoint name"));
    assert_eq!(query(&stage_app, "boards:load", board_args).await?, expected);
    let restored_me = query(&stage_app, "users:me", json!({})).await?;
    assert_eq!(restored_me["_id"], me["_id"]);
    assert_eq!(restored_me["name"], me["name"]);
    if let Some(historical_member) = &source.historical_member {
        let member = stage_app
            .store
            .read(|read| read.get(Table::Members, historical_member))?
            .context("restored historical member missing")?;
        assert_eq!(member["name"], "Historical Person");
        let state = stage_host.profile().state()?;
        assert_eq!(state.members.len(), 1);
        let expect = state.controls.bootstrap.and_then(|pin| pin.origin).context("restored archive pin missing")?;
        let receipt: storage::BlobImportReceipt = stage_app.store.read(|read| {
            let saved: String = read.conn().query_row(
                "select receipt from sync_blob_import_receipts_v1 where storage = ?1",
                [&source.storage],
                |row| row.get(0),
            )?;
            Ok(serde_json::from_str(&saved)?)
        })?;
        assert_eq!(receipt.origin.archive_sha256, expect.archive_sha256);
        assert_eq!(receipt.origin.importer_plan, expect.importer_plan);
    }
    assert_eq!(
        stage_app.store.read(|read| storage::read_sync_blob_part(read, &source.storage, 0, 32))?,
        b"verified board file"
    );
    assert!(restore.with_authority(|_| -> Result<()> { panic!("new authority ran unreconciled work") }).await.is_err());
    std::fs::rename(&offline, &disk.dir)?;
    let (_old_app, host) = disk.open()?;
    let client = BackupHost::new(&host, &transport, Locator::from_kit(&locator)?, source.workspace, service.pin);
    let refused = client.refresh().await.err().context("superseded authority was served")?;
    assert!(refused.downcast_ref::<ServiceError>().is_some_and(|error| error.error == "invalid_signature"));
    let current = AuthorityPin { epoch: 2, device: stage_host.profile().device.id().0 .0, ..pin };
    assert!(!stage_app.store.read(|read| read.backup_authority_reconciled(current))?);
    let observed = stage_host.enrollment().recovery_fences()?;
    assert!(observed
        .iter()
        .any(|entry| entry.resource == b"run:backup:fixture" && entry.reservation.phase == Phase::Finished));

    host.enrollment().retain_controls(&stage_host.profile().entries()?)?;
    let state = host.profile().state()?;
    assert!(state.live_device(&retired).is_none());
    assert!(crate::sync_control::backup_controls::removed_by_backup_recovery(
        &state,
        retired,
        &host.profile().entries()?
    ));
    let (proof, signature) = host.enrollment().backup_authority_retirement()?;
    let mut altered = proof.clone();
    altered.push(b' ');
    assert!(stage_host.enrollment().reconcile_backup_authority(&altered, &signature).is_err());
    stage_host.enrollment().reconcile_backup_authority(&proof, &signature)?;
    assert!(stage_app.store.read(|read| read.backup_authority_reconciled(current))?);
    restore.with_authority(|_| Ok(())).await?;
    let adopted = stage_app.store.read(|read| read.authority_reservation(current.workspace, b"run:backup:fixture"))?;
    assert!(adopted.is_some_and(|res| res.fence.generation == 1 && res.phase == Phase::Finished));
    Ok(())
}

#[tokio::test]
async fn backup_total_loss_cannot_replace_controls_missing_from_the_checkpoint() -> Result<()> {
    let service = Hosted::start()?;
    let transport = LocalTransport {
        port: service.port,
        lose_reply: Mutex::new(None),
        before_commit: Mutex::new(None),
        truncate_download: Mutex::new(false),
    };
    let disk = Disk::new()?;
    let (_app, host) = disk.open()?;
    let source = source(&host, None)?;
    let locator = Locator::generate();
    let copy = locator.kit_value();
    let client = BackupHost::new(&host, &transport, locator, source.workspace, service.pin);
    let anchor = client.activate(&source.words, vec![]).await?.successor;
    let keys = BackupKeys::generate(&source.words, source.workspace);
    let receipt = client.checkpoint(&keys).await?.context("fixture checkpoint is missing")?;
    let state = host.enrollment().backup_state()?.context("fixture policy is missing")?;
    let mut policy = state.controls.policies.values().next().context("fixture policy is missing")?.clone();
    policy.epoch += 1;
    let next = client.commit_control(Control::SetPolicy { policy, cuts: vec![] }, None).await?;

    let empty = Disk::new()?;
    let (app, staged) = empty.open()?;
    let restore = BackupHost::new(&staged, &transport, Locator::from_kit(&copy)?, source.workspace, service.pin);
    let preview = restore.preview_restore(anchor, &source.words).await?;
    assert_eq!(preview.checkpoint, receipt.checkpoint);
    assert!(!preview.can_declare_loss);
    use crate::backup_host::recovered_copy::{RecoveredCopy, SnapshotRead};
    let verified = restore.read_only_checkpoint(anchor, &source.words, preview.checkpoint).await?;
    let recovered = RecoveredCopy::open(&empty.dir, verified, &source.words)?;
    let workspace = recovered.info.workspace_id.clone();
    assert_eq!(recovered.info.checkpoint_at, preview.checkpoint_at);
    let plan =
        recovered.read(SnapshotRead::Query { path: "exports:plan".into(), args: json!({"workspaceId":workspace}) })?;
    assert!(plan["tables"].as_array().unwrap().contains(&json!("boards")));
    let boards = recovered.read(SnapshotRead::Query {
        path: "exports:page".into(),
        args: json!({"workspaceId":workspace,"table":"boards", "cursor":null}),
    })?;
    assert!(boards["rows"].as_array().unwrap().iter().any(|row| row["_id"] == source.board));
    let files = recovered.read(SnapshotRead::Files)?;
    assert_eq!(files[0]["storageId"], source.storage);
    let part = recovered.read(SnapshotRead::Part { storage_id: source.storage.clone(), offset: 0 })?;
    assert_eq!(part, json!({"data":"dmVyaWZpZWQgYm9hcmQgZmlsZQ==","done":true}));
    assert!(recovered.read(SnapshotRead::Part { storage_id: "some-other-file".into(), offset: 0 }).is_err());
    assert!(recovered
        .read(SnapshotRead::Query { path: "exports:plan".into(), args: json!({"workspaceId":"other-workspace"}) })
        .is_err());
    let error = restore.restore_checkpoint(anchor, &source.words, "Replacement", preview.checkpoint).await.unwrap_err();
    assert!(error.to_string().contains("behind the witnessed"));
    assert_eq!(client.refresh().await?.context("old authority was replaced")?.receipt(), &next);
    assert!(app.store.read(|read| read.sync_capture_device_v2())?.is_none());
    Ok(())
}

#[tokio::test]
async fn backup_hosted_can_enable_after_lost_owner_device_removal() -> Result<()> {
    let service = Hosted::start()?;
    let transport = LocalTransport {
        port: service.port,
        lose_reply: Mutex::new(None),
        before_commit: Mutex::new(None),
        truncate_download: Mutex::new(false),
    };
    let disk = Disk::new()?;
    let (app, host) = disk.open()?;
    let source = source(&host, None)?;
    let peer_root = DeviceRoot::generate();
    let peer = krnl_identity::DeviceKeys::from_root(peer_root);
    let state = host.profile().state()?;
    let following = state.follow_all(&host.profile().device, now_ms());
    let mut log = following.merges;
    log.push(SignedEntry::sign(
        Some(source.workspace),
        following.parents,
        now_ms(),
        &krnl_identity::Body::EnrolDevice {
            device: krnl_identity::SignedCard::new(&peer, UserKeys::from_words(&source.words).id(), "Lost device"),
        },
        &host.profile().device,
    ));
    host.enrollment().retain_controls(&log)?;
    assert!(host.profile().state()?.live_device(&peer.id()).is_some());

    let locator = Locator::generate();
    let copy = locator.kit_value();
    let client = BackupHost::new(&host, &transport, locator, source.workspace, service.pin);
    assert!(client.activate(&source.words, vec![]).await.is_err());
    host.revoke_shared_device(&app.identity, peer.id())?;
    assert!(host.profile().state()?.live_device(&peer.id()).is_none());
    let activation = client.activate(&source.words, vec![]).await?;
    let keys = BackupKeys::generate(&source.words, source.workspace);
    let point = client.checkpoint(&keys).await?.context("backup checkpoint is missing")?;
    let staging = Disk::new()?;
    let (restored, staging_host) = staging.open()?;
    let recovery = BackupHost::new(&staging_host, &transport, Locator::from_kit(&copy)?, source.workspace, service.pin);
    let preview = recovery.preview_restore(activation.successor, &source.words).await?;
    assert_eq!(preview.checkpoint, point.checkpoint);
    recovery.restore_checkpoint(activation.successor, &source.words, "Replacement", preview.checkpoint).await?;
    let board_args = json!({"boardId": source.board});
    assert_eq!(
        query(&restored, "boards:load", board_args.clone()).await?,
        query(&app, "boards:load", board_args).await?
    );
    assert!(staging_host.profile().state()?.live_device(&peer.id()).is_none());
    Ok(())
}

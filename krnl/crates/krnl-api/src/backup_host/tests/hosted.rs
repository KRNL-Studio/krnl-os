use std::io::{BufRead, BufReader};
use std::net::Ipv4Addr;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;

use krnl_core::sync_types::{Feature, Place, Scope, TypedRowId, FORMAT};
use krnl_identity::{replay, Bootstrap, ControlRecord, ScopePolicy, ScopeRight, SignedEntry};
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

struct LocalTransport {
    port: u16,
    lose_reply: Mutex<Option<&'static str>>,
}

impl Transport for &LocalTransport {
    async fn send(&self, request: HttpRequest) -> Result<HttpResponse> {
        let lose = { self.lose_reply.lock().unwrap().is_some_and(|path| request.path.ends_with(path)) };
        let socket = tokio::net::TcpStream::connect((Ipv4Addr::LOCALHOST, self.port)).await?;
        let received = transport::exchange(socket, "127.0.0.1", request).await?;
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
}

fn source(host: &SyncHost) -> Result<Source> {
    let profile = host.profile();
    let data = b"verified board file";
    let path = crate::storage::new_path();
    let (workspace_row, user, board, storage, mut ids) = profile.store.write(|write| {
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
        let ids = [(Table::Workspaces, &workspace), (Table::Users, &user)]
            .into_iter()
            .map(|(table, id)| TypedRowId::new(table, id.to_owned()))
            .collect::<Result<Vec<_>, _>>()?;
        Ok((workspace, user, board, storage, ids))
    })?;
    let words = profile.create_workspace("Restored workspace", "Owner", "Old device", None, Some(&workspace_row))?;
    let owner = UserKeys::from_words(&words);
    let workspace = profile.workspace()?.context("fixture is not pinned")?;
    ids.sort();
    let (legacy_head, page) = profile.store.read(|read| {
        let mut rows = Vec::new();
        for row in ids {
            rows.push(
                read.baseline_row_v2(row, BaselineOriginV2::Legacy, |_| true)?.context("fixture row disappeared")?,
            );
        }
        Ok((read.baseline_legacy_head_v2()?, BaselinePageV2::new(0, rows)))
    })?;
    let workspace_id = TypedRowId::new(Table::Workspaces, workspace_row.clone())?;
    let manifest = BaselineManifestV2::new(workspace_id.clone(), None, vec![page.digest(sha)?]);
    let scope = Scope { workspace: workspace_id, place: Place::Workspace, feature: Feature::Boards, epoch: 1 };
    let mut log = profile.entries()?;
    for change in [
        Control::Bootstrap(Bootstrap {
            workspace_row,
            origin: None,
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

    Ok(Source { workspace, words, board, storage, path })
}

async fn board_read(app: &Arc<App>, board: &str) -> Result<serde_json::Value> {
    let result = crate::sync_host::dispatch_rpc(
        app.clone(),
        app.identity.clone(),
        json!({"calls": [{"kind": "query", "path": "boards:load", "args": {"boardId": board}}]}),
    )
    .await;
    let result = &result["results"][0];
    ensure!(result["status"] == "success", "the normal board query failed: {result}");
    let mut board = result["value"].as_object().context("the normal board query had no data")?.clone();
    // The app creates a local membership handle for the same restored principal.
    ensure!(board.remove("me").is_some(), "the normal board query did not identify the owner");
    Ok(serde_json::Value::Object(board))
}

#[tokio::test]
async fn backup_hosted_resume_and_restore_admitted_attachment() -> Result<()> {
    let service = Hosted::start()?;
    let transport = LocalTransport { port: service.port, lose_reply: Mutex::new(None) };
    let disk = Disk::new()?;
    let (app, host) = disk.open()?;
    let source = source(&host)?;
    let locator = Locator::generate().kit_value();
    let client = BackupHost::new(&host, &transport, Locator::from_kit(&locator)?, source.workspace, service.pin);
    let activation = client.activate(&source.words, vec![]).await?;
    let keys = BackupKeys::generate(&source.words, source.workspace);
    app.store.write(|write| write.patch(Table::Boards, &source.board, fields(json!({"name":"Checkpoint name"}))))?;
    let expected = board_read(&app, &source.board).await?;
    *transport.lose_reply.lock().unwrap() = Some("/checkpoint/commit");
    assert!(client.checkpoint(&keys).await.is_err());
    assert!(host.enrollment().pending_backup_upload()?.is_some());
    drop(client);
    drop(host);
    drop(app);

    let (app, host) = disk.open()?;
    let client = BackupHost::new(&host, &transport, Locator::from_kit(&locator)?, source.workspace, service.pin);
    let checkpoint = client.checkpoint(&keys).await?.context("upload did not resume")?;
    assert_eq!(checkpoint.checkpoint.generation, 1);
    assert!(host.enrollment().pending_backup_upload()?.is_none());
    app.store.write(|write| {
        write.conn().execute("delete from fileChunks where id = ?1", [&source.path])?;
        Ok(())
    })?;
    let error = client.checkpoint(&keys).await.err().context("missing attachment was accepted")?;
    assert!(error.to_string().contains("required backup attachment"));

    let staging = Disk::new()?;
    let (stage_app, stage_host) = staging.open()?;
    let restore = BackupHost::new(&stage_host, &transport, Locator::from_kit(&locator)?, source.workspace, service.pin);
    let (_, wrong_words) = UserKeys::create();
    let wrong = restore.restore_into_stage(activation.successor, &wrong_words, "Fresh device").await.unwrap_err();
    assert!(wrong.downcast_ref::<ServiceError>().is_some_and(|error| error.error == "invalid_signature"));
    *transport.lose_reply.lock().unwrap() = Some("/recovery/finalize");
    let lost = restore.restore_into_stage(activation.successor, &source.words, "Fresh device").await.unwrap_err();
    assert_eq!(lost.to_string(), "hosted backup transport unavailable");
    assert!(transport.lose_reply.lock().unwrap().is_none());
    assert!(stage_app.store.read(|read| read.sync_capture_device_v2())?.is_none());
    drop(restore);
    drop(stage_host);
    drop(stage_app);

    let (stage_app, stage_host) = staging.open()?;
    let restore = BackupHost::new(&stage_host, &transport, Locator::from_kit(&locator)?, source.workspace, service.pin);
    restore.restore_into_stage(activation.successor, &source.words, "Fresh device").await?;
    let board =
        stage_app.store.read(|read| read.get(Table::Boards, &source.board))?.context("restored board missing")?;
    assert_eq!(board["name"], json!("Checkpoint name"));
    assert_eq!(board_read(&stage_app, &source.board).await?, expected);
    assert_eq!(
        stage_app.store.read(|read| storage::read_sync_blob_part(read, &source.storage, 0, 32))?,
        b"verified board file"
    );
    assert!(restore.with_authority(|_| -> Result<()> { panic!("new authority ran unreconciled work") }).await.is_err());
    assert!(client.refresh().await.is_err());
    Ok(())
}

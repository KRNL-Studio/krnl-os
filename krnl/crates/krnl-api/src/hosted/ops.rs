//! Prune through the running core's writer. Reclaim space separately with the core stopped.

use std::net::SocketAddr;
use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, Instant};

use anyhow::{ensure, Context, Result};
use axum::extract::{ConnectInfo, Request, State};
use axum::http::{header, StatusCode};
use axum::response::Response;
use axum::Extension;
use bytes::Bytes;
use http_body_util::{BodyExt, Full, Limited};
use hyper::client::conn::http1;
use hyper_util::rt::TokioIo;
use krnl_store::{PrunedOpsBatch, Store};
use serde_json::json;
use tokio::net::TcpStream;
use tokio::time::timeout;

use crate::{json_answer, App};

pub(crate) const ADMIN_PRUNE_OPS: &str = "/api/admin/prune-ops";

impl App {
    /// Backfill after the listener binds. Until then the old journal remains available for reads.
    pub fn start_legacy_history_backfill(self: &Arc<Self>) {
        let app = self.clone();
        self.shutdown.track(tokio::spawn(async move {
            let start = Instant::now();
            let mut batches = 0;
            while !app.shutdown.is_set() {
                let worker = app.clone();
                let result = tokio::task::spawn_blocking(move || -> Result<Option<bool>> {
                    let _work = worker.shutdown.blocking_work();
                    let Some(_permit) = worker.shutdown.write_permit() else { return Ok(Some(false)) };
                    let _transition = worker.fence.transition.lock().unwrap_or_else(|e| e.into_inner());
                    if !worker.store.legacy_history_pending()? {
                        return Ok(Some(false));
                    }
                    let Ok(_maintenance) = worker.backup_or_prune.try_lock() else { return Ok(None) };
                    if worker.read_only() {
                        return Ok(None);
                    }
                    worker.store.backfill_legacy_history_batch().map(Some)
                })
                .await;
                match result {
                    Ok(Ok(Some(true))) => {
                        batches += 1;
                        tokio::task::yield_now().await;
                    }
                    Ok(Ok(Some(false))) => {
                        if batches != 0 && !app.shutdown.is_set() {
                            tracing::info!(
                                batches,
                                elapsed_ms = start.elapsed().as_millis(),
                                "legacy history backfill complete"
                            );
                        }
                        break;
                    }
                    Ok(Ok(None)) => tokio::select! {
                        () = app.shutdown.signaled() => break,
                        () = tokio::time::sleep(Duration::from_secs(1)) => {}
                    },
                    other => {
                        tracing::error!("could not backfill legacy history: {other:?}");
                        break;
                    }
                }
            }
        }));
    }
}

pub(crate) async fn admin_prune_ops(
    State(app): State<Arc<App>>,
    peer: Option<Extension<ConnectInfo<SocketAddr>>>,
    req: Request,
) -> Response {
    if !peer.is_some_and(|Extension(ConnectInfo(peer))| peer.ip().to_canonical().is_loopback()) {
        return crate::no_route();
    }
    if !crate::functions::bearer_token(req.headers()).is_some_and(|token| app.remote_auth.is_admin_token(&token)) {
        return json_answer(StatusCode::UNAUTHORIZED, json!({ "error": "unauthenticated" }));
    }
    match tokio::task::spawn_blocking(move || -> Result<Response> {
        let _work = app.shutdown.blocking_work();
        let Some(_permit) = app.shutdown.write_permit() else {
            return Ok(prune_unavailable("the core is stopping"));
        };
        let _transition = app.fence.transition.lock().unwrap_or_else(|e| e.into_inner());
        if app.read_only() {
            return Ok(super::fenced());
        }
        let Ok(_maintenance) = app.backup_or_prune.try_lock() else {
            return Ok(prune_unavailable("a backup or another pruning request is running"));
        };
        if app.store.records_legacy_ops() {
            return Ok(prune_unavailable("this workspace needs the full legacy journal"));
        }
        if app.store.legacy_history_pending()? {
            return Ok(prune_unavailable("legacy history backfill is still running"));
        }
        Ok(json_answer(StatusCode::OK, json!(app.store.prune_legacy_ops_batch()?)))
    })
    .await
    {
        Ok(Ok(response)) => response,
        other => {
            tracing::error!("could not prune legacy ops: {other:?}");
            json_answer(StatusCode::INTERNAL_SERVER_ERROR, json!({ "error": "server" }))
        }
    }
}

fn prune_unavailable(reason: &str) -> Response {
    json_answer(StatusCode::SERVICE_UNAVAILABLE, json!({ "error": reason }))
}

pub fn log_prune_progress(before: u64, deleted: u64) {
    if deleted / 10_000 > before / 10_000 {
        tracing::info!(deleted, "legacy operations pruned");
    }
}

/// Send one batch at a time over loopback. If interrupted, a rerun skips rows already deleted.
pub async fn prune_ops(addr: SocketAddr, host: &str, token: &str) -> Result<u64> {
    ensure!(addr.ip().is_loopback() && addr.port() != 0, "prune-ops needs the running core's loopback address");
    crate::remote_auth::check_token_syntax(token, "KRNL_ADMIN_TOKEN")?;
    let auth = format!("Bearer {token}");
    let budget = Duration::from_secs(60);
    let (mut sender, connection) = timeout(budget, async {
        let tcp = TcpStream::connect(addr).await.with_context(|| format!("connecting to {addr}"))?;
        Ok::<_, anyhow::Error>(http1::handshake(TokioIo::new(tcp)).await?)
    })
    .await??;
    tokio::spawn(connection);

    let mut deleted = 0;
    loop {
        let req = hyper::Request::post(ADMIN_PRUNE_OPS)
            .header(header::HOST, host)
            .header(header::AUTHORIZATION, &auth)
            .body(Full::new(Bytes::new()))?;
        let batch: PrunedOpsBatch = timeout(budget, async {
            let res = sender.send_request(req).await?;
            let status = res.status();
            let body = Limited::new(res.into_body(), 1024).collect().await.map_err(anyhow::Error::msg)?;
            ensure!(
                status.is_success(),
                "prune-ops refused (HTTP {status}): {}",
                String::from_utf8_lossy(&body.to_bytes())
            );
            Ok::<_, anyhow::Error>(serde_json::from_slice(&body.to_bytes())?)
        })
        .await??;
        log_prune_progress(deleted, deleted + batch.deleted as u64);
        if batch.deleted == 0 {
            return Ok(deleted);
        }
        deleted += batch.deleted as u64;
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

/// Repack the encrypted file under the same process lock the running core holds.
pub fn vacuum_workspace(db: &Path, key: &[u8; 32]) -> Result<(u64, u64)> {
    use crate::snapshot;

    let (db, lock) = snapshot::lock_destination(db)?;
    ensure!(!krnl_keys::database_is_new(&db)?, "no workspace database at {}", db.display());
    let dir = db.parent().context("the database has no parent directory")?;
    let conn = snapshot::open_keyed(&db, key, snapshot::read_write())?;
    conn.execute_batch("pragma synchronous = FULL; pragma main.cache_size = -8192; pragma temp_store = memory;")?;
    snapshot::checkpoint_checked(&conn)?;
    let before = db.metadata()?.len();
    check_compaction_space(dir, before, snapshot::available_bytes(dir))?;
    let staged = snapshot::private_file(&db, "compacting")?;
    let placed = (|| -> Result<u64> {
        conn.execute("vacuum into ?1", [staged.to_str().context("the staged path is not UTF-8")?])?;
        drop(conn);
        std::fs::File::open(&staged)?.sync_all()?;
        let installed = snapshot::install(&db, &staged, key, true)?;
        let _lock = match Store::try_open_locked(lock, &db, key) {
            Ok(store) => store.into_lock(),
            Err((_lock, err)) => {
                installed.roll_back();
                return Err(err.context("the compacted file could not be opened as a workspace, so it was rolled back"));
            }
        };
        if let Some(old) = installed.commit()? {
            std::fs::remove_file(&old).with_context(|| format!("removing {}", old.display()))?;
            snapshot::sync_dir(dir)?;
        }
        Ok(db.metadata()?.len())
    })();
    if placed.is_err() {
        snapshot::remove_with_sidecars(&staged);
    }
    Ok((before, placed?))
}

fn check_compaction_space(dir: &Path, before: u64, free: Option<u64>) -> Result<()> {
    if let Some(free) = free {
        // The staged file and a rollback copy where a hard link cannot be made.
        let need = before.saturating_mul(2).saturating_add(64 * 1024 * 1024);
        ensure!(free >= need, "{} has {free} bytes free, compaction needs {need}", dir.display());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::functions::{fields, world::World};
    use crate::remote_auth::RemoteAuth;
    use krnl_core::Table;
    use krnl_store::test_support::test_dir;

    #[test]
    fn vacuum_checks_free_space_for_the_staged_file_and_rollback_copy() {
        let before = 700 * 1024 * 1024;
        let need = 2 * before + 64 * 1024 * 1024;
        let path = Path::new("/fixture");
        let error = check_compaction_space(path, before, Some(need - 1)).unwrap_err().to_string();
        assert!(error.contains(&format!("compaction needs {need}")));
        check_compaction_space(path, before, Some(need)).unwrap();
    }

    #[test]
    fn vacuum_preserves_the_file_for_a_wrong_key_and_an_interrupted_import() {
        let dir = test_dir("vacuum-refused-");
        let db = dir.path().join("workspace.db");
        let key = [6; 32];
        drop(Store::open(&db, &key).unwrap());
        let before = std::fs::read(&db).unwrap();
        assert!(vacuum_workspace(&db, &[7; 32]).is_err());
        assert_eq!(std::fs::read(&db).unwrap(), before);
        let marker = crate::snapshot::import_sentinel(&db);
        std::fs::write(&marker, b"{}").unwrap();
        let error = vacuum_workspace(&db, &key).unwrap_err().to_string();
        assert!(error.contains("was interrupted"), "{error}");
        assert_eq!(std::fs::read(&db).unwrap(), before);
        assert_eq!(std::fs::read(&marker).unwrap(), b"{}");
    }

    #[test]
    fn vacuum_rolls_back_if_the_compacted_file_cannot_open_as_a_workspace() {
        let dir = test_dir("vacuum-rollback-");
        let db = dir.path().join("workspace.db");
        let key = [6; 32];
        let store = Store::open(&db, &key).unwrap();
        store
            .write(|w| {
                w.conn().execute("insert into migrations values ('future/unknown', 1)", [])?;
                Ok(())
            })
            .unwrap();
        drop(store);
        let before = std::fs::read(&db).unwrap();
        let file_names = || {
            std::fs::read_dir(dir.path())
                .unwrap()
                .map(|e| e.unwrap().file_name())
                .collect::<std::collections::BTreeSet<_>>()
        };
        let existing = file_names();
        let error = vacuum_workspace(&db, &key).unwrap_err();
        assert!(format!("{error:#}").contains("future/unknown"), "{error:#}");
        assert!(error.to_string().contains("rolled back"), "{error:#}");
        assert_eq!(std::fs::read(&db).unwrap(), before);
        assert_eq!(file_names(), existing);
    }

    #[tokio::test]
    async fn only_the_local_operator_can_prune_through_the_live_writer() {
        const ADMIN: &str = "fixture-admin-token-for-legacy-ops-pruning";
        const MEMBER: &str = "fixture-member-token-for-legacy-ops-pruning";

        let mut world = World::new("hosted-prune-live");
        let message = world.put(Table::Messages, json!({"workspaceId":world.ws,"body":"x".repeat(100_000)}));
        let app = Arc::get_mut(&mut world.app).unwrap();
        app.store.stop_recording_legacy_ops().unwrap();
        app.install_remote_auth(
            RemoteAuth::tokens(
                &json!([{"token":MEMBER,"email":"ops@fixture.test","admin":true}]).to_string(),
                Some(ADMIN),
            )
            .unwrap(),
        );
        app.set_allowed_hosts(vec!["hosted.test".into()]);
        app.install_maintenance([6; 32]).unwrap();

        let (port, server) = crate::serve(world.app.clone(), 0).await.unwrap();
        let addr = ([127, 0, 0, 1], port).into();
        assert!(prune_ops(addr, "hosted.test", MEMBER).await.unwrap_err().to_string().contains("401"));
        assert!(prune_ops(addr, "other.test", ADMIN).await.unwrap_err().to_string().contains("403"));
        assert!(vacuum_workspace(world.app.store.path(), &[6; 32]).is_err());
        world.app.set_read_only(true).unwrap();
        assert!(prune_ops(addr, "hosted.test", ADMIN).await.unwrap_err().to_string().contains("503"));
        world.app.set_read_only(false).unwrap();
        let (started, running) = tokio::sync::oneshot::channel();
        let (release, finished) = tokio::sync::oneshot::channel();
        let backup_app = world.app.clone();
        let backup = tokio::task::spawn_blocking(move || {
            let _backup = backup_app.backup_or_prune.lock().unwrap();
            started.send(()).unwrap();
            finished.blocking_recv().unwrap();
        });
        running.await.unwrap();
        let refused = prune_ops(addr, "hosted.test", ADMIN).await.unwrap_err().to_string();
        assert!(refused.contains("503") && refused.contains("backup"), "{refused}");
        release.send(()).unwrap();
        backup.await.unwrap();
        assert!(prune_ops(addr, "hosted.test", ADMIN).await.unwrap() > 0);
        assert_eq!(prune_ops(addr, "hosted.test", ADMIN).await.unwrap(), 0);
        world
            .app
            .store
            .write(|w| w.patch(Table::Messages, &message, fields(json!({"body":"still writable"}))))
            .unwrap();
        assert_eq!(
            world.app.store.read(|r| r.get_field(Table::Messages, &message, "body")).unwrap(),
            Some(json!("still writable"))
        );
        let path = world.app.store.path().to_owned();
        world.app.begin_shutdown();
        let request = Request::builder()
            .header(header::AUTHORIZATION, format!("Bearer {ADMIN}"))
            .body(axum::body::Body::empty())
            .unwrap();
        let response = admin_prune_ops(State(world.app.clone()), Some(Extension(ConnectInfo(addr))), request).await;
        assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
        server.await.unwrap();
        assert!(world.app.finish_shutdown(tokio::time::Instant::now() + Duration::from_secs(5)).await.is_empty());
        let dir = world._dir.take();
        drop(world);
        let (before, after) = vacuum_workspace(&path, &[6; 32]).unwrap();
        assert!(after < before);
        use krnl_store::rusqlite::{Connection, OpenFlags};
        let plain = Connection::open_with_flags(&path, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
        assert!(plain.query_row("select count(*) from sqlite_master", [], |r| r.get::<_, u64>(0)).is_err());
        drop(plain);
        let store = Store::open(&path, &[6; 32]).unwrap();
        assert_eq!(
            store.read(|r| r.get_field(Table::Messages, &message, "body")).unwrap(),
            Some(json!("still writable"))
        );
        drop((store, dir));
    }
}

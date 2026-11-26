//! Prune through the running core's writer. Reclaim space separately with the core stopped.

use std::net::SocketAddr;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use anyhow::{ensure, Context, Result};
use axum::extract::{ConnectInfo, Request, State};
use axum::http::{header, StatusCode};
use axum::response::Response;
use axum::Extension;
use bytes::Bytes;
use http_body_util::{BodyExt, Full, Limited};
use hyper::client::conn::http1;
use hyper_util::rt::TokioIo;
use krnl_store::PrunedOpsBatch;
use serde_json::json;
use tokio::net::TcpStream;
use tokio::time::timeout;

use crate::{json_answer, App};

pub(crate) const ADMIN_PRUNE_OPS: &str = "/api/admin/prune-ops";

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
    match tokio::task::spawn_blocking(move || {
        let _transition = app.fence.transition.lock().unwrap_or_else(|e| e.into_inner());
        if app.read_only() {
            return Ok(None);
        }
        app.store.prune_legacy_ops_batch().map(Some)
    })
    .await
    {
        Ok(Ok(Some(batch))) => json_answer(StatusCode::OK, json!(batch)),
        Ok(Ok(None)) => super::fenced(),
        other => {
            tracing::error!("could not prune legacy ops: {other:?}");
            json_answer(StatusCode::INTERNAL_SERVER_ERROR, json!({ "error": "server" }))
        }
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
            ensure!(res.status().is_success(), "prune-ops refused (HTTP {})", res.status());
            let body = Limited::new(res.into_body(), 1024).collect().await.map_err(anyhow::Error::msg)?;
            Ok::<_, anyhow::Error>(serde_json::from_slice(&body.to_bytes())?)
        })
        .await??;
        if batch.deleted == 0 {
            return Ok(deleted);
        }
        deleted += batch.deleted as u64;
    }
}

/// Repack the encrypted file under the same process lock the running core holds.
pub fn vacuum_workspace(db: &Path, key: &[u8; 32]) -> Result<(u64, u64)> {
    use crate::snapshot;

    let (db, _lock) = snapshot::lock_destination(db)?;
    ensure!(!krnl_keys::database_is_new(&db)?, "no workspace database at {}", db.display());
    let dir = db.parent().context("the database has no parent directory")?;
    let conn = snapshot::open_keyed(&db, key, snapshot::read_write())?;
    conn.execute_batch("pragma synchronous = FULL; pragma main.cache_size = -8192; pragma temp_store = memory;")?;
    snapshot::checkpoint_checked(&conn)?;
    let before = db.metadata()?.len();
    if let Some(free) = snapshot::available_bytes(dir) {
        // The staged file and a rollback copy where a hard link cannot be made.
        let need = before.saturating_mul(2).saturating_add(64 * 1024 * 1024);
        ensure!(free >= need, "{} has {free} bytes free; compaction needs {need}", dir.display());
    }
    let staged = snapshot::private_file(&db, "compacting")?;
    let placed = (|| -> Result<u64> {
        conn.execute("vacuum into ?1", [staged.to_str().context("the staged path is not UTF-8")?])?;
        drop(conn);
        let after = snapshot::check(&staged, key)?.bytes;
        std::fs::File::open(&staged)?.sync_all()?;
        if let Some(old) = snapshot::install(&db, &staged, key, true)?.commit()? {
            std::fs::remove_file(&old).with_context(|| format!("removing {}", old.display()))?;
            snapshot::sync_dir(dir)?;
        }
        Ok(after)
    })();
    if placed.is_err() {
        std::fs::remove_file(&staged).ok();
    }
    Ok((before, placed?))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::functions::{fields, world::World};
    use crate::remote_auth::RemoteAuth;
    use krnl_core::Table;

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
        server.await.unwrap();
        assert!(world.app.finish_shutdown(tokio::time::Instant::now() + Duration::from_secs(5)).await.is_empty());
        let dir = world._dir.take();
        drop(world);
        let (before, after) = vacuum_workspace(&path, &[6; 32]).unwrap();
        assert!(after < before);
        let store = krnl_store::Store::open(&path, &[6; 32]).unwrap();
        assert_eq!(
            store.read(|r| r.get_field(Table::Messages, &message, "body")).unwrap(),
            Some(json!("still writable"))
        );
        drop((store, dir));
    }
}

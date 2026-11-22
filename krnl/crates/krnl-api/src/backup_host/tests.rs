use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

use anyhow::Result;
use krnl_core::{new_id, Table};
use krnl_identity::crypto::{random32, SignSecret};
use krnl_identity::DeviceRoot;
use krnl_store::Store;
use krnl_sync::backup::client::{HttpRequest, HttpResponse, Method};
use krnl_sync::backup::format::Hex;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

use super::*;

mod hosted;
use crate::{App, Identity};

#[derive(Default)]
struct CountingTransport(AtomicUsize);

impl Transport for &CountingTransport {
    async fn send(&self, _: HttpRequest) -> Result<HttpResponse> {
        self.0.fetch_add(1, Ordering::SeqCst);
        anyhow::bail!("unexpected network request")
    }
}

#[tokio::test]
async fn backup_off_never_calls_transport() -> Result<()> {
    let dir = std::env::temp_dir().join(format!("krnl-backup-host-{}", new_id(Table::Users)));
    std::fs::create_dir_all(&dir)?;
    let store = Store::open(&dir.join("app.db"), &random32())?;
    let identity = Identity {
        token_identifier: format!("local|{}", store.device()),
        name: "Backup Test".into(),
        email: String::new(),
    };
    let app = Arc::new(App::with_sync(store, identity, None, &dir.join("sync"), DeviceRoot::generate())?);
    let sync = SyncHost::prepare(&app)?;
    let transport = CountingTransport::default();
    let pin = SignSecret::from_seed(&random32()).public();
    let workspace = WorkspaceId(Hash32(*random32()));
    let (_, words) = UserKeys::create();
    let host = BackupHost::new(&sync, &transport, Locator::generate(), workspace, pin);
    assert!(host.refresh().await?.is_none());
    assert!(host.checkpoint(&BackupKeys::generate(&words, workspace)).await?.is_none());
    assert_eq!(transport.0.load(Ordering::SeqCst), 0);
    Ok(())
}

async fn response(wire: &'static str, limit: usize) -> Result<HttpResponse> {
    let (client, mut server) = tokio::io::duplex(8192);
    let request_id = Hex(random32()[..16].try_into()?);
    let signature = Hex([*random32(), *random32()].concat().try_into().unwrap());
    let path = format!("/api/backup/v1/{}/upload/{}/0", hex::encode(*random32()), hex::encode(request_id.0));
    let expected_path = path.clone();
    let task = tokio::spawn(async move {
        let mut request = Vec::new();
        loop {
            request.push(server.read_u8().await?);
            if request.ends_with(b"\r\n\r\n") {
                break;
            }
        }
        let headers = String::from_utf8(request)?;
        assert!(headers.starts_with(&format!("PUT {expected_path} HTTP/1.1\r\n")));
        assert!(headers.contains("host: test.invalid\r\n"));
        assert!(headers.contains("content-type: application/octet-stream\r\n"));
        assert!(headers.contains(&format!("x-krnl-backup-request-id: {}\r\n", hex::encode(request_id.0))));
        assert!(headers.contains(&format!("x-krnl-backup-signature: {}\r\n", hex::encode(signature.0))));
        assert!(!headers.contains("cookie:"));
        assert!(!headers.contains("authorization:"));
        let mut part = [0; 3];
        server.read_exact(&mut part).await?;
        assert_eq!(&part, b"abc");
        server.write_all(wire.as_bytes()).await?;
        Ok::<_, anyhow::Error>(())
    });
    let received = transport::exchange(
        client,
        "test.invalid",
        HttpRequest {
            method: Method::Put,
            path: path.into(),
            content_type: "application/octet-stream",
            part_signature: Some((request_id, signature)),
            body: b"abc".to_vec(),
            response_limit: limit,
        },
    )
    .await;
    task.await??;
    received
}

#[tokio::test]
async fn backup_transport_bounds_declared_and_streamed_responses() -> Result<()> {
    let reply = response("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 2\r\n\r\n{}", 2).await?;
    assert_eq!(reply.status, 200);
    assert_eq!(reply.content_type, "application/json");
    assert_eq!(reply.body, b"{}");
    let oversized = response("HTTP/1.1 200 OK\r\nContent-Length: 3\r\n\r\n123", 2).await;
    assert_eq!(oversized.err().unwrap().to_string(), "backup response too large");
    let chunked =
        response("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n2\r\n12\r\n1\r\n3\r\n0\r\n\r\n", 2).await;
    assert_eq!(chunked.err().unwrap().to_string(), "backup response too large");
    Ok(())
}

#[tokio::test]
async fn backup_transport_refuses_redirect_and_truncated_response() -> Result<()> {
    let redirect =
        response("HTTP/1.1 302 Found\r\nLocation: https://test.invalid/elsewhere\r\nContent-Length: 0\r\n\r\n", 2)
            .await;
    assert_eq!(redirect.err().unwrap().to_string(), "hosted backup returned a redirect");
    let truncated = response("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n1", 2).await;
    assert!(truncated.is_err());
    Ok(())
}

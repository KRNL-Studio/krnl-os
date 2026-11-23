use super::*;
use axum::body::{to_bytes, Bytes};
use sha2::{Digest, Sha256};

async fn http(app: &Arc<App>, method: &str, path: &str, key: Option<&str>, body: Vec<u8>) -> Bytes {
    let mut request = Request::builder()
        .method(method)
        .uri(path)
        .header(header::HOST, "127.0.0.1:0")
        .header(header::AUTHORIZATION, format!("Bearer {}", app.token));
    if let Some(key) = key {
        request = request.header("x-atlas-upload-key", key);
    }
    let response = crate::router(app.clone()).oneshot(request.body(Body::from(body)).unwrap()).await.unwrap();
    let status = response.status();
    let bytes = to_bytes(response.into_body(), 21 * 1024 * 1024).await.unwrap();
    assert_eq!(status, StatusCode::OK, "{method} {path}: {}", String::from_utf8_lossy(&bytes));
    bytes
}

async fn upload(app: &Arc<App>, doc: &str, bytes: &[u8]) -> String {
    let start = json!({"docId":doc,"name":"rehearsal.bin","contentType":"application/octet-stream",
                      "size":bytes.len(),"sha256":hex::encode(Sha256::digest(bytes))});
    let start: Value = serde_json::from_slice(
        &http(app, "POST", "/api/attachments/start", None, start.to_string().into_bytes()).await,
    )
    .unwrap();
    let id = start["uploadId"].as_str().unwrap();
    let key = start["uploadKey"].as_str().unwrap();
    for (index, chunk) in bytes.chunks(start["chunkBytes"].as_u64().unwrap() as usize).enumerate() {
        http(app, "PUT", &format!("/api/attachments/{id}/chunk/{index}"), Some(key), chunk.to_vec()).await;
    }
    let finish: Value = serde_json::from_slice(
        &http(app, "POST", &format!("/api/attachments/{id}/finish"), Some(key), Vec::new()).await,
    )
    .unwrap();
    finish["storageId"].as_str().unwrap().to_owned()
}

fn accepted_manifest(host: &SyncHost, app: &App, scope: &Scope, storage: &str, size: usize) {
    let claim = app
        .store
        .read(|r| {
            let claims = crate::functions::files_access::claims_of(r, storage)?;
            let [row] = claims.doc_media.as_slice() else { anyhow::bail!("expected one replicated document claim") };
            TypedRowId::new(Table::DocMedia, row["_id"].as_str().unwrap().to_owned())
        })
        .unwrap();
    let id = TypedRowId::new(Table::Storage, storage.to_owned()).unwrap();
    let manifest = host.sync.verified_attachment(&id, &claim, scope).unwrap().unwrap();
    assert_eq!(manifest.body.size, size as u64);
    assert!(app.store.read(|r| r.get(Table::Storage, storage)).unwrap().is_none());
}

async fn downloaded(app: &Arc<App>, host: &Arc<SyncHost>, source: &EndpointAddr, storage: &str) -> Bytes {
    let path = tokio::time::timeout(SYNC_WAIT, async {
        loop {
            host.pull_with_imported_files(source.clone()).await.unwrap();
            let file = call(app, "query", "filesAccess:read", json!({"storageId":storage})).await;
            if let Some(url) = file["value"]["url"].as_str() {
                return url[url.find("/api/").unwrap()..].to_owned();
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("native background pulls did not publish the signed attachment's bytes within five minutes");
    http(app, "GET", &path, None, Vec::new()).await
}

#[tokio::test]
async fn native_background_pulls_publish_attachment_bytes_after_the_manifest_in_both_directions() {
    let f = Enrolled::new().await;
    let doc = f.doc("Native attached files").await;
    f.round().await;
    assert!(f.a.store.read(|r| Ok(doc_content::active_sync_manifest(r)?.unwrap().import.is_none())).unwrap());
    let scope = Scope {
        workspace: TypedRowId::new(Table::Workspaces, f.workspace.clone()).unwrap(),
        place: Place::Project(TypedRowId::new(Table::Projects, f.project.clone()).unwrap()),
        feature: Feature::Docs,
        epoch: 1,
    };
    let small = vec![0x32; 32 * 1024];
    let large = (0..20 * 1024 * 1024).map(|n| (n % 251) as u8).collect::<Vec<_>>();
    let from_a = upload(&f.a, &doc, &small).await;
    let from_b = upload(&f.b, &doc, &large).await;
    f.round().await;
    accepted_manifest(&f.bh, &f.b, &scope, &from_a, small.len());
    accepted_manifest(&f.ah, &f.a, &scope, &from_b, large.len());
    assert!(downloaded(&f.b, &f.bh, &f.a_address, &from_a).await.as_ref() == small.as_slice());
    assert!(downloaded(&f.a, &f.ah, &f.b_address, &from_b).await.as_ref() == large.as_slice());
    f.stop().await;
}

fn received_offset(app: &App, storage: &str) -> Option<u64> {
    use krnl_store::rusqlite::OptionalExtension;
    app.store
        .read(|r| {
            let exists: bool = r.conn().query_row(
                "select exists(select 1 from sqlite_schema where name = 'sync_blobs_v2')",
                [],
                |row| row.get(0),
            )?;
            if !exists {
                return Ok(None);
            }
            Ok(r.conn()
                .query_row("select next_offset from sync_blobs_v2 where storage=?1", [storage], |r| r.get(0))
                .optional()?)
        })
        .unwrap()
}

#[tokio::test]
async fn reclaimed_sync_attachment_requests_bytes_even_with_a_historical_receipt() {
    let f = Enrolled::new().await;
    let doc = f.doc("Reclaimed attachment").await;
    let part = krnl_sync::blob_transfer::BLOB_PART_BYTES;
    let data = vec![0x42; part + 17];
    let storage = upload(&f.a, &doc, &data).await;
    let id = TypedRowId::new(Table::Storage, storage.clone()).unwrap();
    f.round().await;
    assert!(!f.bh.pull_attachment(f.a_address.clone(), id.clone()).await.unwrap());
    assert_eq!(received_offset(&f.b, &storage), Some(part as u64));
    assert!(call(&f.b, "query", "filesAccess:read", json!({"storageId":storage})).await["value"].is_null());

    // App staging and the transport's old receipts have independent lifetimes.
    f.b.store
        .write(|w| {
            w.conn().execute("delete from sync_blob_parts_v2 where storage=?1", [&storage])?;
            w.conn().execute("delete from sync_blobs_v2 where storage=?1", [&storage])?;
            Ok(())
        })
        .unwrap();
    f.bh.stop().await.unwrap();
    f.bh.start(Net::loopback(), Arc::new(testing::NoAdmission)).await.unwrap();
    assert!(!f.bh.pull_attachment(f.a_address.clone(), id.clone()).await.unwrap());
    assert_eq!(received_offset(&f.b, &storage), Some(part as u64));
    assert!(f.bh.pull_attachment(f.a_address.clone(), id).await.unwrap());
    assert_eq!(downloaded(&f.b, &f.bh, &f.a_address, &storage).await.as_ref(), data);
    f.stop().await;
}

#[tokio::test]
async fn background_attachment_page_carries_more_than_one_small_file() {
    let f = Enrolled::new().await;
    let doc = f.doc("Small attachment backlog").await;
    let bytes = vec![0x24; 16 * 1024];
    let mut files = Vec::new();
    for _ in 0..3 {
        files.push(upload(&f.a, &doc, &bytes).await);
    }
    f.round().await;
    f.bh.pull_with_imported_files(f.a_address.clone()).await.unwrap();
    for storage in files {
        let file = call(&f.b, "query", "filesAccess:read", json!({"storageId":storage})).await;
        assert!(file["value"]["url"].is_string(), "first attachment page did not publish {storage}");
    }
    f.stop().await;
}

#[tokio::test]
async fn attachment_resume_after_both_listeners_restart_uses_the_saved_prefix() {
    let f = Enrolled::new().await;
    let doc = f.doc("Survives a path change").await;
    let part = krnl_sync::blob_transfer::BLOB_PART_BYTES;
    let data = vec![0x37; 2 * part + 17];
    let storage = upload(&f.a, &doc, &data).await;
    let id = TypedRowId::new(Table::Storage, storage.clone()).unwrap();
    f.round().await;
    assert!(!f.bh.pull_attachment(f.a_address.clone(), id).await.unwrap());
    assert_eq!(received_offset(&f.b, &storage), Some(part as u64));
    f.stop().await;
    assert!(call(&f.b, "query", "filesAccess:read", json!({"storageId":storage})).await["value"].is_null());

    // Only the receiver has the good first range now. Re-fetching it would fail or yield the
    // wrong complete digest. The listeners reopen with new network paths and stable identities.
    let mut source_bytes = data.clone();
    source_bytes[..part].fill(0x3f);
    f.a.store
        .write(|w| {
            let row = w.get(Table::Storage, &storage)?.unwrap();
            let key = row["key"].as_str().unwrap();
            w.conn().execute("update fileChunks set bytes=?2 where id=?1 and n=0", (key, &source_bytes))?;
            Ok(())
        })
        .unwrap();
    let source = f.ah.start(Net::loopback(), Arc::new(testing::NoAdmission)).await.unwrap();
    f.bh.start(Net::loopback(), Arc::new(testing::NoAdmission)).await.unwrap();
    assert_eq!(source.id, f.a_address.id);
    assert_eq!(downloaded(&f.b, &f.bh, &source, &storage).await.as_ref(), data);
    f.stop().await;
}

#[tokio::test]
async fn bad_attachment_candidate_is_discarded_and_refetched_after_the_source_is_fixed() {
    let f = Enrolled::new().await;
    let doc = f.doc("Bad full digest").await;
    let part = krnl_sync::blob_transfer::BLOB_PART_BYTES;
    let data = vec![0x42; part + 17];
    let storage = upload(&f.a, &doc, &data).await;
    let id = TypedRowId::new(Table::Storage, storage.clone()).unwrap();
    f.round().await;
    let replace = |bytes: &[u8]| {
        f.a.store
            .write(|w| {
                let row = w.get(Table::Storage, &storage)?.unwrap();
                let key = row["key"].as_str().unwrap();
                assert_eq!(w.conn().execute("update fileChunks set bytes=?2 where id=?1 and n=0", (key, bytes))?, 1);
                Ok(())
            })
            .unwrap();
    };

    // Keep the signed manifest intact. The bad source sends a self-consistent frame checksum,
    // so only checking the signed digest can detect these wrong bytes.
    replace(&vec![0x21; data.len()]);
    assert!(!f.bh.pull_attachment(f.a_address.clone(), id.clone()).await.unwrap());
    assert!(f.bh.pull_attachment(f.a_address.clone(), id.clone()).await.unwrap_err().to_string().contains("digest"));
    assert!(call(&f.b, "query", "filesAccess:read", json!({"storageId":storage})).await["value"].is_null());
    assert_eq!(received_offset(&f.b, &storage), None, "the bad prefix was retained");

    replace(&data);
    assert!(!f.bh.pull_attachment(f.a_address.clone(), id.clone()).await.unwrap());
    assert!(f.bh.pull_attachment(f.a_address.clone(), id).await.unwrap());
    assert_eq!(downloaded(&f.b, &f.bh, &f.a_address, &storage).await.as_ref(), data);
    f.stop().await;
}

#[tokio::test]
async fn attachment_deleted_during_transfer_clears_staging_and_stays_unreadable() {
    let f = Enrolled::new().await;
    let doc = f.doc("Attachment removed during transfer").await;
    let part = krnl_sync::blob_transfer::BLOB_PART_BYTES;
    let storage = upload(&f.a, &doc, &vec![0x12; part + 17]).await;
    let id = TypedRowId::new(Table::Storage, storage.clone()).unwrap();
    f.round().await;
    assert!(!f.bh.pull_attachment(f.a_address.clone(), id).await.unwrap());
    assert_eq!(received_offset(&f.b, &storage), Some(part as u64));
    call(&f.a, "mutation", "filesAccess:detach", json!({"docId":doc,"storageId":storage})).await;
    f.round().await;
    f.bh.pull_with_imported_files(f.a_address.clone()).await.unwrap();
    assert_eq!(received_offset(&f.b, &storage), None);
    assert!(call(&f.b, "query", "filesAccess:read", json!({"storageId":storage})).await["value"].is_null());
    f.stop().await;
}

#[tokio::test]
async fn attachment_revoked_by_signed_scope_cut_clears_the_staged_prefix() {
    let (a, workspace, project) = source(true).await;
    let folder =
        call(&a, "mutation", "folders:create", json!({"projectId":project,"name":"Files"})).await["value"].clone();
    call(&a, "mutation", "folders:setAccess", json!({"folderId":folder,"members":[]})).await;
    let doc = call(
        &a,
        "mutation",
        "docs:create",
        json!({"workspaceId":workspace,"projectId":project,"folderId":folder,"title":"Scoped file"}),
    )
    .await["value"]
        .as_str()
        .unwrap()
        .to_owned();
    let f = Enrolled::from_source(a, workspace, project).await;
    let who = call(&f.b, "query", "users:me", json!({})).await;
    let user = who["value"]["_id"].as_str().unwrap();
    let member = f.a.store.read(|r| Ok(peer_member(r, &f.workspace, user)?)).unwrap();
    call(&f.a, "mutation", "folders:setAccess", json!({"folderId":folder, "members":[member["_id"]]})).await;
    seal(&f.ah);
    pull(&f.bh, &f.a_address).await;
    let part = krnl_sync::blob_transfer::BLOB_PART_BYTES;
    let storage = upload(&f.a, &doc, &vec![0x17; part + 29]).await;
    let id = TypedRowId::new(Table::Storage, storage.clone()).unwrap();
    seal(&f.ah);
    pull(&f.bh, &f.a_address).await;
    assert!(!f.bh.pull_attachment(f.a_address.clone(), id).await.unwrap());
    assert_eq!(received_offset(&f.b, &storage), Some(part as u64));
    call(&f.a, "mutation", "folders:setAccess", json!({"folderId":folder, "members":[]})).await;
    seal(&f.ah);
    pull(&f.bh, &f.a_address).await;
    f.bh.pull_with_imported_files(f.a_address.clone()).await.unwrap();
    assert_eq!(received_offset(&f.b, &storage), None);
    assert!(call(&f.b, "query", "filesAccess:read", json!({"storageId":storage})).await["value"].is_null());
    f.stop().await;
}

#[tokio::test]
async fn attachment_full_disk_leaves_no_partial_read_and_resumes() {
    let f = Enrolled::new().await;
    let doc = f.doc("Disk fills during transfer").await;
    let part = krnl_sync::blob_transfer::BLOB_PART_BYTES;
    let data = vec![0x24; 4 * part + 17];
    let storage = upload(&f.a, &doc, &data).await;
    let id = TypedRowId::new(Table::Storage, storage.clone()).unwrap();
    f.round().await;
    for _ in 0..4 {
        assert!(!f.bh.pull_attachment(f.a_address.clone(), id.clone()).await.unwrap());
    }
    assert_eq!(received_offset(&f.b, &storage), Some((4 * part) as u64));

    let old =
        f.b.store
            .write(|w| {
                let count: u64 = w.conn().query_row("pragma page_count", [], |r| r.get(0))?;
                let old: u64 = w.conn().query_row("pragma max_page_count", [], |r| r.get(0))?;
                // Allow the final 17 bytes, but no duplicate canonical copy of the 960 KiB prefix.
                let limit = count + 8;
                w.conn().query_row(&format!("pragma max_page_count = {limit}"), [], |r| r.get::<_, u64>(0))?;
                Ok(old)
            })
            .unwrap();
    let error = f.bh.pull_attachment(f.a_address.clone(), id.clone()).await.unwrap_err();
    assert!(
        error.to_string().contains("disk space") || error.to_string().contains("database or disk is full"),
        "{error:#}"
    );
    assert_eq!(received_offset(&f.b, &storage), Some(data.len() as u64));
    let pending = serde_json::to_value(f.bh.attachment_status().unwrap()).unwrap();
    assert_eq!(pending, json!({"pendingFiles":1,"pendingBytes":0,"blockedReason":"disk_full"}));

    assert!(call(&f.b, "query", "filesAccess:read", json!({"storageId":storage})).await["value"].is_null());
    f.b.store
        .write(|w| {
            w.conn().query_row(&format!("pragma max_page_count = {old}"), [], |r| r.get::<_, u64>(0))?;
            Ok(())
        })
        .unwrap();

    f.ah.stop().await.unwrap();
    assert!(f.bh.pull_attachment(f.a_address.clone(), id).await.unwrap(), "publication reached for an offline source");
    let file = call(&f.b, "query", "filesAccess:read", json!({"storageId":storage})).await;
    let url = file["value"]["url"].as_str().unwrap();
    assert_eq!(http(&f.b, "GET", &url[url.find("/api/").unwrap()..], None, Vec::new()).await.as_ref(), data);
    let pending = serde_json::to_value(f.bh.attachment_status().unwrap()).unwrap();
    assert_eq!(pending, json!({"pendingFiles":0,"pendingBytes":0,"blockedReason":null}));
    f.bh.stop().await.unwrap();
}

#[tokio::test]
async fn repeated_bad_attachment_candidates_stop_requests_to_that_peer() {
    let f = Enrolled::new().await;
    let doc = f.doc("Repeatedly corrupt attachment").await;
    let storage = upload(&f.a, &doc, b"good").await;
    let id = TypedRowId::new(Table::Storage, storage.clone()).unwrap();
    f.round().await;
    f.a.store
        .write(|w| {
            let row = w.get(Table::Storage, &storage)?.unwrap();
            let key = row["key"].as_str().unwrap();
            w.conn().execute("update fileChunks set bytes=?2 where id=?1 and n=0", (key, b"bad!".as_slice()))?;
            Ok(())
        })
        .unwrap();
    for _ in 0..3 {
        assert!(f
            .bh
            .pull_attachment(f.a_address.clone(), id.clone())
            .await
            .unwrap_err()
            .to_string()
            .contains("digest"));
    }

    // Restart the receiver's transport and retry the same signed file and peer.
    // It is still missing, but this peer will no longer be asked for these bytes.
    f.bh.stop().await.unwrap();
    f.bh.start(Net::loopback(), Arc::new(testing::NoAdmission)).await.unwrap();
    assert!(!f.bh.pull_attachment(f.a_address.clone(), id).await.unwrap());
    assert_eq!(received_offset(&f.b, &storage), None);
    assert!(call(&f.b, "query", "filesAccess:read", json!({"storageId":storage})).await["value"].is_null());
    f.stop().await;
}

#[tokio::test]
async fn attachment_status_tracks_missing_bytes_until_the_whole_file_is_readable() {
    let f = Enrolled::new().await;
    let doc = f.doc("Pending attachment status").await;
    let part = krnl_sync::blob_transfer::BLOB_PART_BYTES;
    let data = vec![0x44; 2 * part + 17];
    let storage = upload(&f.a, &doc, &data).await;
    let id = TypedRowId::new(Table::Storage, storage.clone()).unwrap();
    f.round().await;
    let status = |host: &SyncHost| serde_json::to_value(host.attachment_status().unwrap()).unwrap();
    assert_eq!(status(&f.bh), json!({"pendingFiles":1,"pendingBytes":data.len(),"blockedReason":null}));
    assert!(!f.bh.pull_attachment(f.a_address.clone(), id).await.unwrap());
    assert_eq!(status(&f.bh), json!({"pendingFiles":1,"pendingBytes":data.len()-part,"blockedReason":null}));
    assert!(call(&f.b, "query", "filesAccess:read", json!({"storageId":storage})).await["value"].is_null());
    assert_eq!(downloaded(&f.b, &f.bh, &f.a_address, &storage).await.as_ref(), data);
    assert_eq!(status(&f.bh), json!({"pendingFiles":0,"pendingBytes":0,"blockedReason":null}));
    f.stop().await;
}

#[tokio::test]
async fn windowed_attachment_restarts_from_its_durable_canonical_prefix() {
    let f = Enrolled::new().await;
    let doc = f.doc("Windowed native attachment").await;
    let part = krnl_sync::blob_transfer::BLOB_PART_BYTES;
    let total = 9 * part + 7;
    let bytes = (0..total).map(|n| (n % 251) as u8).collect::<Vec<_>>();
    let storage = upload(&f.a, &doc, &bytes).await;
    let scope = Scope {
        workspace: TypedRowId::new(Table::Workspaces, f.workspace.clone()).unwrap(),
        place: Place::Project(TypedRowId::new(Table::Projects, f.project.clone()).unwrap()),
        feature: Feature::Docs,
        epoch: 1,
    };
    f.round().await;
    let id = TypedRowId::new(Table::Storage, storage.clone()).unwrap();
    let claim =
        f.b.store
            .read(|r| {
                let claims = crate::functions::files_access::claims_of(r, &storage)?;
                let row = claims.doc_media.first().unwrap();
                TypedRowId::new(Table::DocMedia, row["_id"].as_str().unwrap().to_owned())
            })
            .unwrap();
    let manifest = f.bh.sync.verified_attachment(&id, &claim, &scope).unwrap().unwrap().id().unwrap();
    let dialler = f.bh.node.lock().await.as_ref().unwrap().attachment_dialler();
    let mut stream = dialler.open(f.a_address.clone()).await.unwrap();
    let targets = (0..7)
        .map(|index| krnl_sync::net::framing::Target::BlobPart {
            scope: scope.clone(),
            manifest,
            offset: (index * part) as u64,
        })
        .collect();
    assert_eq!(stream.pull(targets).await.unwrap(), 7);
    assert_eq!(received_offset(&f.b, &storage), Some((7 * part) as u64));
    let copied: u64 =
        f.b.store
            .read(|r| {
                Ok(r.conn().query_row(
                    "select copied from sync_blob_publications_v2 where storage=?1",
                    [&storage],
                    |row| row.get(0),
                )?)
            })
            .unwrap();
    assert_eq!(copied, 1);
    assert!(call(&f.b, "query", "filesAccess:read", json!({"storageId":storage})).await["value"].is_null());

    drop(stream);
    f.stop().await;
    assert!(dialler.is_closed());
    f.bh.policy.attachment_hashes.lock().unwrap().clear();
    // A sender cannot provide the original saved prefix any more. Resuming
    // from that prefix still yields the exact, whole signed bytes.
    let mut broken = bytes[..1024 * 1024].to_vec();
    broken.fill(0x7d);
    f.a.store
        .write(|w| {
            let row = w.get(Table::Storage, &storage)?.unwrap();
            let key = row["key"].as_str().unwrap();
            w.conn().execute("update fileChunks set bytes=?2 where id=?1 and n=0", (key, &broken))?;
            Ok(())
        })
        .unwrap();
    let source = f.ah.start(Net::loopback(), Arc::new(testing::NoAdmission)).await.unwrap();
    f.bh.start(Net::loopback(), Arc::new(testing::NoAdmission)).await.unwrap();
    assert_eq!(downloaded(&f.b, &f.bh, &source, &storage).await.as_ref(), bytes);
    f.stop().await;
}

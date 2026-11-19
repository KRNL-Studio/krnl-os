use std::path::PathBuf;
use std::sync::Arc;

use axum::extract::{Query, Request, State};
use axum::routing::post;
use axum::Router;
use base64::{
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
    Engine,
};
use krnl_api::storage::{self, Limits, Metadata, UploadGrant};
use krnl_api::{App, Identity};
use krnl_core::{new_id, table_number_of, Table};
use krnl_store::Store;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

struct Served {
    app: Arc<App>,
    port: u16,
    task: tokio::task::JoinHandle<()>,
    dir: PathBuf,
}

impl Drop for Served {
    fn drop(&mut self) {
        self.task.abort();
        std::fs::remove_dir_all(&self.dir).unwrap();
    }
}

async fn served(name: &str, limits: Option<Limits>) -> Served {
    let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
    let root = std::env::var_os("CARGO_TARGET_DIR").map(PathBuf::from).unwrap_or_else(std::env::temp_dir);
    let dir = root.join("storage-tests").join(format!("{}-{name}-{nanos}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let store = Store::open(&dir.join("krnl.db"), &[8; 32]).unwrap();
    let identity = Identity { token_identifier: "local|owner".into(), name: "Owner".into(), email: String::new() };
    let app = Arc::new(App::new(store, identity, None));
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let port = listener.local_addr().unwrap().port();
    app.port.set(port).unwrap();
    let router = match limits {
        None => krnl_api::router(app.clone()),
        // Pass small limits as parameters, as the TypeScript tests pass createBlobs options.
        Some(limits) => Router::new()
            .route(
                "/api/storage/upload",
                post(move |State(app): State<Arc<App>>, req: Request| {
                    storage::handle_upload_with_limits(app, req, limits)
                }),
            )
            .with_state(app.clone()),
    };
    let task = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    Served { app, port, task, dir }
}

fn grant(workspace: &str) -> UploadGrant {
    UploadGrant { target: "board_1".into(), owner: "member_2".into(), workspace: workspace.into() }
}

fn url(served: &Served, workspace: &str) -> String {
    storage::upload_url(&served.app, &grant(workspace))
}

struct Answer {
    status: u16,
    headers: String,
    body: Value,
}

async fn send(served: &Served, url: &str, body: &[u8], content_type: Option<&str>, chunked: bool) -> Answer {
    let origin = format!("http://127.0.0.1:{}", served.port);
    let path = url.strip_prefix(&origin).unwrap_or(url);
    let content_type = content_type.map(|s| format!("Content-Type: {s}\r\n")).unwrap_or_default();
    let length =
        if chunked { "Transfer-Encoding: chunked\r\n".into() } else { format!("Content-Length: {}\r\n", body.len()) };
    let mut wire = format!(
        "POST {path} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\n{content_type}{length}Connection: close\r\n\r\n",
        served.port
    )
    .into_bytes();
    if chunked {
        for part in body.chunks(64 * 1024) {
            wire.extend_from_slice(format!("{:x}\r\n", part.len()).as_bytes());
            wire.extend_from_slice(part);
            wire.extend_from_slice(b"\r\n");
        }
        wire.extend_from_slice(b"0\r\n\r\n");
    } else {
        wire.extend_from_slice(body);
    }
    let stream = tokio::net::TcpStream::connect(("127.0.0.1", served.port)).await.unwrap();
    let (mut reader, mut writer) = stream.into_split();
    let mut received = Vec::new();
    let (sent, read) = tokio::join!(writer.write_all(&wire), reader.read_to_end(&mut received));
    // An early 413 may close the connection before the client has sent the whole body.
    assert!(!received.is_empty(), "send: {sent:?}, read: {read:?}");
    let received = String::from_utf8(received).unwrap();
    let (headers, body) = received.split_once("\r\n\r\n").unwrap();
    Answer {
        status: headers[9..12].parse().unwrap(),
        headers: headers.to_ascii_lowercase(),
        body: serde_json::from_str(body).unwrap(),
    }
}

async fn upload(served: &Served, workspace: &str, body: &[u8]) -> String {
    let answer = send(served, &url(served, workspace), body, Some("application/octet-stream"), false).await;
    assert_eq!(answer.status, 200, "{}", answer.body);
    answer.body["storageId"].as_str().unwrap().into()
}

fn metadata(served: &Served, id: &str) -> Metadata {
    served.app.store.read(|r| storage::get_metadata(r, id)).unwrap().unwrap()
}

fn path(served: &Served, id: &str) -> String {
    served.app.store.read(|r| Ok(r.get(Table::Storage, id)?.unwrap()["path"].as_str().unwrap().to_owned())).unwrap()
}

fn count(served: &Served, table: &str) -> i64 {
    assert!(["fileChunks", "_storage", "fileUploadNonces"].contains(&table));
    served
        .app
        .store
        .read(|r| Ok(r.conn().query_row(&format!("select count(*) from {table}"), [], |row| row.get(0))?))
        .unwrap()
}

fn changed(url: &str, key: &str, value: &str) -> String {
    let (path, query) = url.split_once('?').unwrap();
    let query = query
        .split('&')
        .map(|part| if part.split_once('=').unwrap().0 == key { format!("{key}={value}") } else { part.to_owned() })
        .collect::<Vec<_>>()
        .join("&");
    format!("{path}?{query}")
}

fn signed(served: &Served, url: &str) -> String {
    let uri = url.parse().unwrap();
    let Query(query) = Query::<Vec<(String, String)>>::try_from_uri(&uri).unwrap();
    let get = |key: &str| query.iter().find(|(k, _)| k == key).unwrap().1.as_str();
    let grant =
        UploadGrant { target: get("target").into(), owner: get("owner").into(), workspace: get("workspace").into() };
    let payload = storage::upload_payload(get("exp"), get("nonce"), &grant);
    changed(url, "sig", &storage::sign(&served.app.secrets.topic, "upload", &payload))
}

fn private(answer: &Answer) {
    for header in [
        "cache-control: private, no-store",
        "referrer-policy: no-referrer",
        "x-content-type-options: nosniff",
        "content-type: application/json",
    ] {
        assert!(answer.headers.contains(header), "{}", answer.headers);
    }
}

#[tokio::test]
async fn an_upload_round_trips_several_chunks_and_an_empty_file() {
    let served = served("round-trip", None).await;
    let mut bytes = vec![0x3a; 2 * storage::ATTACHMENT_CHUNK_BYTES + 71];
    bytes[42] = 0xff;
    for (body, content_type, expected_type, chunks) in [
        (bytes.as_slice(), Some("TEXT/PLAIN; Charset=UTF-8"), "text/plain; charset=utf-8", 3),
        (&[][..], None, "application/octet-stream", 1),
    ] {
        let link = url(&served, "workspace_3");
        assert!(link.starts_with(&format!("http://127.0.0.1:{}/api/storage/upload?", served.port)));
        let answer = send(&served, &link, body, content_type, false).await;
        assert_eq!(answer.status, 200, "{}", answer.body);
        private(&answer);
        assert_eq!(answer.body.as_object().unwrap().len(), 1);
        let id = answer.body["storageId"].as_str().unwrap();
        assert_eq!(table_number_of(id), Some(540));
        assert_eq!(
            serde_json::to_value(metadata(&served, id)).unwrap(),
            json!({
                "storageId": id, "sha256": STANDARD.encode(Sha256::digest(body)), "size": body.len(), "contentType": expected_type,
            })
        );
        let row = served.app.store.read(|r| r.get(Table::Storage, id)).unwrap().unwrap();
        let path = row["path"].as_str().unwrap();
        assert_eq!(path.len(), 36);
        assert_eq!(&path[14..15], "4");
        assert_eq!(row["key"], path);
        assert_eq!(row["store"], "postgres");
        assert_eq!(row["workspaceId"], "workspace_3");
        assert_eq!(row["owner"], "member_2");
        assert_eq!(row["grant"], serde_json::to_value(grant("workspace_3")).unwrap());
        served
            .app
            .store
            .read(|r| {
                let count: i64 =
                    r.conn().query_row("select count(*) from fileChunks where id = ?1", [path], |row| row.get(0))?;
                assert_eq!(count, chunks);
                let largest: i64 =
                    r.conn().query_row("select max(length(bytes)) from fileChunks where id = ?1", [path], |row| {
                        row.get(0)
                    })?;
                assert!(largest <= storage::ATTACHMENT_CHUNK_BYTES as i64);
                assert_eq!(
                    storage::read_range(r, path, body.len() as u64, 0, body.len().saturating_sub(1) as u64)?,
                    body
                );
                if !body.is_empty() {
                    let start = storage::ATTACHMENT_CHUNK_BYTES - 3;
                    let end = start + 9;
                    assert_eq!(
                        storage::read_range(r, path, body.len() as u64, start as u64, end as u64)?,
                        body[start..=end]
                    );
                    assert_eq!(storage::read_range(r, path, body.len() as u64, 1, 0)?, Vec::<u8>::new());
                }
                Ok(())
            })
            .unwrap();
        let again = send(&served, &link, body, content_type, false).await;
        assert_eq!(again.status, 403);
        assert_eq!(again.body, json!({ "error": "This upload link has already been used" }));
        private(&again);
    }
}

#[tokio::test]
async fn altered_or_expired_capabilities_have_todays_text_and_status() {
    let served = served("capabilities", None).await;
    let link = url(&served, "workspace_3");
    let now = krnl_api::functions::now_ms() as u64;
    let mut bad = vec![changed(&link, "sig", &"A".repeat(43))];
    for field in ["target", "owner", "workspace"] {
        bad.push(changed(&link, field, "somebody_else"));
        for value in ["", "bad.dot", &"a".repeat(81)] {
            bad.push(signed(&served, &changed(&link, field, value)));
        }
    }
    for exp in [
        (now - 1).to_string(),
        (now + storage::UPLOAD_TTL_MS + 60_000).to_string(),
        "1e30".into(),
        "-1".into(),
        "".into(),
        "9".repeat(400),
    ] {
        bad.push(signed(&served, &changed(&link, "exp", &exp)));
    }
    for nonce in ["", "short", "has.a.dot.with.enough.characters", &"x".repeat(65)] {
        bad.push(signed(&served, &changed(&link, "nonce", nonce)));
    }
    bad.push("/api/storage/upload".into());
    for link in bad {
        let answer = send(&served, &link, &[9], Some("image/png"), false).await;
        assert_eq!(answer.status, 403);
        assert_eq!(answer.body, json!({ "error": "Upload link expired" }));
        private(&answer);
    }
    assert_eq!(count(&served, "fileUploadNonces"), 0);
    assert_eq!(count(&served, "_storage"), 0);
}

#[tokio::test]
async fn body_limits_apply_with_and_without_content_length_before_the_nonce_is_claimed() {
    let served = served("body-limits", None).await;
    let huge = vec![1; storage::SMALL_MAX_BYTES + 1];
    for chunked in [false, true] {
        let link = url(&served, "workspace_3");
        let answer = send(&served, &link, &huge, Some("image/png"), chunked).await;
        assert_eq!(answer.status, 413);
        assert_eq!(answer.body, json!({ "error": "Request body too large" }));
        private(&answer);
        assert_eq!(send(&served, &link, &[1], Some("image/png"), false).await.status, 200);
    }
    let boundary = vec![2; storage::SMALL_MAX_BYTES];
    assert_eq!(send(&served, &url(&served, "workspace_3"), &boundary, None, true).await.status, 200);
}

#[tokio::test]
async fn bad_content_types_do_not_claim_the_link_and_valid_types_are_lower_cased() {
    let served = served("content-types", None).await;
    let link = url(&served, "workspace_3");
    for content_type in
        ["bad", "text/ht*ml", "text/plain/extra", "/plain", "text/", &format!("text/plain;{}", "x".repeat(160))]
    {
        let answer = send(&served, &link, &[1], Some(content_type), false).await;
        assert_eq!(answer.status, 400, "{content_type}: {}", answer.body);
        assert_eq!(answer.body, json!({ "error": "Invalid content type" }));
        private(&answer);
    }
    assert_eq!(count(&served, "fileUploadNonces"), 0);
    let answer = send(&served, &link, &[1], Some("IMAGE/PNG"), false).await;
    assert_eq!(answer.status, 200);
    assert_eq!(
        metadata(&served, answer.body["storageId"].as_str().unwrap()).content_type.as_deref(),
        Some("image/png")
    );
}

#[tokio::test]
async fn a_workspace_quota_refuses_with_413_and_keeps_the_nonce_claimed() {
    let served = served("quota", Some(Limits { quota_bytes: 3, ceiling_bytes: 100 })).await;
    let id = upload(&served, "workspace_3", &[1, 2]).await;
    let link = url(&served, "workspace_3");
    let answer = send(&served, &link, &[3, 4], None, false).await;
    assert_eq!(answer.status, 413);
    assert_eq!(
        answer.body,
        json!({ "code": "quota_exceeded", "error": "This workspace has used its 0 GB of file storage. Delete some files to upload more." })
    );
    private(&answer);
    assert_eq!(count(&served, "_storage"), 1);
    assert_eq!(count(&served, "fileChunks"), 1);
    served.app.store.write(|w| storage::delete(w, &id)).unwrap();
    let again = send(&served, &link, &[3, 4], None, false).await;
    assert_eq!(again.status, 403);
    assert_eq!(again.body, json!({ "error": "This upload link has already been used" }));
    upload(&served, "workspace_3", &[3, 4, 5]).await;
    upload(&served, "other_workspace", &[1, 2, 3]).await;
}

#[tokio::test]
async fn the_ceiling_counts_every_workspace_and_refuses_with_507() {
    let served = served("ceiling", Some(Limits { quota_bytes: 100, ceiling_bytes: 3 })).await;
    upload(&served, "workspace_3", &[1, 2]).await;
    let link = url(&served, "other_workspace");
    let answer = send(&served, &link, &[3, 4], None, false).await;
    assert_eq!(answer.status, 507);
    assert_eq!(answer.body, json!({ "code": "storage_full", "error": storage::STORAGE_FULL }));
    private(&answer);
    assert_eq!(count(&served, "_storage"), 1);
    let again = send(&served, &link, &[3, 4], None, false).await;
    assert_eq!(again.status, 403);
    assert_eq!(again.body, json!({ "error": "This upload link has already been used" }));
    upload(&served, "other_workspace", &[3]).await;
}

#[tokio::test]
async fn concurrent_requests_claim_each_nonce_once_and_serialise_workspace_quota() {
    let served = served("concurrent", Some(Limits { quota_bytes: 3, ceiling_bytes: 100 })).await;
    let link = url(&served, "workspace_3");
    let (one, two) =
        tokio::join!(send(&served, &link, &[1, 2], None, false), send(&served, &link, &[1, 2], None, false),);
    let mut statuses = [one.status, two.status];
    statuses.sort();
    assert_eq!(statuses, [200, 403]);
    let refused = if one.status == 403 { one } else { two };
    assert_eq!(refused.body, json!({ "error": "This upload link has already been used" }));
    let first = url(&served, "other_workspace");
    let second = url(&served, "other_workspace");
    let (one, two) =
        tokio::join!(send(&served, &first, &[3, 4], None, false), send(&served, &second, &[5, 6], None, false),);
    let mut statuses = [one.status, two.status];
    statuses.sort();
    assert_eq!(statuses, [200, 413]);
    let refused = if one.status == 413 { one } else { two };
    assert_eq!(
        refused.body,
        json!({ "code": "quota_exceeded", "error": "This workspace has used its 0 GB of file storage. Delete some files to upload more." })
    );
    assert_eq!(count(&served, "_storage"), 2);
    assert_eq!(count(&served, "fileChunks"), 2);
    assert_eq!(count(&served, "fileUploadNonces"), 3);
}

#[tokio::test]
async fn failed_metadata_rolls_back_all_chunks_but_keeps_the_nonce_claimed() {
    let served = served("rollback", None).await;
    served
        .app
        .store
        .write(|w| {
            w.conn().execute_batch(
                "create trigger fail_storage before insert on _storage begin select raise(abort, 'test failure'); end",
            )?;
            Ok(())
        })
        .unwrap();
    let link = url(&served, "workspace_3");
    let bytes = vec![1; storage::ATTACHMENT_CHUNK_BYTES + 1];
    let answer = send(&served, &link, &bytes, None, false).await;
    assert_eq!(answer.status, 500);
    assert_eq!(answer.body, json!({ "error": "Attachment request failed" }));
    private(&answer);
    assert_eq!(count(&served, "_storage"), 0);
    assert_eq!(count(&served, "fileChunks"), 0);
    assert_eq!(count(&served, "fileUploadNonces"), 1);
    served
        .app
        .store
        .write(|w| {
            w.conn().execute_batch("drop trigger fail_storage")?;
            Ok(())
        })
        .unwrap();
    let again = send(&served, &link, &bytes, None, false).await;
    assert_eq!(again.status, 403);
    assert_eq!(again.body, json!({ "error": "This upload link has already been used" }));
    upload(&served, "workspace_3", &bytes).await;
}

#[tokio::test]
async fn delete_commits_or_rolls_back_the_row_and_every_chunk_together() {
    let served = served("delete", None).await;
    let bytes = vec![1; storage::ATTACHMENT_CHUNK_BYTES + 1];
    let id = upload(&served, "workspace_3", &bytes).await;
    let path = path(&served, &id);
    served
        .app
        .store
        .write(|w| {
            w.conn().execute_batch(
                "create trigger fail_delete before delete on fileChunks begin select raise(abort, 'test failure'); end",
            )?;
            Ok(())
        })
        .unwrap();
    assert!(served.app.store.write(|w| storage::delete(w, &id)).is_err());
    assert_eq!(metadata(&served, &id).size, bytes.len() as u64);
    assert_eq!(count(&served, "fileChunks"), 2);
    served
        .app
        .store
        .write(|w| {
            w.conn().execute_batch("drop trigger fail_delete")?;
            storage::delete(w, &id)
        })
        .unwrap();
    assert!(served.app.store.read(|r| storage::get_metadata(r, &id)).unwrap().is_none());
    assert_eq!(count(&served, "fileChunks"), 0);
    assert_eq!(count(&served, "_storage"), 0);
    let err = served.app.store.read(|r| storage::read_range(r, &path, bytes.len() as u64, 0, 1)).unwrap_err();
    assert_eq!(err.to_string(), "File removed during download");
    served.app.store.write(|w| storage::delete(w, &id)).unwrap();
    served.app.store.write(|w| storage::delete(w, &new_id(Table::Users))).unwrap();
}

#[tokio::test]
async fn copies_have_new_rows_and_chunks_and_charge_the_target_quota() {
    let served = served("copy", None).await;
    let bytes = vec![7; storage::ATTACHMENT_CHUNK_BYTES + 19];
    let id = upload(&served, "workspace_3", &bytes).await;
    let target = "workspace_target";
    let copied = served
        .app
        .store
        .write(|w| storage::copy_stored_file(w, &served.app, &id, target, "new_owner", Limits::default()))
        .unwrap();
    assert_ne!(copied, id);
    let original = metadata(&served, &id);
    let copy = metadata(&served, &copied);
    assert_eq!((copy.size, copy.sha256, copy.content_type), (original.size, original.sha256, original.content_type));
    let copy_path = path(&served, &copied);
    assert_ne!(copy_path, path(&served, &id));
    served
        .app
        .store
        .read(|r| {
            let row = r.get(Table::Storage, &copied)?.unwrap();
            assert_eq!(row["workspaceId"], target);
            assert_eq!(row["owner"], "new_owner");
            assert_eq!(row["store"], "postgres");
            assert_eq!(row["key"], copy_path);
            assert!(!row.contains_key("grant"));
            assert_eq!(storage::read_range(r, &copy_path, bytes.len() as u64, 0, bytes.len() as u64 - 1)?, bytes);
            Ok(())
        })
        .unwrap();
    assert_eq!(count(&served, "fileChunks"), 4);
    let limits = Limits { quota_bytes: 2 * bytes.len() as u64 - 1, ..Limits::default() };
    let error = served
        .app
        .store
        .write(|w| storage::copy_stored_file(w, &served.app, &id, target, "new_owner", limits))
        .unwrap_err();
    assert_eq!(
        error.to_string(),
        "This workspace has used its 0 GB of file storage. Delete some files to upload more."
    );
    assert!(matches!(
        error.downcast_ref::<krnl_core::AppError>(),
        Some(krnl_core::AppError::App { code: "quota_exceeded", .. })
    ));
    assert_eq!(count(&served, "fileChunks"), 4);
    assert_eq!(count(&served, "_storage"), 2);
    served.app.store.write(|w| storage::delete(w, &id)).unwrap();
    assert_eq!(
        served
            .app
            .store
            .read(|r| storage::read_range(r, &copy_path, bytes.len() as u64, 0, bytes.len() as u64 - 1))
            .unwrap(),
        bytes
    );
    let empty = upload(&served, "workspace_3", &[]).await;
    let empty_copy = served
        .app
        .store
        .write(|w| storage::copy_stored_file(w, &served.app, &empty, target, "new_owner", Limits::default()))
        .unwrap();
    assert_eq!(metadata(&served, &empty_copy).size, 0);
    let error = served
        .app
        .store
        .write(|w| {
            storage::copy_stored_file(w, &served.app, &new_id(Table::Storage), target, "new_owner", Limits::default())
        })
        .unwrap_err();
    assert_eq!(error.to_string(), "No such template attachment");
    served
        .app
        .store
        .write(|w| {
            w.conn().execute("delete from fileChunks where id = ?1", [&copy_path])?;
            Ok(())
        })
        .unwrap();
    let error = served
        .app
        .store
        .write(|w| storage::copy_stored_file(w, &served.app, &copied, target, "new_owner", Limits::default()))
        .unwrap_err();
    assert_eq!(error.to_string(), "That file is no longer stored");
}

#[tokio::test]
async fn workspace_lists_are_limited_in_id_order_with_sizes() {
    let served = served("lists", None).await;
    let mut expected = Vec::new();
    for size in [3, 0, 7] {
        expected.push((upload(&served, "workspace_3", &vec![1; size]).await, size as u64));
    }
    upload(&served, "other_workspace", &[1, 2]).await;
    expected.sort();
    for limit in [-2.0, 0.0, 1.9, 2.0, 100.0] {
        let rows = served.app.store.read(|r| storage::stored_files_in(r, "workspace_3", limit)).unwrap();
        let rows: Vec<_> = rows.into_iter().map(|r| (r.id, r.size)).collect();
        assert_eq!(rows, expected[..(limit.floor().max(0.0) as usize).min(expected.len())]);
    }
    assert!(served.app.store.read(|r| storage::stored_files_in(r, "missing", 100.0)).unwrap().is_empty());
}

#[tokio::test]
async fn download_links_have_the_same_scoped_token_and_window_as_typescript() {
    let served = served("links", None).await;
    let id = upload(&served, "workspace_3", &[1]).await;
    let path = path(&served, &id);
    for missing in [new_id(Table::Storage), new_id(Table::Users), "not-an-id".into()] {
        assert!(served.app.store.read(|r| storage::get_url(&served.app, r, &missing, None)).unwrap().is_none());
        assert!(served.app.store.read(|r| storage::get_metadata(r, &missing)).unwrap().is_none());
    }
    let context = storage::StorageContext {
        identity: Some(storage::StorageIdentity {
            issuer: "test".into(),
            subject: "owner".into(),
            token_identifier: "test|owner".into(),
        }),
        credential: Some(storage::StorageCredential {
            token_hash: "hash".into(),
            agent: "agent".into(),
            mcp: true,
            grant: Some("grant".into()),
        }),
    };
    for context in [None, Some(&context)] {
        let (first, second) = served
            .app
            .store
            .read(|r| {
                Ok((
                    storage::get_url(&served.app, r, &id, context)?.unwrap(),
                    storage::get_url(&served.app, r, &id, context)?.unwrap(),
                ))
            })
            .unwrap();
        assert_eq!(first, second);
        let uri = first.parse().unwrap();
        let Query(query) = Query::<Vec<(String, String)>>::try_from_uri(&uri).unwrap();
        assert_eq!(query.iter().find(|(k, _)| k == "storageId").unwrap().1, id);
        let token = &query.iter().find(|(k, _)| k == "token").unwrap().1;
        let (payload, signature) = token.split_once('.').unwrap();
        assert_eq!(signature, storage::sign(&served.app.secrets.topic, "download", payload));
        let signed: Value = serde_json::from_slice(&URL_SAFE_NO_PAD.decode(payload).unwrap()).unwrap();
        assert_eq!(signed["v"], 1);
        assert_eq!(signed["path"], path);
        assert_eq!(signed["storageId"], id);
        let exp = signed["exp"].as_u64().unwrap();
        assert_eq!(exp % storage::LINK_WINDOW_MS, 0);
        let now = krnl_api::functions::now_ms() as u64;
        assert!(exp >= now + storage::DOWNLOAD_TTL_MS - 1000);
        assert!(exp <= now + storage::DOWNLOAD_TTL_MS + storage::LINK_WINDOW_MS);
        assert_eq!(
            signed["identity"],
            context.map(|c| serde_json::to_value(&c.identity).unwrap()).unwrap_or(Value::Null)
        );
        if let Some(context) = context {
            assert_eq!(signed["credential"], serde_json::to_value(&context.credential).unwrap());
        } else {
            assert!(!signed.as_object().unwrap().contains_key("credential"));
        }
    }
    assert_eq!(
        storage::storage_generate_upload_url().unwrap_err().to_string(),
        "Upload links need an owner, a target and a workspace"
    );
    let minted = storage::mint_upload_url(&served.app, &grant("workspace_3"));
    assert_eq!(send(&served, &minted, &[1], None, false).await.status, 200);
}

#[tokio::test]
async fn the_upload_route_stays_behind_local_only() {
    let served = served("local-only", None).await;
    let mut stream = tokio::net::TcpStream::connect(("127.0.0.1", served.port)).await.unwrap();
    let request = format!("POST /api/storage/upload HTTP/1.1\r\nHost: attacker.example:{}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n", served.port);
    stream.write_all(request.as_bytes()).await.unwrap();
    let mut response = String::new();
    stream.read_to_string(&mut response).await.unwrap();
    assert_eq!(&response[9..12], "403");
    assert!(response.ends_with("Wrong host"));
}

/// One GET through the whole router, as a browser follows a file link.
async fn get(served: &Served, target: &str, host: Option<&str>) -> (u16, String, Value) {
    let host = host.map_or_else(|| format!("127.0.0.1:{}", served.port), str::to_owned);
    let mut stream = tokio::net::TcpStream::connect(("127.0.0.1", served.port)).await.unwrap();
    let request = format!("GET {target} HTTP/1.1\r\nHost: {host}\r\nConnection: close\r\n\r\n");
    stream.write_all(request.as_bytes()).await.unwrap();
    let mut response = String::new();
    stream.read_to_string(&mut response).await.unwrap();
    let (headers, body) = response.split_once("\r\n\r\n").unwrap();
    (headers[9..12].parse().unwrap(), headers.to_ascii_lowercase(), serde_json::from_str(body).unwrap_or(Value::Null))
}

// TS: hub/server/handler.ts:413-414. A file link reaches the download route, which checks it, rather
// than the UI's fallback; a GET of the upload path is a download like any other.
#[tokio::test]
async fn file_links_reach_the_download_route_behind_local_only() {
    let served = served("download-route", None).await;
    let id = upload(&served, "workspace_3", b"bytes").await;
    let path = path(&served, &id);
    for target in [
        format!("/api/storage/{path}?storageId={id}"),
        format!("/api/storage/{path}/?storageId={id}&token=a.b"),
        "/api/storage/upload".to_owned(),
        "/api/storage/a/b".to_owned(),
    ] {
        let (status, headers, body) = get(&served, &target, None).await;
        assert_eq!((status, body), (403, json!({ "error": "Invalid download link" })), "{target}");
        assert!(headers.contains("cache-control: private, no-store"), "{headers}");
    }
    // A signed link whose caller may not read the file: here nobody claims it.
    let url = storage::public_url(&served.app, &path, Some(&id), None);
    let target = &url[url.find("/api/").unwrap()..];
    let (status, _, body) = get(&served, target, None).await;
    assert_eq!((status, body), (403, json!({ "error": "No access to that file" })));
    let (status, _, _) = get(&served, target, Some("attacker.example")).await;
    assert_eq!(status, 403);
    // A path decodeURIComponent refuses.
    let (status, _, _) = get(&served, "/api/storage/%E0%A4%A", None).await;
    assert_eq!(status, 500);
}

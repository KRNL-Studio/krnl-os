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
    for _ in 0..8 {
        host.pull_with_imported_files(source.clone()).await.unwrap();
        let file = call(app, "query", "filesAccess:read", json!({"storageId":storage})).await;
        if let Some(url) = file["value"]["url"].as_str() {
            let path = &url[url.find("/api/").unwrap()..];
            return http(app, "GET", path, None, Vec::new()).await;
        }
    }
    panic!("native background pulls saw the signed manifest but never published its bytes");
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

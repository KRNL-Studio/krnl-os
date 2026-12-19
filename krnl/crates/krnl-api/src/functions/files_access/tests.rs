//! hub/server/files.test.ts (the cases that need no chunked upload route or boards), the canUpload
//! case of hub/convex/runLevels.test.ts, and the file calls of hub/server/handler.test.ts. Rows the core
//! has no function for yet are put in the store as today's functions write them, as the TypeScript
//! tests do. A file is stored as the small-upload route stores one (`storage::record_upload`).
//!
//! Left out until their routes or tables are ported: the chunked attachment routes (round trip,
//! unfinished and expired sessions, chunk order and size, finish re-checks), board media, and the
//! sweep.

use std::sync::Arc;

use axum::body::Body;
use axum::extract::{Request, State};
use axum::http::{header, HeaderMap, StatusCode};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use krnl_core::{AppError, Table};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use super::*;
use crate::functions::world::{person, World};
use crate::functions::{self as f, now_ms};
use crate::rpc::Ctx;
use crate::storage::{self, StorageContext, StorageCredential, UploadRecord};
use crate::{App, Identity};

const ALL_EDIT: &str = "edit";

fn hex(s: &str) -> String {
    hex::encode(Sha256::digest(s.as_bytes()))
}

struct Files {
    w: World,
    folder: String,
    doc: String,
    other_doc: String,
    viewer: Identity,
    viewer_id: String,
    outsider: Identity,
    outsider_id: String,
    foreign_ws: String,
    foreign_doc: String,
}

/// files.test.ts `beforeEach`: an owner and a viewer with every level, a project with a folder and
/// a page in it, a page outside it, and an outsider with a page in a workspace of their own.
fn files(name: &str) -> Files {
    let w = World::new(name);
    let (viewer, viewer_id) = w.join("viewer");
    let project = w.put(
        Table::Projects,
        json!({ "workspaceId": w.ws, "name": "Project", "key": "P", "color": "blue", "status": "active",
                "nextIssueNumber": 1, "order": 0 }),
    );
    let folder = w.put(
        Table::Folders,
        json!({ "workspaceId": w.ws, "projectId": project, "name": "Private folder", "order": 0 }),
    );
    let page = |ws: &str, by: &str, title: &str, more: Value| {
        let mut row = json!({ "workspaceId": ws, "title": title, "markdown": "", "createdBy": by, "updatedBy": by,
                              "updatedAt": now_ms(), "archived": false });
        row.as_object_mut().unwrap().extend(fields(more));
        w.put(Table::Docs, row)
    };
    let doc = page(&w.ws, &w.me, "Source PDF", json!({ "projectId": project, "folderId": folder }));
    let other_doc = page(&w.ws, &w.me, "Other doc", json!({}));
    let outsider = person("outsider");
    w.ok(&outsider, "users:ensure", json!({}));
    let foreign_ws = w.ok(&outsider, "workspaces:create", json!({ "name": "Foreign" })).as_str().unwrap().to_owned();
    let outsider_id = w.ok(&outsider, "workspaces:get", json!({ "workspaceId": foreign_ws }))["me"]["_id"]
        .as_str()
        .unwrap()
        .to_owned();
    let foreign_doc = page(&foreign_ws, &outsider_id, "Foreign doc", json!({}));
    Files { folder, doc, other_doc, viewer, viewer_id, outsider, outsider_id, foreign_ws, foreign_doc, w }
}

impl Files {
    fn app(&self) -> &Arc<App> {
        &self.w.app
    }

    /// A file stored as the small-upload route stores one, claimed by nothing yet.
    fn stored(&self, bytes: &[u8], content_type: &str) -> String {
        self.stored_by(&self.w.me.clone(), &self.w.ws.clone(), bytes, content_type)
    }

    /// A file uploaded by `owner` (a member) in `workspace`, claimed by nothing yet.
    fn stored_by(&self, owner: &str, workspace: &str, bytes: &[u8], content_type: &str) -> String {
        let path = format!("file-{}", hex(&format!("{}{}", now_ms(), rand::random::<u64>())));
        self.app()
            .store
            .write(|w| {
                storage::put_bytes(w, &path, bytes)?;
                storage::record_upload(
                    w,
                    &UploadRecord {
                        path: path.clone(),
                        store: "postgres".into(),
                        key: path.clone(),
                        workspace_id: workspace.into(),
                        owner: owner.into(),
                        size: bytes.len() as u64,
                        sha256: String::new(),
                        content_type: Some(content_type.into()),
                        grant: None,
                    },
                )
            })
            .unwrap()
    }

    /// files.test.ts `uploaded`: a file `who` uploads and attaches to the page in the folder.
    fn uploaded(&self, who: &Identity) -> Value {
        let by = if who.token_identifier == self.viewer.token_identifier { &self.viewer_id } else { &self.w.me };
        let id = self.stored_by(by, &self.w.ws, b"private binary attachment", "application/pdf");
        self.w.ok(who, "filesAccess:attach", json!({ "docId": self.doc, "storageId": id, "name": "private.pdf" }))
    }

    fn path_of(&self, id: &str) -> String {
        self.app().store.read(|r| Ok(r.get(Table::Storage, id)?.unwrap()["path"].as_str().unwrap().to_owned())).unwrap()
    }

    /// A link to the file for a caller, as `ctx.storage.getUrl` mints one.
    fn link(&self, id: &str, context: StorageContext) -> String {
        storage::public_url(self.app(), &self.path_of(id), Some(id), Some(&context))
    }

    fn read(&self, who: &Identity, id: &str) -> Value {
        self.w.ok(who, "filesAccess:read", json!({ "storageId": id }))
    }

    fn list(&self, who: &Identity, doc: &str) -> Value {
        self.w.ok(who, "filesAccess:list", json!({ "docId": doc }))
    }

    fn restrict(&self, members: Option<Vec<&str>>) {
        let to = members.map_or(Value::Null, |m| json!(m));
        self.app()
            .store
            .write(|w| {
                let mut patch = Doc::new();
                patch.insert("restrictedTo".into(), to.clone());
                if to.is_null() {
                    // Convex's `patch` with undefined takes the field off.
                    w.conn().execute(
                        "update folders set doc = json_remove(doc, '$.restrictedTo') where id = ?1",
                        [&self.folder],
                    )?;
                    return Ok(());
                }
                w.patch(Table::Folders, &self.folder, patch).map(|_| ())
            })
            .unwrap();
    }

    fn count(&self, table: &str) -> i64 {
        assert!(["fileChunks", "_storage", "docMedia"].contains(&table));
        self.app()
            .store
            .read(|r| Ok(r.conn().query_row(&format!("select count(*) from {table}"), [], |row| row.get(0))?))
            .unwrap()
    }
}

struct Got {
    status: StatusCode,
    headers: HeaderMap,
    body: Vec<u8>,
}

impl Got {
    fn json(&self) -> Value {
        serde_json::from_slice(&self.body).unwrap()
    }
}

/// GET a link, as a browser follows one, with a `range` if given.
async fn get(app: &Arc<App>, url: &str, range: Option<&str>) -> Got {
    let at = url.find("/api/").map_or(url, |i| &url[i..]);
    let mut req = Request::builder().uri(at);
    if let Some(range) = range {
        req = req.header(header::RANGE, range);
    }
    let answer = storage::serve_file(State(app.clone()), req.body(Body::empty()).unwrap()).await;
    let status = answer.status();
    let headers = answer.headers().clone();
    let body = axum::body::to_bytes(answer.into_body(), usize::MAX).await.unwrap().to_vec();
    Got { status, headers, body }
}

async fn download(f: &Files, url: &str) -> Got {
    get(f.app(), url, None).await
}

fn me(f: &Files) -> StorageContext {
    storage::context_for(&f.w.owner)
}

fn url_of(v: &Value) -> &str {
    v["url"].as_str().unwrap()
}

/// The link's query with `key` set to `value`.
fn with(url: &str, key: &str, value: &str) -> String {
    let (path, query) = url.split_once('?').unwrap_or((url, ""));
    let mut parts: Vec<String> =
        query.split('&').filter(|p| !p.is_empty() && p.split_once('=').unwrap().0 != key).map(str::to_owned).collect();
    parts.push(format!("{key}={value}"));
    format!("{path}?{}", parts.join("&"))
}

// TS: files.test.ts:104
#[tokio::test]
async fn one_reader_gets_the_same_file_link_within_a_window_so_the_browser_can_reuse_it() {
    let f = files("same-link");
    let file = f.uploaded(&f.w.owner);
    let id = file["storageId"].as_str().unwrap();
    assert_eq!(download(&f, url_of(&file)).await.status, StatusCode::OK);
    let context = StorageContext {
        identity: None,
        credential: Some(StorageCredential { token_hash: "h".into(), agent: "a".into(), mcp: false, grant: None }),
    };
    let first = f.link(id, context.clone());
    assert_eq!(f.link(id, context), first);
    let token = first.split("token=").nth(1).unwrap();
    let payload: Value =
        serde_json::from_slice(&URL_SAFE_NO_PAD.decode(token.split('.').next().unwrap()).unwrap()).unwrap();
    let exp = payload["exp"].as_f64().unwrap();
    assert_eq!(exp % (5.0 * 60_000.0), 0.0);
    assert!(exp - now_ms() > storage::DOWNLOAD_TTL_MS as f64 - 1000.0);
}

// TS: files.test.ts:86, the download half: the bytes, cached by this browser only and never past
// the link's expiry, sent as an attachment; and ranges (files-r2.test.ts:397).
#[tokio::test]
async fn a_download_sends_the_bytes_privately_and_whole_or_in_a_range() {
    let f = files("download");
    let file = f.uploaded(&f.w.owner);
    let url = url_of(&file);
    assert_eq!(file["name"], json!("private.pdf"));
    assert_eq!(file["contentType"], json!("application/pdf"));
    assert_eq!(file["size"], json!(25));
    let got = download(&f, url).await;
    assert_eq!(got.status, StatusCode::OK);
    assert_eq!(got.body, b"private binary attachment");
    let cache = got.headers[header::CACHE_CONTROL].to_str().unwrap();
    let age: u64 = cache.strip_prefix("private, max-age=").unwrap().parse().unwrap();
    assert!(age > 0 && age <= 600, "{cache}");
    assert_eq!(
        got.headers[header::CONTENT_DISPOSITION],
        "attachment; filename=\"private.pdf\"; filename*=UTF-8''private.pdf"
    );
    assert_eq!(got.headers[header::X_CONTENT_TYPE_OPTIONS], "nosniff");
    assert_eq!(got.headers[header::REFERRER_POLICY], "no-referrer");
    assert_eq!(got.headers[header::CONTENT_SECURITY_POLICY], "sandbox; default-src 'none'; frame-ancestors 'none'");
    assert_eq!(got.headers[header::ACCEPT_RANGES], "bytes");
    // A PDF is a file to save: only a picture, a sound or a video goes under its own type.
    assert_eq!(got.headers[header::CONTENT_TYPE], "application/octet-stream");
    assert_eq!(got.headers[header::CONTENT_LENGTH], "25");

    let part = get(f.app(), url, Some("bytes=8-13")).await;
    assert_eq!(part.status, StatusCode::PARTIAL_CONTENT);
    assert_eq!(part.body, b"binary");
    assert_eq!(part.headers[header::CONTENT_RANGE], "bytes 8-13/25");
    assert_eq!(part.headers[header::CONTENT_LENGTH], "6");
    // A part of the file is sent as privately as the whole of it.
    for name in [
        header::CONTENT_TYPE,
        header::CONTENT_DISPOSITION,
        header::X_CONTENT_TYPE_OPTIONS,
        header::REFERRER_POLICY,
        header::CONTENT_SECURITY_POLICY,
        header::ACCEPT_RANGES,
    ] {
        assert_eq!(part.headers.get(&name), got.headers.get(&name), "{name}");
        assert_eq!(part.headers.get_all(&name).iter().count(), 1, "{name}");
    }
    // Cached by this browser only, never past the link's expiry: the age is counted when each answer is made.
    assert!(part.headers[header::CACHE_CONTROL].to_str().unwrap().starts_with("private, max-age="));
    let tail = get(f.app(), url, Some("bytes=-10")).await;
    assert_eq!(tail.body, b"attachment");
    let past = get(f.app(), url, Some("bytes=25-")).await;
    assert_eq!(past.status, StatusCode::RANGE_NOT_SATISFIABLE);
    assert_eq!(past.headers[header::CONTENT_RANGE], "bytes */25");
    assert_eq!(past.headers[header::CACHE_CONTROL], "private, no-store");
    assert!(past.body.is_empty());
    // A range this parser does not read is the whole file.
    assert_eq!(get(f.app(), url, Some("bytes=0-1,4-5")).await.status, StatusCode::OK);

    // An image is shown in place; a name with letters outside ASCII is kept in filename*.
    let image = f.stored(&[1, 2, 3], "image/png");
    let shown =
        f.w.ok(&f.w.owner, "filesAccess:attach", json!({ "docId": f.doc, "storageId": image, "name": "Café 🎉.png" }));
    let got = download(&f, url_of(&shown)).await;
    assert_eq!(got.body, [1, 2, 3]);
    assert_eq!(
        got.headers[header::CONTENT_DISPOSITION],
        "inline; filename=\"Caf_ __.png\"; filename*=UTF-8''Caf%C3%A9%20%F0%9F%8E%89.png"
    );
    // An empty file is a 200 with no bytes.
    let empty = f.stored(&[], "text/plain");
    let empty = f.w.ok(&f.w.owner, "filesAccess:attach", json!({ "docId": f.doc, "storageId": empty, "name": "e" }));
    let got = download(&f, url_of(&empty)).await;
    assert_eq!((got.status, got.body.len()), (StatusCode::OK, 0));
    assert_eq!(got.headers[header::CONTENT_LENGTH], "0");
}

// Someone's HTML or SVG, opened from its link in a tab or the app's window, runs nothing on the core's
// origin: it is sandboxed with no scripts, styles or requests, however it is typed or named.
#[tokio::test]
async fn a_stored_page_or_picture_never_runs_as_the_app() {
    let f = files("active-content");
    for (bytes, kind, name) in [
        (&b"<script>parent.fetch('/api/rpc')</script>"[..], "text/html", "page.html"),
        (b"<svg xmlns='http://www.w3.org/2000/svg'><script>alert(1)</script></svg>", "image/svg+xml", "a.svg"),
        (b"<script>1</script>", "application/xhtml+xml", "x.xhtml"),
        (&[1, 2, 3], "image/png", "shown.png"),
    ] {
        let stored = f.stored(bytes, kind);
        let file =
            f.w.ok(&f.w.owner, "filesAccess:attach", json!({ "docId": f.doc, "storageId": stored, "name": name }));
        let got = download(&f, url_of(&file)).await;
        assert_eq!(got.status, StatusCode::OK, "{kind}");
        let csp = got.headers[header::CONTENT_SECURITY_POLICY].to_str().unwrap();
        assert!(csp.split(';').any(|d| d.trim() == "sandbox"), "{kind}: {csp}");
        assert!(csp.contains("default-src 'none'"), "{kind}: {csp}");
        assert_eq!(got.headers.get_all(header::CONTENT_SECURITY_POLICY).iter().count(), 1, "{kind}");
        assert_eq!(got.headers[header::X_CONTENT_TYPE_OPTIONS], "nosniff", "{kind}");
        // Only a raster picture is shown in place. A page, or an SVG opened from its link, downloads.
        let disposition = got.headers[header::CONTENT_DISPOSITION].to_str().unwrap();
        assert_eq!(disposition.starts_with("inline;"), kind == "image/png", "{kind}: {disposition}");
    }
    // A part of a file carries the same policy.
    let page = f.stored(b"<script>1</script>", "text/html");
    let page = f.w.ok(&f.w.owner, "filesAccess:attach", json!({ "docId": f.doc, "storageId": page, "name": "p.html" }));
    let part = get(f.app(), url_of(&page), Some("bytes=0-3")).await;
    assert_eq!(part.status, StatusCode::PARTIAL_CONTENT);
    assert_eq!(part.headers[header::CONTENT_SECURITY_POLICY], storage::STORED_FILE_CSP);
}

// TS: files.test.ts (a stored file is sent under its own type only when it is a picture, a sound or a
// video). Whatever type the uploader gave, a script or a style sheet is never sent as one.
#[tokio::test]
async fn a_stored_file_is_sent_under_its_own_type_only_when_it_is_a_picture_a_sound_or_a_video() {
    let f = files("served-types");
    let sent = |kind: &'static str| {
        let f = &f;
        async move {
            let stored = f.stored(format!("<script>1</script>{kind}").as_bytes(), kind);
            let file =
                f.w.ok(&f.w.owner, "filesAccess:attach", json!({ "docId": f.doc, "storageId": stored, "name": "f" }));
            // The uploader's type stays in the metadata, for the UI.
            assert_eq!(file["contentType"], kind);
            let got = download(f, url_of(&file)).await;
            assert_eq!(got.status, StatusCode::OK, "{kind}");
            assert_eq!(got.headers[header::X_CONTENT_TYPE_OPTIONS], "nosniff");
            assert_eq!(got.headers[header::CONTENT_SECURITY_POLICY], storage::STORED_FILE_CSP);
            let disposition = got.headers[header::CONTENT_DISPOSITION].to_str().unwrap().to_owned();
            (got.headers[header::CONTENT_TYPE].to_str().unwrap().to_owned(), disposition, url_of(&file).to_owned())
        }
    };
    for kind in [
        "text/javascript",
        "application/javascript",
        "text/html",
        "text/css",
        "application/json",
        "text/xml",
        "application/xhtml+xml",
        "application/pdf",
        "text/javascript; charset=utf-8",
        "Text/JavaScript",
        "application/x-unknown",
    ] {
        let (served, disposition, _) = sent(kind).await;
        assert_eq!(served, "application/octet-stream", "{kind}");
        assert!(disposition.starts_with("attachment;"), "{kind}: {disposition}");
    }
    for kind in ["image/png", "image/jpeg", "image/gif", "image/webp"] {
        let (served, disposition, _) = sent(kind).await;
        assert_eq!(served, kind);
        assert!(disposition.starts_with("inline;"), "{kind}: {disposition}");
    }
    for (kind, served_as) in [("image/png; charset=x", "image/png"), ("IMAGE/PNG", "image/png")] {
        let (served, disposition, _) = sent(kind).await;
        assert_eq!(served, served_as, "{kind}");
        assert!(disposition.starts_with("inline;"), "{kind}: {disposition}");
    }
    for kind in ["image/avif", "image/bmp", "video/mp4", "video/webm", "audio/mpeg", "audio/wav"] {
        let (served, disposition, _) = sent(kind).await;
        assert_eq!(served, kind);
        assert!(disposition.starts_with("attachment;"), "{kind}: {disposition}");
    }
    // An SVG is sent as itself, so an <img> draws it, but as an attachment: opened from its link it downloads.
    for kind in ["image/svg+xml", "IMAGE/SVG+XML", "image/svg+xml; charset=utf-8"] {
        let (served, disposition, _) = sent(kind).await;
        assert_eq!(served, "image/svg+xml", "{kind}");
        assert!(disposition.starts_with("attachment;"), "{kind}: {disposition}");
    }
    // A part of a file is sent the same way.
    let (_, _, url) = sent("text/javascript").await;
    let part = get(f.app(), &url, Some("bytes=0-7")).await;
    assert_eq!(part.status, StatusCode::PARTIAL_CONTENT);
    assert_eq!(part.headers[header::CONTENT_TYPE], "application/octet-stream");
}

// TS: files.test.ts (the type a stored file is sent as)
#[test]
fn the_type_a_stored_file_is_sent_as() {
    let bytes = ("application/octet-stream", false);
    for stored in [
        "text/javascript",
        "text/html",
        "text/css",
        "application/ecmascript",
        "text/xml",
        "image/svg",
        "image/svg+xml/x",
        "image/svgxml",
        "image/png/x",
        "image/pngx",
        " image/png",
        "image\\png",
        "",
    ] {
        assert_eq!(storage::served_as(stored), bytes, "{stored}");
    }
    assert_eq!(storage::served_as("IMAGE/PNG"), ("image/png", true));
    assert_eq!(storage::served_as("image/jpeg;q=1"), ("image/jpeg", true));
    assert_eq!(storage::served_as("image/webp \t; x"), ("image/webp", true));
    assert_eq!(storage::served_as("Video/MP4; codecs=\"avc1\""), ("video/mp4", false));
    assert_eq!(storage::served_as("audio/flac"), ("audio/flac", false));
    // An SVG: its own type, never in place.
    for stored in ["image/svg+xml", "Image/SVG+XML", "image/svg+xml; charset=utf-8"] {
        assert_eq!(storage::served_as(stored), ("image/svg+xml", false), "{stored}");
    }
    // Every type sent as itself: pictures shown in place, sounds and videos to play.
    for kind in ["image/png", "image/jpeg", "image/gif", "image/webp"] {
        assert_eq!(storage::served_as(kind), (kind, true));
    }
    for kind in [
        "image/avif",
        "image/bmp",
        "image/svg+xml",
        "video/mp4",
        "video/webm",
        "video/ogg",
        "video/quicktime",
        "video/x-m4v",
        "video/3gpp",
        "video/x-matroska",
        "audio/mpeg",
        "audio/mp3",
        "audio/mp4",
        "audio/x-m4a",
        "audio/aac",
        "audio/wav",
        "audio/x-wav",
        "audio/wave",
        "audio/ogg",
        "audio/webm",
        "audio/flac",
        "audio/x-flac",
        "audio/aiff",
        "audio/x-aiff",
    ] {
        assert_eq!(storage::served_as(kind), (kind, false));
    }
}

// TS: files-r2.test.ts:397
#[test]
fn byte_ranges_read_as_today() {
    use storage::{byte_range, ByteRange::*};
    let part = |start, end| Part { start, end };
    assert_eq!(byte_range(None, 10), Whole);
    assert_eq!(byte_range(Some("bytes=0-3"), 10), part(0, 3));
    assert_eq!(byte_range(Some("bytes=4-"), 10), part(4, 9));
    assert_eq!(byte_range(Some("bytes=-4"), 10), part(6, 9));
    assert_eq!(byte_range(Some("bytes=-40"), 10), part(0, 9));
    assert_eq!(byte_range(Some("bytes=5-100"), 10), part(5, 9));
    assert_eq!(byte_range(Some("bytes=10-"), 10), Unsatisfiable);
    assert_eq!(byte_range(Some("bytes=6-2"), 10), Unsatisfiable);
    assert_eq!(byte_range(Some("bytes=-0"), 10), Unsatisfiable);
    assert_eq!(byte_range(Some(" bytes=1-2 "), 10), part(1, 2));
    assert_eq!(byte_range(Some("bytes=-"), 10), Whole);
    assert_eq!(byte_range(Some("bytes=0-1"), 0), Unsatisfiable);
    assert_eq!(byte_range(Some("bytes=a-1"), 10), Whole);
    assert_eq!(byte_range(Some("bytes=0-99999999999999999999999"), 10), part(0, 9));
}

// TS: files.test.ts:118
#[tokio::test]
async fn unsigned_urls_token_alteration_expired_links_and_links_for_another_path_fail_closed() {
    let f = files("fail-closed");
    let file = f.uploaded(&f.w.owner);
    let url = url_of(&file).to_owned();
    let refused = |got: Got, why: &str| {
        assert_eq!(got.status, StatusCode::FORBIDDEN);
        assert_eq!(got.json(), json!({ "error": why }));
        assert_eq!(got.headers[header::CACHE_CONTROL], "private, no-store");
    };
    refused(download(&f, url.split('?').next().unwrap()).await, "Invalid download link");
    refused(download(&f, &with(&url, "storageId", "some-other-id")).await, "Download link expired");
    let token = url.split("token=").nth(1).unwrap();
    let (payload, _) = token.split_once('.').unwrap();
    refused(download(&f, &with(&url, "token", &format!("{payload}.forged"))).await, "Invalid download link");
    refused(download(&f, &with(&url, "token", &format!("{payload}.a.b"))).await, "Invalid download link");
    refused(download(&f, &with(&url, "token", &"x".repeat(8001))).await, "Invalid download link");
    let mut signed: Value = serde_json::from_slice(&URL_SAFE_NO_PAD.decode(payload).unwrap()).unwrap();
    let resign = |signed: &Value| {
        let p = URL_SAFE_NO_PAD.encode(serde_json::to_vec(signed).unwrap());
        format!("{p}.{}", storage::sign(&f.app().secrets.topic, "download", &p))
    };
    signed["exp"] = json!(now_ms() - 1.0);
    refused(download(&f, &with(&url, "token", &resign(&signed))).await, "Download link expired");
    signed["exp"] = json!(now_ms() + storage::DOWNLOAD_TTL_MS as f64 * 3.0);
    refused(download(&f, &with(&url, "token", &resign(&signed))).await, "Download link expired");
    // Another path with this link's token.
    let elsewhere = url.replacen(&f.path_of(file["storageId"].as_str().unwrap()), "another-path", 1);
    refused(download(&f, &elsewhere).await, "Download link expired");
    // A link signed with another secret.
    let other = URL_SAFE_NO_PAD.encode(b"{}");
    let forged = format!("{other}.{}", storage::sign(b"some other secret", "download", &other));
    refused(download(&f, &with(&url, "token", &forged)).await, "Invalid download link");
    // The link itself still works.
    assert_eq!(download(&f, &url).await.status, StatusCode::OK);
}

// TS: files.test.ts:135
#[tokio::test]
async fn a_previously_minted_url_stops_working_after_folder_or_workspace_access_is_revoked() {
    let f = files("revoked");
    let file = f.uploaded(&f.viewer);
    let id = file["storageId"].as_str().unwrap();
    let url = f.link(id, storage::context_for(&f.viewer));
    assert_eq!(download(&f, &url).await.status, StatusCode::OK);
    f.restrict(Some(vec![]));
    let got = download(&f, &url).await;
    assert_eq!((got.status, got.json()), (StatusCode::FORBIDDEN, json!({ "error": "No access to that file" })));
    assert_eq!(f.read(&f.viewer, id), Value::Null);
    f.restrict(None);
    assert_eq!(download(&f, &url).await.status, StatusCode::OK);
    f.w.patch(Table::Members, &f.viewer_id, json!({ "removed": true }));
    let got = download(&f, &url).await;
    assert_eq!(
        (got.status, got.json()),
        (StatusCode::FORBIDDEN, json!({ "error": "No access to that workspace", "code": "forbidden" }))
    );
}

// TS: files.test.ts:145, without the board half (boards are not in the core yet).
#[tokio::test]
async fn attachment_bytes_cannot_cross_workspaces_or_be_rebound_to_another_document() {
    let f = files("rebound");
    let file = f.uploaded(&f.w.owner);
    let id = file["storageId"].as_str().unwrap();
    assert_eq!(f.read(&f.outsider, id), Value::Null);
    let steal = |who: &Identity, doc: &str| {
        f.w.refused(who, "filesAccess:attach", json!({ "docId": doc, "storageId": id, "name": "steal.pdf" }))
    };
    // Someone else's upload is answered as one that is not there, attached or not (KOB-440).
    assert_eq!(steal(&f.outsider, &f.foreign_doc), "No valid recent upload");
    assert_eq!(steal(&f.w.owner, &f.other_doc), "This file belongs to another attachment");
    // The same page again gives the attachment it has, without a second claim.
    let again = f.w.ok(&f.w.owner, "filesAccess:attach", json!({ "docId": f.doc, "storageId": id, "name": "new.pdf" }));
    assert_eq!(again["name"], json!("private.pdf"));
    assert_eq!(f.count("docMedia"), 1);
    assert_eq!(download(&f, url_of(&file)).await.status, StatusCode::OK);
    // The outsider's own link to it is refused too.
    let theirs = f.link(id, storage::context_for(&f.outsider));
    let got = download(&f, &theirs).await;
    assert_eq!(got.json(), json!({ "error": "No access to that workspace", "code": "forbidden" }));
}

// TS: hub/server/files.test.ts, "an editor can remove an attachment" and "only an app file URL claims an escaped storage id".
#[tokio::test]
async fn an_editor_can_remove_an_attachment_the_page_no_longer_shows_and_its_bytes_go_with_it() {
    let f = files("detach");
    let file = f.uploaded(&f.w.owner);
    let id = file["storageId"].as_str().unwrap();
    let detach =
        |who: &Identity, doc: &str| f.w.call(who, "filesAccess:detach", json!({ "docId": doc, "storageId": id }));
    let refused = |r: Result<Value, AppError>| r.unwrap_err().to_string();
    // The page still shows the file: removing it would break the page.
    f.w.patch(Table::Docs, &f.doc, json!({ "markdown": format!("![](atlas://file/{id})") }));
    assert_eq!(refused(detach(&f.w.owner, &f.doc)), "The page still shows this file. Remove it from the page first.");
    let block = |url: &str| json!([{ "type": "file", "props": { "url": url } }]);
    f.w.patch(Table::Docs, &f.doc, json!({ "markdown": "No file here now", "blocks": block(url_of(&file)) }));
    assert_eq!(refused(detach(&f.w.owner, &f.doc)), "The page still shows this file. Remove it from the page first.");
    // An outside URL with the same path and query is not a reference to this file.
    let foreign = format!("https://example.com/api/storage/p?storageId={id}");
    f.w.patch(Table::Docs, &f.doc, json!({ "blocks": block(&foreign) }));
    assert_eq!(refused(detach(&f.outsider, &f.doc)), "No access to that workspace");
    assert_eq!(refused(detach(&f.w.owner, &f.other_doc)), "That file is not attached to this page");
    assert_eq!(detach(&f.w.owner, &f.doc).unwrap(), Value::Null);
    assert_eq!(f.list(&f.w.owner, &f.doc), json!([]));
    assert_eq!(f.read(&f.w.owner, id), Value::Null);
    assert_ne!(download(&f, url_of(&file)).await.status, StatusCode::OK);
    assert_eq!((f.count("fileChunks"), f.count("_storage"), f.count("docMedia")), (0, 0, 0));
}

// TS: files.test.ts:171
#[tokio::test]
async fn a_file_an_older_revision_shows_leaves_the_page_but_stays_readable_so_the_revision_still_opens() {
    let f = files("revision");
    let file = f.uploaded(&f.w.owner);
    let id = file["storageId"].as_str().unwrap();
    let detach = || f.w.call(&f.w.owner, "filesAccess:detach", json!({ "docId": f.doc, "storageId": id }));
    f.w.put(
        Table::DocRevisions,
        json!({ "docId": f.doc, "workspaceId": f.w.ws, "revision": 1, "markdown": format!("See ![](atlas://file/{id})"),
                "createdBy": f.w.me, "createdAt": now_ms(), "kind": "edit" }),
    );
    f.w.patch(Table::Docs, &f.doc, json!({ "markdown": "The image is gone from the page now" }));
    assert_eq!(detach().unwrap(), Value::Null);
    // Off the page's attachment list, but the revision's image still loads.
    assert_eq!(f.list(&f.w.owner, &f.doc), json!([]));
    assert_eq!(f.read(&f.w.owner, id)["storageId"], json!(id));
    assert_eq!(download(&f, url_of(&file)).await.status, StatusCode::OK);
    // Removing it again says it is not attached.
    assert_eq!(detach().unwrap_err().to_string(), "That file is not attached to this page");
}

// TS: filesAccess.ts:175: past 2000 revisions read, the file is kept rather than risk one not read.
#[test]
fn a_page_with_more_revisions_than_are_read_keeps_the_file() {
    let f = files("revision-cap");
    let file = f.uploaded(&f.w.owner);
    let id = file["storageId"].as_str().unwrap();
    f.app()
        .store
        .write(|w| {
            for revision in 1..=2000 {
                w.insert(
                    Table::DocRevisions,
                    fields(json!({ "docId": f.doc, "workspaceId": f.w.ws, "revision": revision, "markdown": "plain",
                                   "createdBy": f.w.me, "createdAt": now_ms(), "kind": "edit" })),
                )?;
            }
            Ok(())
        })
        .unwrap();
    let uses = |doc: &str| {
        f.app()
            .store
            .read(|r| {
                let doc = r.get(Table::Docs, doc)?.unwrap();
                Ok(revision_uses(r, &doc, id, None, Some(&Cell::new(REVISIONS_CHECKED)), false)?)
            })
            .unwrap()
    };
    assert!(uses(&f.doc));
    f.app().store.write(|w| Ok(w.conn().execute("delete from docRevisions where ix_revision_v = 2000", [])?)).unwrap();
    assert!(!uses(&f.doc));
    assert!(!uses(&f.other_doc));
}

/// A paragraph and the image block a page shows a file with, as page content.
fn showing(id: &str, text: &str) -> String {
    let blocks = json!([
        { "type": "paragraph", "content": [{ "type": "text", "text": text, "styles": {} }] },
        { "type": "image", "props": { "url": format!("atlas://file/{id}") } },
    ]);
    krnl_docs::document::blocks_node(&blocks).unwrap().to_json_string()
}

// TS: files.test.ts:200
#[tokio::test]
async fn a_file_another_page_or_its_revision_shows_stays_when_it_is_taken_off_its_own_page() {
    let f = files("elsewhere");
    let file = f.uploaded(&f.w.owner);
    let id = file["storageId"].as_str().unwrap();
    let detach = |id: &str| f.w.call(&f.w.owner, "filesAccess:detach", json!({ "docId": f.doc, "storageId": id }));
    // The other page came to show the file before pages were held to their own files.
    f.w.patch(Table::Docs, &f.other_doc, json!({ "markdown": format!("![](atlas://file/{id})") }));
    assert_eq!(detach(id).unwrap(), Value::Null);
    // Off its own page's list, but the other page still shows it, through the claim that stays.
    assert_eq!(f.list(&f.w.owner, &f.doc), json!([]));
    assert_eq!(f.read(&f.w.owner, id)["storageId"], json!(id));
    assert_eq!(download(&f, url_of(&file)).await.status, StatusCode::OK);
    assert_eq!(detach(id).unwrap_err().to_string(), "That file is not attached to this page");
    // Only a revision of the other page shows the second file: it stays as well.
    let second = f.uploaded(&f.w.owner);
    let second_id = second["storageId"].as_str().unwrap();
    f.w.patch(Table::Docs, &f.other_doc, json!({ "markdown": "Nothing shown now" }));
    f.w.put(
        Table::DocRevisions,
        json!({ "docId": f.other_doc, "workspaceId": f.w.ws, "revision": 1,
                "markdown": format!("![](atlas://file/{second_id})"), "createdBy": f.w.me, "createdAt": now_ms(),
                "kind": "edit" }),
    );
    assert_eq!(detach(second_id).unwrap(), Value::Null);
    assert_eq!(download(&f, url_of(&second)).await.status, StatusCode::OK);
    // A page in another workspace does not hold it: its reference could never be read.
    let third = f.uploaded(&f.w.owner);
    let third_id = third["storageId"].as_str().unwrap();
    f.w.patch(Table::Docs, &f.foreign_doc, json!({ "markdown": format!("![](atlas://file/{third_id})") }));
    assert_eq!(detach(third_id).unwrap(), Value::Null);
    assert_ne!(download(&f, url_of(&third)).await.status, StatusCode::OK);
}

// TS: hub/server/files.test.ts:229, KOB-441.
#[test]
fn unrelated_revisions_do_not_count_against_the_other_page_limit() {
    let f = files("elsewhere-cap");
    let file = f.uploaded(&f.w.owner);
    let id = file["storageId"].as_str().unwrap();
    f.app()
        .store
        .write(|w| {
            for revision in 1..=1999 {
                w.insert(
                    Table::DocRevisions,
                    fields(json!({ "docId": f.other_doc, "workspaceId": f.w.ws, "revision": revision,
                                   "markdown": "plain", "createdBy": f.w.me, "createdAt": now_ms(), "kind": "edit" })),
                )?;
            }
            Ok(())
        })
        .unwrap();
    let doc = f.app().store.read(|r| Ok(r.get(Table::Docs, &f.doc)?.unwrap())).unwrap();
    let origin = storage::file_origin(f.app());
    let uses = || f.app().store.read(|r| Ok(elsewhere_uses(r, &doc, id, &origin)?)).unwrap();
    assert!(!uses());
    let last = f.w.put(Table::DocRevisions, json!({
        "docId": f.other_doc, "workspaceId": f.w.ws, "revision": 2000,
        "blocks": [{ "props": { "url": format!("/api/storage/test?storageId=%{:02X}{}", id.as_bytes()[0], &id[1..]) } }],
    }));
    assert!(uses());
    f.w.patch(Table::DocRevisions, &last, json!({ "blocks": [] }));
    assert!(!uses());
}

// TS: files.test.ts:227, and documentTyping.test.ts:112 for what can be written here (the typing
// path is not in the core yet).
#[test]
fn a_page_cannot_newly_show_a_file_another_page_holds_and_keeps_one_it_already_showed() {
    let f = files("own-files");
    let file = f.uploaded(&f.w.owner);
    let id = file["storageId"].as_str().unwrap();
    let ctx = Ctx::new(f.app(), &f.w.owner);
    let init = |doc: &str, content: String| {
        f.app()
            .store
            .write(|w| {
                Ok(f::prosemirror::initialize_document(
                    &ctx,
                    w,
                    doc,
                    &f.w.me,
                    &content,
                    "created",
                    krnl_docs::revisions::RevisionKind::Created,
                )?)
            })
            .map(|_| ())
            .map_err(|e| e.to_string())
    };
    let write = |doc: &str, content: String| {
        f.app()
            .store
            .write(|w| {
                let me = w.get(Table::Members, &f.w.me)?.unwrap();
                let live = f::prosemirror::live_document(w, doc)?;
                let a = json!({ "docId": doc, "content": content, "baseVersion": live.version });
                Ok(f::prosemirror::commit_prepared_document(&ctx, w, &me, a)?.markdown)
            })
            .map_err(|e| e.to_string())
    };
    let refusal = "That file is attached to another page. Upload it to this page instead.";
    assert_eq!(init(&f.other_doc, showing(id, "See the file")).unwrap_err(), refusal);
    // Its own page may show it, and a file no page holds is no one else's.
    init(&f.doc, showing(id, "See the file")).unwrap();
    init(&f.other_doc, showing(&f.stored(b"loose", "application/pdf"), "See the file")).unwrap();
    assert_eq!(write(&f.other_doc, showing(id, "See the file")).unwrap_err(), refusal);
    // A file the page showed before it was claimed elsewhere keeps its place while the page is edited.
    let held = f.stored(b"held", "application/pdf");
    write(&f.other_doc, showing(&held, "See the file")).unwrap();
    f.w.ok(&f.w.owner, "filesAccess:attach", json!({ "docId": f.doc, "storageId": held, "name": "held.pdf" }));
    assert!(write(&f.other_doc, showing(&held, "Edited around the file")).unwrap().contains("Edited around the file"));
    // An id of another table, or a link to a file no one holds, is not a file of another page.
    let junk = format!("{} storageId={}", krnl_core::new_id(Table::Docs), krnl_core::new_id(Table::Storage));
    write(&f.other_doc, showing(&held, &junk)).unwrap();
}

/// The page's first content, written as `docs:create` writes it.
fn init(f: &Files, ctx: &Ctx, doc: &str, content: String) {
    f.app()
        .store
        .write(|w| {
            Ok(f::prosemirror::initialize_document(
                ctx,
                w,
                doc,
                &f.w.me,
                &content,
                "created",
                krnl_docs::revisions::RevisionKind::Created,
            )?)
        })
        .unwrap();
}

/// A whole new body for the page, as `docs:write` replaces one.
fn replace(f: &Files, ctx: &Ctx, doc: &str, content: String) -> Result<(), String> {
    f.app()
        .store
        .write(|w| {
            let me = w.get(Table::Members, &f.w.me)?.unwrap();
            let live = f::prosemirror::live_document(w, doc)?;
            let a = json!({ "docId": doc, "content": content, "baseVersion": live.version });
            Ok(f::prosemirror::commit_prepared_document(ctx, w, &me, a)?.markdown)
        })
        .map(|_| ())
        .map_err(|e| e.to_string())
}

// TS: files.test.ts:246
#[tokio::test]
async fn only_an_app_file_url_claims_an_escaped_storage_id() {
    let f = files("escaped-link");
    f.app().port.set(32123).unwrap();
    let file = f.uploaded(&f.w.owner);
    let id = file["storageId"].as_str().unwrap();
    // The browser reads `storageId=%6b...` as `storageId=k...`.
    let escaped = format!("%{:x}{}", id.as_bytes()[0], &id[1..]);
    let loose = f.stored(b"loose", "application/pdf");
    let ctx = Ctx::new(f.app(), &f.w.owner);
    init(&f, &ctx, &f.other_doc, showing(&loose, "See the file"));
    let refusal = "That file is attached to another page. Upload it to this page instead.";
    let link = format!("{}/api/storage/x?storageId={escaped}", storage::public_origin(f.app()));
    let content = |url: &str| {
        krnl_docs::document::blocks_node(&json!([{ "type": "image", "props": { "url": url } }]))
            .unwrap()
            .to_json_string()
    };
    assert_eq!(replace(&f, &ctx, &f.other_doc, content(&link)).unwrap_err(), refusal);
    let alias = link.replace("127.0.0.1", "localhost");
    assert_eq!(replace(&f, &ctx, &f.other_doc, content(&alias)).unwrap_err(), refusal);
    replace(&f, &ctx, &f.other_doc, content(&alias.replace(":32123", ":32124"))).unwrap();
    for url in [
        format!("storageId=atlas://file/{id}"),
        format!("https://example.com/api/storage/x?storageId={id}"),
        format!("/other?storageId={id}"),
    ] {
        replace(&f, &ctx, &f.other_doc, content(&url)).unwrap();
    }
    // A page that came to show it through an escaped link keeps it when it is taken off its own page.
    f.w.patch(Table::Docs, &f.other_doc, json!({ "markdown": format!("![]({link})") }));
    let detached = f.w.call(&f.w.owner, "filesAccess:detach", json!({ "docId": f.doc, "storageId": id }));
    assert_eq!(detached.unwrap(), Value::Null);
    assert_eq!(download(&f, url_of(&file)).await.status, StatusCode::OK);
}

// TS: files.test.ts:265
#[tokio::test]
async fn detach_first_records_typing_not_yet_in_the_page_row() {
    let f = files("unsettled");
    let file = f.uploaded(&f.w.owner);
    let id = file["storageId"].as_str().unwrap();
    let ctx = Ctx::new(f.app(), &f.w.owner);
    init(&f, &ctx, &f.doc, showing(&f.stored(b"loose", "application/pdf"), "See the file"));
    let version = f.app().store.read(|r| Ok(f::prosemirror::live_document(r, &f.doc)?.version)).unwrap();
    replace(&f, &ctx, &f.doc, showing(id, "See the file")).unwrap();
    // As if the image came in by typing whose copy in the page row and history has not settled.
    f.w.patch(Table::Docs, &f.doc, json!({ "markdown": "", "blocks": [] }));
    f.app().store.write(|w| Ok(w.conn().execute("delete from docRevisions", [])?)).unwrap();
    f.w.put(
        Table::DocEdits,
        json!({ "docId": f.doc, "workspaceId": f.w.ws, "memberId": f.w.me, "fromVersion": version }),
    );
    let detached = f.w.call(&f.w.owner, "filesAccess:detach", json!({ "docId": f.doc, "storageId": id }));
    assert_eq!(detached.unwrap_err().to_string(), "The page still shows this file. Remove it from the page first.");
    assert_eq!(download(&f, url_of(&file)).await.status, StatusCode::OK);
}

// TS: files.test.ts:283
#[tokio::test]
async fn a_file_stays_while_typing_on_another_page_is_not_yet_recorded() {
    let f = files("unsettled-elsewhere");
    let id = f.stored(b"pending", "application/pdf");
    let ctx = Ctx::new(f.app(), &f.w.owner);
    init(&f, &ctx, &f.other_doc, showing(&id, "Pending file"));
    f.w.patch(Table::Docs, &f.other_doc, json!({ "markdown":"", "blocks":[] }));
    f.app().store.write(|w| Ok(w.conn().execute("delete from docRevisions", [])?)).unwrap();
    let file =
        f.w.ok(&f.w.owner, "filesAccess:attach", json!({ "docId": f.doc, "storageId": id, "name":"pending.pdf" }));
    // The other page took the file in by typing while no page held it; its row has not settled yet.
    f.w.put(
        Table::DocEdits,
        json!({ "docId": f.other_doc, "workspaceId": f.w.ws, "memberId": f.w.me, "fromVersion": 0 }),
    );
    let detached = f.w.call(&f.w.owner, "filesAccess:detach", json!({ "docId": f.doc, "storageId": id }));
    assert_eq!(detached.unwrap(), Value::Null);
    assert_eq!(f.list(&f.w.owner, &f.doc), json!([]));
    assert_eq!(download(&f, url_of(&file)).await.status, StatusCode::OK);
}

// TS: files.test.ts:292
#[test]
fn attach_refuses_an_upload_from_another_workspace_or_by_another_member() {
    let f = files("foreign-upload");
    let attach = |who: &Identity, id: &str| {
        f.w.call(who, "filesAccess:attach", json!({ "docId": f.doc, "storageId": id, "name": "taken.pdf" }))
            .map_err(|e| e.to_string())
    };
    let foreign = f.stored_by(&f.outsider_id, &f.foreign_ws, b"small", "application/octet-stream");
    assert_eq!(attach(&f.w.owner, &foreign).unwrap_err(), "No valid recent upload");
    let viewers = f.stored_by(&f.viewer_id, &f.w.ws, b"small", "application/octet-stream");
    assert_eq!(attach(&f.w.owner, &viewers).unwrap_err(), "No valid recent upload");
    assert_eq!(f.read(&f.w.owner, &foreign), Value::Null);
    let file = attach(&f.viewer, &viewers).unwrap();
    assert_eq!((file["storageId"].as_str(), file["name"].as_str()), (Some(viewers.as_str()), Some("taken.pdf")));
}

// TS: files.test.ts:233, without the upload link half (tests/storage.rs has it).
#[tokio::test]
async fn unattached_uploads_stay_private_and_attachment_names_cannot_inject_headers() {
    let f = files("legacy");
    let id = f.stored(b"small", "application/octet-stream");
    let url = f.link(&id, me(&f));
    let got = download(&f, &url).await;
    assert_eq!((got.status, got.json()), (StatusCode::FORBIDDEN, json!({ "error": "No access to that file" })));
    assert_eq!(f.read(&f.w.owner, &id), Value::Null);
    let file = f.w.ok(
        &f.w.owner,
        "filesAccess:attach",
        json!({ "docId": f.doc, "storageId": id, "name": "../bad\r\n\"name.pdf" }),
    );
    assert_eq!(file["name"], json!(".._bad__\"name.pdf"));
    let got = download(&f, &url).await;
    assert_eq!(got.status, StatusCode::OK);
    let disposition = got.headers[header::CONTENT_DISPOSITION].to_str().unwrap();
    assert_eq!(disposition, "attachment; filename=\".._bad___name.pdf\"; filename*=UTF-8''.._bad__%22name.pdf");
    // A blank name is "attachment".
    assert_eq!(attachment_name(" \u{feff} "), "attachment");
    // A control character is replaced before the name is trimmed, as today's backend does.
    assert_eq!(attachment_name(" \t"), "_");
    assert_eq!(attachment_name(&"é".repeat(300)).chars().count(), 240);
    assert_eq!(attachment_name(&format!("{}🎉", "a".repeat(239))), "a".repeat(239));
}

// TS: files.test.ts:281 (the rollback half is storage.rs's), and attach's own refusals.
#[test]
fn attach_refuses_an_old_large_or_missing_upload_and_an_archived_or_foreign_page() {
    let f = files("attach");
    let attach = |who: &Identity, doc: &str, id: &str| {
        f.w.call(who, "filesAccess:attach", json!({ "docId": doc, "storageId": id, "name": "a.pdf" }))
            .map_err(|e| e.to_string())
    };
    let missing = krnl_core::new_id(Table::Storage);
    assert_eq!(attach(&f.w.owner, &f.doc, &missing).unwrap_err(), "No valid recent upload");
    let old = f.stored(b"old", "application/pdf");
    f.w.backdate(Table::Storage, &old, 60.0 * 60_000.0 + 1000.0);
    assert_eq!(attach(&f.w.owner, &f.doc, &old).unwrap_err(), "No valid recent upload");
    let large = f.stored(b"large", "application/pdf");
    f.app()
        .store
        .write(|w| {
            Ok(w.conn()
                .execute("update _storage set doc = json_set(doc, '$.size', 104857601) where id = ?1", [&large])?)
        })
        .unwrap();
    assert_eq!(attach(&f.w.owner, &f.doc, &large).unwrap_err(), "No valid recent upload");
    let id = f.stored(b"fresh", "application/pdf");
    assert_eq!(attach(&f.outsider, &f.doc, &id).unwrap_err(), "No access to that workspace");
    assert_eq!(attach(&f.w.owner, &krnl_core::new_id(Table::Docs), &id).unwrap_err(), "No such document");
    f.w.patch(Table::Docs, &f.other_doc, json!({ "archived": true }));
    assert_eq!(attach(&f.w.owner, &f.other_doc, &id).unwrap_err(), "No such document");
    f.restrict(Some(vec![&f.w.me]));
    assert_eq!(attach(&f.viewer, &f.doc, &id).unwrap_err(), "No edit access to that document");
    assert_eq!(f.w.refused(&f.viewer, "filesAccess:list", json!({ "docId": f.doc })), "No access to that document");
    assert_eq!(f.list(&f.outsider, &f.doc), json!([]));
    assert_eq!(f.list(&f.w.owner, &krnl_core::new_id(Table::Docs)), json!([]));
    let file = attach(&f.w.owner, &f.doc, &id).unwrap();
    assert_eq!(f.list(&f.w.owner, &f.doc), json!([file]));
    // The page was touched by the attachment.
    let doc = f.w.app.store.read(|r| Ok(r.get(Table::Docs, &f.doc)?.unwrap())).unwrap();
    assert_eq!(doc["updatedBy"], json!(f.w.me));
}

// TS: files.test.ts:339, without the export and the upload route.
#[tokio::test]
async fn archived_attachment_bytes_stay_readable_under_their_current_document_acl() {
    let f = files("archived");
    let file = f.uploaded(&f.viewer);
    let id = file["storageId"].as_str().unwrap();
    let url = f.link(id, storage::context_for(&f.viewer));
    f.w.patch(Table::Docs, &f.doc, json!({ "archived": true }));
    let got = download(&f, &url).await;
    assert_eq!((got.status, got.body.as_slice()), (StatusCode::OK, b"private binary attachment".as_slice()));
    let metadata = f.read(&f.viewer, id);
    assert_eq!((metadata["storageId"].as_str(), metadata["name"].as_str()), (Some(id), Some("private.pdf")));
    assert_eq!(f.list(&f.viewer, &f.doc)[0]["storageId"], json!(id));
    // But no new file is attached to it, nor one taken off.
    let fresh = f.stored(b"x", "text/plain");
    let refused =
        f.w.refused(&f.viewer, "filesAccess:attach", json!({ "docId": f.doc, "storageId": fresh, "name": "n" }));
    assert_eq!(refused, "No such document");
    // Archival is not an authorization grant: later folder exclusion revokes the old URL and public
    // metadata exactly as it does for an active document.
    f.restrict(Some(vec![]));
    assert_eq!(download(&f, &url).await.status, StatusCode::FORBIDDEN);
    assert_eq!(f.read(&f.viewer, id), Value::Null);
}

/// files.test.ts:292: a device key with an agent on it, holding a running run started by the viewer.
struct Device {
    key_hash: String,
    run_hash: String,
    agent: String,
    key: String,
    run: String,
}

fn device(f: &Files, level: &str) -> Device {
    let key_hash = hex("device-secret");
    let run_hash = hex(&format!("run-secret-{level}"));
    let key = f.w.put(
        Table::ApiKeys,
        json!({ "workspaceId": f.w.ws, "label": "Device", "tokenHash": key_hash, "hint": "test",
                "perms": crate::access::Perms::ALL_EDIT, "createdBy": f.w.me, "revoked": false }),
    );
    let agent = f.w.put(
        Table::Members,
        json!({ "workspaceId": f.w.ws, "kind": "agent", "name": "agent@test", "role": "member",
                "agent": { "runtime": "local", "createdBy": f.w.me, "keyId": key } }),
    );
    f.w.put(
        Table::Grants,
        json!({ "workspaceId": f.w.ws, "memberId": agent,
                "perms": { "chat": ALL_EDIT, "issues": ALL_EDIT, "docs": ALL_EDIT, "boards": ALL_EDIT, "agents": ALL_EDIT } }),
    );
    let run = f.w.put(
        Table::Runs,
        json!({ "workspaceId": f.w.ws, "agentId": agent, "requestedBy": f.viewer_id, "starterId": f.viewer_id,
                "accountableStarterIds": [f.viewer_id], "deviceKeyId": key, "prompt": "Read source",
                "status": "running", "heartbeatAt": now_ms(), "tokenHash": run_hash, "releaseHash": hex("release"),
                "heldOn": key, "foreignHold": true, "expiresAt": now_ms() + 60_000.0, "level": level }),
    );
    Device { key_hash, run_hash, agent, key, run }
}

fn as_agent(token_hash: &str, agent: &str) -> StorageContext {
    StorageContext {
        identity: None,
        credential: Some(StorageCredential {
            token_hash: token_hash.into(),
            agent: agent.into(),
            mcp: false,
            grant: None,
        }),
    }
}

// TS: files.test.ts:291
#[tokio::test]
async fn device_and_run_credentials_revalidate_revoked_keys_and_preserve_the_current_run_seal() {
    let f = files("credentials");
    let file = f.uploaded(&f.w.owner);
    let id = file["storageId"].as_str().unwrap();
    let d = device(&f, "edit");
    f.restrict(Some(vec![&f.viewer_id, &d.agent]));
    let device_url = f.link(id, as_agent(&d.key_hash, "agent@test"));
    let run_url = f.link(id, as_agent(&d.run_hash, ""));
    assert_eq!(download(&f, &device_url).await.status, StatusCode::OK);
    assert_eq!(download(&f, &run_url).await.status, StatusCode::OK);
    let other = download(&f, &f.link(id, as_agent(&d.run_hash, "other-agent"))).await;
    assert_eq!(other.status, StatusCode::FORBIDDEN);
    // Agent remains listed, but its current run starter is excluded: neither key nor run token can
    // shed that narrowing by following an already-issued URL.
    f.restrict(Some(vec![&d.agent]));
    assert_eq!(download(&f, &device_url).await.status, StatusCode::FORBIDDEN);
    assert_eq!(download(&f, &run_url).await.status, StatusCode::FORBIDDEN);
    f.restrict(Some(vec![&f.viewer_id, &d.agent]));
    f.w.patch(Table::Runs, &d.run, json!({ "status": "done", "endedAt": now_ms(), "releasedAt": now_ms() }));
    assert_eq!(download(&f, &device_url).await.status, StatusCode::OK);
    let ended = download(&f, &run_url).await;
    assert_eq!(
        (ended.status, ended.json()),
        (
            StatusCode::FORBIDDEN,
            json!({ "error": "This run has ended; its token no longer works", "code": "unauthorized" })
        )
    );
    f.w.patch(Table::ApiKeys, &d.key, json!({ "revoked": true }));
    assert_eq!(download(&f, &device_url).await.status, StatusCode::FORBIDDEN);
}

// TS: server/files.test.ts:431-451, the download half: a link follows the person's grant and its
// revocation. The upload half is the attachments route's.
#[tokio::test]
async fn an_oauth_download_link_follows_the_human_grant_and_its_revocation() {
    let f = files("oauth");
    let file = f.uploaded(&f.w.owner);
    let id = file["storageId"].as_str().unwrap();
    let user = f.app().store.read(|r| r.get(Table::Members, &f.viewer_id)).unwrap().unwrap()["userId"].clone();
    let grant = f.w.put(
        Table::McpGrants,
        json!({ "clientId": "test-client", "userId": user, "memberId": f.viewer_id, "workspaceId": f.w.ws,
                "scope": "read", "resource": "https://atlas.test/api/mcp", "createdAt": now_ms() }),
    );
    f.w.put(
        Table::McpTokens,
        json!({ "tokenHash": hex("oauth-token"), "grantId": grant, "kind": "access",
                "expiresAt": now_ms() + 60_000.0, "family": "test-family" }),
    );
    let context = StorageContext {
        identity: None,
        credential: Some(StorageCredential {
            token_hash: hex("oauth-token"),
            agent: String::new(),
            mcp: true,
            grant: None,
        }),
    };
    let signed = f.link(id, context);
    assert_eq!(download(&f, &signed).await.status, StatusCode::OK);
    f.w.patch(Table::McpGrants, &grant, json!({ "revokedAt": now_ms() }));
    assert_eq!(download(&f, &signed).await.status, StatusCode::FORBIDDEN);
    let granted = StorageContext {
        identity: None,
        credential: Some(StorageCredential {
            token_hash: hex("device-secret"),
            agent: "agent@test".into(),
            mcp: false,
            grant: Some(hex("grant")),
        }),
    };
    assert_ne!(download(&f, &f.link(id, granted)).await.status, StatusCode::OK);
}

// TS: runLevels.test.ts:122
#[test]
fn a_chat_run_cannot_upload_files_from_its_device_an_edit_run_can() {
    let f = files("run-levels");
    let nobody = Identity { token_identifier: String::new(), name: String::new(), email: String::new() };
    let can = |hash: &str| {
        let ctx = Ctx::new(f.app(), &nobody);
        let credential =
            StorageCredential { token_hash: hash.into(), agent: "agent@test".into(), mcp: false, grant: None };
        f.app().store.read(|r| Ok(can_upload(&ctx, r, &f.other_doc, Some(&credential)))).unwrap()
    };
    let chat = device(&f, "chat");
    assert!(
        matches!(can(&chat.run_hash), Err(AppError::App { code: "forbidden", message }) if message == CHAT_NO_FILES)
    );
    f.w.patch(Table::Runs, &chat.run, json!({ "status": "done", "endedAt": now_ms(), "releasedAt": now_ms() }));
    let run_hash = hex("run-secret-edit");
    f.w.put(
        Table::Runs,
        json!({ "workspaceId": f.w.ws, "agentId": chat.agent, "requestedBy": f.viewer_id, "starterId": f.viewer_id,
                "accountableStarterIds": [f.viewer_id], "deviceKeyId": chat.key, "prompt": "Attach the chart",
                "status": "running", "heartbeatAt": now_ms(), "tokenHash": run_hash, "releaseHash": hex("release-2"),
                "heldOn": chat.key, "foreignHold": true, "level": "edit" }),
    );
    assert_eq!(can(&run_hash).unwrap(), (f.w.ws.clone(), chat.agent.clone()));
    // The device key itself, with no run, may upload where its agent may edit.
    assert_eq!(can(&chat.key_hash).unwrap(), (f.w.ws.clone(), chat.agent.clone()));
}

// TS: handler.test.ts:201-223: read and list are the UI's; authorize and canUpload are the server's.
#[test]
fn read_and_list_are_public_and_authorize_is_not() {
    let f = files("public");
    let file = f.uploaded(&f.w.owner);
    let id = file["storageId"].as_str().unwrap();
    assert_eq!(f.read(&f.w.owner, id), file);
    assert_eq!(f.list(&f.w.owner, &f.doc), json!([file]));
    for path in ["filesAccess:authorize", "filesAccess:canUpload"] {
        assert!(["query", "mutation", "action"].iter().all(|k| f::find(path, k).is_none()), "{path}");
    }
    // Someone signed in as no one reads nothing.
    let nobody = Identity { token_identifier: String::new(), name: String::new(), email: String::new() };
    assert_eq!(f.read(&nobody, id), Value::Null);
    // The link a read gives carries who read it, and nothing else.
    let token = url_of(&file).split("token=").nth(1).unwrap();
    let payload: Value =
        serde_json::from_slice(&URL_SAFE_NO_PAD.decode(token.split('.').next().unwrap()).unwrap()).unwrap();
    assert_eq!(payload["identity"], json!({ "issuer": "test", "subject": "rohit", "tokenIdentifier": "test|rohit" }));
    assert!(payload.get("credential").is_none());
}

// TS: lib/media.ts:4. Every media table the core has is read through its by_storageId index; one it
// lacks fails here once it is added without that index.
#[test]
fn every_media_table_the_core_has_is_claimed_through_its_storage_index() {
    let f = files("media-tables");
    for name in MEDIA_TABLES {
        if let Some(table) = Table::ALL.into_iter().find(|t| t.name() == name) {
            assert!(Index::get(table, "by_storageId").is_ok(), "{name} has no by_storageId index");
        }
    }
    let id = f.uploaded(&f.w.owner)["storageId"].as_str().unwrap().to_owned();
    let claims = f.app().store.read(|r| Ok(claims_of(r, &id)?)).unwrap();
    assert_eq!((claims.doc_media.len(), claims.count), (1, 1));
    // A second claim on the same file makes it no one's: it fails closed.
    f.w.put(
        Table::DocMedia,
        json!({ "docId": f.other_doc, "workspaceId": f.w.ws, "storageId": id, "createdBy": f.w.me, "name": "copy",
                "size": 1, "contentType": "text/plain" }),
    );
    assert_eq!(f.read(&f.w.owner, &id), Value::Null);
    let ctx = Ctx::new(f.app(), &f.w.owner);
    assert_eq!(f.app().store.read(|r| Ok(authorize(&ctx, r, &id, None)?)).unwrap(), None);
}

// TS: hub/server/files.test.ts:476
#[tokio::test]
async fn copying_a_pasted_attachment_checks_both_pages_and_gives_the_destination_its_own_claim() {
    let f = files("copy-paste");
    let file = f.uploaded(&f.w.owner);
    let id = file["storageId"].as_str().unwrap();
    let copy = |who: &Identity, to: &str| f.w.call(who, "filesAccess:copy", json!({ "docId": to, "storageId": id }));
    assert_eq!(copy(&f.w.owner, &f.doc).unwrap(), id);
    assert_eq!(copy(&f.outsider, &f.other_doc).unwrap_err().to_string(), "No access to that workspace");
    assert_eq!(copy(&f.outsider, &f.foreign_doc).unwrap_err().to_string(), "No access to that file");
    f.restrict(Some(vec![]));
    assert_eq!(copy(&f.viewer, &f.other_doc).unwrap_err().to_string(), "No access to that file");
    f.restrict(None);
    let copied = copy(&f.viewer, &f.other_doc).unwrap();
    assert_ne!(copied, id);
    assert_eq!(f.list(&f.w.owner, &f.doc)[0]["storageId"], id);
    let attachments = f.list(&f.viewer, &f.other_doc);
    assert_eq!(attachments[0]["storageId"], copied);
    assert_eq!(attachments[0]["name"], file["name"]);
    assert_eq!(attachments[0]["size"], file["size"]);
    f.w.ok(&f.w.owner, "filesAccess:detach", json!({ "docId": f.doc, "storageId": id }));
    let response = download(&f, url_of(&attachments[0])).await;
    assert_eq!(response.status, StatusCode::OK);
    assert_eq!(response.body, b"private binary attachment");
}

fn seed_attachments(f: &Files, count: usize) {
    f.app()
        .store
        .write(|w| {
            for _ in 0..count {
                w.insert(
                    Table::DocMedia,
                    fields(json!({ "docId": f.other_doc, "workspaceId": f.w.ws,
                        "storageId": krnl_core::id::new_id(Table::Storage), "createdBy": f.w.me,
                        "name": "Existing", "size": 1, "contentType": "image/png" })),
                )?;
            }
            Ok(())
        })
        .unwrap();
}

// TS: hub/server/files-r2.test.ts:113
#[test]
fn paste_checks_size_and_capacity_before_accessing_bytes() {
    let f = files("copy-preflight");
    let file = f.uploaded(&f.w.owner);
    let id = file["storageId"].as_str().unwrap();
    let copy = || f.w.call(&f.w.owner, "filesAccess:copy", json!({ "docId": f.other_doc, "storageId": id }));
    f.app()
        .store
        .write(|w| {
            let meta = w.get(Table::Storage, id)?.unwrap();
            w.conn().execute("delete from fileChunks where id = ?1", [str_of(&meta, "path")])?;
            w.patch(Table::Storage, id, fields(json!({ "size": storage::ATTACHMENT_MAX_BYTES + 1 })))
        })
        .unwrap();
    assert_eq!(copy().unwrap_err().to_string(), "No valid recent upload");
    seed_attachments(&f, 500);
    f.app().store.write(|w| w.patch(Table::Storage, id, fields(json!({ "size": file["size"] })))).unwrap();
    assert_eq!(copy().unwrap_err().to_string(), "Document has too many attachments");
}

// TS: hub/server/files-r2.test.ts:130
#[test]
fn a_paste_that_needs_two_slots_leaves_the_last_slot_available() {
    let f = files("copy-batch-capacity");
    let first = f.uploaded(&f.w.owner)["storageId"].clone();
    let second = f.uploaded(&f.w.owner)["storageId"].clone();
    seed_attachments(&f, 499);
    let copy = |ids| f.w.call(&f.w.owner, "filesAccess:copyBatch", json!({ "docId": f.other_doc, "storageIds": ids }));
    assert_eq!(copy(vec![first.clone(), second]).unwrap_err().to_string(), "Document has too many attachments");
    assert_eq!(copy(vec![first.clone(); 21]).unwrap_err().to_string(), "Paste between 1 and 20 attachments at a time");
    let copied = copy(vec![first.clone()]).unwrap();
    assert_eq!(copied.as_array().unwrap().len(), 1);
    assert_ne!(copied[0], first);
}

// TS: hub/server/handler-r2.test.ts:83
#[tokio::test]
async fn a_readable_claim_with_missing_bytes_returns_the_same_rpc_error_as_r2() {
    let f = files("copy-missing-bytes");
    let file = f.uploaded(&f.w.owner);
    let id = file["storageId"].as_str().unwrap();
    f.app()
        .store
        .write(|w| {
            let meta = w.get(Table::Storage, id)?.unwrap();
            w.conn().execute("delete from fileChunks where id = ?1", [str_of(&meta, "path")])?;
            Ok(())
        })
        .unwrap();
    let body = json!({ "calls": [
        { "kind": "mutation", "path": "filesAccess:copy", "args": { "docId": f.other_doc, "storageId": id } },
        { "kind": "mutation", "path": "filesAccess:copyBatch", "args": { "docId": f.other_doc, "storageIds": [id] } },
    ] });
    let mut headers = HeaderMap::new();
    headers.insert(header::AUTHORIZATION, format!("Bearer {}", f.app().token).parse().unwrap());
    let response = crate::rpc(State(f.app().clone()), None, None, headers, body.to_string().into()).await;
    assert_eq!(response.status(), StatusCode::OK);
    let bytes = axum::body::to_bytes(response.into_body(), 4096).await.unwrap();
    let value: Value = serde_json::from_slice(&bytes).unwrap();
    let error = json!({ "status": "error",
        "errorMessage": r#"{"code":"not_found","message":"That file is no longer stored"}"#,
        "errorData": { "code": "not_found", "message": "That file is no longer stored" } });
    assert_eq!(value, json!({ "results": [error, error], "receipts": true }));
}

// TS: hub/server/files.test.ts:498
#[tokio::test]
async fn a_files_property_of_a_row_keeps_its_attachment_until_the_cell_is_cleared() {
    let mut f = files("detach-row");
    let o = &f.w.owner;
    let database_id = f.w.ok(o, "databases:create", json!({
        "workspaceId": f.w.ws, "name": "Files",
        "properties": [{"id": "title", "name": "Name", "type": "title"}, {"id": "files", "name": "Files", "type": "files"}]
    }));
    let added = f.w.ok(o, "databases:rowsAdd", json!({"databaseId": database_id, "rows": [{ "title": "Item" }]}));
    let row_id = &added["ids"][0];
    let page = f.w.ok(o, "databases:ensurePage", json!({"databaseId": database_id, "rowId": row_id}));
    f.doc = page.as_str().unwrap().to_owned();
    let file = f.uploaded(o);
    let id = file["storageId"].as_str().unwrap();
    let detach = || f.w.call(o, "filesAccess:detach", json!({"docId": f.doc, "storageId": id}));
    f.w.ok(
        o,
        "databases:appendFiles",
        json!({
            "databaseId": database_id, "rowId": row_id, "propertyId": "files", "storageIds": [id],
        }),
    );
    assert_eq!(
        detach().unwrap_err().to_string(),
        "A Files property of this row still lists that file. Remove it there first."
    );
    assert_eq!(download(&f, url_of(&file)).await.status, StatusCode::OK);
    f.w.ok(
        o,
        "databases:rowsUpdate",
        json!({
            "databaseId": database_id, "edits": [{"rowId": row_id, "values": {"files": []}}],
        }),
    );
    assert_eq!(detach().unwrap(), Value::Null);
    assert_ne!(download(&f, url_of(&file)).await.status, StatusCode::OK);
}

#[tokio::test]
async fn offline_attachment_survives_peer_detach_sweep_and_restart() {
    use crate::functions::doc_content::tests::activate_shared_baseline;
    use krnl_core::sync_types::{BatchProvenance, Feature, Place as SyncPlace, Scope, TypedRowId};

    let mut b = files("shared-file-detach");
    let bytes = b"one shared attachment";
    let id = b.stored(bytes, "application/pdf");
    let key = b.path_of(&id);
    let a = World::new("shared-file-attachment");
    let docs = [&b.doc, &b.other_doc].map(|id| TypedRowId::new(Table::Docs, id.clone()).unwrap());
    b.app()
        .store
        .write(|w| {
            activate_shared_baseline(
                w,
                &b.w.ws,
                None,
                docs.clone().into_iter().chain([TypedRowId::new(Table::Storage, id.clone())?]),
                [2; 32],
            )
        })
        .unwrap();

    let me = b.app().store.read(|r| Ok(r.get(Table::Members, &b.w.me)?.unwrap())).unwrap();
    // The devices start with the same workspace, page and upload. Their claims are offline.
    let copied = b
        .app()
        .store
        .read(|r| {
            [(Table::Workspaces, &b.w.ws), (Table::Docs, &b.doc), (Table::Docs, &b.other_doc), (Table::Storage, &id)]
                .into_iter()
                .map(|(table, id)| Ok((table, r.get(table, id)?.unwrap())))
                .collect::<anyhow::Result<Vec<_>>>()
        })
        .unwrap();
    a.app
        .store
        .write(|w| {
            for (table, mut row) in copied {
                let row_id = row.remove("_id").unwrap();
                let created = row.remove("_creationTime").unwrap();
                w.insert_moved(table, row_id.as_str().unwrap(), created.as_f64().unwrap(), row)?;
            }
            storage::put_bytes(w, &key, bytes)?;
            activate_shared_baseline(
                w,
                &b.w.ws,
                None,
                docs.clone().into_iter().chain([TypedRowId::new(Table::Storage, id.clone())?]),
                [1; 32],
            )?;
            attach_file(&Ctx::new(&a.app, &a.owner), w, &me, &b.other_doc, &id, "offline.pdf")?;
            Ok(())
        })
        .unwrap();
    let offline_claim = a
        .app
        .store
        .read(|r| {
            Ok(r.sync_outbox_v2(0, 10)?
                .into_values()
                .flatten()
                .find(|row| row.mutation.row.table() == Table::DocMedia)
                .unwrap()
                .mutation)
        })
        .unwrap();

    b.w.ok(&b.w.owner, "filesAccess:attach", json!({"docId": b.doc, "storageId": id, "name": "online.pdf"}));
    b.w.ok(&b.w.owner, "filesAccess:detach", json!({"docId": b.doc, "storageId": id}));
    assert_eq!(b.list(&b.w.owner, &b.doc), json!([]));
    b.app()
        .store
        .write(|w| {
            let aged = now_ms() - storage::ORPHAN_AFTER_MS as f64 - 1_000.0;
            w.conn().execute("update _storage set local_arrival = ?1 where id = ?2", (aged, &id))?;
            Ok(())
        })
        .unwrap();
    crate::scheduler::run_periodic(b.app());
    assert_eq!(b.path_of(&id), key);
    let path = b.app().store.path().to_owned();
    drop(b.w.app);
    b.w.app = Arc::new(App::new(krnl_store::Store::open(&path, &[6; 32]).unwrap(), b.w.owner.clone(), None));
    crate::scheduler::run_periodic(b.app());
    b.app()
        .store
        .write(|w| {
            let batch = BatchProvenance {
                scope: Scope {
                    workspace: TypedRowId::new(Table::Workspaces, b.w.ws.clone())?,
                    place: SyncPlace::Workspace,
                    feature: Feature::Docs,
                    epoch: 1,
                },
                author: [1; 32],
                sequence: 1,
                batch_hash: [2; 32],
            };
            w.apply_batch_v2(&batch, &[offline_claim])
        })
        .unwrap();
    let file = b.read(&b.w.owner, &id);
    assert_eq!(file["name"], "offline.pdf");
    let got = download(&b, url_of(&file)).await;
    assert_eq!(got.status, StatusCode::OK);
    assert_eq!(got.body, bytes);

    let remove = |confirm| {
        b.w.call(
            &b.w.owner,
            "deleteForever:remove",
            json!({ "target": { "kind": "doc", "id": b.other_doc }, "confirm": confirm }),
        )
    };
    assert!(remove("Wrong name").is_err());
    assert_eq!(b.path_of(&id), key);
    assert_eq!(remove("Other doc").unwrap()["done"], true);
    assert!(b.app().store.read(|r| r.get(Table::Storage, &id)).unwrap().is_none());
}

#[test]
fn shared_detached_orphans_can_be_found_and_purged_by_the_owner_after_restart() {
    use crate::functions::doc_content::tests::activate_shared_baseline;
    use krnl_core::sync_types::TypedRowId;

    let mut f = files("shared-orphan-purge");
    let bytes = b"retained bytes";
    let id = f.stored(bytes, "application/pdf");
    let key = f.path_of(&id);
    f.app()
        .store
        .write(|w| {
            activate_shared_baseline(
                w,
                &f.w.ws,
                None,
                [TypedRowId::new(Table::Docs, f.doc.clone())?, TypedRowId::new(Table::Storage, id.clone())?],
                [5; 32],
            )
        })
        .unwrap();
    let workspace = json!({"workspaceId": f.w.ws});
    let target = json!({"workspaceId": f.w.ws, "storageId": id});
    f.w.ok(&f.w.owner, "filesAccess:attach", json!({"docId":f.doc,"storageId":id,"name":"private.pdf"}));
    assert_eq!(f.w.ok(&f.w.owner, "filesAccess:listRetainedOrphans", workspace.clone())["files"], json!([]));
    assert!(f.w.call(&f.w.owner, "filesAccess:purgeRetainedOrphan", target.clone()).is_err());
    f.w.ok(&f.w.owner, "filesAccess:detach", json!({"docId":f.doc,"storageId":id}));
    let path = f.app().store.path().to_owned();
    drop(f.w.app);
    f.w.app = Arc::new(App::new(krnl_store::Store::open(&path, &[6; 32]).unwrap(), f.w.owner.clone(), None));
    crate::scheduler::run_periodic(f.app());
    assert_eq!(
        f.w.ok(&f.w.owner, "filesAccess:listRetainedOrphans", workspace.clone())["files"],
        json!([{"storageId":id,"size":bytes.len()}])
    );
    assert!(f.w.call(&f.viewer, "filesAccess:purgeRetainedOrphan", target.clone()).is_err());
    assert!(f.app().store.write(|w| storage::reserve_quota(w, &f.w.ws, 1, bytes.len() as u64, "")).is_err());
    assert_eq!(f.w.ok(&f.w.owner, "filesAccess:purgeRetainedOrphan", target)["purged"], true);
    f.app()
        .store
        .write(|w| {
            assert!(w.get(Table::Storage, &id)?.is_none());
            assert!(!w
                .conn()
                .query_row("select exists(select 1 from fileChunks where id = ?1)", [&key], |r| r.get::<_, bool>(0))?);
            storage::reserve_quota(w, &f.w.ws, bytes.len() as u64, bytes.len() as u64, "")
        })
        .unwrap();
}

// TS: hub/server/files.test.ts:475
#[tokio::test]
async fn attachments_kept_for_revision_reads_leave_room_at_the_active_limit() {
    let f = files("active-attachment-limit");
    let file = f.uploaded(&f.w.owner);
    let id = file["storageId"].as_str().unwrap();
    f.w.put(
        Table::DocRevisions,
        json!({ "docId": f.doc, "workspaceId": f.w.ws, "revision": 1, "markdown": format!("![](atlas://file/{id})"),
                "createdBy": f.w.me, "createdAt": now_ms(), "kind": "edit" }),
    );
    f.app()
        .store
        .write(|w| {
            for _ in 0..499 {
                w.insert(
                    Table::DocMedia,
                    fields(json!({ "docId": f.doc, "workspaceId": f.w.ws, "storageId": krnl_core::new_id(Table::Storage),
                                   "createdBy": f.w.me, "name": "active.pdf", "size": 1, "contentType": "application/pdf" })),
                )?;
            }
            Ok(())
        })
        .unwrap();
    f.w.ok(&f.w.owner, "filesAccess:detach", json!({ "docId": f.doc, "storageId": id }));
    let attach = |storage_id: &str| {
        f.w.call(
            &f.w.owner,
            "filesAccess:attach",
            json!({ "docId": f.doc, "storageId": storage_id, "name": "new.pdf" }),
        )
    };
    let fresh = f.stored(b"small", "application/pdf");
    assert_eq!(attach(&fresh).unwrap()["storageId"], fresh);
    let extra = f.stored(b"small", "application/pdf");
    assert_eq!(attach(&extra).unwrap_err().to_string(), "Document has too many attachments");
    assert_eq!(download(&f, url_of(&file)).await.status, StatusCode::OK);
}

// TS: hub/server/files.test.ts:494
#[tokio::test]
async fn purging_a_page_keeps_a_shared_file_within_the_original_access_scope() {
    use crate::functions::purge::{purge, Options, Root, RootKind};

    let f = files("purge-page-files");
    let shared = f.uploaded(&f.w.owner);
    let only_here = f.uploaded(&f.w.owner);
    let foreign = f.uploaded(&f.w.owner);
    let file_id = |file: &Value| file["storageId"].as_str().unwrap().to_owned();
    let image = |file: &Value| format!("![](atlas://file/{})", file_id(file));
    f.restrict(Some(vec![]));
    let source_markdown = [&shared, &only_here, &foreign].map(image).join("\n");
    f.w.patch(Table::Docs, &f.doc, json!({ "archived": true, "markdown": source_markdown }));
    f.w.patch(Table::Docs, &f.other_doc, json!({ "markdown": image(&shared) }));
    f.w.patch(Table::Docs, &f.foreign_doc, json!({ "markdown": image(&foreign) }));
    assert!(f.read(&f.viewer, &file_id(&shared)).is_null());
    assert_eq!(download(&f, url_of(&shared)).await.status, StatusCode::OK);
    let progress = f
        .app()
        .store
        .write(|w| Ok(purge(w, &Root { kind: RootKind::Doc, id: f.doc.clone() }, Options::default())?))
        .unwrap();
    assert!(progress.done);
    assert_eq!(progress.to_json()["removed"]["files"], 2);
    let kept = f.read(&f.w.owner, &file_id(&shared));
    assert_eq!(kept["storageId"], shared["storageId"]);
    assert_eq!(download(&f, url_of(&kept)).await.status, StatusCode::OK);
    assert!(f.read(&f.viewer, &file_id(&shared)).is_null());
    assert!(f.read(&f.outsider, &file_id(&foreign)).is_null());
    f.app()
        .store
        .read(|r| {
            let claims = claims_of(r, &file_id(&shared))?;
            assert_eq!(claims.count, 1);
            assert_eq!(claims.doc_media[0]["docId"], f.other_doc);
            assert!(r.get(Table::Storage, &file_id(&only_here))?.is_none());
            assert!(r.get(Table::Storage, &file_id(&foreign))?.is_none());
            Ok(())
        })
        .unwrap();
}

// TS: hub/server/files.test.ts:523
#[tokio::test]
async fn workspace_purge_advances_past_files_independently_claimed_by_another_workspace() {
    use crate::functions::purge::{purge_within, Options, Root, RootKind};

    let f = files("purge-workspace-files");
    let shared = f.uploaded(&f.w.owner);
    let foreign = f.uploaded(&f.w.owner);
    let id = |file: &Value| file["storageId"].as_str().unwrap().to_owned();
    f.app()
        .store
        .write(|w| {
            let claim = &claims_of(w, &id(&shared))?.doc_media[0];
            w.patch(
                Table::DocMedia,
                str_of(claim, "_id"),
                fields(json!({ "docId": f.foreign_doc, "workspaceId": f.foreign_ws, "createdBy": f.outsider_id })),
            )?;
            Ok(())
        })
        .unwrap();
    let image = |file: &Value| format!("![](atlas://file/{})", id(file));
    let markdown = [&shared, &foreign].map(image).join("\n");
    f.w.patch(Table::Docs, &f.foreign_doc, json!({ "markdown": markdown }));
    let kept = f.read(&f.outsider, &id(&shared));
    assert_eq!(download(&f, url_of(&kept)).await.status, StatusCode::OK);
    let target = Root { kind: RootKind::Workspace, id: f.w.ws.clone() };
    let batch = |deletion_id| {
        f.app().store.write(|w| Ok(purge_within(w, &target, Options { deletion_id, by: None }, Some(&mut 2))?)).unwrap()
    };
    let mut progress = batch(None);
    assert!(!progress.done);
    for _ in 0..30 {
        if progress.done {
            break;
        }
        progress = batch(Some(progress.deletion_id));
    }
    assert!(progress.done);
    assert_eq!(download(&f, url_of(&kept)).await.status, StatusCode::OK);
    assert!(f.read(&f.outsider, &id(&foreign)).is_null());
    f.app()
        .store
        .read(|r| {
            assert!(r.get(Table::Workspaces, &f.w.ws)?.is_none());
            assert!(r.get(Table::Storage, &id(&foreign))?.is_none());
            let meta = r.get(Table::Storage, &id(&shared))?.unwrap();
            assert_eq!(meta["workspaceId"], f.foreign_ws);
            assert!(!meta.contains_key("owner"));
            Ok(())
        })
        .unwrap();
}

// TS: hub/server/files.test.ts:586 purging an active row keeps its shared page file across a continuation.
#[test]
fn purging_an_active_row_keeps_its_shared_page_file_across_a_continuation() {
    let f = files("purge-row-page-file");
    let folder = f.app().store.read(|r| r.get(Table::Folders, &f.folder)).unwrap().unwrap();
    let database = f.w.ok(
        &f.w.owner,
        "databases:create",
        json!({
            "workspaceId": f.w.ws, "name": "Database", "projectId": folder["projectId"], "folderId": f.folder,
        }),
    );
    let ids = f.w.ok(&f.w.owner, "databases:rowsAdd", json!({ "databaseId": database, "rows": [{"title":"Row"}] }));
    let row = ids["ids"][0].as_str().unwrap();
    let file = f.uploaded(&f.w.owner);
    let id = str_of(file.as_object().unwrap(), "storageId");
    f.w.patch(Table::DatabaseRows, row, json!({ "pageId": f.doc }));
    f.w.patch(Table::Docs, &f.doc, json!({ "databaseRowId": row }));
    f.w.patch(Table::Docs, &f.other_doc, json!({ "markdown": format!("![](atlas://file/{id})") }));
    f.app()
        .store
        .write(|w| {
            for revision in 1..=500 {
                w.insert(
                    Table::DocRevisions,
                    fields(json!({
                        "docId":f.doc, "workspaceId":f.w.ws, "revision": revision, "markdown":"",
                        "createdBy":f.w.me, "createdAt":now_ms(), "kind":"edit",
                    })),
                )?;
            }
            Ok(())
        })
        .unwrap();
    assert_eq!(f.read(&f.viewer, id)["storageId"], id);
    let ctx = Ctx::new(f.app(), &f.w.owner);
    let done = f
        .app()
        .store
        .write(|w| {
            let me = w.get(Table::Members, &f.w.me)?.unwrap();
            let target = f::delete_forever::Target::Row(row.to_owned());
            let done = f::delete_forever::delete_forever_for(&ctx, w, &me, &target, "Row")?;
            f::folders::remove_folder(&ctx, w, &me, &f.folder)?;
            Ok(done)
        })
        .unwrap();
    assert!(!done);
    crate::scheduler::run_due(f.app(), now_ms() + 60_000.0).unwrap();
    assert!(f.app().store.read(|r| r.get(Table::DatabaseRows, row)).unwrap().is_none());
    assert_eq!(f.read(&f.viewer, id)["storageId"], id);
}

// TS: hub/server/files.test.ts:607 folder deletion preserves a retained file audience until its project ends.
#[tokio::test]
async fn folder_deletion_preserves_a_retained_file_audience_until_its_project_ends() {
    use crate::functions::purge::{purge, Options, Root, RootKind};

    for restricted in [false, true] {
        let f = files(&format!("purge-file-folder-{restricted}"));
        let folder = f.app().store.read(|r| r.get(Table::Folders, &f.folder)).unwrap().unwrap();
        let file = f.uploaded(&f.w.owner);
        let id = file["storageId"].as_str().unwrap();
        if restricted {
            f.restrict(Some(vec![]));
        }
        f.w.patch(Table::Docs, &f.other_doc, json!({ "markdown": format!("![](atlas://file/{id})") }));
        let purge_root = |kind, id: &str| {
            f.app().store.write(|w| Ok(purge(w, &Root { kind, id: id.into() }, Options::default())?)).unwrap()
        };
        assert!(purge_root(RootKind::Doc, &f.doc).done);
        assert_eq!(f.read(&f.viewer, id).is_null(), restricted);
        f.w.ok(&f.w.owner, "folders:remove", json!({ "folderId": f.folder }));
        assert_eq!(f.read(&f.viewer, id).is_null(), restricted);
        assert_eq!(download(&f, url_of(&file)).await.status, StatusCode::OK);
        f.app()
            .store
            .read(|r| {
                let claims = claims_of(r, id)?;
                assert!(claims.doc_media[0]["retainedPlace"].get("folderId").is_none());
                Ok(())
            })
            .unwrap();
        assert!(purge_root(RootKind::Project, str_of(&folder, "projectId")).done);
        f.app()
            .store
            .read(|r| {
                assert!(r.get(Table::Storage, id)?.is_none());
                assert_eq!(claims_of(r, id)?.count, 0);
                assert!(r.get(Table::Docs, &f.other_doc)?.is_some());
                Ok(())
            })
            .unwrap();
    }
}

// TS: hub/server/files.test.ts:629 workspace purge never grants access to an ambiguous file.
#[test]
fn workspace_purge_never_grants_access_to_an_ambiguous_file() {
    use crate::functions::purge::{purge_within, Options, Root, RootKind};

    let f = files("purge-ambiguous-file");
    let file = f.uploaded(&f.w.owner);
    let id = file["storageId"].as_str().unwrap();
    f.w.put(
        Table::DocMedia,
        json!({
            "docId": f.foreign_doc, "workspaceId": f.foreign_ws, "storageId": id,
            "createdBy": f.outsider_id, "name": file["name"], "size": file["size"], "contentType": file["contentType"],
        }),
    );
    let root = Root { kind: RootKind::Workspace, id: f.w.ws.clone() };
    let mut deletion_id = None;
    let mut done = false;
    let mut saw_one = false;
    for _ in 0..30 {
        assert!(f.read(&f.outsider, id).is_null());
        let p = f
            .app()
            .store
            .write(|w| {
                Ok(purge_within(w, &root, Options { by: None, deletion_id: deletion_id.clone() }, Some(&mut 2))?)
            })
            .unwrap();
        saw_one |=
            f.app().store.read(|r| Ok(claims_of(r, id)?.count == 1 && r.get(Table::Storage, id)?.is_some())).unwrap();
        if p.done {
            done = true;
            break;
        }
        deletion_id = Some(p.deletion_id);
    }
    assert!(done && saw_one);
    assert!(f.read(&f.outsider, id).is_null());
    assert!(f.app().store.read(|r| r.get(Table::Storage, id)).unwrap().is_none());
}

// TS: hub/server/files.test.ts:650 workspace purge preserves an archived board's independent claim.
#[tokio::test]
async fn workspace_purge_preserves_an_archived_boards_independent_claim() {
    use crate::functions::purge::{purge, Options, Root, RootKind};

    let f = files("purge-archived-board-file");
    let file = f.uploaded(&f.w.owner);
    let id = file["storageId"].as_str().unwrap();
    let board = f.w.put(
        Table::Boards,
        json!({
            "workspaceId":f.foreign_ws, "name":"Board", "board":"{}", "archived":true,
            "createdBy":f.outsider_id, "updatedBy":f.outsider_id,
        }),
    );
    f.app()
        .store
        .write(|w| {
            w.delete(Table::DocMedia, str_of(&claims_of(w, id)?.doc_media[0], "_id"))?;
            w.insert(Table::BoardMedia, fields(json!({ "boardId":board, "storageId":id, "name":"image.png" })))?;
            Ok(())
        })
        .unwrap();
    assert!(f.read(&f.outsider, id).is_null());
    let root = Root { kind: RootKind::Workspace, id: f.w.ws.clone() };
    assert!(f.app().store.write(|w| Ok(purge(w, &root, Options::default())?)).unwrap().done);
    assert!(f.read(&f.outsider, id).is_null());
    let stored = f.app().store.read(|r| r.get(Table::Storage, id)).unwrap().unwrap();
    assert_eq!(stored["workspaceId"], f.foreign_ws);
    f.w.patch(Table::Boards, &board, json!({ "archived": false }));
    let kept = f.read(&f.outsider, id);
    assert_eq!(download(&f, url_of(&kept)).await.status, StatusCode::OK);
}

// TS: hub/server/files.test.ts:671 detach/purge ignores external and literal file-like references.
#[tokio::test]
async fn detach_and_purge_ignore_external_and_literal_file_like_references() {
    use crate::functions::purge::{purge_from, Options, Root, RootKind};

    for purging in [false, true] {
        let f = files(&format!("external-file-reference-{purging}"));
        let file = f.uploaded(&f.w.owner);
        let id = file["storageId"].as_str().unwrap();
        let external = format!("https://example.com/api/storage/image?storageId={id}");
        f.w.patch(
            Table::Docs,
            &f.other_doc,
            json!({ "markdown":format!("![external]({external})\n\n`atlas://file/{id}`") }),
        );
        f.w.put(
            Table::DocRevisions,
            json!({
                "docId":f.other_doc, "workspaceId":f.w.ws, "revision":1, "createdBy":f.w.me,
                "createdAt":now_ms(), "kind":"edit", "blocks":[{"type":"image","props":{"url":external}}],
            }),
        );
        if purging {
            let root = Root { kind: RootKind::Doc, id: f.doc.clone() };
            let origin = storage::file_origin(f.app());
            assert!(
                f.app()
                    .store
                    .write(|w| Ok(purge_from(w, &root, Options::default(), None, None, Some(&origin))?))
                    .unwrap()
                    .done
            );
        } else {
            f.w.ok(&f.w.owner, "filesAccess:detach", json!({ "docId":f.doc, "storageId":id }));
        }
        assert!(f.read(&f.w.owner, id).is_null());
        assert_eq!(download(&f, url_of(&file)).await.status, StatusCode::FORBIDDEN);
    }
}

// TS: hub/server/files.test.ts:688 purge keeps a real URL in pending blocks after URL whitespace normalisation.
#[tokio::test]
async fn purge_keeps_a_real_url_in_pending_blocks_after_url_whitespace_normalisation() {
    use crate::functions::purge::{purge_from, Options, Root, RootKind};

    let f = files("pending-real-file-url");
    f.app().port.set(32123).unwrap();
    let id = f.stored(b"pending", "application/pdf");
    let ctx = Ctx::new(f.app(), &f.w.owner);
    let url = format!("http://localhost:32123/api/storage/image?storageId={}\t{}", &id[..2], &id[2..]);
    let content =
        krnl_docs::document::blocks_node(&json!([{ "type":"image", "props":{ "url":url } }])).unwrap().to_json_string();
    init(&f, &ctx, &f.other_doc, content);
    f.w.patch(Table::Docs, &f.other_doc, json!({ "markdown":"", "blocks":[] }));
    f.app().store.write(|w| Ok(w.conn().execute("delete from docRevisions", [])?)).unwrap();
    f.w.put(Table::DocEdits, json!({ "docId":f.other_doc, "workspaceId":f.w.ws, "memberId":f.w.me, "fromVersion":0 }));
    let file = f.w.ok(&f.w.owner, "filesAccess:attach", json!({ "docId":f.doc, "storageId":id, "name":"pending.pdf" }));
    let root = Root { kind: RootKind::Doc, id: f.doc.clone() };
    let origin = storage::file_origin(f.app());
    assert!(
        f.app().store.write(|w| Ok(purge_from(w, &root, Options::default(), None, None, Some(&origin))?)).unwrap().done
    );
    assert_eq!(f.read(&f.w.owner, &id)["storageId"], id);
    assert_eq!(download(&f, url_of(&file)).await.status, StatusCode::OK);
}

// TS: hub/server/files.test.ts:705 a legacy Markdown reference link keeps a file after detachment.
#[tokio::test]
async fn a_legacy_markdown_reference_link_keeps_a_file_after_detachment() {
    let f = files("legacy-markdown-reference");
    let file = f.uploaded(&f.w.owner);
    let id = file["storageId"].as_str().unwrap();
    let escaped_id = format!("&#{};{}", id.as_bytes()[0], &id[1..]);
    f.w.patch(
        Table::Docs,
        &f.other_doc,
        json!({ "markdown":format!("[Open the file][download]\n\n[download]: atlas://file/{escaped_id}") }),
    );
    f.w.ok(&f.w.owner, "filesAccess:detach", json!({ "docId":f.doc, "storageId":id }));
    assert_eq!(download(&f, url_of(&file)).await.status, StatusCode::OK);
}

// TS: filesAccess.ts:177: past 2000 pages and revisions of other pages read, the file is kept.
#[test]
fn other_pages_past_what_is_read_keep_the_file() {
    let f = files("elsewhere-cap");
    let file = f.uploaded(&f.w.owner);
    let id = file["storageId"].as_str().unwrap();
    // The other page and 1999 of its revisions are the 2000 rows read.
    f.app()
        .store
        .write(|w| {
            for revision in 1..=1999 {
                w.insert(
                    Table::DocRevisions,
                    fields(json!({ "docId": f.other_doc, "workspaceId": f.w.ws, "revision": revision,
                                   "markdown": "![](atlas://file/another-file)", "createdBy": f.w.me, "createdAt": now_ms(), "kind": "edit" })),
                )?;
            }
            Ok(())
        })
        .unwrap();
    let doc = f.app().store.read(|r| Ok(r.get(Table::Docs, &f.doc)?.unwrap())).unwrap();
    let uses = || f.app().store.read(|r| Ok(elsewhere_uses(r, &doc, id, &storage::file_origin(f.app()))?)).unwrap();
    assert!(uses());
    f.app().store.write(|w| Ok(w.conn().execute("delete from docRevisions where ix_revision_v = 1999", [])?)).unwrap();
    assert!(!uses());
}

#[test]
fn a_hosted_cores_own_file_links_are_references_at_its_public_origin_and_as_relative_links() {
    let public = Url::parse("https://ws.example.com").unwrap();
    for url in [
        "/api/storage/p?storageId=abc123&token=t",
        "https://ws.example.com/api/storage/p?storageId=abc123",
        "https://ws.example.com:443/api/storage/p?storageId=abc123",
        "atlas://file/abc123",
    ] {
        assert_eq!(file_reference(url, Some(&public)).as_deref(), Some("abc123"), "{url}");
    }
    for url in [
        "https://evil.example/api/storage/p?storageId=abc123",
        "http://ws.example.com/api/storage/p?storageId=abc123",
        "https://ws.example.com:8443/api/storage/p?storageId=abc123",
        "https://ws.example.com/api/other?storageId=abc123",
        "http://127.0.0.1:3000/api/storage/p?storageId=abc123",
    ] {
        assert_eq!(file_reference(url, Some(&public)), None, "{url}");
    }
    // On this machine, both loopback names on the bound port, and relative links.
    let local = Url::parse("http://127.0.0.1:3000").unwrap();
    for url in ["http://localhost:3000/api/storage/p?storageId=abc123", "/api/storage/p?storageId=abc123"] {
        assert_eq!(file_reference(url, Some(&local)).as_deref(), Some("abc123"), "{url}");
    }
}

#[tokio::test]
async fn a_hosted_page_that_shows_a_file_by_its_public_or_relative_link_keeps_it() {
    let f = files("detach-hosted");
    f.app().set_public_origin(Url::parse("https://ws.example.com").unwrap());
    let file = f.uploaded(&f.w.owner);
    let id = file["storageId"].as_str().unwrap();
    let detach = || f.w.call(&f.w.owner, "filesAccess:detach", json!({ "docId": f.doc, "storageId": id }));
    let block = |url: &str| json!([{ "type": "file", "props": { "url": url } }]);
    for url in [
        format!("https://ws.example.com/api/storage/p?storageId={id}&token=t"),
        format!("/api/storage/p?storageId={id}&token=t"),
    ] {
        f.w.patch(Table::Docs, &f.doc, json!({ "markdown": "", "blocks": block(&url) }));
        assert_eq!(
            detach().unwrap_err().to_string(),
            "The page still shows this file. Remove it from the page first.",
            "{url}"
        );
        assert_eq!(f.count("fileChunks"), 1, "an in-use hosted file's bytes went: {url}");
    }
    // Another site's link is not this file.
    f.w.patch(
        Table::Docs,
        &f.doc,
        json!({ "blocks": block(&format!("https://evil.example/api/storage/p?storageId={id}")) }),
    );
    assert_eq!(detach().unwrap(), Value::Null);
}

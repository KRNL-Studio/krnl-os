use std::sync::Arc;

use axum::body::Body;
use axum::extract::{Request, State};
use axum::http::{header, StatusCode};
use krnl_core::Table;
use serde_json::json;

use super::*;
use crate::functions::world::World;
use crate::storage::{self, UploadRecord};

/// A PNG as wide and as tall as this, all one grey.
fn drawing(w: u32, h: u32) -> Vec<u8> {
    let mut out = Vec::new();
    let mut encoder = png::Encoder::new(&mut out, w, h);
    encoder.set_color(png::ColorType::Grayscale);
    let mut writer = encoder.write_header().unwrap();
    writer.write_image_data(&vec![120; (w * h) as usize]).unwrap();
    writer.finish().unwrap();
    out
}

fn width_of(bytes: &[u8]) -> u32 {
    png::Decoder::new(std::io::Cursor::new(bytes)).read_info().unwrap().info().width
}

fn wide(width: u32) -> Shown {
    Shown { width, height: None }
}

#[test]
fn only_a_width_a_page_could_show_and_a_type_with_copies_ask_for_one() {
    assert_eq!(wanted(Some("600"), None, "image/jpeg", 1000), Some(wide(600)));
    assert_eq!(wanted(Some("600"), Some("300"), "image/png", 1000), Some(Shown { width: 600, height: Some(300) }));
    for w in [None, Some(""), Some("0"), Some("-5"), Some("99999999999"), Some("5000"), Some("wide")] {
        assert_eq!(wanted(w, None, "image/jpeg", 1000), None, "{w:?}");
    }
    for kind in ["image/gif", "image/svg+xml", "image/webp", "application/octet-stream", "text/html"] {
        assert_eq!(wanted(Some("600"), None, kind, 1000), None, "{kind}");
    }
    assert_eq!(wanted(Some("600"), None, "image/jpeg", 0), None);
    assert_eq!(wanted(Some("600"), None, "image/jpeg", FILE_BYTES + 1), None);
}

#[test]
fn the_copies_held_stay_within_their_bytes_and_the_ones_in_use_stay() {
    let pictures = Pictures::default();
    let copy = || Some(Copy { bytes: vec![0; 1024 * 1024].into(), content_type: "image/jpeg" });
    let bytes =
        || pictures.held.lock().unwrap().iter().filter_map(|(_, _, c)| Some(c.as_ref()?.bytes.len())).sum::<usize>();
    pictures.hold("used".into(), wide(100), copy());
    pictures.hold("whole".into(), wide(100), None);
    for i in 0..40 {
        pictures.hold(format!("file {i}"), wide(100), copy());
        assert!(pictures.held("used", wide(100)).unwrap().is_some());
        assert!(pictures.held("whole", wide(100)).unwrap().is_none(), "held as having no smaller copy");
        assert!(bytes() <= HELD_BYTES);
    }
    assert!(pictures.held("file 0", wide(100)).is_none(), "let go");
    assert!(pictures.held("file 39", wide(100)).is_some());
    assert!(pictures.held("file 39", wide(200)).is_none(), "another width is another copy");
    // The same one again takes the place of the first.
    pictures.hold("file 39".into(), wide(100), copy());
    assert_eq!(pictures.held.lock().unwrap().iter().filter(|(k, _, _)| k == "file 39").count(), 1);
}

struct Got {
    status: StatusCode,
    kind: String,
    bytes: Vec<u8>,
}

async fn get(w: &World, url: &str, range: Option<&str>) -> Got {
    let mut req = Request::builder().uri(&url[url.find("/api/").unwrap()..]);
    if let Some(range) = range {
        req = req.header(header::RANGE, range);
    }
    let answer = storage::serve_file(State(Arc::clone(&w.app)), req.body(Body::empty()).unwrap()).await;
    let kind = answer.headers().get(header::CONTENT_TYPE).map(|v| v.to_str().unwrap().to_owned());
    let length = answer.headers().get(header::CONTENT_LENGTH).map(|v| v.to_str().unwrap().parse::<usize>().unwrap());
    let status = answer.status();
    let bytes = axum::body::to_bytes(answer.into_body(), usize::MAX).await.unwrap().to_vec();
    if let Some(length) = length {
        assert_eq!(length, bytes.len());
    }
    Got { status, kind: kind.unwrap_or_default(), bytes }
}

/// A picture on a page: the page, and the link to the picture.
fn stored(w: &World, bytes: &[u8], kind: &str) -> (String, String) {
    let doc = w.put(
        Table::Docs,
        json!({ "workspaceId": w.ws, "title": "Photos", "markdown": "", "createdBy": w.me, "updatedBy": w.me,
                "updatedAt": crate::functions::now_ms(), "archived": false }),
    );
    let path = storage::new_path();
    let id = w
        .app
        .store
        .write(|wr| {
            storage::put_bytes(wr, &path, bytes)?;
            storage::record_upload(
                wr,
                &UploadRecord {
                    path: path.clone(),
                    store: "postgres".into(),
                    key: path.clone(),
                    workspace_id: w.ws.clone(),
                    owner: w.me.clone(),
                    size: bytes.len() as u64,
                    sha256: String::new(),
                    content_type: Some(kind.into()),
                    grant: None,
                },
            )
        })
        .unwrap();
    let file = w.ok(&w.owner, "filesAccess:attach", json!({ "docId": doc, "storageId": id, "name": "photo.jpg" }));
    (doc, file["url"].as_str().unwrap().to_owned())
}

#[tokio::test]
async fn a_page_that_says_how_wide_gets_a_smaller_copy_and_everyone_else_the_file() {
    let w = World::new("pictures");
    let whole = drawing(1600, 1000);
    let (_, url) = stored(&w, &whole, "image/png");

    let copy = get(&w, &format!("{url}&w=320"), None).await;
    assert_eq!((copy.status, copy.kind.as_str()), (StatusCode::OK, "image/png"));
    assert_eq!(width_of(&copy.bytes), 320);
    // Asked for again it is the one held, not another.
    assert_eq!(w.app.pictures.held.lock().unwrap().len(), 1);
    assert_eq!(get(&w, &format!("{url}&w=320"), None).await.bytes, copy.bytes);
    assert_eq!(w.app.pictures.held.lock().unwrap().len(), 1);

    // The file itself: for a download, a part of it, a width nothing is made for, or a picture shown whole.
    assert_eq!(get(&w, &url, None).await.bytes, whole);
    let part = get(&w, &format!("{url}&w=320"), Some("bytes=5-9")).await;
    assert_eq!((part.status, &part.bytes[..]), (StatusCode::PARTIAL_CONTENT, &whole[5..=9]));
    assert_eq!(get(&w, &format!("{url}&w=nonsense"), None).await.bytes, whole);
    assert_eq!(get(&w, &format!("{url}&w=1600"), None).await.bytes, whole);

    // What only calls itself a photo is sent as it is.
    let (_, url) = stored(&w, b"<script>alert(1)</script>", "image/jpeg");
    assert_eq!(get(&w, &format!("{url}&w=320"), None).await.bytes, b"<script>alert(1)</script>");
}

#[tokio::test]
async fn a_copy_that_is_held_is_still_only_for_whoever_may_read_the_file() {
    let w = World::new("pictures-access");
    let (doc, url) = stored(&w, &drawing(1600, 1000), "image/png");
    let small = format!("{url}&w=320");
    assert_eq!(get(&w, &small, None).await.status, StatusCode::OK);
    assert_eq!(w.app.pictures.held.lock().unwrap().len(), 1);

    let (start, _) = small.split_once("&token=").unwrap();
    assert_eq!(get(&w, &format!("{start}&token=a.b&w=320"), None).await.status, StatusCode::FORBIDDEN);
    // The page it was on goes, and the link with it.
    w.app.store.write(|wr| wr.delete(Table::Docs, &doc)).unwrap();
    let gone = get(&w, &small, None).await;
    assert_ne!(gone.status, StatusCode::OK);
    assert!(!gone.kind.starts_with("image/"), "{}", gone.kind);
}

#[test]
fn copies_are_made_one_at_a_time_on_one_processor_and_two_elsewhere() {
    assert_eq!([1, 2, 10].map(at_once), [1, 2, 2]);
}

#[tokio::test]
async fn work_a_page_gave_up_keeps_its_turn_until_it_ends_and_goes_no_further_than_it_must() {
    let pictures = Arc::new(Pictures::default());
    let all = pictures.making.available_permits();
    let (began, begins) = oneshot::channel();
    let (go_on, wait) = std::sync::mpsc::channel::<()>();
    let mut asked = Box::pin(pictures.copy("photo", wide(320), move || {
        let _ = began.send(());
        let _ = wait.recv();
        Some(drawing(1600, 1000))
    }));
    tokio::select! {
        _ = &mut asked => unreachable!("it waits"),
        read = begins => read.unwrap(),
    }
    // The page zooms on, and gives the request up.
    drop(asked);
    assert_eq!(pictures.making.available_permits(), all - 1, "the work goes on, and so does its turn");
    go_on.send(()).unwrap();
    let _ended = pictures.making.acquire_many(all as u32).await.unwrap();
    assert!(pictures.held("photo", wide(320)).is_none(), "nobody waits, so no copy is made");
}

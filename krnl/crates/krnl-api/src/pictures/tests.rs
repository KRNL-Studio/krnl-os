use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{mpsc, Arc};
use std::time::Duration;

use axum::body::Body;
use axum::extract::{Request, State};
use axum::http::{header, StatusCode};
use krnl_core::Table;
use serde_json::json;
use tokio::sync::oneshot;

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

/// Far longer than any step here takes. It only makes a test that would hang fail.
const NEVER: Duration = Duration::from_secs(30);

async fn soon<T>(what: &str, of: impl std::future::Future<Output = T>) -> T {
    tokio::time::timeout(NEVER, of).await.unwrap_or_else(|_| panic!("{what} never came"))
}

/// The whole files in memory, by the size they say they are, and those a copy is being made of.
#[derive(Default)]
struct Seen {
    bytes: AtomicU64,
    most_bytes: AtomicU64,
    decoding: AtomicU64,
    most_decoding: AtomicU64,
}

/// A small drawing that counts as a file of `size` until it is let go. It is decoded from when it is looked at.
struct File {
    size: u64,
    drawing: Vec<u8>,
    seen: Arc<Seen>,
    /// Told that decoding began, which then waits for the other.
    decode: Option<std::sync::Mutex<(mpsc::Sender<()>, mpsc::Receiver<()>)>>,
    looked: std::sync::OnceLock<()>,
}

impl File {
    fn read(size: u64, drawing: Vec<u8>, seen: &Arc<Seen>) -> Self {
        let now = seen.bytes.fetch_add(size, Ordering::SeqCst) + size;
        seen.most_bytes.fetch_max(now, Ordering::SeqCst);
        Self { size, drawing, seen: Arc::clone(seen), decode: None, looked: Default::default() }
    }
}

impl AsRef<[u8]> for File {
    fn as_ref(&self) -> &[u8] {
        if self.looked.set(()).is_ok() {
            let now = self.seen.decoding.fetch_add(1, Ordering::SeqCst) + 1;
            self.seen.most_decoding.fetch_max(now, Ordering::SeqCst);
        }
        if let Some(decode) = &self.decode {
            let (began, wait) = &*decode.lock().unwrap();
            let _ = began.send(());
            let _ = wait.recv();
        }
        &self.drawing
    }
}

impl Drop for File {
    fn drop(&mut self) {
        self.seen.bytes.fetch_sub(self.size, Ordering::SeqCst);
        if self.looked.get().is_some() {
            self.seen.decoding.fetch_sub(1, Ordering::SeqCst);
        }
    }
}

/// Every place is free again, for the room and for the turns.
async fn all_free(pictures: &Pictures, processors: usize) {
    let room = at_once(processors) * 32;
    drop(soon("the room", pictures.fetching.acquire_many(room as u32)).await.unwrap());
    drop(soon("the turns", pictures.making.acquire_many(at_once(processors) as u32)).await.unwrap());
    assert_eq!(pictures.fetching.available_permits(), room);
    assert_eq!(pictures.making.available_permits(), at_once(processors));
}

#[tokio::test]
async fn a_picture_that_is_slow_to_fetch_does_not_hold_up_the_next_one() {
    let pictures = Arc::new(Pictures::on(1));
    let (began, begins) = oneshot::channel();
    let (go_on, wait) = mpsc::channel::<()>();
    let slow = tokio::spawn({
        let pictures = Arc::clone(&pictures);
        async move {
            let read = move || {
                let _ = began.send(());
                let _ = wait.recv();
                Some(drawing(1600, 1000))
            };
            pictures.copy("slow", wide(320), MIB, read).await
        }
    });
    soon("the slow fetch", begins).await.unwrap();
    let next = pictures.copy("next", wide(320), MIB, || Some(drawing(1600, 1000)));
    assert_eq!(width_of(&soon("the next picture", next).await.unwrap().bytes), 320);
    assert!(!slow.is_finished());
    go_on.send(()).unwrap();
    assert!(soon("the slow picture", slow).await.unwrap().is_some());
}

#[tokio::test]
async fn files_are_fetched_together_only_while_they_fit_in_the_room() {
    // On one processor there is room for 32 MiB. A small file takes a quarter of it.
    for (size, together) in [(1, 4), (MIB, 4), (8 * MIB, 4), (8 * MIB + 1, 3), (16 * MIB, 2), (FILE_BYTES, 1)] {
        let pictures = Arc::new(Pictures::on(1));
        let (began, mut begins) = tokio::sync::mpsc::unbounded_channel();
        let mut go_on = Vec::new();
        let mut asked = Vec::new();
        for i in 0..together + 1 {
            let (began, (go, wait)) = (began.clone(), mpsc::channel::<()>());
            go_on.push(go);
            let pictures = Arc::clone(&pictures);
            asked.push(tokio::spawn(async move {
                let read = move || {
                    let _ = began.send(i);
                    let _ = wait.recv();
                    None::<Vec<u8>>
                };
                pictures.copy(&format!("file {i}"), wide(320), size, read).await
            }));
        }
        let mut first = Vec::new();
        for _ in 0..together {
            first.push(soon("a fetch", begins.recv()).await.unwrap());
        }
        // What is left is too little for one more, and is kept for the one that waits.
        soon("the wait for room", async {
            while pictures.fetching.available_permits() > 0 {
                tokio::task::yield_now().await;
            }
        })
        .await;
        assert!(begins.try_recv().is_err(), "no room for one more of {size}");
        // One ends, and the last one has its place.
        go_on[first[0]].send(()).unwrap();
        soon("the last fetch", begins.recv()).await.unwrap();
        drop(go_on);
        for asked in asked {
            assert!(soon("an answer", asked).await.unwrap().is_none());
        }
        all_free(&pictures, 1).await;
    }
}

#[tokio::test]
async fn a_file_too_large_for_the_room_is_sent_whole_and_does_not_wait_for_ever() {
    let pictures = Arc::new(Pictures::on(1));
    let read = || -> Option<Vec<u8>> { panic!("it is not read") };
    assert!(soon("an answer", pictures.copy("large", wide(320), FILE_BYTES + 1, read)).await.is_none());
}

#[tokio::test]
async fn a_page_that_gives_up_while_it_waits_for_room_gives_its_place_to_the_next() {
    let pictures = Arc::new(Pictures::on(1));
    let taken = pictures.fetching.acquire_many(20).await.unwrap();
    // It is first in the queue, so what is free is kept for it.
    let mut large = Box::pin(pictures.copy("large", wide(320), FILE_BYTES, || None::<Vec<u8>>));
    assert!(futures_util::poll!(&mut large).is_pending());
    assert_eq!(pictures.fetching.available_permits(), 0);
    let mut small = Box::pin(pictures.copy("small", wide(320), MIB, || Some(drawing(1600, 1000))));
    assert!(futures_util::poll!(&mut small).is_pending());
    drop(large);
    assert!(soon("the small picture", small).await.is_some());
    drop(taken);
    all_free(&pictures, 1).await;
}

/// Many pages asking at once, for files of every size, some of which give up at some step or cannot be read.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn whatever_order_pictures_come_in_all_are_answered_within_the_memory_and_the_turns() {
    let small = drawing(400, 250);
    for processors in [1, 2] {
        let pictures = Arc::new(Pictures::on(processors));
        let seen = Arc::new(Seen::default());
        let asked: Vec<_> = (0..400_u64)
            .map(|i| {
                let (pictures, seen, small) = (Arc::clone(&pictures), Arc::clone(&seen), small.clone());
                let size = [1, 32, 5, 9, 1, 20, 8, 2, 16, 31, 3][(i % 11) as usize] * MIB;
                tokio::spawn(async move {
                    let read = move || {
                        assert!(i % 13 != 0, "a read that panics");
                        (i % 7 != 0).then(|| File::read(size, small, &seen))
                    };
                    let key = format!("file {}", i % 150);
                    let copy = pictures.copy(&key, wide(100), size, read);
                    if i % 3 != 0 {
                        return Some(copy.await);
                    }
                    // This page gives up after a few looks, wherever its picture has got to by then.
                    let mut copy = Box::pin(copy);
                    for _ in 0..i % 17 {
                        if let std::task::Poll::Ready(copy) = futures_util::poll!(&mut copy) {
                            return Some(copy);
                        }
                        tokio::task::yield_now().await;
                    }
                    None
                })
            })
            .collect();
        let mut copies = 0;
        for asked in asked {
            copies += usize::from(matches!(soon("an answer", asked).await.unwrap(), Some(Some(_))));
        }
        assert!(copies > 0);
        all_free(&pictures, processors).await;
        let most = seen.most_bytes.load(Ordering::SeqCst);
        assert!(most <= at_once(processors) as u64 * FILE_BYTES, "{most} bytes on {processors}");
        assert!((1..=at_once(processors) as u64).contains(&seen.most_decoding.load(Ordering::SeqCst)));
        assert_eq!([&seen.bytes, &seen.decoding].map(|n| n.load(Ordering::SeqCst)), [0, 0], "all let go");
    }
}

#[tokio::test]
async fn work_a_page_gave_up_keeps_its_room_until_it_ends_and_goes_no_further_than_it_must() {
    let pictures = Arc::new(Pictures::on(1));
    let (began, begins) = oneshot::channel();
    let (go_on, wait) = mpsc::channel::<()>();
    let mut asked = Box::pin(pictures.copy("photo", wide(320), FILE_BYTES, move || {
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
    assert_eq!(pictures.fetching.available_permits(), 0, "the work goes on, and so does its room");
    go_on.send(()).unwrap();
    all_free(&pictures, 1).await;
    assert!(pictures.held("photo", wide(320)).is_none(), "nobody waits, so no copy is made");
}

#[tokio::test]
async fn a_page_that_gives_up_while_its_file_waits_for_a_turn_lets_the_file_and_its_room_go() {
    let pictures = Arc::new(Pictures::on(1));
    let seen = Arc::new(Seen::default());
    let turn = pictures.making.acquire().await.unwrap();
    let mut asked = Box::pin(pictures.copy("photo", wide(320), FILE_BYTES, {
        let seen = Arc::clone(&seen);
        move || Some(File::read(FILE_BYTES, drawing(1600, 1000), &seen))
    }));
    // Waiting for a turn keeps the semaphore for itself.
    soon("the wait for a turn", async {
        while Arc::strong_count(&pictures.making) == 1 {
            assert!(futures_util::poll!(&mut asked).is_pending());
            tokio::task::yield_now().await;
        }
    })
    .await;
    assert_eq!((seen.bytes.load(Ordering::SeqCst), pictures.fetching.available_permits()), (FILE_BYTES, 0));
    drop(asked);
    assert_eq!((seen.bytes.load(Ordering::SeqCst), pictures.fetching.available_permits()), (0, 32));
    drop(turn);
    all_free(&pictures, 1).await;
}

#[tokio::test]
async fn a_copy_being_made_for_a_page_that_gave_up_keeps_its_turn_and_its_room_until_it_is_made() {
    let pictures = Arc::new(Pictures::on(1));
    let seen = Arc::new(Seen::default());
    let ((began, begins), (go_on, wait)) = (mpsc::channel(), mpsc::channel());
    let mut asked = Box::pin(pictures.copy("photo", wide(320), FILE_BYTES, {
        let seen = Arc::clone(&seen);
        move || {
            let mut file = File::read(FILE_BYTES, drawing(1600, 1000), &seen);
            file.decode = Some(std::sync::Mutex::new((began, wait)));
            Some(file)
        }
    }));
    soon("the decoding", async {
        while begins.try_recv().is_err() {
            assert!(futures_util::poll!(&mut asked).is_pending());
            tokio::task::yield_now().await;
        }
    })
    .await;
    drop(asked);
    assert_eq!((pictures.making.available_permits(), pictures.fetching.available_permits()), (0, 0));
    assert_eq!(seen.bytes.load(Ordering::SeqCst), FILE_BYTES);
    go_on.send(()).unwrap();
    all_free(&pictures, 1).await;
    assert_eq!(seen.bytes.load(Ordering::SeqCst), 0);
    assert!(pictures.held("photo", wide(320)).unwrap().is_some(), "made already, so it is held");
}

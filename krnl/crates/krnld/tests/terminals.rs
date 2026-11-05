//! krnld's terminals, driven the way a viewer drives them: through the protocol, against real
//! PTYs running real shell commands. Each test serves the daemon over an in-memory pipe, which
//! is the same code the Unix socket and `krnld pipe` use.
#![cfg(unix)]

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use krnld::client::{Client, ClientError};
use krnld::daemon::{serve_connection, Daemon};
use krnld::protocol::{read_frame, write_frame, Code, Frame, Viewer};
use serde_json::{json, Value};
use tokio::time::timeout;

struct Machine {
    daemon: Arc<Daemon>,
    dir: PathBuf,
}

impl Drop for Machine {
    fn drop(&mut self) {
        std::fs::remove_dir_all(&self.dir).ok();
    }
}

fn machine() -> Machine {
    let dir = std::env::temp_dir().join(format!("krnld-test-{}-{:x}", std::process::id(), rand_u64()));
    Machine { daemon: Daemon::open(&dir).unwrap(), dir }
}

fn rand_u64() -> u64 {
    use std::hash::{BuildHasher, RandomState};
    RandomState::new().hash_one(std::time::Instant::now())
}

impl Machine {
    async fn viewer(&self, name: &str) -> Client {
        let (here, there) = tokio::io::duplex(1 << 16);
        tokio::spawn(serve_connection(self.daemon.clone(), there));
        Client::over(here, Viewer { name: name.into(), device: "test".into() }, "krnld-tests").await.unwrap()
    }
}

/// Starts `script` in `sh -c` and returns the session id.
async fn shell(c: &Client, script: &str) -> String {
    let reply = c
        .request(json!({
            "t": "spawn", "kind": "shell", "args": ["-c", script], "cols": 80, "rows": 24,
        }))
        .await
        .unwrap();
    reply["session"]["id"].as_str().unwrap().to_string()
}

async fn attach(c: &Client, session: &str, mode: &str, from: Value) -> (u32, Value) {
    let reply = c.request(json!({ "t": "attach", "session": session, "mode": mode, "from": from })).await.unwrap();
    (reply["stream"].as_u64().unwrap() as u32, reply)
}

/// Everything a stream shows until `done` says enough, checking that output frames are
/// contiguous. Returns the bytes and the offset after them.
struct Seen {
    bytes: Vec<u8>,
    next: Option<u64>,
    screens: usize,
    events: Vec<Value>,
}

async fn watch_until(c: &mut Client, stream: u32, mut done: impl FnMut(&Seen) -> bool) -> Seen {
    let mut seen = Seen { bytes: Vec::new(), next: None, screens: 0, events: Vec::new() };
    let run = async {
        while !done(&seen) {
            match c.next().await.expect("the connection stayed open") {
                Frame::Output { stream: s, offset, data } if s == stream => {
                    if let Some(next) = seen.next {
                        assert_eq!(offset, next, "output frames must be contiguous");
                    }
                    seen.next = Some(offset + data.len() as u64);
                    seen.bytes.extend_from_slice(&data);
                }
                Frame::Screen { stream: s, offset, data } if s == stream => {
                    seen.screens += 1;
                    seen.next = Some(offset);
                    seen.bytes.extend_from_slice(&data);
                }
                Frame::Json(v) => seen.events.push(v),
                _ => {}
            }
        }
    };
    timeout(Duration::from_secs(20), run).await.expect("the terminal showed what was expected in time");
    seen
}

fn text(bytes: &[u8]) -> String {
    String::from_utf8_lossy(bytes).into_owned()
}

fn has(seen: &Seen, needle: &str) -> bool {
    text(&seen.bytes).contains(needle)
}

#[tokio::test(flavor = "multi_thread")]
async fn output_arrives_in_order_from_offset_zero() {
    let m = machine();
    let mut c = m.viewer("ada").await;
    let id = shell(&c, "printf 'one\\ntwo\\n'; sleep 30").await;
    let (stream, reply) = attach(&c, &id, "control", json!("start")).await;
    assert_eq!(reply["begin"], json!({ "bytes": 0 }));
    let seen = watch_until(&mut c, stream, |s| has(s, "two")).await;
    assert!(text(&seen.bytes).starts_with("one"), "{:?}", text(&seen.bytes));
    c.request(json!({ "t": "end", "session": id })).await.unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn typed_input_reaches_the_terminal() {
    let m = machine();
    let mut c = m.viewer("ada").await;
    let id = shell(&c, "read line; echo \"got:$line\"; sleep 30").await;
    let (stream, _) = attach(&c, &id, "control", json!("screen")).await;
    c.input(stream, b"hello\r".to_vec()).await.unwrap();
    watch_until(&mut c, stream, |s| has(s, "got:hello")).await;
    c.request(json!({ "t": "end", "session": id })).await.unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn a_watcher_cannot_type_resize_or_signal() {
    let m = machine();
    let mut c = m.viewer("ada").await;
    let id = shell(&c, "sleep 30").await;
    let (stream, _) = attach(&c, &id, "watch", json!("screen")).await;
    let refused = c.request(json!({ "t": "resize", "stream": stream, "cols": 100, "rows": 30 })).await;
    assert!(matches!(refused, Err(ClientError::Refused(e)) if e.code == Code::Forbidden));
    let refused = c.request(json!({ "t": "signal", "stream": stream, "signal": "kill" })).await;
    assert!(matches!(refused, Err(ClientError::Refused(e)) if e.code == Code::Forbidden));
    c.input(stream, b"x".to_vec()).await.unwrap();
    let seen = watch_until(&mut c, stream, |s| s.events.iter().any(|e| e["t"] == "error")).await;
    let error = seen.events.iter().find(|e| e["t"] == "error").unwrap();
    assert_eq!(error["error"]["code"], "forbidden");
    c.request(json!({ "t": "end", "session": id })).await.unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn a_resize_reaches_the_process_and_every_viewer() {
    let m = machine();
    let mut a = m.viewer("ada").await;
    let mut b = m.viewer("bo").await;
    let id = shell(&a, "while :; do stty size; sleep 0.2; done").await;
    let (sa, _) = attach(&a, &id, "control", json!("screen")).await;
    let (sb, _) = attach(&b, &id, "watch", json!("screen")).await;
    a.request(json!({ "t": "resize", "stream": sa, "cols": 100, "rows": 30 })).await.unwrap();
    let seen_b = watch_until(&mut b, sb, |s| s.events.iter().any(|e| e["t"] == "resized")).await;
    let resized = seen_b.events.iter().find(|e| e["t"] == "resized").unwrap();
    assert_eq!(
        (resized["cols"].clone(), resized["rows"].clone(), resized["by"].clone()),
        (json!(100), json!(30), json!("ada"))
    );
    watch_until(&mut a, sa, |s| has(s, "30 100")).await;
    a.request(json!({ "t": "end", "session": id })).await.unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn ctrl_c_interrupts_the_foreground_process() {
    let m = machine();
    let mut c = m.viewer("ada").await;
    let id = shell(&c, "exec sleep 60").await;
    let (stream, _) = attach(&c, &id, "control", json!("screen")).await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    c.input(stream, vec![0x03]).await.unwrap();
    let seen = watch_until(&mut c, stream, |s| s.events.iter().any(|e| e["t"] == "exited")).await;
    let exited = seen.events.iter().find(|e| e["t"] == "exited").unwrap();
    assert!(exited["signal"].as_str().unwrap_or("").contains("Interrupt"), "{exited}");
}

#[tokio::test(flavor = "multi_thread")]
async fn the_interrupt_signal_does_what_ctrl_c_does() {
    let m = machine();
    let mut c = m.viewer("ada").await;
    let id = shell(&c, "exec sleep 60").await;
    let (stream, _) = attach(&c, &id, "control", json!("screen")).await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    c.request(json!({ "t": "signal", "stream": stream, "signal": "interrupt" })).await.unwrap();
    let seen = watch_until(&mut c, stream, |s| s.events.iter().any(|e| e["t"] == "exited")).await;
    let exited = seen.events.iter().find(|e| e["t"] == "exited").unwrap();
    assert!(exited["signal"].as_str().unwrap_or("").contains("Interrupt"), "{exited}");
}

#[tokio::test(flavor = "multi_thread")]
async fn detaching_never_stops_a_session_and_reattaching_resumes_exactly() {
    let m = machine();
    let mut c = m.viewer("ada").await;
    let id = shell(&c, "i=0; while [ $i -lt 60 ]; do i=$((i+1)); echo line$i; sleep 0.03; done; sleep 30").await;
    let (stream, _) = attach(&c, &id, "control", json!("start")).await;
    let first = watch_until(&mut c, stream, |s| has(s, "line10\r\n")).await;
    c.request(json!({ "t": "detach", "stream": stream })).await.unwrap();
    drop(c);
    tokio::time::sleep(Duration::from_millis(500)).await;

    let mut c = m.viewer("ada").await;
    let (stream, reply) = attach(&c, &id, "control", json!({ "offset": first.next.unwrap() })).await;
    assert_eq!(reply["begin"], json!({ "bytes": first.next.unwrap() }));
    let rest = watch_until(&mut c, stream, |s| has(s, "line60\r\n")).await;

    let mut whole = first.bytes.clone();
    whole.extend_from_slice(&rest.bytes);
    let mut d = m.viewer("cy").await;
    let (stream, _) = attach(&d, &id, "watch", json!("start")).await;
    let all = watch_until(&mut d, stream, |s| s.bytes.len() >= whole.len()).await;
    assert_eq!(text(&all.bytes[..whole.len()]), text(&whole), "no byte lost or repeated across the detach");
    c.request(json!({ "t": "end", "session": id })).await.unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn a_late_viewer_is_shown_the_screen() {
    let m = machine();
    let mut a = m.viewer("ada").await;
    let id = shell(&a, "printf '\\033[1;32mhello screen\\033[0m\\n'; sleep 30").await;
    let (sa, _) = attach(&a, &id, "watch", json!("start")).await;
    watch_until(&mut a, sa, |s| has(s, "hello screen")).await;

    let mut b = m.viewer("bo").await;
    let (sb, reply) = attach(&b, &id, "watch", json!("screen")).await;
    let end = reply["end"].as_u64().unwrap();
    assert_eq!(reply["begin"], json!({ "screen": end }));
    let seen = watch_until(&mut b, sb, |s| s.screens == 1).await;
    let n = |v| std::num::NonZeroU16::new(v).unwrap();
    let mut term = vt100::Parser::new(n(24), n(80), 0);
    term.process(&seen.bytes);
    assert!(term.screen().contents().contains("hello screen"), "{}", term.screen().contents());
    assert!(term.screen().cell(0, 0).unwrap().bold());
    a.request(json!({ "t": "end", "session": id })).await.unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn viewers_see_who_else_is_watching() {
    let m = machine();
    let mut a = m.viewer("ada").await;
    let b = m.viewer("bo").await;
    let id = shell(&a, "sleep 30").await;
    let (sa, _) = attach(&a, &id, "control", json!("screen")).await;
    attach(&b, &id, "watch", json!("screen")).await;
    let seen = watch_until(&mut a, sa, |s| {
        s.events.iter().any(|e| e["t"] == "viewers" && e["viewers"].as_array().is_some_and(|v| v.len() == 2))
    })
    .await;
    let viewers = &seen.events.iter().rev().find(|e| e["t"] == "viewers").unwrap()["viewers"];
    assert_eq!(viewers[1], json!({ "name": "bo", "device": "test", "mode": "watch" }));
    drop(b);
    watch_until(&mut a, sa, |s| {
        s.events.iter().rev().find(|e| e["t"] == "viewers").is_some_and(|e| e["viewers"].as_array().unwrap().len() == 1)
    })
    .await;
    a.request(json!({ "t": "end", "session": id })).await.unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn the_session_list_follows_a_session_to_its_end() {
    let m = machine();
    let mut a = m.viewer("ada").await;
    let b = m.viewer("bo").await;
    let listed = a.request(json!({ "t": "sessions", "watch": true })).await.unwrap();
    assert_eq!(listed["sessions"], json!([]));
    let id = shell(&b, "sleep 0.3; exit 3").await;
    let run = async {
        loop {
            if let Some(Frame::Json(v)) = a.next().await {
                let s = &v["session"];
                if v["t"] == "session" && s["id"] == id.as_str() && s["state"] == "ended" {
                    return s.clone();
                }
            }
        }
    };
    let ended = timeout(Duration::from_secs(10), run).await.unwrap();
    assert_eq!(ended["exit"], json!({ "code": 3, "signal": null }));
}

#[tokio::test(flavor = "multi_thread")]
async fn end_stops_a_session_that_ignores_hangups() {
    let m = machine();
    let mut c = m.viewer("ada").await;
    let id = shell(&c, "trap '' HUP; echo ready; while :; do sleep 0.1; done").await;
    let (stream, _) = attach(&c, &id, "watch", json!("start")).await;
    watch_until(&mut c, stream, |s| has(s, "ready")).await;
    c.request(json!({ "t": "end", "session": id })).await.unwrap();
    let seen = watch_until(&mut c, stream, |s| s.events.iter().any(|e| e["t"] == "exited")).await;
    let exited = seen.events.iter().find(|e| e["t"] == "exited").unwrap();
    assert!(exited["signal"].is_string(), "ended by a signal: {exited}");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_slow_viewer_is_shown_a_fresh_screen_and_carries_on() {
    let m = machine();
    let mut c = m.viewer("ada").await;
    let id = shell(&c, "sleep 0.5; head -c 8000000 /dev/zero | tr '\\0' x; echo; echo finished; sleep 30").await;
    let (stream, _) = attach(&c, &id, "watch", json!("screen")).await;
    tokio::time::sleep(Duration::from_secs(4)).await;
    let (mut screens, mut next, mut tail) = (0, None::<u64>, Vec::<u8>::new());
    let run = async {
        loop {
            match c.next().await.expect("the connection stayed open") {
                Frame::Output { stream: s, offset, data } if s == stream => {
                    assert_eq!(Some(offset), next, "output continues from the last frame or screen");
                    next = Some(offset + data.len() as u64);
                    tail.extend_from_slice(&data);
                }
                Frame::Screen { stream: s, offset, data } if s == stream => {
                    screens += 1;
                    next = Some(offset);
                    tail.extend_from_slice(&data);
                }
                _ => {}
            }
            if tail.len() > 1 << 16 {
                tail.drain(..tail.len() - 1024);
            }
            if text(&tail).contains("finished") {
                return;
            }
        }
    };
    timeout(Duration::from_secs(60), run).await.expect("the viewer caught up to the end");
    assert!(screens >= 2, "a viewer that fell behind was shown a fresh screen ({screens} screens)");
    c.request(json!({ "t": "end", "session": id })).await.unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn a_session_cut_off_by_a_stopped_krnld_reads_as_ended_with_its_output() {
    let m = machine();
    let mut c = m.viewer("ada").await;
    let id = shell(&c, "echo kept-output; sleep 30").await;
    let (stream, _) = attach(&c, &id, "watch", json!("start")).await;
    watch_until(&mut c, stream, |s| has(s, "kept-output")).await;

    let later = Daemon::open(&m.dir).unwrap();
    let (here, there) = tokio::io::duplex(1 << 16);
    tokio::spawn(serve_connection(later, there));
    let mut d = Client::over(here, Viewer { name: "bo".into(), device: "test".into() }, "krnld-tests").await.unwrap();
    let listed = d.request(json!({ "t": "sessions" })).await.unwrap();
    let s = listed["sessions"].as_array().unwrap().iter().find(|s| s["id"] == id.as_str()).unwrap().clone();
    assert_eq!((s["state"].clone(), s["exit"].clone()), (json!("ended"), json!({ "code": null, "signal": null })));
    let (stream, _) = attach(&d, &id, "watch", json!("start")).await;
    watch_until(&mut d, stream, |s| has(s, "kept-output")).await;
    c.request(json!({ "t": "end", "session": id })).await.unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn hello_must_come_first() {
    let m = machine();
    let (mut here, there) = tokio::io::duplex(1 << 16);
    tokio::spawn(serve_connection(m.daemon.clone(), there));
    write_frame(&mut here, &Frame::Json(json!({ "t": "sessions", "id": 1 }))).await.unwrap();
    let answer = read_frame(&mut here).await.unwrap().unwrap();
    assert_eq!(
        answer,
        Frame::Json(json!({ "re": 1, "error": { "code": "bad_request", "message": "Say hello first." } }))
    );
    assert_eq!(read_frame(&mut here).await.unwrap(), None, "the connection is closed");
}

#[tokio::test(flavor = "multi_thread")]
async fn an_unknown_session_or_stream_is_not_found() {
    let m = machine();
    let c = m.viewer("ada").await;
    let r = c.request(json!({ "t": "attach", "session": "s_nope", "mode": "watch", "from": "screen" })).await;
    assert!(matches!(r, Err(ClientError::Refused(e)) if e.code == Code::NotFound));
    let r = c.request(json!({ "t": "detach", "stream": 9 })).await;
    assert!(matches!(r, Err(ClientError::Refused(e)) if e.code == Code::NotFound));
    let r = c.request(json!({ "t": "spawn", "kind": "shell" })).await;
    assert!(matches!(r, Err(ClientError::Refused(e)) if e.code == Code::BadRequest));
}

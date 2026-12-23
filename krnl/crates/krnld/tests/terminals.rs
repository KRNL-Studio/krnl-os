//! krnld's terminals, driven the way a viewer drives them: through the protocol, against real
//! PTYs running real shell commands. Each test serves the daemon over an in-memory pipe, which
//! is the same code the Unix socket and `krnld pipe` use.
#![cfg(unix)]

mod common;

use std::time::Duration;

use common::{attach, machine, shell};
use krnld::client::{Client, ClientError};
use krnld::daemon::{serve_connection, Daemon};
use krnld::protocol::{read_frame, write_frame, Code, Frame, Kind, Viewer};
use krnld::Command;
use serde_json::{json, Value};
use tokio::time::timeout;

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
    let id = shell(&c, "echo ready; read line").await;
    let (stream, _) = attach(&c, &id, "control", json!("screen")).await;
    watch_until(&mut c, stream, |s| has(s, "ready")).await;
    c.input(stream, vec![0x03]).await.unwrap();
    let seen = watch_until(&mut c, stream, |s| s.events.iter().any(|e| e["t"] == "exited")).await;
    let exited = seen.events.iter().find(|e| e["t"] == "exited").unwrap();
    assert!(exited["signal"].as_str().unwrap_or("").contains("Interrupt"), "{exited}");
}

#[tokio::test(flavor = "multi_thread")]
async fn the_interrupt_signal_does_what_ctrl_c_does() {
    let m = machine();
    let mut c = m.viewer("ada").await;
    let id = shell(&c, "echo ready; read line").await;
    let (stream, _) = attach(&c, &id, "control", json!("screen")).await;
    watch_until(&mut c, stream, |s| has(s, "ready")).await;
    c.request(json!({ "t": "signal", "stream": stream, "signal": "interrupt" })).await.unwrap();
    let seen = watch_until(&mut c, stream, |s| s.events.iter().any(|e| e["t"] == "exited")).await;
    let exited = seen.events.iter().find(|e| e["t"] == "exited").unwrap();
    assert!(exited["signal"].as_str().unwrap_or("").contains("Interrupt"), "{exited}");
}

#[tokio::test(flavor = "multi_thread")]
async fn detaching_never_stops_a_session_and_reattaching_resumes_exactly() {
    let m = machine();
    let mut c = m.viewer("ada").await;
    // Pause at line ten so the first viewer cannot consume line sixty before detaching.
    let id = shell(
        &c,
        "i=0; while [ $i -lt 60 ]; do i=$((i+1)); echo line$i; if [ $i -eq 10 ]; then read go; fi; done; read end",
    )
    .await;
    let (stream, _) = attach(&c, &id, "control", json!("start")).await;
    let first = watch_until(&mut c, stream, |s| has(s, "line10\r\n")).await;
    c.request(json!({ "t": "detach", "stream": stream })).await.unwrap();
    drop(c);
    // Let the session carry on while Ada is away. Check the output is already there on her return.
    let mut b = m.viewer("bo").await;
    let (other, _) = attach(&b, &id, "control", json!("start")).await;
    b.input(other, b"go\n".to_vec()).await.unwrap();
    watch_until(&mut b, other, |s| has(s, "line60\r\n")).await;
    drop(b);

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
    let id = shell(&c, "read go; head -c 8000000 /dev/zero | tr '\\0' x; echo; echo finished; read end").await;
    let (stream, _) = attach(&c, &id, "watch", json!("screen")).await;
    // Start the flood only after the slow viewer has attached. Leave its pipe unread
    // until another viewer has seen the flood pass, even on a busy machine.
    let mut b = m.viewer("bo").await;
    let (other, _) = attach(&b, &id, "control", json!("start")).await;
    b.input(other, b"go\n".to_vec()).await.unwrap();
    watch_until(&mut b, other, |s| s.next.is_some_and(|offset| offset >= 8_000_000)).await;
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

/// A `krnld serve` in its own process, killed when dropped.
struct Serving(std::process::Child);

impl Drop for Serving {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_session_cut_off_by_a_killed_krnld_reads_as_ended_with_its_output() {
    let root = common::temp_dir("restart");
    let dirs = krnld::paths::Dirs::under(&root);
    let mut serving = Serving(
        std::process::Command::new(env!("CARGO_BIN_EXE_krnld"))
            .arg("serve")
            .arg("--dir")
            .arg(&root)
            .stderr(std::process::Stdio::null())
            .spawn()
            .unwrap(),
    );
    let viewer = || Viewer { name: "ada".into(), device: "test".into() };
    let reach = async {
        loop {
            if let Ok(c) = Client::connect(&dirs.socket, viewer(), "krnld-tests").await {
                return c;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    };
    let mut c = timeout(Duration::from_secs(20), reach).await.expect("krnld serve started");
    let id = shell(&c, "echo kept-output; sleep 30").await;
    let (stream, _) = attach(&c, &id, "watch", json!("start")).await;
    watch_until(&mut c, stream, |s| has(s, "kept-output")).await;

    serving.0.kill().unwrap();
    serving.0.wait().unwrap();
    let later = Daemon::open(&dirs.state).expect("the killed krnld's lock went with it");
    let (here, there) = tokio::io::duplex(1 << 16);
    tokio::spawn(serve_connection(later, there));
    let mut d = Client::over(here, Viewer { name: "bo".into(), device: "test".into() }, "krnld-tests").await.unwrap();
    let listed = d.request(json!({ "t": "sessions" })).await.unwrap();
    let s = listed["sessions"].as_array().unwrap().iter().find(|s| s["id"] == id.as_str()).unwrap().clone();
    assert_eq!((s["state"].clone(), s["exit"].clone()), (json!("ended"), json!({ "code": null, "signal": null })));
    let (stream, _) = attach(&d, &id, "watch", json!("start")).await;
    watch_until(&mut d, stream, |s| has(s, "kept-output")).await;
    drop(d);
    common::remove_soon(&root);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_second_krnld_on_the_same_state_is_refused_and_changes_nothing() {
    let m = machine();
    let c = m.viewer("ada").await;
    let id = shell(&c, "sleep 30").await;
    let refused = Daemon::open(&m.dir).err().expect("a second krnld is refused");
    assert!(refused.to_string().contains("another krnld"), "{refused}");
    let saved = std::fs::read(m.dir.join("sessions").join(&id).join("session.json")).unwrap();
    let saved: Value = serde_json::from_slice(&saved).unwrap();
    assert_eq!(saved["state"], "running", "the first krnld's session is still saved as running");
    c.request(json!({ "t": "end", "session": id })).await.unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn a_frame_krnld_cannot_read_is_refused_and_the_connection_stays_open() {
    let m = machine();
    let (mut here, there) = tokio::io::duplex(1 << 16);
    tokio::spawn(serve_connection(m.daemon.clone(), there));
    let hello = json!({ "t": "hello", "id": 1, "v": 1, "client": "raw", "viewer": { "name": "a", "device": "b" } });
    write_frame(&mut here, &Frame::Json(hello)).await.unwrap();
    read_frame(&mut here).await.unwrap().unwrap();
    use tokio::io::AsyncWriteExt;
    here.write_all(&[0, 0, 0, 2, 0x09, 0x01]).await.unwrap();
    let Frame::Json(refused) = read_frame(&mut here).await.unwrap().unwrap() else { panic!("a JSON event") };
    assert_eq!((refused["t"].clone(), refused["error"]["code"].clone()), (json!("error"), json!("bad_request")));
    write_frame(&mut here, &Frame::Json(json!({ "t": "sessions", "id": 2 }))).await.unwrap();
    let Frame::Json(listed) = read_frame(&mut here).await.unwrap().unwrap() else { panic!("a JSON reply") };
    assert_eq!((listed["re"].clone(), listed["ok"].clone()), (json!(2), json!(true)), "{listed}");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_terminal_too_big_to_keep_is_made_the_largest_allowed() {
    let m = machine();
    let c = m.viewer("ada").await;
    let spawned = c
        .request(json!({ "t": "spawn", "kind": "shell", "args": ["-c", "sleep 30"], "cols": 65535, "rows": 65535 }))
        .await
        .unwrap();
    let s = &spawned["session"];
    assert_eq!((s["cols"].clone(), s["rows"].clone()), (json!(500), json!(200)));
    let id = s["id"].as_str().unwrap().to_string();
    let (stream, _) = attach(&c, &id, "control", json!("screen")).await;
    c.request(json!({ "t": "resize", "stream": stream, "cols": 60000, "rows": 0 })).await.unwrap();
    let listed = c.request(json!({ "t": "sessions" })).await.unwrap();
    let s = listed["sessions"].as_array().unwrap().iter().find(|s| s["id"] == id.as_str()).unwrap().clone();
    assert_eq!((s["cols"].clone(), s["rows"].clone()), (json!(500), json!(1)));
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

#[tokio::test(flavor = "multi_thread")]
async fn a_command_that_cannot_start_leaves_no_session_behind() {
    let m = machine();
    let cmd = |program: &str, cwd: &str| Command {
        kind: Kind::Shell,
        program: program.into(),
        args: Vec::new(),
        cwd: cwd.into(),
        env: Vec::new(),
        env_remove: Vec::new(),
        title: "t".into(),
        run: None,
        key: None,
        cols: 80,
        rows: 24,
        tap: None,
        keep_open: false,
    };
    assert!(m.daemon.spawn(cmd("/no/such/program", "/")).is_err());
    let elsewhere = m.daemon.spawn(cmd("/bin/sh", "/no/such/folder"));
    assert!(elsewhere.is_err(), "a folder that is not there is refused, not swapped for another");
    assert!(m.daemon.list().is_empty());
    let left: Vec<_> = std::fs::read_dir(m.dir.join("sessions")).unwrap().collect();
    assert!(left.is_empty(), "no folder is left for them: {left:?}");
}

#[tokio::test(flavor = "multi_thread")]
async fn nothing_a_leftover_prints_comes_after_exited() {
    let m = machine();
    let mut c = m.viewer("ada").await;
    // The shell exits at once; the process it leaves keeps the terminal and prints later.
    let id = shell(&c, "(sleep 2; echo late) & echo early").await;
    let (stream, _) = attach(&c, &id, "watch", json!("start")).await;
    let seen = watch_until(&mut c, stream, |s| s.events.iter().any(|e| e["t"] == "exited")).await;
    assert!(has(&seen, "early"), "{}", text(&seen.bytes));
    let after = timeout(Duration::from_secs(3), async {
        loop {
            match c.next().await {
                Some(Frame::Output { stream: s, data, .. }) if s == stream => return Some(data),
                Some(_) => {}
                None => return None,
            }
        }
    })
    .await;
    assert!(after.is_err(), "no output after exited: {after:?}");
    let kept = c.request(json!({ "t": "sessions" })).await.unwrap();
    let end = kept["sessions"][0]["end"].as_u64().unwrap();
    assert_eq!(Some(end), seen.next, "the record ends where the viewer stopped");
}

#[tokio::test(flavor = "multi_thread")]
async fn input_a_terminal_is_not_reading_is_refused_out_loud() {
    let m = machine();
    let mut c = m.viewer("ada").await;
    let id = shell(&c, "stty raw -echo; sleep 30").await;
    let (stream, _) = attach(&c, &id, "control", json!("start")).await;
    for _ in 0..400 {
        c.input(stream, vec![b'x'; 4096]).await.unwrap();
    }
    let refused = timeout(Duration::from_secs(20), async {
        loop {
            if let Some(Frame::Json(v)) = c.next().await {
                if v["t"] == "error" && v["stream"] == stream {
                    return v;
                }
            }
        }
    })
    .await
    .expect("the viewer was told its input was not sent");
    assert_eq!(refused["error"]["code"], "busy", "{refused}");
    // More refusals are queued behind this one, so end without waiting for a reply and read on.
    c.send(json!({ "t": "end", "session": id })).await.unwrap();
    watch_until(&mut c, stream, |s| s.events.iter().any(|e| e["t"] == "exited")).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_spawn_sent_again_with_its_key_starts_nothing_new() {
    let m = machine();
    let c = m.viewer("ada").await;
    let spawn = json!({
        "t": "spawn", "kind": "shell", "args": ["-c", "sleep 30"], "key": "run-1", "cols": 80, "rows": 24,
        "title": "t".repeat(900_000),
    });
    let first = c.request(spawn.clone()).await.unwrap();
    let again = c.request(spawn).await.unwrap();
    assert_eq!(first["session"]["id"], again["session"]["id"]);
    assert_eq!(first["session"]["key"], "run-1");
    assert_eq!(first["session"]["title"].as_str().unwrap().len(), 200, "a huge title is cut, so the reply fits");
    let listed = c.request(json!({ "t": "sessions" })).await.unwrap();
    assert_eq!(listed["sessions"].as_array().unwrap().len(), 1);
    c.request(json!({ "t": "end", "session": first["session"]["id"] })).await.unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn a_retiring_krnld_starts_no_session_until_the_viewer_that_asked_hangs_up() {
    let m = machine();
    let installer = m.viewer("installer").await;
    let ada = m.viewer("ada").await;
    let id = shell(&ada, "sleep 30").await;
    let spawn = json!({ "t": "spawn", "kind": "shell", "args": ["-c", "sleep 30"], "cols": 80, "rows": 24 });

    let busy = installer.request(json!({ "t": "retire" })).await.unwrap_err();
    assert!(
        matches!(&busy, ClientError::Refused(p) if p.code == Code::Busy && p.message.contains("running 1 session")),
        "{busy}"
    );
    let second = ada.request(spawn.clone()).await.expect("a refused retire stops nothing");
    let forced = installer.request(json!({ "t": "retire", "force": true })).await.unwrap();
    assert_eq!(forced["running"], 2);
    let refused = ada.request(spawn.clone()).await.unwrap_err();
    assert!(matches!(&refused, ClientError::Refused(p) if p.code == Code::Busy), "{refused}");
    assert_eq!(ada.request(json!({ "t": "sessions" })).await.unwrap()["sessions"].as_array().unwrap().len(), 2);

    drop(installer);
    let third = timeout(Duration::from_secs(5), async {
        loop {
            if let Ok(s) = ada.request(spawn.clone()).await {
                break s;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("sessions start again once the viewer that asked hangs up");
    for s in [json!(id), second["session"]["id"].clone(), third["session"]["id"].clone()] {
        ada.request(json!({ "t": "end", "session": s })).await.unwrap();
    }
}

#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread")]
async fn krnld_serve_keeps_running_when_it_runs_out_of_file_descriptors() {
    use std::os::unix::process::CommandExt;

    let root = common::temp_dir("fd-limit");
    let dirs = krnld::paths::Dirs::under(&root);
    let mut serve = std::process::Command::new(env!("CARGO_BIN_EXE_krnld"));
    serve.arg("serve").arg("--dir").arg(&root).stderr(std::process::Stdio::null());
    // SAFETY: setrlimit is async-signal-safe, and nothing else runs in the child before exec.
    unsafe {
        serve.pre_exec(|| {
            let limit = libc::rlimit { rlim_cur: 48, rlim_max: 48 };
            if libc::setrlimit(libc::RLIMIT_NOFILE, &limit) == 0 {
                Ok(())
            } else {
                Err(std::io::Error::last_os_error())
            }
        });
    }
    let mut serving = Serving(serve.spawn().unwrap());
    let viewer = || Viewer { name: "ada".into(), device: "test".into() };
    let reach = || async {
        loop {
            if let Ok(c) = Client::connect(&dirs.socket, viewer(), "krnld-tests").await {
                return c;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    };
    drop(timeout(Duration::from_secs(20), reach()).await.expect("krnld serve started"));

    // More connections than krnld has descriptors for: accepting the later ones fails.
    let mut held = Vec::new();
    for _ in 0..64 {
        if let Ok(Ok(s)) = timeout(Duration::from_secs(2), tokio::net::UnixStream::connect(&dirs.socket)).await {
            held.push(s);
        }
    }
    // Wait until krnld has used every descriptor it may have (or has stopped), then let go.
    let fds = std::path::PathBuf::from(format!("/proc/{}/fd", serving.0.id()));
    let full = async {
        while serving.0.try_wait().unwrap().is_none() && std::fs::read_dir(&fds).map_or(0, |d| d.count()) < 48 {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    };
    timeout(Duration::from_secs(20), full).await.expect("krnld took connections until it ran out");
    drop(held);

    let c = timeout(Duration::from_secs(20), reach()).await.expect("krnld serve still answers");
    assert!(serving.0.try_wait().unwrap().is_none(), "krnld serve stopped");
    let listed = c.request(json!({ "t": "sessions" })).await.unwrap();
    assert!(listed["sessions"].is_array());
    drop(c);
    common::remove_soon(&root);
}

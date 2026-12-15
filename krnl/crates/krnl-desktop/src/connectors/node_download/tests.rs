use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

use super::*;
use crate::tests::Scratch;

/// A stand-in for nodejs.org: answers every request with `status` and `body`, and counts requests.
pub(crate) async fn serve(status: u16, body: Vec<u8>) -> (String, Arc<AtomicUsize>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}/dist", listener.local_addr().unwrap());
    let asked = Arc::new(AtomicUsize::new(0));
    let counted = asked.clone();
    tokio::spawn(async move {
        loop {
            let Ok((mut socket, _)) = listener.accept().await else { return };
            counted.fetch_add(1, Ordering::SeqCst);
            let body = body.clone();
            tokio::spawn(async move {
                let mut request = Vec::new();
                let mut buffer = [0u8; 1024];
                while !request.windows(4).any(|w| w == b"\r\n\r\n") {
                    match socket.read(&mut buffer).await {
                        Ok(0) | Err(_) => return,
                        Ok(n) => request.extend_from_slice(&buffer[..n]),
                    }
                }
                let head =
                    format!("HTTP/1.1 {status} X\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", body.len());
                let _ = socket.write_all(head.as_bytes()).await;
                let _ = socket.write_all(&body).await;
            });
        }
    });
    (base, asked)
}

/// A release archive as nodejs.org lays it out: `<top>/bin/node`, beside things the app leaves out.
pub(crate) fn archive(top: &str, program: &[u8]) -> Vec<u8> {
    let mut tar = tar::Builder::new(flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast()));
    let mut add = |path: &str, data: &[u8]| {
        let mut header = tar::Header::new_gnu();
        header.set_size(data.len() as u64);
        header.set_mode(0o644);
        header.set_cksum();
        tar.append_data(&mut header, path, data).unwrap();
    };
    add(&format!("{top}/README.md"), b"Node.js");
    add(&format!("{top}/lib/node_modules/npm/index.js"), b"npm");
    if !program.is_empty() {
        add(&format!("{top}/bin/node"), program);
    }
    tar.into_inner().unwrap().finish().unwrap()
}

fn leak(s: String) -> &'static str {
    Box::leak(s.into_boxed_str())
}

pub(crate) fn release_of(file: &str, body: &[u8], kind: Kind) -> Release {
    Release { version: "22.99.0", file: leak(file.to_owned()), sha256: leak(hex::encode(Sha256::digest(body))), kind }
}

const PROGRAM_BYTES: &[u8] = b"#!/bin/sh\necho v22.99.0\n";

#[tokio::test]
async fn it_downloads_the_pinned_file_checks_it_and_keeps_only_the_program() {
    let dir = Scratch::new("node-download");
    let root = dir.path().join("node");
    let body = archive("node-v22.99.0-linux-x64", PROGRAM_BYTES);
    let (base, asked) = serve(200, body.clone()).await;
    // An older pinned version, left from before: it goes once the new one is in place.
    std::fs::create_dir_all(root.join("v22.1.0/bin")).unwrap();
    let source =
        Source { base: base.clone(), release: Some(release_of("node-v22.99.0-linux-x64.tar.gz", &body, Kind::TarGz)) };
    let heard = Mutex::new(Vec::new());
    let got = fetch(&client(&base), &source, &root, |received, total| heard.lock().unwrap().push((received, total)))
        .await
        .unwrap();
    assert_eq!(got, program(&root, "22.99.0"));
    assert_eq!(std::fs::read(&got).unwrap(), PROGRAM_BYTES);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(std::fs::metadata(&got).unwrap().permissions().mode() & 0o777, 0o755);
    }
    let heard = heard.into_inner().unwrap();
    assert_eq!(heard.first(), Some(&(0, Some(body.len() as u64))));
    assert_eq!(heard.last(), Some(&(body.len() as u64, Some(body.len() as u64))));
    let mut left: Vec<String> =
        std::fs::read_dir(&root).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).collect();
    left.sort();
    assert_eq!(left, ["v22.99.0"], "only the program's folder stays: no part file, staging or old version");
    assert!(!root.join("v22.99.0/lib").exists() && !root.join("v22.99.0/README.md").exists());
    // Already there: answered without asking again.
    assert_eq!(fetch(&client(&base), &source, &root, |_, _| ()).await.unwrap(), got);
    assert_eq!(asked.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn a_download_that_does_not_match_its_checksum_is_thrown_away() {
    let dir = Scratch::new("node-mismatch");
    let root = dir.path().join("node");
    let pinned = archive("node-v22.99.0-linux-x64", PROGRAM_BYTES);
    let (base, _) = serve(200, archive("node-v22.99.0-linux-x64", b"#!/bin/sh\necho tampered\n")).await;
    let source = Source {
        base: base.clone(),
        release: Some(release_of("node-v22.99.0-linux-x64.tar.gz", &pinned, Kind::TarGz)),
    };
    assert_eq!(fetch(&client(&base), &source, &root, |_, _| ()).await, Err(MISMATCH.to_owned()));
    assert_eq!(std::fs::read_dir(&root).unwrap().count(), 0, "nothing kept, not even the part file");
}

#[tokio::test]
async fn no_connection_says_so() {
    // A port nothing listens on.
    let closed = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}/dist", closed.local_addr().unwrap());
    drop(closed);
    let dir = Scratch::new("node-offline");
    let root = dir.path().join("node");
    let source = Source { base: base.clone(), release: Some(release_of("node.tar.gz", b"x", Kind::TarGz)) };
    assert_eq!(fetch(&client(&base), &source, &root, |_, _| ()).await, Err(OFFLINE.to_owned()));
    assert!(!program(&root, "22.99.0").exists());
}

#[tokio::test]
async fn a_refused_download_names_the_answer_and_keeps_nothing() {
    let dir = Scratch::new("node-404");
    let root = dir.path().join("node");
    let (base, _) = serve(404, b"Not Found".to_vec()).await;
    let source = Source { base: base.clone(), release: Some(release_of("node.tar.gz", b"x", Kind::TarGz)) };
    let error = fetch(&client(&base), &source, &root, |_, _| ()).await.unwrap_err();
    assert!(error.contains("HTTP 404"), "{error}");
    assert_eq!(std::fs::read_dir(&root).unwrap().count(), 0);
}

#[tokio::test]
async fn an_archive_without_the_program_installs_nothing() {
    let dir = Scratch::new("node-empty");
    let root = dir.path().join("node");
    let body = archive("node-v22.99.0-linux-x64", b"");
    let (base, _) = serve(200, body.clone()).await;
    let source =
        Source { base: base.clone(), release: Some(release_of("node-v22.99.0-linux-x64.tar.gz", &body, Kind::TarGz)) };
    let error = fetch(&client(&base), &source, &root, |_, _| ()).await.unwrap_err();
    assert!(error.contains("unpack"), "{error}");
    assert_eq!(std::fs::read_dir(&root).unwrap().count(), 0);
}

#[tokio::test]
async fn a_bare_program_is_kept_as_it_came() {
    let dir = Scratch::new("node-exe");
    let root = dir.path().join("node");
    let (base, _) = serve(200, PROGRAM_BYTES.to_vec()).await;
    let source = Source { base: base.clone(), release: Some(release_of("win-x64/node.exe", PROGRAM_BYTES, Kind::Exe)) };
    let got = fetch(&client(&base), &source, &root, |_, _| ()).await.unwrap();
    assert_eq!(got, program(&root, "22.99.0"));
    assert_eq!(std::fs::read(&got).unwrap(), PROGRAM_BYTES);
}

#[test]
fn every_computer_the_app_ships_for_has_a_pinned_release() {
    for (os, arch) in [
        ("macos", "aarch64"),
        ("macos", "x86_64"),
        ("linux", "x86_64"),
        ("linux", "aarch64"),
        ("windows", "x86_64"),
        ("windows", "aarch64"),
    ] {
        let r = release_for(os, arch).unwrap_or_else(|| panic!("{os} {arch}"));
        assert_eq!(r.version, VERSION);
        assert!(r.file.contains(&format!("v{VERSION}-")) || r.file.ends_with("/node.exe"), "{}", r.file);
        assert_eq!(r.kind == Kind::Exe, os == "windows");
        assert!(r.sha256.len() == 64 && r.sha256.bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase()));
    }
    assert_eq!(release_for("freebsd", "x86_64"), None);
    // The pin meets the sidecar's own minimum.
    assert!(super::super::node::parse_version(VERSION).unwrap() >= super::super::node::MINIMUM);
}

#[test]
fn a_version_folder_is_only_ever_one_of_the_apps_own() {
    let root = Path::new("/data/node");
    assert_eq!(version_folder(root, &program(root, "22.99.0")), Some(root.join("v22.99.0")));
    // A Node the person installed is never this app's to remove.
    assert_eq!(version_folder(root, Path::new("/usr/local/bin/node")), None);
    assert_eq!(version_folder(root, &root.join("bin/node")), None);
    assert_eq!(version_folder(root, root), None);
}

#[test]
fn nothing_is_downloaded_where_no_release_is_pinned() {
    let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
    let dir = Scratch::new("node-none");
    let source = Source { base: NODEJS_ORG.into(), release: None };
    let error = rt.block_on(fetch(&client(NODEJS_ORG), &source, &dir.path().join("node"), |_, _| ())).unwrap_err();
    assert!(error.contains("cannot download"), "{error}");
}

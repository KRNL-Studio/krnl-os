use super::*;
use tokio::io::AsyncReadExt;

const ORIGIN: &str = "http://127.0.0.1:4321";

fn url(text: &str) -> Url {
    Url::parse(text).unwrap()
}

/// A fresh, empty folder for one test.
fn folder(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("krnl-save-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn names(dir: &Path) -> Vec<String> {
    let mut names: Vec<String> =
        std::fs::read_dir(dir).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).collect();
    names.sort();
    names
}

#[test]
fn only_the_cores_own_signed_file_links_are_core_files() {
    assert!(is_core_file(ORIGIN, &url("http://127.0.0.1:4321/api/storage/abc?storageId=k1&token=t.s")));
    assert!(is_core_file(ORIGIN, &url("http://127.0.0.1:4321/api/storage/a%2Fb?token=t.s&storageId=k1")));
    for other in [
        "http://127.0.0.1:4322/api/storage/abc?storageId=k1&token=t.s",
        "http://localhost:4321/api/storage/abc?storageId=k1&token=t.s",
        "https://127.0.0.1:4321/api/storage/abc?storageId=k1&token=t.s",
        "https://example.test/api/storage/abc?storageId=k1&token=t.s",
        "http://user:pw@127.0.0.1:4321/api/storage/abc?storageId=k1&token=t.s",
        "http://127.0.0.1:4321/api/storage/?storageId=k1&token=t.s",
        "http://127.0.0.1:4321/api/storage/abc/def?storageId=k1&token=t.s",
        "http://127.0.0.1:4321/api/storage/abc/../../rpc?storageId=k1&token=t.s",
        r"http://127.0.0.1:4321/api/storage/abc\..\..\rpc?storageId=k1&token=t.s",
        "http://127.0.0.1:4321/api/rpc?storageId=k1&token=t.s",
        "http://127.0.0.1:4321/api/storage/abc?storageId=k1&token=t.s#x",
        "blob:http://127.0.0.1:4321/0f6b",
        "file:///etc/passwd",
        "data:text/html,hi",
    ] {
        assert!(!is_core_file(ORIGIN, &url(other)), "{other} was taken for a core file");
    }
    assert!(!is_core_file("not a url", &url("http://127.0.0.1:4321/api/storage/abc?storageId=k1&token=t.s")));
}

#[test]
fn a_routing_override_or_any_other_query_is_refused() {
    for other in [
        "http://127.0.0.1:4321/api/storage/abc?storageId=k1&token=t.s&__path=health",
        "http://127.0.0.1:4321/api/storage/abc?__path=mcp/authorize&storageId=k1&token=t.s",
        "http://127.0.0.1:4321/api/storage/abc?storageId=k1&token=t.s&%5F_path=health",
        "http://127.0.0.1:4321/api/storage/abc?storageId=k1&token=t.s&x=1",
        "http://127.0.0.1:4321/api/storage/abc?storageId=k1&token=t.s&token=u.v",
        "http://127.0.0.1:4321/api/storage/abc?storageId=k1&storageId=k2&token=t.s",
        "http://127.0.0.1:4321/api/storage/abc?storageId=&token=t.s",
        "http://127.0.0.1:4321/api/storage/abc?storageId=k1",
        "http://127.0.0.1:4321/api/storage/abc",
    ] {
        assert!(!is_core_file(ORIGIN, &url(other)), "{other} was taken for a core file");
    }
}

#[test]
fn the_name_comes_from_the_content_disposition() {
    let header = "attachment; filename=\"report.pdf\"; filename*=UTF-8''%E5%A0%B1%E5%91%8A%20final.pdf";
    assert_eq!(disposition_name(header).as_deref(), Some("報告 final.pdf"));
    assert_eq!(disposition_name("inline; filename=\"a \\\"b\\\".png\"").as_deref(), Some("a \"b\".png"));
    assert_eq!(disposition_name("attachment; filename*=utf-8''%ZZ; filename=\"x.txt\"").as_deref(), Some("x.txt"));
    assert_eq!(disposition_name("attachment"), None);
}

#[test]
fn a_hostile_file_name_is_made_safe() {
    for (given, safe) in [
        ("report.pdf", "report.pdf"),
        ("../../.ssh/authorized_keys", "_.._.ssh_authorized_keys"),
        (r"..\..\evil.exe", "_.._evil.exe"),
        ("..", "download"),
        (".", "download"),
        ("", "download"),
        (" . ", "download"),
        (".bashrc", "bashrc"),
        ("notes.txt. ", "notes.txt"),
        ("a:b*c?d\"e<f>g|h", "a_b_c_d_e_f_g_h"),
        ("line\nbreak\u{0}.txt", "line_break_.txt"),
        ("console.txt", "console.txt"),
        ("COMPUTER.txt", "COMPUTER.txt"),
    ] {
        assert_eq!(safe_name(given), safe, "{given:?}");
    }
}

#[test]
fn every_windows_device_name_is_made_safe() {
    for device in [
        "CON", "prn", "Aux", "NUL", "CONIN$", "conout$", "COM0", "COM1", "com9", "COM¹", "COM²", "COM³", "LPT0",
        "LPT1", "lpt9", "LPT¹", "LPT²", "LPT³",
    ] {
        assert_eq!(safe_name(device), format!("_{device}"), "{device}");
        assert_eq!(safe_name(&format!("{device}.tar.gz")), format!("_{device}.tar.gz"), "{device}.tar.gz");
    }
    for fine in ["COM10", "LPT", "COM⁴", "CONIN", "NULL.txt"] {
        assert_eq!(safe_name(fine), fine);
    }
}

#[test]
fn a_long_name_fits_in_bytes_and_keeps_its_extension() {
    let budget = NAME_BYTES - SUFFIX_BYTES;
    let latin = safe_name(&format!("{}.pdf", "x".repeat(500)));
    assert!(latin.len() <= budget && latin.ends_with(".pdf"), "{latin}");
    // Three bytes a character: cut on a character, never inside one.
    let cjk = safe_name(&format!("{}.docx", "報".repeat(300)));
    assert!(cjk.len() <= budget && cjk.ends_with(".docx"), "{} bytes", cjk.len());
    assert!(cjk.trim_end_matches(".docx").chars().all(|c| c == '報'));
    assert!(with_suffix(&cjk, MAX_COPIES).len() <= NAME_BYTES);
    // A cut that lands on a dot or a space leaves neither exposed.
    let dotted = safe_name(&format!("{}{}.pdf", "a".repeat(budget - 6), ". . . . ."));
    assert!(dotted.ends_with("a.pdf"), "{dotted}");
    let plain = safe_name(&format!("{} .", "b".repeat(600)));
    assert!(plain.len() <= budget && !plain.ends_with(['.', ' ']));
    // A device name keeps its whole extension, prefix and all.
    let device = safe_name(&format!("CON.{}", "z".repeat(20)));
    assert!(device.starts_with("_CON.") && device.len() <= NAME_BYTES - SUFFIX_BYTES);
    // An "extension" too long to be one is cut as part of the name.
    let tail = safe_name(&format!("a.{}", "q".repeat(400)));
    assert!(tail.len() <= budget);
}

#[test]
fn a_name_taken_gets_the_next_number_and_nothing_is_replaced() {
    let dir = folder("publish");
    std::fs::write(dir.join("report.pdf"), b"kept").unwrap();
    std::fs::write(dir.join("report (2).pdf"), b"kept too").unwrap();
    let staging = dir.join(".krnl-1.download");
    std::fs::write(&staging, b"new").unwrap();
    let saved = publish(&staging, &dir, "report.pdf").unwrap();
    assert_eq!(saved, dir.join("report (3).pdf"));
    assert_eq!(std::fs::read(&saved).unwrap(), b"new");
    assert_eq!(std::fs::read(dir.join("report.pdf")).unwrap(), b"kept");
    assert_eq!(std::fs::read(dir.join("report (2).pdf")).unwrap(), b"kept too");
    assert!(!staging.exists(), "the staging file goes once published");
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn a_name_taken_in_another_case_is_not_replaced_where_the_volume_folds_case() {
    let dir = folder("case");
    std::fs::write(dir.join("Report.pdf"), b"kept").unwrap();
    let folds = dir.join("REPORT.PDF").exists();
    let staging = dir.join(".krnl-2.download");
    std::fs::write(&staging, b"new").unwrap();
    let saved = publish(&staging, &dir, "report.pdf").unwrap();
    if folds {
        assert_eq!(saved, dir.join("report (2).pdf"));
    } else {
        assert_eq!(saved, dir.join("report.pdf"));
    }
    assert_eq!(std::fs::read(dir.join("Report.pdf")).unwrap(), b"kept");
    let _ = std::fs::remove_dir_all(&dir);
}

/// A stand-in core: answers each request by its path, then closes.
async fn stand_in() -> (String, tokio::task::JoinHandle<()>) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let task = tokio::spawn(async move {
        loop {
            let Ok((mut socket, _)) = listener.accept().await else { return };
            tokio::spawn(async move {
                let mut request = Vec::new();
                let mut buf = [0u8; 2048];
                while !request.windows(4).any(|w| w == b"\r\n\r\n") {
                    match socket.read(&mut buf).await {
                        Ok(0) | Err(_) => return,
                        Ok(n) => request.extend_from_slice(&buf[..n]),
                    }
                }
                let line = String::from_utf8_lossy(&request).lines().next().unwrap_or_default().to_owned();
                let path = line.split(' ').nth(1).unwrap_or_default().to_owned();
                let answer = if path.starts_with("/api/storage/ok?") {
                    let body = "the bytes";
                    format!(
                        "HTTP/1.1 200 OK\r\ncontent-type: application/pdf\r\ncontent-disposition: attachment; filename=\"report.pdf\"; filename*=UTF-8''report.pdf\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                        body.len()
                    )
                } else if path.starts_with("/api/storage/moved?") {
                    "HTTP/1.1 302 Found\r\nlocation: /api/health\r\ncontent-length: 0\r\nconnection: close\r\n\r\n"
                        .into()
                } else {
                    let body = r#"{"error":"Download link expired"}"#;
                    format!(
                        "HTTP/1.1 403 Forbidden\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                        body.len()
                    )
                };
                let _ = tokio::io::AsyncWriteExt::write_all(&mut socket, answer.as_bytes()).await;
            });
        }
    });
    (origin, task)
}

#[tokio::test]
async fn a_core_file_is_saved_under_its_name_and_the_staging_file_goes() {
    let (origin, server) = stand_in().await;
    let dir = folder("save");
    let saver = FileSaver::new(&origin);
    let link = format!("{origin}/api/storage/ok?storageId=k1&token=t.s");
    let saved = save(&origin, &saver.http, Some(dir.clone()), &link).await.unwrap();
    assert_eq!(saved, dir.join("report.pdf"));
    assert_eq!(std::fs::read(&saved).unwrap(), b"the bytes");
    assert_eq!(names(&dir), ["report.pdf"]);
    server.abort();
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn two_saves_of_one_link_at_once_each_get_their_own_file() {
    let (origin, server) = stand_in().await;
    let dir = folder("twice");
    let saver = FileSaver::new(&origin);
    let link = format!("{origin}/api/storage/ok?storageId=k1&token=t.s");
    let (first, second) = tokio::join!(
        save(&origin, &saver.http, Some(dir.clone()), &link),
        save(&origin, &saver.http, Some(dir.clone()), &link)
    );
    let mut saved = vec![first.unwrap(), second.unwrap()];
    saved.sort();
    assert_eq!(saved, [dir.join("report (2).pdf"), dir.join("report.pdf")]);
    for file in &saved {
        assert_eq!(std::fs::read(file).unwrap(), b"the bytes");
    }
    assert_eq!(names(&dir), ["report (2).pdf", "report.pdf"]);
    server.abort();
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn a_refusal_is_said_and_leaves_nothing_behind() {
    let (origin, server) = stand_in().await;
    let dir = folder("refused");
    let saver = FileSaver::new(&origin);
    let link = |path: &str| format!("{origin}/api/storage/{path}?storageId=k1&token=t.s");
    // A redirect is never followed.
    assert_eq!(save(&origin, &saver.http, Some(dir.clone()), &link("moved")).await.unwrap_err(), NOT_READ);
    assert_eq!(save(&origin, &saver.http, Some(dir.clone()), &link("gone")).await.unwrap_err(), NO_ACCESS);
    let routed = format!("{}&__path=health", link("ok"));
    assert_eq!(save(&origin, &saver.http, Some(dir.clone()), &routed).await.unwrap_err(), NOT_A_CORE_FILE);
    let elsewhere = "https://example.test/api/storage/ok?storageId=k1&token=t.s";
    assert_eq!(save(&origin, &saver.http, Some(dir.clone()), elsewhere).await.unwrap_err(), NOT_A_CORE_FILE);
    assert!(names(&dir).is_empty(), "{:?}", names(&dir));
    server.abort();
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn with_no_downloads_folder_nothing_is_saved() {
    let (origin, server) = stand_in().await;
    let saver = FileSaver::new(&origin);
    let link = format!("{origin}/api/storage/ok?storageId=k1&token=t.s");
    let missing = std::env::temp_dir().join(format!("krnl-save-missing-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&missing);
    for downloads in [None, Some(missing.clone()), Some(PathBuf::from("relative"))] {
        assert_eq!(save(&origin, &saver.http, downloads, &link).await.unwrap_err(), NO_DOWNLOADS);
    }
    assert!(!missing.exists());
    server.abort();
}

#[test]
fn the_command_is_only_for_the_main_windows_on_the_launched_origin() {
    use tauri::ipc::RuntimeCapability;
    use tauri::utils::acl::capability::CapabilityFile;
    let CapabilityFile::Capability(cap) = capability("http://127.0.0.1:4321").build() else {
        panic!("expected one capability");
    };
    assert!(!cap.local);
    assert_eq!(cap.windows, ["main-*"]);
    assert_eq!(cap.remote.unwrap().urls, ["http://127.0.0.1:4321/*"]);
    assert_eq!(cap.permissions.len(), 1);
    assert_eq!(cap.permissions[0].identifier().get(), "allow-save-core-file");
}

#[test]
fn the_downloads_folder_is_the_system_setting_or_home_downloads_on_linux() {
    let dir = folder("downloads-folder");
    let system = dir.join("Fetched");
    std::fs::create_dir(&system).unwrap();
    assert_eq!(downloads_folder(Some(system.clone()), Some(dir.clone())), Some(system));
    // Without the setting, only Linux looks in the home folder, and only for a folder that is there.
    assert_eq!(downloads_folder(None, Some(dir.clone())), None);
    std::fs::create_dir(dir.join("Downloads")).unwrap();
    let home = downloads_folder(None, Some(dir.clone()));
    if cfg!(target_os = "linux") {
        assert_eq!(home, Some(dir.join("Downloads")));
    } else {
        assert_eq!(home, None);
    }
    assert_eq!(downloads_folder(Some(PathBuf::from("relative")), None), None);
    assert_eq!(downloads_folder(Some(dir.join("gone")), None), None);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn a_staging_file_a_crash_left_goes_at_a_later_start_and_nothing_else_does() {
    let dir = folder("sweep");
    // One the app left: made as a save makes it, then never dropped, as when the app is killed.
    let (left, file) = Staging::create(&dir).unwrap();
    drop(file);
    let left = std::mem::ManuallyDrop::new(left);
    let name = left.0.file_name().unwrap().to_string_lossy().into_owned();
    assert!(is_staging(&name), "{name}");
    // Files that only look like it are the person's.
    for theirs in [".krnl-notours.download", ".krnl-0123456789abcdeg.download", "report.download", "a.zip"] {
        assert!(!is_staging(theirs), "{theirs}");
        std::fs::write(dir.join(theirs), b"theirs").unwrap();
    }
    let at = std::fs::metadata(&left.0).unwrap().modified().unwrap();
    // Not yet old: another copy of the app may still be writing it.
    sweep_staging(&dir, at + STALE - Duration::from_secs(60));
    assert!(left.0.exists());
    sweep_staging(&dir, at + STALE);
    assert!(!left.0.exists());
    assert_eq!(names(&dir), [".krnl-0123456789abcdeg.download", ".krnl-notours.download", "a.zip", "report.download"]);
    let _ = std::fs::remove_dir_all(&dir);
}

#[cfg(unix)]
#[test]
fn the_sweep_never_follows_a_link_named_like_a_staging_file() {
    let dir = folder("sweep-link");
    let outside = folder("sweep-outside");
    std::fs::write(outside.join("keep.txt"), b"keep").unwrap();
    let link = dir.join(".krnl-0123456789abcdef.download");
    std::os::unix::fs::symlink(outside.join("keep.txt"), &link).unwrap();
    sweep_staging(&dir, std::time::SystemTime::now() + STALE * 400);
    assert!(link.symlink_metadata().is_ok(), "the link stays");
    assert_eq!(std::fs::read(outside.join("keep.txt")).unwrap(), b"keep");
    let _ = std::fs::remove_dir_all(&dir);
    let _ = std::fs::remove_dir_all(&outside);
}

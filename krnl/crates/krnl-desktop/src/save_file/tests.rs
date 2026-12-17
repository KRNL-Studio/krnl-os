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
fn a_name_cannot_hide_what_it_is_behind_direction_or_invisible_characters() {
    for (given, safe) in [
        // Shown as "reportexe.pdf" by a right-to-left override, and so on for each direction character.
        ("report\u{202E}fdp.exe", "reportfdp.exe"),
        ("a\u{200E}b\u{200F}c\u{061C}.txt", "abc.txt"),
        ("\u{202A}\u{202B}\u{202C}\u{202D}x.pdf", "x.pdf"),
        ("\u{2066}\u{2067}\u{2068}\u{2069}y.pdf", "y.pdf"),
        // Characters that take no room.
        ("in\u{200B}voice\u{FEFF}.pdf", "invoice.pdf"),
        ("soft\u{00AD}hyphen\u{2060}.md", "softhyphen.md"),
        ("tag\u{E0041}\u{E007F}.png", "tag.png"),
        ("line\u{2028}para\u{2029}.txt", "linepara.txt"),
        ("pay\u{3164}\u{115F}\u{FFA0}.exe", "pay.exe"),
        ("a\u{034F}\u{17B4}\u{180E}\u{1BCA0}\u{1D173}b.md", "ab.md"),
        // Only invisible characters: a name of its own, and one cannot sneak a leading dot or a device name in.
        ("\u{200B}\u{202E}", "download"),
        ("\u{200B}.bashrc", "bashrc"),
        ("C\u{200B}ON.txt", "_CON.txt"),
        // The joiners stay: scripts and emoji need them, and they move nothing.
        ("\u{1F469}\u{200D}\u{1F4BB} notes.md", "\u{1F469}\u{200D}\u{1F4BB} notes.md"),
        ("\u{0645}\u{200C}\u{0647}.txt", "\u{0645}\u{200C}\u{0647}.txt"),
        // So do the variation selectors, which choose how an emoji or a character is drawn.
        ("\u{2764}\u{FE0F} \u{845B}\u{E0100}.md", "\u{2764}\u{FE0F} \u{845B}\u{E0100}.md"),
        ("\u{1820}\u{180B}.txt", "\u{1820}\u{180B}.txt"),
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

/// The old downloads.rs checked this of the webview's downloads: a link at the name is never written through.
#[cfg(unix)]
#[test]
fn a_link_or_a_dangling_link_at_the_name_is_never_followed_or_replaced() {
    let dir = folder("links");
    let outside = folder("links-outside");
    std::fs::write(outside.join("keep.txt"), b"keep").unwrap();
    std::os::unix::fs::symlink(outside.join("keep.txt"), dir.join("plan.pdf")).unwrap();
    std::os::unix::fs::symlink(outside.join("missing.pdf"), dir.join("plan (2).pdf")).unwrap();
    let staging = dir.join(".krnl-3.download");
    std::fs::write(&staging, b"new").unwrap();
    assert_eq!(publish(&staging, &dir, "plan.pdf").unwrap(), dir.join("plan (3).pdf"));
    assert_eq!(std::fs::read(dir.join("plan (3).pdf")).unwrap(), b"new");
    assert_eq!(std::fs::read(outside.join("keep.txt")).unwrap(), b"keep", "written through the link");
    assert!(!outside.join("missing.pdf").exists(), "made at the dangling link's target");
    assert!(dir.join("plan.pdf").symlink_metadata().unwrap().file_type().is_symlink());
    assert!(dir.join("plan (2).pdf").symlink_metadata().unwrap().file_type().is_symlink());
    // A volume without hard links copies instead, and never through a link either.
    std::fs::write(&staging, b"copy").unwrap();
    for taken in ["plan.pdf", "plan (2).pdf"] {
        assert_eq!(copy_new(&staging, &dir.join(taken)).unwrap_err().kind(), io::ErrorKind::AlreadyExists);
    }
    assert_eq!(std::fs::read(outside.join("keep.txt")).unwrap(), b"keep");
    assert!(!outside.join("missing.pdf").exists());
    let _ = std::fs::remove_dir_all(&dir);
    let _ = std::fs::remove_dir_all(&outside);
}

#[test]
fn the_mark_says_when_and_that_krnl_os_saved_it() {
    let at = SystemTime::UNIX_EPOCH + Duration::from_secs(0x6778_1234);
    assert_eq!(quarantine_value(at), "0081;67781234;KRNL OS;");
}

/// What a Mac's quarantine attribute on `file` says, if it has one.
#[cfg(target_os = "macos")]
fn quarantine_of(file: &Path) -> Option<String> {
    use std::os::raw::{c_char, c_int, c_void};
    use std::os::unix::ffi::OsStrExt;
    extern "C" {
        fn getxattr(
            path: *const c_char,
            name: *const c_char,
            value: *mut c_void,
            size: usize,
            position: u32,
            options: c_int,
        ) -> isize;
    }
    let path = std::ffi::CString::new(file.as_os_str().as_bytes()).unwrap();
    let mut value = vec![0u8; 256];
    // SAFETY: both names are NUL-terminated, and getxattr(2) writes at most `value.len()` bytes into `value`.
    let read = unsafe {
        getxattr(path.as_ptr(), c"com.apple.quarantine".as_ptr(), value.as_mut_ptr().cast(), value.len(), 0, 0x0001)
    };
    (read >= 0).then(|| String::from_utf8_lossy(&value[..read as usize]).into_owned())
}

/// Files saved to Downloads carry the quarantine mark, by either way they are published, and the person's own
/// files beside them are left alone.
#[cfg(target_os = "macos")]
#[test]
fn a_saved_file_carries_the_quarantine_mark() {
    let dir = folder("quarantine");
    std::fs::write(dir.join("theirs.pdf"), b"theirs").unwrap();
    let (staging, mut file) = Staging::create(&dir).unwrap();
    std::io::Write::write_all(&mut file, b"new").unwrap();
    drop(file);
    let saved = publish(&staging.0, &dir, "report.pdf").unwrap();
    drop(staging);
    let mark = quarantine_of(&saved).expect("the saved file has no quarantine mark");
    assert!(mark.starts_with("0081;") && mark.ends_with(";KRNL OS;"), "{mark}");
    // The copy a volume without hard links gets is marked too.
    let from = dir.join(".krnl-copy.download");
    std::fs::write(&from, b"copy").unwrap();
    copy_new(&from, &dir.join("copied.pdf")).unwrap();
    assert!(quarantine_of(&dir.join("copied.pdf")).is_some(), "the copy has no quarantine mark");
    assert_eq!(quarantine_of(&dir.join("theirs.pdf")), None);
    let _ = std::fs::remove_dir_all(&dir);
}

/// A saved file carries the internet zone, as a browser's download does.
#[cfg(target_os = "windows")]
#[test]
fn a_saved_file_carries_the_internet_zone() {
    let dir = folder("zone");
    let staging = dir.join(".krnl-zone.download");
    std::fs::write(&staging, b"new").unwrap();
    let saved = publish(&staging, &dir, "report.pdf").unwrap();
    let mut stream = saved.as_os_str().to_owned();
    stream.push(":Zone.Identifier");
    assert_eq!(std::fs::read_to_string(stream).unwrap(), "[ZoneTransfer]\r\nZoneId=3\r\n");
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
pub(crate) async fn stand_in() -> (String, tokio::task::JoinHandle<()>) {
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
    let saver = FileSaver::new(&origin, Arc::default());
    let link = format!("{origin}/api/storage/ok?storageId=k1&token=t.s");
    let saved = save(&origin, &saver.http, &saver.left, Some(dir.clone()), &link).await.unwrap();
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
    let saver = FileSaver::new(&origin, Arc::default());
    let link = format!("{origin}/api/storage/ok?storageId=k1&token=t.s");
    let (first, second) = tokio::join!(
        save(&origin, &saver.http, &saver.left, Some(dir.clone()), &link),
        save(&origin, &saver.http, &saver.left, Some(dir.clone()), &link)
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
    let saver = FileSaver::new(&origin, Arc::default());
    let link = |path: &str| format!("{origin}/api/storage/{path}?storageId=k1&token=t.s");
    // A redirect is never followed.
    assert_eq!(save(&origin, &saver.http, &saver.left, Some(dir.clone()), &link("moved")).await.unwrap_err(), NOT_READ);
    assert_eq!(save(&origin, &saver.http, &saver.left, Some(dir.clone()), &link("gone")).await.unwrap_err(), NO_ACCESS);
    let routed = format!("{}&__path=health", link("ok"));
    assert_eq!(save(&origin, &saver.http, &saver.left, Some(dir.clone()), &routed).await.unwrap_err(), NOT_A_CORE_FILE);
    let elsewhere = "https://example.test/api/storage/ok?storageId=k1&token=t.s";
    assert_eq!(
        save(&origin, &saver.http, &saver.left, Some(dir.clone()), elsewhere).await.unwrap_err(),
        NOT_A_CORE_FILE
    );
    assert!(names(&dir).is_empty(), "{:?}", names(&dir));
    server.abort();
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn with_no_downloads_folder_nothing_is_saved() {
    let (origin, server) = stand_in().await;
    let saver = FileSaver::new(&origin, Arc::default());
    let link = format!("{origin}/api/storage/ok?storageId=k1&token=t.s");
    let missing = std::env::temp_dir().join(format!("krnl-save-missing-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&missing);
    for downloads in [None, Some(missing.clone()), Some(PathBuf::from("relative"))] {
        assert_eq!(save(&origin, &saver.http, &saver.left, downloads, &link).await.unwrap_err(), NO_DOWNLOADS);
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
fn a_staging_file_a_crash_left_goes_at_a_later_launch_and_nothing_else_does() {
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

/// A staging file a crash left two days ago in `dir`, as a later save finds it.
pub(crate) fn left_long_ago(dir: &Path, hex: &str) -> PathBuf {
    let path = dir.join(format!(".krnl-{hex}.download"));
    let file = std::fs::File::create(&path).unwrap();
    file.set_modified(SystemTime::now() - STALE * 2).unwrap();
    path
}

#[tokio::test]
async fn the_first_save_of_a_core_file_looks_for_what_a_crash_left_and_no_later_one_does() {
    let (origin, server) = stand_in().await;
    let dir = folder("first-save");
    let old = left_long_ago(&dir, "0123456789abcdef");
    // Made as the app's start makes it: nothing is read yet.
    let saver = FileSaver::new(&origin, Arc::default());
    assert!(old.exists() && !saver.left.swept());
    let link = format!("{origin}/api/storage/ok?storageId=k1&token=t.s");
    save(&origin, &saver.http, &saver.left, Some(dir.clone()), &link).await.unwrap();
    assert!(!old.exists(), "the first save did not look");
    let later = left_long_ago(&dir, "fedcba9876543210");
    save(&origin, &saver.http, &saver.left, Some(dir.clone()), &link).await.unwrap();
    assert!(later.exists(), "a later save looked again");
    server.abort();
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn a_folder_that_could_not_be_read_is_looked_in_again_at_the_next_save() {
    let dir = folder("sweep-again");
    let old = left_long_ago(&dir, "0123456789abcdef");
    let left = LeftBehind::default();
    // As when the person has not yet let the app read the folder.
    assert!(left.sweep(&dir.join("not-allowed"), SystemTime::now()));
    assert!(!left.swept());
    assert!(left.sweep(&dir, SystemTime::now()));
    assert!(!old.exists() && left.swept());
    assert!(!left.sweep(&dir, SystemTime::now()), "a third save looked again");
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

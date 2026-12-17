use super::*;

const MAIN: &str = "main-0";

/// A fresh, empty folder for one test, removed when it ends.
struct Scratch(PathBuf);

impl Scratch {
    fn new(name: &str) -> Self {
        let dir = std::env::temp_dir().join(format!("krnl-page-file-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        Scratch(dir)
    }

    fn some(&self) -> Option<PathBuf> {
        Some(self.0.clone())
    }

    /// What the folder holds, staging files included.
    fn names(&self) -> Vec<String> {
        let mut names: Vec<String> = std::fs::read_dir(&self.0)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        names.sort();
        names
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// Save `bytes` as `name` in parts of `part` bytes, as the page does.
fn save(files: &PageFiles, folder: Option<PathBuf>, name: &str, bytes: &[u8], part: usize) -> Result<PathBuf, String> {
    let id = files.begin(files.page(MAIN), folder, name, bytes.len() as u64)?;
    for chunk in bytes.chunks(part) {
        files.write(MAIN, id, chunk)?;
    }
    files.finish(MAIN, id)
}

#[test]
fn a_file_sent_in_parts_is_saved_whole_and_the_staging_file_goes() {
    let dir = Scratch::new("whole");
    let files = PageFiles::default();
    let bytes: Vec<u8> = (0..10_000u32).map(|n| (n % 251) as u8).collect();
    let saved = save(&files, dir.some(), "Retrospective.png", &bytes, 4096).unwrap();
    assert_eq!(saved, dir.0.join("Retrospective.png"));
    assert_eq!(std::fs::read(&saved).unwrap(), bytes);
    assert_eq!(dir.names(), ["Retrospective.png"]);
    // An empty file is a file too.
    assert_eq!(save(&files, dir.some(), "empty.json", b"", 4096).unwrap(), dir.0.join("empty.json"));
    assert!(files.open().saves.is_empty());
}

#[test]
fn a_name_taken_gets_the_next_number_as_an_attachment_does_and_nothing_is_replaced() {
    let dir = Scratch::new("taken");
    let files = PageFiles::default();
    std::fs::write(dir.0.join("Board.pdf"), b"kept").unwrap();
    assert_eq!(save(&files, dir.some(), "Board.pdf", b"two", 2).unwrap(), dir.0.join("Board (2).pdf"));
    assert_eq!(save(&files, dir.some(), "Board.pdf", b"three", 2).unwrap(), dir.0.join("Board (3).pdf"));
    assert_eq!(std::fs::read(dir.0.join("Board.pdf")).unwrap(), b"kept");
    assert_eq!(std::fs::read(dir.0.join("Board (2).pdf")).unwrap(), b"two");
    // The same rule as a file kept on the core (save_file.rs), which publishes the same way.
    assert_eq!(crate::save_file::with_suffix("Board.pdf", 2), "Board (2).pdf");
}

#[test]
fn the_page_never_saves_outside_the_downloads_folder() {
    let dir = Scratch::new("inside");
    let files = PageFiles::default();
    for (given, saved) in [
        ("../../.ssh/authorized_keys", "_.._.ssh_authorized_keys"),
        (r"..\..\evil.exe", "_.._evil.exe"),
        ("/etc/passwd", "_etc_passwd"),
        ("..", "download"),
        ("", "download (2)"),
        (".bashrc", "bashrc"),
        ("CON.txt", "_CON.txt"),
    ] {
        assert_eq!(save(&files, dir.some(), given, b"x", 1).unwrap(), dir.0.join(saved), "{given:?}");
    }
    // No Downloads folder, or one given as a relative path, and nothing is saved anywhere.
    let missing = dir.0.join("missing");
    for folder in [None, Some(missing.clone()), Some(PathBuf::from("Downloads"))] {
        assert_eq!(files.begin(files.page(MAIN), folder, "a.png", 1).unwrap_err(), NO_DOWNLOADS);
    }
    assert!(!missing.exists());
}

#[test]
fn a_file_over_the_limit_or_sent_wrong_is_refused_and_leaves_nothing() {
    let dir = Scratch::new("limits");
    let files = PageFiles::default();
    assert_eq!(files.begin(files.page(MAIN), dir.some(), "huge.zip", MAX_BYTES + 1).unwrap_err(), TOO_BIG);
    assert!(files.begin(files.page(MAIN), dir.some(), "max.zip", MAX_BYTES).is_ok(), "the limit itself is allowed");
    files.close_window(MAIN);
    // More than it said.
    let id = files.begin(files.page(MAIN), dir.some(), "a.png", 3).unwrap();
    files.write(MAIN, id, b"ab").unwrap();
    assert_eq!(files.write(MAIN, id, b"cd").unwrap_err(), INTERRUPTED);
    assert_eq!(files.finish(MAIN, id).unwrap_err(), INTERRUPTED, "the save is over");
    // Less than it said.
    let id = files.begin(files.page(MAIN), dir.some(), "b.png", 3).unwrap();
    files.write(MAIN, id, b"ab").unwrap();
    assert_eq!(files.finish(MAIN, id).unwrap_err(), INTERRUPTED);
    // A part too big for one message.
    let id = files.begin(files.page(MAIN), dir.some(), "c.png", MAX_BYTES).unwrap();
    assert_eq!(files.write(MAIN, id, &vec![0; MAX_PART + 1]).unwrap_err(), INTERRUPTED);
    assert!(dir.names().is_empty(), "{:?}", dir.names());
    assert!(files.open().saves.is_empty());
}

#[test]
fn a_part_is_base64_and_never_larger_than_the_limit() {
    assert_eq!(decode("aGVsbG8=").unwrap(), b"hello");
    assert_eq!(decode("not base64!").unwrap_err(), INTERRUPTED);
    let most = base64::engine::general_purpose::STANDARD.encode(vec![7u8; MAX_PART]);
    assert_eq!(decode(&most).unwrap().len(), MAX_PART);
    assert_eq!(decode(&format!("{most}AAAA")).unwrap_err(), INTERRUPTED);
}

#[test]
fn only_the_window_that_began_a_save_can_add_to_it_finish_it_or_stop_it() {
    let dir = Scratch::new("window");
    let files = PageFiles::default();
    let id = files.begin(files.page(MAIN), dir.some(), "a.png", 2).unwrap();
    assert_eq!(files.write("main-1", id, b"ab").unwrap_err(), INTERRUPTED);
    assert_eq!(files.finish("main-1", id).unwrap_err(), INTERRUPTED);
    files.cancel("main-1", id);
    files.close_window("main-1");
    files.write(MAIN, id, b"ab").unwrap();
    assert_eq!(files.finish(MAIN, id).unwrap(), dir.0.join("a.png"));
    assert_eq!(files.write(MAIN, 99, b"x").unwrap_err(), INTERRUPTED, "an id never given");
}

#[test]
fn a_save_stopped_or_left_by_its_page_leaves_nothing_behind() {
    let dir = Scratch::new("gone");
    let files = PageFiles::default();
    let stopped = files.begin(files.page(MAIN), dir.some(), "a.png", 4).unwrap();
    files.write(MAIN, stopped, b"ab").unwrap();
    let left = files.begin(files.page(MAIN), dir.some(), "b.png", 4).unwrap();
    let other = files.begin(files.page("main-1"), dir.some(), "c.png", 1).unwrap();
    assert_eq!(dir.names().len(), 3, "a staging file each");
    files.cancel(MAIN, stopped);
    files.close_window(MAIN);
    assert_eq!(files.finish(MAIN, left).unwrap_err(), INTERRUPTED);
    assert_eq!(dir.names().len(), 1, "the other window's save carries on");
    files.write("main-1", other, b"c").unwrap();
    assert_eq!(files.finish("main-1", other).unwrap(), dir.0.join("c.png"));
    assert_eq!(dir.names(), ["c.png"]);
}

#[test]
fn a_save_its_page_left_while_it_was_out_of_the_list_goes_when_it_comes_back() {
    let dir = Scratch::new("left-busy");
    let files = PageFiles::default();
    // A part is being written, so the save is out of the list, when the page reloads or the window closes.
    let id = files.begin(files.page(MAIN), dir.some(), "a.zip", 4).unwrap();
    let writing = files.take(MAIN, id).unwrap();
    files.close_window(MAIN);
    assert_eq!(files.open().keep(id, writing).unwrap_err(), INTERRUPTED, "what write does once the part is in");
    // A begin that arrived from the page that went, and finished after it went.
    let old = files.page(MAIN);
    files.close_window(MAIN);
    assert_eq!(files.begin(old, dir.some(), "b.zip", 4).unwrap_err(), INTERRUPTED);
    assert!(files.open().saves.is_empty(), "no save holds a slot for a page that is gone");
    assert!(dir.names().is_empty(), "no staging file is left");
    // The window's new page saves as before.
    assert_eq!(save(&files, dir.some(), "c.zip", b"abcd", 2).unwrap(), dir.0.join("c.zip"));
}

#[test]
fn only_so_many_saves_are_open_at_once() {
    let dir = Scratch::new("many");
    let files = PageFiles::default();
    let ids: Vec<u64> =
        (0..MAX_OPEN).map(|n| files.begin(files.page(MAIN), dir.some(), &format!("{n}.png"), 1).unwrap()).collect();
    assert_eq!(files.begin(files.page("main-1"), dir.some(), "more.png", 1).unwrap_err(), TOO_MANY);
    files.cancel(MAIN, ids[0]);
    assert!(files.begin(files.page("main-1"), dir.some(), "more.png", 1).is_ok());
    assert_eq!(dir.names().len(), MAX_OPEN, "only the open saves' staging files");
}

#[test]
fn a_save_whose_part_is_being_written_still_counts_toward_the_limit() {
    let dir = Scratch::new("busy-count");
    let files = PageFiles::default();
    let ids: Vec<u64> =
        (0..MAX_OPEN).map(|n| files.begin(files.page(MAIN), dir.some(), &format!("{n}.png"), 2).unwrap()).collect();
    // A part is being written: the save is out of the list for that moment, and still open.
    let writing = files.take(MAIN, ids[0]).unwrap();
    assert_eq!(files.begin(files.page("main-1"), dir.some(), "more.png", 1).unwrap_err(), TOO_MANY);
    files.open().keep(ids[0], writing).unwrap();
    // A save that goes, however it goes, makes room: finished, failed part way, or its page gone.
    files.write(MAIN, ids[0], b"ab").unwrap();
    files.finish(MAIN, ids[0]).unwrap();
    let id = files.begin(files.page("main-1"), dir.some(), "more.png", 1).unwrap();
    assert_eq!(files.begin(files.page("main-1"), dir.some(), "most.png", 1).unwrap_err(), TOO_MANY);
    assert_eq!(files.write("main-1", id, b"too long").unwrap_err(), INTERRUPTED);
    assert!(files.begin(files.page("main-1"), dir.some(), "again.png", 1).is_ok());
    files.close_window(MAIN);
    assert_eq!(files.slots.load(Ordering::Acquire), 1, "only main-1's save is open");
}

thread_local! {
    static PUBLISHING: std::cell::RefCell<Option<Box<dyn Fn()>>> = const { std::cell::RefCell::new(None) };
}

/// Called by `finish` just before the file is published.
pub(super) fn while_publishing() {
    PUBLISHING.with(|hook| {
        if let Some(hook) = hook.borrow().as_ref() {
            hook();
        }
    });
}

#[test]
fn a_save_being_published_still_counts_toward_the_limit() {
    let dir = Scratch::new("publish-count");
    let files = PageFiles::default();
    let id = files.begin(files.page(MAIN), dir.some(), "big.zip", 2).unwrap();
    files.write(MAIN, id, b"ab").unwrap();
    let (slots, seen) = (files.slots.clone(), std::rc::Rc::new(std::cell::Cell::new(None)));
    let saw = seen.clone();
    PUBLISHING.with(|hook| *hook.borrow_mut() = Some(Box::new(move || saw.set(Some(slots.load(Ordering::Acquire))))));
    let finished = files.finish(MAIN, id);
    PUBLISHING.with(|hook| *hook.borrow_mut() = None);
    finished.unwrap();
    // A copy to another volume can take a while for 4 GB, and the page may begin others meanwhile.
    assert_eq!(seen.get(), Some(1), "the save let go of its place before its file was published");
    assert_eq!(files.slots.load(Ordering::Acquire), 0);
}

#[tokio::test]
async fn starting_reads_nothing_and_the_first_save_of_either_kind_looks_once_for_what_a_crash_left() {
    let (origin, server) = crate::save_file::tests::stand_in().await;
    let dir = Scratch::new("first-save");
    let old = crate::save_file::tests::left_long_ago(&dir.0, "0123456789abcdef");
    // What the app's start makes (page_file::install, save_file::install), sharing one sweep.
    let left = Arc::new(LeftBehind::default());
    let files = PageFiles::new(left.clone());
    let core = crate::save_file::FileSaver::new(&origin, left.clone());
    assert!(old.exists() && !left.swept(), "the folder was read before any save");
    // A save refused before it reaches the folder reads nothing either.
    assert_eq!(files.begin(files.page(MAIN), dir.some(), "huge.zip", MAX_BYTES + 1).unwrap_err(), TOO_BIG);
    assert!(old.exists() && !left.swept());
    save(&files, dir.some(), "a.png", b"a", 1).unwrap();
    assert!(!old.exists(), "the first save did not look");
    let later = crate::save_file::tests::left_long_ago(&dir.0, "fedcba9876543210");
    save(&files, dir.some(), "b.png", b"b", 1).unwrap();
    assert!(later.exists(), "a later save looked again");
    // Nor does the core's first save: one look a launch, whichever kind of save comes first.
    let link = format!("{origin}/api/storage/ok?storageId=k1&token=t.s");
    crate::save_file::save(&origin, &core.http, &core.left, dir.some(), &link).await.unwrap();
    assert!(later.exists(), "the core's first save looked again");
    server.abort();
}

#[test]
fn show_file_shows_only_a_file_this_page_saved_and_only_while_it_is_there() {
    let dir = Scratch::new("show");
    let files = PageFiles::default();
    let id = files.begin(files.page(MAIN), dir.some(), "Board.png", 1).unwrap();
    assert_eq!(files.finished(&files.page(MAIN), id).unwrap_err(), NOT_THERE, "not saved yet");
    files.write(MAIN, id, b"x").unwrap();
    let saved = files.finish(MAIN, id).unwrap();
    assert_eq!(files.finished(&files.page(MAIN), id).unwrap(), saved);
    // Not another window's, nor an id never given.
    assert_eq!(files.finished(&files.page("main-1"), id).unwrap_err(), NOT_THERE);
    assert_eq!(files.finished(&files.page(MAIN), id + 1).unwrap_err(), NOT_THERE);
    // Moved away: nothing to show.
    std::fs::rename(&saved, dir.0.join("elsewhere.png")).unwrap();
    assert_eq!(files.finished(&files.page(MAIN), id).unwrap_err(), NOT_THERE);
    std::fs::rename(dir.0.join("elsewhere.png"), &saved).unwrap();
    assert!(files.finished(&files.page(MAIN), id).is_ok());
    // A page that went cannot ask for it: the next page of the window is another, and the window's saves are
    // forgotten.
    files.close_window(MAIN);
    assert_eq!(files.finished(&files.page(MAIN), id).unwrap_err(), NOT_THERE);
    assert!(files.open().finished.iter().all(|f| f.window != MAIN));
    // Only the last few are kept.
    let first = save(&files, dir.some(), "first.png", b"1", 1).map(|_| files.next.load(Ordering::Relaxed)).unwrap();
    for n in 0..MOST_SHOWN {
        save(&files, dir.some(), &format!("{n}.png"), b"n", 1).unwrap();
    }
    assert_eq!(files.finished(&files.page(MAIN), first).unwrap_err(), NOT_THERE);
    let mine = files.next.load(Ordering::Relaxed);
    assert!(files.finished(&files.page(MAIN), mine).is_ok());
    // Each window keeps its own: another window saving many pushes none of this one's out.
    for n in 0..MOST_SHOWN {
        let other = files.begin(files.page("main-1"), dir.some(), &format!("other {n}.png"), 1).unwrap();
        files.write("main-1", other, b"o").unwrap();
        files.finish("main-1", other).unwrap();
    }
    assert!(files.finished(&files.page(MAIN), mine).is_ok());
}

#[cfg(unix)]
#[test]
fn show_file_never_shows_a_link_put_where_the_file_was() {
    let dir = Scratch::new("show-link");
    let files = PageFiles::default();
    let saved = save(&files, dir.some(), "Board.png", b"x", 1).unwrap();
    let id = files.next.load(Ordering::Relaxed);
    std::fs::remove_file(&saved).unwrap();
    std::os::unix::fs::symlink("/etc/hosts", &saved).unwrap();
    assert_eq!(files.finished(&files.page(MAIN), id).unwrap_err(), NOT_THERE);
}

#[test]
fn a_full_or_closed_downloads_folder_is_said_as_such() {
    use std::io::{Error, ErrorKind};
    assert_eq!(write_error(&Error::from(ErrorKind::StorageFull)), crate::save_file::NO_SPACE);
    assert_eq!(write_error(&Error::from(ErrorKind::QuotaExceeded)), crate::save_file::NO_SPACE);
    assert_eq!(write_error(&Error::from(ErrorKind::FileTooLarge)), crate::save_file::TOO_BIG_FOR_DISK);
    assert_eq!(write_error(&Error::from(ErrorKind::PermissionDenied)), crate::save_file::NOT_ALLOWED);
    assert_eq!(write_error(&Error::from(ErrorKind::ReadOnlyFilesystem)), crate::save_file::NOT_ALLOWED);
    assert_eq!(write_error(&Error::other("odd")), NOT_WRITTEN);
}

#[test]
fn the_commands_are_only_for_the_main_windows_on_the_launched_origin() {
    use tauri::ipc::RuntimeCapability;
    use tauri::utils::acl::capability::CapabilityFile;
    let CapabilityFile::Capability(cap) = capability("http://127.0.0.1:4321").build() else {
        panic!("expected one capability");
    };
    assert!(!cap.local);
    assert_eq!(cap.windows, ["main-*"]);
    assert_eq!(cap.remote.unwrap().urls, ["http://127.0.0.1:4321/*"]);
    let granted: Vec<String> = cap.permissions.iter().map(|p| p.identifier().get().to_owned()).collect();
    assert_eq!(
        granted,
        [
            "allow-save-page-file-begin",
            "allow-save-page-file-write",
            "allow-save-page-file-finish",
            "allow-save-page-file-cancel",
            "allow-save-page-file-show"
        ]
    );
}

#[test]
fn build_rs_names_every_command_so_its_permission_exists() {
    // A command missing there has no permission file, and the capability is refused at start.
    let build = include_str!("../../build.rs");
    for command in COMMANDS {
        assert!(build.contains(&format!("\"{command}\"")), "build.rs does not list {command}");
    }
}

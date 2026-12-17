//! Handing an address to the system: a web page to the browser, an email or phone link to the mail or phone
//! app. A window's callbacks run on the UI thread, and the system's opener can take a while to answer
//! (`xdg-open` runs the handler before it exits, `open` waits on Launch Services), so the opener is only
//! started here. It is waited for on a thread of its own, and how it ended goes to the log.
//!
//! A link refused because too many openers are running is said to the person in the window (notice.rs), so a
//! click never vanishes without a word.
//!
//! Signing in to GitHub or KRNL Cloud is different: it runs off the UI thread, and the person needs to hear when
//! the browser did not open, so those callers wait for the opener's answer (`open_in_browser_and_wait`).

use std::process::{Command, ExitStatus, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};

/// Openers a window's links may have running at once. A page that opens window after window starts no more.
const MOST_RUNNING: usize = 8;
static RUNNING: AtomicUsize = AtomicUsize::new(0);

/// What the window says when a link was not opened because `MOST_RUNNING` openers are running.
pub const TOO_MANY_LINKS: &str = "Too many links are opening. Try again in a moment.";

/// How handing an address to the system went.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Opened {
    /// The opener started.
    Started,
    /// `MOST_RUNNING` openers are running: nothing was started.
    Busy,
    /// Not an address this may open, or the opener could not start. The log says which.
    Failed,
}

impl Opened {
    /// What to tell the person, if anything: only a link held back by the limit, which works again in a moment.
    pub fn notice(self) -> Option<&'static str> {
        (self == Opened::Busy).then_some(TOO_MANY_LINKS)
    }
}

/// The system's opener, and what goes before the address.
#[cfg(target_os = "macos")]
const OPENER: Option<(&str, &[&str])> = Some(("/usr/bin/open", &[]));
#[cfg(target_os = "linux")]
const OPENER: Option<(&str, &[&str])> = Some(("xdg-open", &[]));
#[cfg(target_os = "windows")]
const OPENER: Option<(&str, &[&str])> = Some(("rundll32.exe", &["url.dll,FileProtocolHandler"]));
#[cfg(not(any(target_os = "macos", target_os = "linux", target_os = "windows")))]
const OPENER: Option<(&str, &[&str])> = None;

/// The system's opener for `target`. Callers check it starts with its scheme, so the opener never reads it as
/// one of its options.
fn opener(target: &str) -> Option<Command> {
    let (program, before) = OPENER?;
    let mut command = Command::new(program);
    command.args(before).arg(target);
    Some(command)
}

/// Start `command` and answer at once whether it started. A thread waits for it to end, so it never lingers
/// as a zombie, and hands how it ended to `ended`. `running` counts those not ended, up to `MOST_RUNNING`.
fn start(
    mut command: Command,
    running: &'static AtomicUsize,
    ended: impl FnOnce(std::io::Result<ExitStatus>) + Send + 'static,
) -> Opened {
    if running.fetch_add(1, Ordering::AcqRel) >= MOST_RUNNING {
        running.fetch_sub(1, Ordering::AcqRel);
        tracing::warn!("too many openers are running: this address was not opened");
        return Opened::Busy;
    }
    let child = command.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).spawn();
    match child {
        Ok(mut child) => {
            let waiting = std::thread::Builder::new().name("system-open".into()).spawn(move || {
                let status = child.wait();
                running.fetch_sub(1, Ordering::AcqRel);
                ended(status);
            });
            if let Err(error) = waiting {
                // The opener runs on; nothing waits for it, so it no longer counts.
                running.fetch_sub(1, Ordering::AcqRel);
                tracing::warn!(%error, "could not wait for the system's opener");
            }
            Opened::Started
        }
        Err(error) => {
            running.fetch_sub(1, Ordering::AcqRel);
            tracing::warn!(%error, "could not start the system's opener");
            Opened::Failed
        }
    }
}

/// Run `command` to its end and answer whether it succeeded.
fn run(mut command: Command) -> bool {
    match command.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).status() {
        Ok(status) if status.success() => true,
        Ok(status) => {
            tracing::warn!(%status, "the system's opener could not open the address");
            false
        }
        Err(error) => {
            tracing::warn!(%error, "could not run the system's opener");
            false
        }
    }
}

fn is_web(url: &str) -> bool {
    url.starts_with("https://") || url.starts_with("http://")
}

/// Hand `target` to the system's opener. Answers whether the opener started.
fn open(target: &str) -> Opened {
    let Some(command) = opener(target) else { return Opened::Failed };
    start(command, &RUNNING, |ended| match ended {
        Ok(status) if status.success() => {}
        Ok(status) => tracing::warn!(%status, "the system's opener could not open the address"),
        Err(error) => tracing::warn!(%error, "the system's opener did not finish"),
    })
}

/// Open a web address in the system browser, from a window: answers once the browser is asked. Only an http or
/// https address goes.
pub fn open_in_browser(url: &str) -> Opened {
    if is_web(url) {
        open(url)
    } else {
        Opened::Failed
    }
}

/// Open a web address in the system browser and wait for the opener's answer: whether the browser opened it.
/// Never from the UI thread. Only an http or https address goes.
pub fn open_in_browser_and_wait(url: &str) -> bool {
    is_web(url) && opener(url).is_some_and(run)
}

/// Open an email or phone link in the system's mail or phone app. Only a `mailto:` or `tel:` link the person
/// clicked comes here (navigation.rs).
pub fn open_in_system(link: &str) -> Opened {
    if link.starts_with("mailto:") || link.starts_with("tel:") {
        open(link)
    } else {
        Opened::Failed
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_web_address_goes_to_the_browser_and_only_mail_or_phone_to_the_system() {
        for refused in ["file:///etc/passwd", "javascript:alert(1)", "-a Calculator", "mailto:a@b.test", ""] {
            assert_eq!(open_in_browser(refused), Opened::Failed, "{refused}");
            assert!(!open_in_browser_and_wait(refused), "{refused}");
        }
        for refused in ["https://example.com", "file:///etc/passwd", "--help", "telnet://x", ""] {
            assert_eq!(open_in_system(refused), Opened::Failed, "{refused}");
        }
    }

    #[test]
    fn the_opener_is_the_systems_own_and_takes_the_address_as_given() {
        // A system with no opener opens nothing.
        let Some(command) = opener("tel:+442079460958;ext=12") else { return };
        let program = command.get_program().to_string_lossy().into_owned();
        let args: Vec<String> = command.get_args().map(|a| a.to_string_lossy().into_owned()).collect();
        if cfg!(target_os = "macos") {
            assert_eq!(program, "/usr/bin/open");
            assert_eq!(args, ["tel:+442079460958;ext=12"]);
        } else if cfg!(target_os = "linux") {
            assert_eq!(program, "xdg-open");
            assert_eq!(args, ["tel:+442079460958;ext=12"]);
        } else {
            assert_eq!(program, "rundll32.exe");
            assert_eq!(args, ["url.dll,FileProtocolHandler", "tel:+442079460958;ext=12"]);
        }
    }

    /// The caller has its answer while the opener is still running: the opener here only ends once the test,
    /// after `start` answered, makes the file it waits for.
    #[cfg(unix)]
    #[test]
    fn starting_the_opener_never_waits_for_it_to_finish() {
        let dir = std::env::temp_dir().join(format!("krnl-system-open-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let flag = dir.join("go");
        let mut opener = Command::new("/bin/sh");
        opener.args(["-c", r#"while [ ! -e "$0" ]; do sleep 0.05; done"#]).arg(&flag);
        let (answered, answer) = std::sync::mpsc::channel();
        let (finished, finish) = std::sync::mpsc::channel();
        static COUNT: AtomicUsize = AtomicUsize::new(0);
        std::thread::spawn(move || {
            let started = start(opener, &COUNT, move |ended| finished.send(ended.map(|s| s.success())).unwrap());
            answered.send(started).unwrap();
        });
        // Only a guard against hanging: start answers well within it, or it waits for the opener for ever.
        let started = answer.recv_timeout(std::time::Duration::from_secs(60));
        std::fs::write(&flag, b"").unwrap();
        assert_eq!(started, Ok(Opened::Started), "start waited for the opener to finish");
        assert!(finish.recv_timeout(std::time::Duration::from_secs(60)).unwrap().unwrap(), "it is waited for");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn only_a_link_held_back_by_the_limit_is_said_to_the_person() {
        assert_eq!(Opened::Busy.notice(), Some(TOO_MANY_LINKS));
        assert_eq!(Opened::Started.notice(), None);
        assert_eq!(Opened::Failed.notice(), None);
    }

    #[test]
    fn an_opener_that_cannot_start_is_said_at_once() {
        static COUNT: AtomicUsize = AtomicUsize::new(0);
        let missing = Command::new("/nonexistent/krnl-opener");
        assert_eq!(start(missing, &COUNT, |_| panic!("nothing to wait for")), Opened::Failed);
        assert_eq!(COUNT.load(Ordering::Acquire), 0);
        assert!(!run(Command::new("/nonexistent/krnl-opener")));
    }

    /// Sign-in hears when the browser did not open: the waiting opener answers how it ended.
    #[cfg(unix)]
    #[test]
    fn waiting_for_the_opener_says_whether_it_opened_the_address() {
        // An opener that ends well; /bin/true is not on every Mac.
        let mut opened = Command::new("/bin/sh");
        opened.args(["-c", "exit 0"]);
        assert!(run(opened));
        let mut failed = Command::new("/bin/sh");
        failed.args(["-c", "exit 3"]);
        assert!(!run(failed));
    }

    /// Openers that do not end (a page opening window after window) stop at the limit, which the person hears
    /// about, and each one that ends makes room again.
    #[cfg(unix)]
    #[test]
    fn only_so_many_openers_run_at_once() {
        static COUNT: AtomicUsize = AtomicUsize::new(0);
        let dir = std::env::temp_dir().join(format!("krnl-system-open-many-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let flag = dir.join("go");
        let waiting = || {
            let mut opener = Command::new("/bin/sh");
            opener.args(["-c", r#"while [ ! -e "$0" ]; do sleep 0.05; done"#]).arg(&flag);
            opener
        };
        let (finished, finish) = std::sync::mpsc::channel();
        for _ in 0..MOST_RUNNING {
            let finished = finished.clone();
            assert_eq!(start(waiting(), &COUNT, move |_| finished.send(()).unwrap()), Opened::Started);
        }
        let held = start(waiting(), &COUNT, |_| panic!("one too many started"));
        assert_eq!(held, Opened::Busy);
        assert_eq!(held.notice(), Some(TOO_MANY_LINKS));
        std::fs::write(&flag, b"").unwrap();
        for _ in 0..MOST_RUNNING {
            // Only a guard against hanging: each opener ends once the file is there.
            finish.recv_timeout(std::time::Duration::from_secs(60)).unwrap();
        }
        assert_eq!(COUNT.load(Ordering::Acquire), 0);
        let mut opener = Command::new("/bin/sh");
        opener.args(["-c", "exit 0"]);
        assert_eq!(start(opener, &COUNT, |_| {}), Opened::Started);
        let _ = std::fs::remove_dir_all(&dir);
    }
}

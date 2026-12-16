//! Handing an address to the system: a web page to the browser, an email or phone link to the mail or phone
//! app. A window's callbacks run on the UI thread, and the system's opener can take a while to answer
//! (`xdg-open` runs the handler before it exits, `open` waits on Launch Services), so the opener is only
//! started here. It is waited for on a thread of its own, and how it ended goes to the log.

use std::process::{Command, ExitStatus, Stdio};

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
/// as a zombie, and hands how it ended to `ended`.
fn start(mut command: Command, ended: impl FnOnce(std::io::Result<ExitStatus>) + Send + 'static) -> bool {
    let child = command.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).spawn();
    match child {
        Ok(mut child) => {
            let waiting = std::thread::Builder::new().name("system-open".into()).spawn(move || ended(child.wait()));
            if let Err(error) = waiting {
                tracing::warn!(%error, "could not wait for the system's opener");
            }
            true
        }
        Err(error) => {
            tracing::warn!(%error, "could not start the system's opener");
            false
        }
    }
}

/// Hand `target` to the system's opener. Answers whether the opener started.
fn open(target: &str) -> bool {
    let Some(command) = opener(target) else { return false };
    start(command, |ended| match ended {
        Ok(status) if status.success() => {}
        Ok(status) => tracing::warn!(%status, "the system's opener could not open the address"),
        Err(error) => tracing::warn!(%error, "the system's opener did not finish"),
    })
}

/// Open a web address in the system browser. Only an http or https address goes.
pub fn open_in_browser(url: &str) -> bool {
    (url.starts_with("https://") || url.starts_with("http://")) && open(url)
}

/// Open an email or phone link in the system's mail or phone app. Only a `mailto:` or `tel:` link the person
/// clicked comes here (navigation.rs).
pub fn open_in_system(link: &str) -> bool {
    (link.starts_with("mailto:") || link.starts_with("tel:")) && open(link)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_web_address_goes_to_the_browser_and_only_mail_or_phone_to_the_system() {
        for refused in ["file:///etc/passwd", "javascript:alert(1)", "-a Calculator", "mailto:a@b.test", ""] {
            assert!(!open_in_browser(refused), "{refused}");
        }
        for refused in ["https://example.com", "file:///etc/passwd", "--help", "telnet://x", ""] {
            assert!(!open_in_system(refused), "{refused}");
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
        std::thread::spawn(move || {
            let started = start(opener, move |ended| finished.send(ended.map(|s| s.success())).unwrap());
            answered.send(started).unwrap();
        });
        // Only a guard against hanging: start answers well within it, or it waits for the opener for ever.
        let started = answer.recv_timeout(std::time::Duration::from_secs(60));
        std::fs::write(&flag, b"").unwrap();
        assert_eq!(started, Ok(true), "start waited for the opener to finish");
        assert!(finish.recv_timeout(std::time::Duration::from_secs(60)).unwrap().unwrap(), "it is waited for");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn an_opener_that_cannot_start_is_said_at_once() {
        let missing = Command::new("/nonexistent/krnl-opener");
        assert!(!start(missing, |_| panic!("nothing to wait for")));
    }
}

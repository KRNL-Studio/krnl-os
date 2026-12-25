//! On a Mac an installed update opens once the version that runs has gone.
//!
//! Tauri's restart opens the app a second time and only then leaves. For a moment two of them run, and the Dock gives
//! the second an icon of its own: a person who keeps KRNL OS in the Dock had it there twice after an update. So a
//! shell waits for this process to go, and then opens the app. The Dock shows that one on the icon it has.

use std::ffi::OsString;
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};

use anyhow::{bail, Context, Result};

/// $1 the process, $2 how many times to wait, $3 what waits, $4 what opens, $5 the app, and then what the app is given.
const WAIT_AND_OPEN: &str = r#"
gone=$1 times=$2 pause=$3 open=$4 app=$5
shift 5
while [ "$times" -gt 0 ] && kill -0 "$gone" 2>/dev/null; do "$pause" 0.1; times=$((times - 1)); done
exec "$open" -n "$app" --args "$@"
"#;

/// Half a minute. An app that has not gone by then is stuck, and the new version opens beside it, as Tauri's restart does.
const TIMES: u32 = 300;

/// Open the app this process runs from, with the arguments it was given, once this process has gone.
pub fn once_this_has_gone() -> Result<()> {
    let args = std::env::args_os().skip(1).collect();
    let (pause, open) = (Path::new("/bin/sleep"), Path::new("/usr/bin/open"));
    once_gone(std::process::id(), TIMES, pause, open, &this_app()?, args)?;
    Ok(())
}

fn once_gone(gone: u32, times: u32, pause: &Path, open: &Path, app: &Path, args: Vec<OsString>) -> Result<Child> {
    Command::new("/bin/sh")
        .args(["-c", WAIT_AND_OPEN, "krnl-os-update", &gone.to_string(), &times.to_string()])
        .args([pause, open, app])
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        // Of its own, so what ends this process and its helpers does not end it.
        .process_group(0)
        .spawn()
        .context("starting the shell that opens the new version")
}

/// The app this process runs from, or an error when it does not run from one.
fn this_app() -> Result<PathBuf> {
    let app = tauri_plugin_updater::extract_path_from_executable(&tauri::utils::platform::current_exe()?)?;
    if app.extension().is_none_or(|e| e != "app") {
        bail!("{} is not an app", app.display());
    }
    Ok(app)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tests::Scratch;
    use std::os::unix::fs::PermissionsExt;

    fn script(path: PathBuf, does: &str) -> PathBuf {
        std::fs::write(&path, format!("#!/bin/sh\n{does}\n")).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        path
    }

    /// Runs the shell for a version that runs, and says what `open` was given and whether that version still ran.
    /// `pause` is what the shell does while it waits.
    fn opened(times: u32, pause: impl Fn(u32) -> String) -> Vec<String> {
        let dir = Scratch::new("start-again");
        // It runs until something ends it.
        let mut old = Command::new("/bin/cat").stdin(Stdio::piped()).stdout(Stdio::null()).spawn().unwrap();
        let (id, said) = (old.id(), dir.path().join("said"));
        let pause = script(dir.path().join("pause"), &pause(id));
        let open = script(
            dir.path().join("open"),
            &format!(
                r#"{{ kill -0 {id} 2>/dev/null && echo runs || echo gone; printf '%s\n' "$@"; }} > '{}'"#,
                said.display()
            ),
        );
        let args = ["--profile", "a b"].map(OsString::from).to_vec();
        let mut shell = once_gone(id, times, &pause, &open, Path::new("/Applications/KRNL OS.app"), args).unwrap();
        let input = old.stdin.take();
        std::thread::scope(|s| {
            // A process that has ended is there until the one that started it has asked how.
            let ended = s.spawn(|| old.wait().unwrap());
            assert!(shell.wait().unwrap().success());
            drop(input);
            ended.join().unwrap();
        });
        std::fs::read_to_string(said).unwrap().lines().map(str::to_owned).collect()
    }

    // The double icon: the new version was opened while the old one still ran.
    #[test]
    fn the_new_version_opens_once_the_old_one_has_gone_with_what_that_one_was_given() {
        // Only the waiting ends the old version here, so a shell that does not wait opens beside it.
        let opened = opened(100_000, |id| format!("kill {id} 2>/dev/null; exec /bin/sleep 0.01"));
        assert_eq!(opened, ["gone", "-n", "/Applications/KRNL OS.app", "--args", "--profile", "a b"]);
    }

    #[test]
    fn a_version_that_never_goes_does_not_keep_the_new_one_from_opening() {
        let opened = opened(3, |_| "exit 0".into());
        assert_eq!(opened[..3], ["runs", "-n", "/Applications/KRNL OS.app"]);
    }

    #[test]
    fn a_program_outside_an_app_is_no_app_to_open() {
        assert!(this_app().unwrap_err().to_string().contains("is not an app"));
    }
}

//! A launch wrapper reports the result of the target's exec on a private local socket.

use std::cell::Cell;
use std::fs::{self, DirBuilder, File};
use std::io::{self, Read, Write};
use std::os::unix::fs::DirBuilderExt;
use std::os::unix::net::{UnixListener, UnixStream};
use std::os::unix::process::ExitStatusExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

const DEADLINE: Duration = Duration::from_secs(10);

pub(super) struct Confirmation {
    dir: PathBuf,
    listener: UnixListener,
    uncertain: Cell<bool>,
}

impl Confirmation {
    pub(super) fn new() -> io::Result<Self> {
        let dir = Path::new("/tmp").join(format!("krnld-exec-{}", uuid::Uuid::now_v7().simple()));
        DirBuilder::new().mode(0o700).create(&dir)?;
        let listener = match UnixListener::bind(dir.join("ready")) {
            Ok(listener) => listener,
            Err(err) => {
                let _ = fs::remove_dir(&dir);
                return Err(err);
            }
        };
        Ok(Self { dir, listener, uncertain: Cell::new(false) })
    }

    pub(super) fn path(&self) -> PathBuf {
        self.dir.join("ready")
    }

    pub(super) fn uncertain(&self) -> bool {
        self.uncertain.get()
    }

    /// A wrapper that exits or times out without a result cannot prove that the target never ran.
    pub(super) fn confirm(&self) -> anyhow::Result<()> {
        self.uncertain.set(true);
        self.listener.set_nonblocking(true)?;
        let deadline = Instant::now() + DEADLINE;
        let mut socket = loop {
            match self.listener.accept() {
                Ok((socket, _)) => break socket,
                Err(e) if e.kind() == io::ErrorKind::WouldBlock && Instant::now() < deadline => {
                    std::thread::sleep(Duration::from_millis(10));
                }
                Err(e) => return Err(e.into()),
            }
        };
        let timeout = deadline.saturating_duration_since(Instant::now()).max(Duration::from_millis(1));
        match socket.set_read_timeout(Some(timeout)) {
            // Darwin inherits the listener's nonblocking flag.
            Ok(()) => socket.set_nonblocking(false)?,
            // Darwin returns EINVAL if the helper already closed. Its reply can still be buffered.
            Err(e) if e.raw_os_error() == Some(libc::EINVAL) => socket.set_nonblocking(true)?,
            Err(e) => return Err(e.into()),
        }
        let mut bit = [0];
        socket.read_exact(&mut bit)?;
        match bit[0] {
            b'1' => Ok(()),
            b'0' => {
                self.uncertain.set(false);
                let mut reason = String::new();
                let _ = socket.take(4096).read_to_string(&mut reason);
                anyhow::bail!("{}", if reason.is_empty() { "target exec failed" } else { &reason })
            }
            _ => anyhow::bail!("invalid target startup response"),
        }
    }
}

impl Drop for Confirmation {
    fn drop(&mut self) {
        let _ = fs::remove_file(self.path());
        let _ = fs::remove_dir(&self.dir);
    }
}

/// Internal command invoked by the runner inside the terminal or systemd scope.
/// `Command::spawn` waits for the exec result before returning.
#[doc(hidden)]
pub fn exec_target(args: &[String]) -> anyhow::Result<i32> {
    let [socket, stdin, file, args @ ..] = args else { anyhow::bail!("missing target startup arguments") };
    // Connect before spawning, so a vanished launcher cannot start a new process.
    let mut ready = UnixStream::connect(socket)?;
    ready.set_write_timeout(Some(DEADLINE))?;
    // SAFETY: this wrapper deliberately passes an ignored SIGHUP to the target, as the old shell did.
    unsafe { libc::signal(libc::SIGHUP, libc::SIG_IGN) };
    let child = File::open(stdin).and_then(|input| Command::new(file).args(args).stdin(Stdio::from(input)).spawn());
    let mut child = match child {
        Ok(child) => child,
        Err(e) => {
            write!(ready, "0{e}")?;
            return Ok(127);
        }
    };
    // The target keeps its own signal dispositions. Keep the wrapper alive to pin the terminal
    // group while the target handles a signal or waits for forcible cancellation.
    for sig in [libc::SIGINT, libc::SIGQUIT, libc::SIGTERM] {
        // SAFETY: this is the dedicated wrapper, and the target has already been spawned.
        unsafe { libc::signal(sig, libc::SIG_IGN) };
    }
    let _ = ready.write_all(b"1");
    drop(ready);
    let status = child.wait()?;
    if let Some(signal) = status.signal() {
        // SAFETY: the wrapper reproduces its own child's signal as its exit status.
        unsafe {
            libc::signal(signal, libc::SIG_DFL);
            libc::raise(signal);
        }
        return Ok(128 + signal);
    }
    Ok(status.code().unwrap_or(1))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc::{self, RecvTimeoutError};

    #[test]
    fn reads_the_exec_result_after_the_helper_has_closed() {
        let ready = Confirmation::new().unwrap();
        let mut helper = UnixStream::connect(ready.path()).unwrap();
        helper.write_all(b"1").unwrap();
        drop(helper);
        ready.confirm().unwrap();
    }

    #[test]
    fn waits_for_exec_result_after_the_helper_connects() {
        let ready = Confirmation::new().unwrap();
        let mut helper = UnixStream::connect(ready.path()).unwrap();
        std::thread::scope(|scope| {
            let (send, confirmed) = mpsc::channel();
            scope.spawn(move || send.send(ready.confirm()).unwrap());
            assert_eq!(
                confirmed.recv_timeout(Duration::from_millis(100)).expect_err("confirmation must wait for exec"),
                RecvTimeoutError::Timeout
            );
            helper.write_all(b"1").unwrap();
            confirmed.recv_timeout(Duration::from_secs(2)).unwrap().unwrap();
        });
    }
}

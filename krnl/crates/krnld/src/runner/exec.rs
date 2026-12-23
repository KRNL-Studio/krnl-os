//! A short-lived launcher confirms exec over a close-on-exec socket and becomes the target.

use std::cell::Cell;
use std::fs::{self, DirBuilder, File};
use std::io::{self, Read, Write};
use std::os::unix::fs::DirBuilderExt;
use std::os::unix::net::{UnixListener, UnixStream};
use std::os::unix::process::CommandExt;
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
        let socket = loop {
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
        let mut reply = Vec::new();
        socket.take(4097).read_to_end(&mut reply)?;
        match reply.as_slice() {
            b"1" => Ok(()),
            [b'0', reason @ ..] | [b'1', b'0', reason @ ..] => {
                self.uncertain.set(false);
                let reason = String::from_utf8_lossy(reason);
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

/// The target takes over this PID, process group and terminal. The socket is closed
/// on exec, and any error before it closes is returned to the launcher.
#[doc(hidden)]
pub fn exec_target(args: &[String]) -> anyhow::Result<i32> {
    let [socket, stdin, file, args @ ..] = args else { anyhow::bail!("missing target startup arguments") };
    let mut ready = UnixStream::connect(socket)?;
    ready.set_write_timeout(Some(DEADLINE))?;
    // SAFETY: pass an ignored SIGHUP to the target, as the old launcher did.
    unsafe { libc::signal(libc::SIGHUP, libc::SIG_IGN) };
    let input = match File::open(stdin) {
        Ok(input) => input,
        Err(e) => {
            write!(ready, "0{e}")?;
            return Ok(127);
        }
    };
    ready.write_all(b"1")?;
    let error = Command::new(file).args(args).stdin(Stdio::from(input)).exec();
    write!(ready, "0{error}")?;
    Ok(127)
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
            drop(helper);
            confirmed.recv_timeout(Duration::from_secs(2)).unwrap().unwrap();
        });
    }
}

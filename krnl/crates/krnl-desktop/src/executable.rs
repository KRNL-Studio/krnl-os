//! Write a program that the desktop app is about to run.

use std::fs::File;
use std::io::{self, Write};
use std::path::Path;

/// Only the child opens the destination for writing. Otherwise a concurrent fork can inherit
/// the writer until exec, even with close-on-exec set. Linux then refuses to run the program
/// with ETXTBSY, even after we close our copy and rename the file.
#[cfg(target_os = "linux")]
pub fn write(path: &Path, fill: impl FnOnce(&mut dyn Write) -> io::Result<()>) -> io::Result<()> {
    write_through(Path::new("/bin/dd"), path, fill)
}

#[cfg(target_os = "linux")]
fn write_through(dd: &Path, path: &Path, fill: impl FnOnce(&mut dyn Write) -> io::Result<()>) -> io::Result<()> {
    use std::ffi::OsString;
    use std::process::{Command, Stdio};

    let mut destination = OsString::from("of=");
    destination.push(path);
    let child = Command::new(dd)
        .env_clear()
        .arg(destination)
        .arg("bs=65536")
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn();
    let mut child = match child {
        Ok(child) => child,
        // A system with no dd there (NixOS, a bare container) still gets its program, written
        // here as before. The race is rare. A missing helper would fail every time.
        Err(e) if e.kind() == io::ErrorKind::NotFound => return fill(&mut File::create(path)?),
        Err(e) => return Err(e),
    };
    let written = fill(child.stdin.as_mut().expect("piped stdin"));
    // Close the pipe and reap the writer even if the source failed.
    let output = child.wait_with_output()?;
    if !output.status.success() {
        return Err(io::Error::other(String::from_utf8_lossy(&output.stderr).trim().to_owned()));
    }
    written
}

#[cfg(not(target_os = "linux"))]
pub fn write(path: &Path, fill: impl FnOnce(&mut dyn Write) -> io::Result<()>) -> io::Result<()> {
    fill(&mut File::create(path)?)
}

#[cfg(target_os = "linux")]
pub fn copy(from: &Path, to: &Path) -> io::Result<()> {
    let mut source = File::open(from)?;
    write(to, |out| io::copy(&mut source, out).map(|_| ()))?;
    std::fs::set_permissions(to, source.metadata()?.permissions())
}

#[cfg(not(target_os = "linux"))]
pub fn copy(from: &Path, to: &Path) -> io::Result<()> {
    std::fs::copy(from, to).map(|_| ())
}

#[cfg(all(test, unix))]
pub fn stand_in(path: &Path, script: &str) {
    use std::os::unix::fs::PermissionsExt;
    write(path, |out| out.write_all(script.as_bytes())).unwrap();
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).unwrap();
}

#[cfg(all(test, target_os = "linux"))]
#[test]
fn a_fork_during_the_write_cannot_inherit_the_program() {
    let dir = crate::tests::Scratch::new("executable");
    let path = dir.path().canonicalize().unwrap().join("program");
    write(&path, |out| {
        out.write_all(b"#!/bin/sh\nexit 0\n")?;
        // A fork gets this table before close-on-exec has any effect.
        for entry in std::fs::read_dir("/proc/self/fd")? {
            assert_ne!(std::fs::read_link(entry?.path()).ok().as_ref(), Some(&path));
        }
        Ok(())
    })
    .unwrap();
}

#[cfg(all(test, target_os = "linux"))]
#[test]
fn a_system_without_dd_still_gets_its_program() {
    let dir = crate::tests::Scratch::new("no-dd");
    let path = dir.path().join("program");
    write_through(&dir.path().join("absent-dd"), &path, |out| out.write_all(b"#!/bin/sh\nexit 0\n")).unwrap();
    assert_eq!(std::fs::read(&path).unwrap(), b"#!/bin/sh\nexit 0\n");
}

#[cfg(test)]
#[test]
fn a_partial_program_is_never_reported_as_written() {
    let dir = crate::tests::Scratch::new("partial-program");
    let result = write(&dir.path().join("partial"), |out| {
        out.write_all(b"partial")?;
        Err(io::ErrorKind::UnexpectedEof.into())
    });
    assert_eq!(result.unwrap_err().kind(), io::ErrorKind::UnexpectedEof);
    assert!(write(dir.path(), |out| out.write_all(b"unwritable")).is_err());
}

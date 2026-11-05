//! Installing krnld on another machine over SSH: the binary goes to `~/.local/bin/krnld` there
//! (where `ssh::PIPE` looks first), and that krnld installs itself as the person's service there
//! (`krnld service install`). Nothing needs to be on the machine beforehand but a POSIX shell.

use std::path::PathBuf;

use anyhow::{bail, Context};

use crate::protocol::Viewer;
use crate::ssh::{self, Machine};

/// How to install.
#[derive(Debug, Clone)]
pub struct Install {
    /// How to reach the machine; `command` is what reaches its krnld afterwards.
    pub ssh: ssh::Options,
    /// A krnld built for the other machine. This one by default, which has to suit it.
    pub binary: Option<PathBuf>,
    /// Where it goes there, for tests: a full path. `~/.local/bin` by default.
    pub bin_dir: Option<PathBuf>,
    /// Arguments for `krnld service install` there, for tests (`--name`, `--dir`).
    pub service_args: Vec<String>,
    /// Replace a krnld there that is running sessions, which ends them.
    pub force: bool,
}

/// What was installed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Installed {
    pub host: String,
    /// What the installed krnld says it is, as `krnld version` prints it.
    pub version: String,
    /// What `krnld service install` said there.
    pub said: String,
}

/// Installs krnld on `alias` and checks it answers there. `progress` hears each step.
pub async fn over_ssh(alias: &str, o: &Install, progress: impl Fn(&str)) -> anyhow::Result<Installed> {
    let machine = Machine::open(alias, &o.ssh).await?;
    let host = machine.host().to_string();
    let dir = match &o.bin_dir {
        Some(d) if d.is_absolute() => quote(&d.display().to_string()),
        Some(d) => bail!("{} is not a full path", d.display()),
        None => "\"$HOME/.local/bin\"".to_string(),
    };

    let uname = machine.run("uname -sm", None).await?;
    if !uname.ok() {
        bail!("could not tell what kind of machine {host} is: {}", uname.why());
    }
    let (os, arch) = platform(&String::from_utf8_lossy(&uname.out))
        .with_context(|| format!("{host} says it is {:?}", String::from_utf8_lossy(&uname.out).trim()))?;
    let here = (std::env::consts::OS, std::env::consts::ARCH);
    if o.binary.is_none() && (os, arch) != here {
        bail!(
            "{host} is {os} on {arch}, and this krnld is built for {} on {}. Pass --binary with a krnld built for {host}",
            here.0,
            here.1
        );
    }

    if !o.force {
        progress("checking for a krnld already running there");
        let viewer = Viewer { name: "krnld install".into(), device: String::new() };
        if let Ok(c) = machine.krnld(&o.ssh.command, viewer, "krnld-install").await {
            let reply = c.request(serde_json::json!({ "t": "sessions" })).await?;
            let running =
                reply["sessions"].as_array().into_iter().flatten().filter(|s| s["state"] == "running").count();
            if running > 0 {
                bail!(
                    "krnld on {host} is running {running} session{}, which would end. Run again with --force to replace it anyway",
                    if running == 1 { "" } else { "s" }
                );
            }
        }
    }

    let binary = match &o.binary {
        Some(b) => b.clone(),
        None => std::env::current_exe().context("could not tell where this krnld is")?,
    };
    let size = std::fs::metadata(&binary).with_context(|| format!("could not read {}", binary.display()))?.len();
    progress(&format!("sending krnld ({:.1} MB)", size as f64 / 1e6));
    let mut file = tokio::fs::File::open(&binary).await?;
    let sent = machine.run(&upload(&dir, size), Some(&mut file)).await?;
    if !sent.ok() {
        bail!("could not put krnld on {host}: {}", sent.why());
    }
    let version = String::from_utf8_lossy(&sent.out).trim().to_string();

    progress("starting it as a service");
    let mut command = format!("{dir}/krnld service install");
    for a in o.service_args.iter().chain(o.force.then(|| "--force".to_string()).iter()) {
        command.push(' ');
        command.push_str(&quote(a));
    }
    let started = machine.run(&format!("sh -c {}", quote(&command)), None).await?;
    if !started.ok() {
        bail!("krnld is on {host}, but it could not start as a service there: {}", started.why());
    }

    progress("checking it answers");
    let viewer = Viewer { name: "krnld install".into(), device: String::new() };
    let c = machine.krnld(&o.ssh.command, viewer, "krnld-install").await?;
    c.request(serde_json::json!({ "t": "sessions" })).await?;
    Ok(Installed { host, version, said: String::from_utf8_lossy(&started.out).trim().to_string() })
}

/// The command that writes standard input to `dir/krnld`: to a file beside it first, checked
/// to be all `size` bytes and to run there, then moved into place, so a krnld that is running
/// keeps its own binary and a failed copy changes nothing.
fn upload(dir: &str, size: u64) -> String {
    let script = format!(
        "set -e; umask 077; d={dir}; mkdir -p \"$d\"; t=\"$d/.krnld-new.$$\"; trap 'rm -f \"$t\"' EXIT; \
         cat > \"$t\"; chmod 755 \"$t\"; n=$(wc -c < \"$t\" | tr -d ' '); \
         [ \"$n\" = {size} ] || {{ echo \"only $n of {size} bytes arrived\" >&2; exit 1; }}; \
         v=$(\"$t\" version 2>&1) || {{ echo \"the krnld sent does not run there: $v\" >&2; exit 1; }}; \
         mv -f \"$t\" \"$d/krnld\"; trap - EXIT; printf '%s\\n' \"$v\""
    );
    format!("sh -c {}", quote(&script))
}

/// `uname -sm` as Rust names platforms (`std::env::consts`).
fn platform(uname: &str) -> Option<(&'static str, &'static str)> {
    let mut words = uname.split_whitespace();
    let os = match words.next()? {
        "Linux" => "linux",
        "Darwin" => "macos",
        "FreeBSD" => "freebsd",
        _ => return None,
    };
    let arch = match words.next()? {
        "x86_64" | "amd64" => "x86_64",
        "aarch64" | "arm64" => "aarch64",
        _ => return None,
    };
    Some((os, arch))
}

/// `s` as one word to a POSIX shell.
fn quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn uname_names_the_platform_as_rust_does() {
        assert_eq!(platform("Linux x86_64\n"), Some(("linux", "x86_64")));
        assert_eq!(platform("Darwin arm64"), Some(("macos", "aarch64")));
        assert_eq!(platform("Linux aarch64"), Some(("linux", "aarch64")));
        assert_eq!(platform("SunOS i86pc"), None);
        assert_eq!(platform(""), None);
    }

    #[test]
    fn a_word_is_quoted_for_the_shell_whatever_it_holds() {
        assert_eq!(quote("plain"), "'plain'");
        assert_eq!(quote("it's $HOME"), "'it'\\''s $HOME'");
    }

    #[test]
    fn the_upload_checks_every_byte_arrived_and_the_binary_runs_before_moving_it_into_place() {
        let script = upload("\"$HOME/.local/bin\"", 1234);
        assert!(script.starts_with("sh -c 'set -e; umask 077; d=\"$HOME/.local/bin\";"), "{script}");
        assert!(script.contains("[ \"$n\" = 1234 ]") && script.contains("mv -f"), "{script}");
    }
}

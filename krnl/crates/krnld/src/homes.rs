//! The KRNL OS homes this machine runs agents for, and pairing with one (`krnld pair`).
//!
//! A home is a KRNL OS this machine has a device key for: the app on this computer, a hosted
//! workspace, a VPS. Each has a runner config of its own in `<state>/homes/`, named after the
//! home's address (`127.0.0.1-47105.json`, `os.krnl.studio.json`), so a laptop can be paired with
//! its own local workspace and a hosted one at once. The atlas-runner kept one `~/.atlas/agent.json`
//! per machine, and the last pairing won.
//!
//! A config holds its device key, so it is a file only this account can read (mode 600) in a folder
//! only this account can open (700), as `load_config` insists. The shape is the atlas-runner's, so
//! `krnld serve --runner` loads it with the same code.
//!
//! Pairing trades the one-time code from Agents > Connect a device for the key through
//! `POST <home>/api/pair`, as `atlas-runner.mjs --pair` does: it says which of Claude Code and Codex
//! are here and signed in, and the home makes their agents. A key travels in that answer, so a home
//! is reached over https, or over http only at this computer's own address.
//!
//! The KRNL OS app pairs krnld with its own core with `--core-socket`: that home is then reached only
//! through the core's socket, never over TCP (`crate::core_socket`), and `pin_core` gives a pairing an
//! older app made its socket.

use std::path::{Path, PathBuf};
use std::time::Duration;

use anyhow::{bail, Context};
use serde_json::{json, Map, Value};

use crate::runner::{load_config, resolve_command, write_private, Preset};

/// The folder of home configs under krnld's state folder.
pub fn dir(state: &Path) -> PathBuf {
    state.join("homes")
}

/// A home's address as it is kept: scheme, host, port and any path, with no trailing slash.
/// Refuses what is not an http(s) address, one with a user, query or fragment, and plain http
/// anywhere but this computer: the device key would cross the network in the clear.
pub fn home_url(url: &str) -> anyhow::Result<reqwest::Url> {
    let u = reqwest::Url::parse(url.trim()).with_context(|| format!("{url} is not a KRNL OS address"))?;
    if !matches!(u.scheme(), "http" | "https") || u.host_str().is_none() {
        bail!("{url} is not a KRNL OS address: it starts with https://");
    }
    if !u.username().is_empty() || u.password().is_some() || u.query().is_some() || u.fragment().is_some() {
        bail!("{url} is not a KRNL OS address: give the address alone, with no user, query or #");
    }
    if u.scheme() == "http" && !is_loopback(&u) {
        bail!("{url} is plain http, and the device key would cross the network unencrypted. Use its https:// address");
    }
    Ok(u)
}

/// Whether `u` is this computer's own address (127.0.0.1, localhost or [::1]).
pub fn is_loopback(u: &reqwest::Url) -> bool {
    let host = u.host_str().unwrap_or_default();
    host.eq_ignore_ascii_case("localhost")
        || host.trim_matches(['[', ']']).parse::<std::net::IpAddr>().is_ok_and(|ip| ip.is_loopback())
}

/// `https://os.krnl.studio/` as `https://os.krnl.studio`: the address the config keeps.
fn shown(u: &reqwest::Url) -> String {
    u.as_str().trim_end_matches('/').to_owned()
}

/// The file a home's config is kept in: its host, then its port and path, in letters, digits, `.`
/// and `-` (`127.0.0.1-47105.json`). An https home on its usual port has none.
pub fn file_for(state: &Path, url: &str) -> anyhow::Result<PathBuf> {
    let u = home_url(url)?;
    let mut name = u.host_str().unwrap_or_default().trim_matches(['[', ']']).to_lowercase();
    if let Some(port) = u.port() {
        name.push_str(&format!("-{port}"));
    }
    let path = u.path().trim_matches('/');
    if !path.is_empty() {
        name.push('-');
        name.push_str(path);
    }
    let name: String =
        name.chars().map(|c| if c.is_ascii_alphanumeric() || c == '.' || c == '-' { c } else { '-' }).collect();
    Ok(dir(state).join(format!("{}.json", name.trim_matches(['-', '.']))))
}

/// A home this machine is paired with, as `krnld homes` lists it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Home {
    pub url: String,
    pub device: String,
    pub workspace: Option<String>,
    pub config: PathBuf,
    /// The app's core's socket, when this home is reached through it.
    pub core_socket: Option<PathBuf>,
}

/// The homes paired here, by file name. A file that is not a usable config is left out.
pub fn list(state: &Path) -> Vec<Home> {
    let Ok(entries) = std::fs::read_dir(dir(state)) else { return Vec::new() };
    let mut files: Vec<PathBuf> = entries
        .flatten()
        .map(|e| e.path())
        .filter(|p| {
            let name = p.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
            name.ends_with(".json") && !name.starts_with('.')
        })
        .collect();
    files.sort();
    files
        .into_iter()
        .filter_map(|config| {
            let cfg = load_config(&config).ok()?;
            let workspace = read(&config).get("workspace").and_then(Value::as_str).map(String::from);
            Some(Home { url: cfg.url, device: cfg.device, workspace, config, core_socket: cfg.core_socket })
        })
        .collect()
}

/// The configs of the homes paired here: every one, or the one at `url`.
pub fn configs(state: &Path, url: Option<&str>) -> anyhow::Result<Vec<PathBuf>> {
    let homes = list(state);
    let Some(url) = url else {
        if homes.is_empty() {
            bail!("no KRNL OS is paired here yet: run krnld pair <address> <code> with the code from Agents > Connect a device");
        }
        return Ok(homes.into_iter().map(|h| h.config).collect());
    };
    let file = file_for(state, url)?;
    match homes.into_iter().find(|h| h.config == file) {
        Some(h) => Ok(vec![h.config]),
        None => bail!("this machine is not paired with {url}: run krnld pair {url} <code>"),
    }
}

/// Forgets the home at `url`: its config goes, with its key. What the runner kept for it (reports
/// not sent yet) stays, and goes out if it is paired again.
pub fn unpair(state: &Path, url: &str) -> anyhow::Result<bool> {
    let file = file_for(state, url)?;
    match std::fs::remove_file(&file) {
        Ok(()) => Ok(true),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(e).with_context(|| format!("could not remove {}", file.display())),
    }
}

/// Moves the home at `from` to `to`: the same KRNL OS, now at another port (the desktop app's core
/// moves when its last port is taken). Its key, its settings and what its runner kept go with it,
/// and nothing is left at the old address, so no krnld sends the key there again. Only the port or
/// path may change: a key is never handed to another host.
pub fn rehome(state: &Path, from: &str, to: &str) -> anyhow::Result<PathBuf> {
    let (old, new) = (home_url(from)?, home_url(to)?);
    if old.scheme() != new.scheme()
        || !old.host_str().unwrap_or_default().eq_ignore_ascii_case(new.host_str().unwrap_or_default())
    {
        bail!("{from} and {to} are different hosts: pair with {to} instead");
    }
    let (old_file, new_file) = (file_for(state, from)?, file_for(state, to)?);
    if old_file == new_file {
        return Ok(new_file);
    }
    if !old_file.is_file() {
        bail!("this machine is not paired with {from}");
    }
    if new_file.exists() {
        bail!("this machine is paired with {to} already: unpair {from} instead");
    }
    let mut cfg = read(&old_file);
    if !cfg.is_object() {
        bail!("{} is not a home's config", old_file.display());
    }
    cfg["url"] = json!(shown(&new));
    let text = serde_json::to_string_pretty(&cfg)? + "\n";
    write_private(&new_file, text.as_bytes()).with_context(|| format!("could not write {}", new_file.display()))?;
    // Claims, reports not sent yet and the last status belong to the same KRNL OS.
    let (old_state, new_state) = (crate::runner::state_path_of(&old_file), crate::runner::state_path_of(&new_file));
    if old_state.is_dir() && !new_state.exists() {
        std::fs::rename(&old_state, &new_state).with_context(|| format!("could not move {}", old_state.display()))?;
    }
    std::fs::remove_file(&old_file).with_context(|| format!("could not remove {}", old_file.display()))?;
    Ok(new_file)
}

/// Makes the home at `url`, the KRNL OS app on this computer, reached only through its core's socket
/// at `socket` from now on: a pairing an older app made, or one whose socket moved with the app's data.
/// The path comes from the app, never from whatever answers at the home's address, and the socket is
/// checked before each use, so this trusts no one new. A runner already running for it reads the change
/// when it starts again.
pub fn pin_core(state: &Path, url: &str, socket: &Path) -> anyhow::Result<PathBuf> {
    let u = home_url(url)?;
    if !crate::core_socket::may_have_socket(u.as_str()) {
        bail!("{url} is not the KRNL OS app on this computer: only its http://127.0.0.1 address has a socket");
    }
    if !socket.is_absolute() {
        bail!("{} is not an absolute path", socket.display());
    }
    let file = file_for(state, url)?;
    if !file.is_file() {
        bail!("this machine is not paired with {url}");
    }
    let mut cfg = read(&file);
    if !cfg.is_object() {
        bail!("{} is not a home's config", file.display());
    }
    cfg["coreSocket"] = json!(socket.to_string_lossy());
    let text = serde_json::to_string_pretty(&cfg)? + "\n";
    write_private(&file, text.as_bytes()).with_context(|| format!("could not write {}", file.display()))?;
    load_config(&file)?;
    Ok(file)
}

fn read(config: &Path) -> Value {
    std::fs::read(config).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or(Value::Null)
}

/// The names a device's own agents may have, `<tool>@<device>`, as KRNL OS takes them from a
/// device's key.
pub const TOOLS: [&str; 7] = ["claude-code", "claude", "codex", "cursor", "gemini", "opencode", "agent"];

/// What `krnld pair` is asked to do.
#[derive(Debug, Clone, Default)]
pub struct Pair {
    pub url: String,
    pub code: String,
    /// The device name. Defaults to the saved name, then this computer's host name.
    pub device: Option<String>,
    /// Ask the home for a free name based on this computer. Older homes use `device`.
    pub computer: Option<String>,
    /// Agents of the person's own, `(tool, program)`: the program is run with the prompt as its
    /// one argument (`{"cmd": [program, "{prompt}"]}`). The tool is one of `TOOLS`.
    pub agents: Vec<(String, String)>,
    /// The folder edit runs work in.
    pub projects: Option<PathBuf>,
    /// The KRNL OS app's core's socket, for the app's own core: pairing, and every request after it,
    /// goes through it (`crate::core_socket`).
    pub core_socket: Option<PathBuf>,
}

/// What a pairing did.
#[derive(Debug, Clone)]
pub struct Paired {
    pub workspace: String,
    pub device: String,
    pub config: PathBuf,
    pub found: Vec<Found>,
}

/// An agent CLI looked for here, as the home is told of it.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct Found {
    pub name: String,
    #[serde(skip)]
    pub installed: bool,
    pub ready: bool,
    pub note: String,
}

/// TS: atlas-runner.mjs `--device`, or `os.hostname().split('.')[0]`, as a device name.
pub fn device_name(given: Option<&str>) -> String {
    let raw = match given {
        Some(d) => d.to_owned(),
        None => hostname().split('.').next().unwrap_or_default().to_owned(),
    };
    let name: String =
        raw.to_lowercase().chars().map(|c| if c.is_ascii_alphanumeric() || c == '-' { c } else { '-' }).collect();
    let name = name.trim_matches('-');
    if name.is_empty() {
        "device".into()
    } else {
        name.chars().take(60).collect()
    }
}

fn hostname() -> String {
    let mut buf = [0u8; 256];
    // SAFETY: gethostname(2) writes at most `buf.len()` bytes into `buf`.
    if unsafe { libc::gethostname(buf.as_mut_ptr().cast(), buf.len()) } != 0 {
        return String::new();
    }
    let end = buf.iter().position(|&b| b == 0).unwrap_or(buf.len());
    String::from_utf8_lossy(&buf[..end]).into_owned()
}

/// TS: atlas-runner.mjs probe. Is this CLI here, and signed in? Asks the CLI itself (`claude auth
/// status`, `codex login status`), which reads no tokens and starts no session.
pub async fn probe(preset: Preset) -> Found {
    let name = match preset {
        Preset::Claude => "claude-code",
        Preset::Codex => "codex",
    };
    let Some(bin) = resolve_command(preset.bin()) else {
        return Found { name: name.into(), installed: false, ready: false, note: "not installed".into() };
    };
    let args: &[&str] = match preset {
        Preset::Claude => &["auth", "status"],
        Preset::Codex => &["login", "status"],
    };
    let out =
        tokio::process::Command::new(&bin).args(args).stdin(std::process::Stdio::null()).kill_on_drop(true).output();
    let out = tokio::time::timeout(Duration::from_secs(20), out).await.ok().and_then(Result::ok);
    let (ok, said) = match &out {
        Some(o) => {
            let (stdout, stderr) = (String::from_utf8_lossy(&o.stdout), String::from_utf8_lossy(&o.stderr));
            (o.status.success(), format!("{stdout}{stderr}"))
        }
        None => (false, String::new()),
    };
    let found = |ready: bool, note: String| Found { name: name.into(), installed: true, ready, note };
    match preset {
        Preset::Claude => {
            let stdout = out.as_ref().map(|o| String::from_utf8_lossy(&o.stdout).into_owned()).unwrap_or_default();
            let ready = match serde_json::from_str::<Value>(if stdout.trim().is_empty() { "{}" } else { &stdout }) {
                Ok(v) => v.get("loggedIn").is_some_and(|l| l.as_bool() == Some(true)),
                Err(_) => ok && !said.to_lowercase().contains("not logged in"),
            };
            found(ready, if ready { "signed in".into() } else { "run: claude auth login".into() })
        }
        Preset::Codex => {
            let ready = ok && said.to_lowercase().contains("logged in");
            let note = if ready {
                said.trim().lines().next().unwrap_or_default().to_owned()
            } else {
                "run: codex login".into()
            };
            found(ready, note)
        }
    }
}

/// Whether `dirs` is the whole home folder older setups gave (`{"default": "~"}`), which counts
/// as no projects folder (KOB-11).
fn home_only(dirs: &Map<String, Value>) -> bool {
    dirs.len() == 1 && dirs.get("default").and_then(Value::as_str).is_some_and(|d| matches!(d.trim(), "~" | "~/"))
}

/// Pairs this machine with a home: trades the code for a device key, and writes the home's config,
/// keeping what an earlier pairing with it set (its folders, agents of the person's own, limits).
/// Agents found here are offered with their presets.
pub async fn pair(state: &Path, p: &Pair) -> anyhow::Result<Paired> {
    let u = home_url(&p.url)?;
    let url = shown(&u);
    if p.code.trim().is_empty() {
        bail!("pair needs the code from Agents > Connect a device: krnld pair <address> <code>");
    }
    for (name, program) in &p.agents {
        // A paired device speaks only as the tools at it (krnl-api's agent_api caller.rs
        // `device_of`); named agents with instructions of their own are made on the Agents page.
        if !TOOLS.contains(&name.as_str()) {
            bail!("--agent {name}={program}: a device's agent is named after its tool: one of {}", TOOLS.join(", "));
        }
        if program.is_empty() {
            bail!("--agent {name}= needs the program to run");
        }
    }
    if let Some(projects) = &p.projects {
        if !projects.is_dir() {
            bail!("{} is not a folder", projects.display());
        }
    }
    let config = file_for(state, &url)?;
    let old = read(&config);
    // Two addresses can have the same file name. Never send a key to a different
    // address or overwrite the config for the original home.
    if old["url"].as_str().is_some_and(|saved| saved.trim_end_matches('/') != url) {
        bail!("Another home already uses this config file. Use a separate --dir");
    }
    // A home the app's core was pinned to stays pinned: pairing it again by hand goes through the same
    // socket, so neither the code nor the key ever travels over TCP to whatever holds the port.
    let socket = p.core_socket.clone().or_else(|| old.get("coreSocket").and_then(Value::as_str).map(PathBuf::from));
    if let Some(socket) = &socket {
        if !crate::core_socket::may_have_socket(&url) {
            bail!("--core-socket is only for the KRNL OS app on this computer, at its http://127.0.0.1 address");
        }
        crate::core_socket::check(socket)?;
    }
    // Prove a returning device over the same channel that carries its polls.
    let previous = load_config(&config).ok().filter(|c| c.url == url && c.core_socket == socket);
    let device = device_name(p.device.as_deref().or_else(|| previous.as_ref().map(|c| c.device.as_str())));
    let previous = previous.filter(|c| p.computer.is_some() || c.device == device);
    let mut found = vec![probe(Preset::Claude).await, probe(Preset::Codex).await];
    let presets: Vec<(String, &'static str)> = found
        .iter()
        .filter(|f| f.installed)
        .map(|f| (f.name.clone(), if f.name == "codex" { "codex" } else { "claude" }))
        .collect();
    for (name, program) in &p.agents {
        found.push(Found { name: name.clone(), installed: true, ready: true, note: format!("runs {program}") });
    }
    if presets.is_empty() && p.agents.is_empty() {
        bail!("neither Claude Code nor Codex is installed here. Install one, sign in, and run this again");
    }
    // Asked before the code is spent: a folder krnld cannot keep a key in would lose it.
    crate::paths::private_dir(&dir(state)).with_context(|| format!("could not use {}", dir(state).display()))?;

    let _ = rustls::crypto::ring::default_provider().install_default();
    // No redirects: a 307 or 308 would send the code on to wherever it points, plain http included,
    // past the address check `home_url` made.
    let builder = reqwest::Client::builder()
        .timeout(Duration::from_secs(30))
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none());
    let client = crate::core_socket::client(builder, socket.as_deref()).build()?;
    let mut body = json!({ "code": p.code.trim(), "device": device, "found": found });
    if let Some(computer) = &p.computer {
        body["computer"] = json!(device_name(Some(computer)));
    }
    let mut request = client.post(format!("{url}/api/pair"));
    if let Some(cfg) = &previous {
        request = request.bearer_auth(&cfg.key);
    }
    let res = request
        .header("content-type", "application/json")
        .body(body.to_string())
        .send()
        .await
        .with_context(|| format!("cannot reach {url}"))?;
    let status = res.status();
    let body = res.bytes().await.unwrap_or_default();
    let data: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
    let safe =
        |text: &&str| !text.contains(p.code.trim()) && !previous.as_ref().is_some_and(|cfg| text.contains(&cfg.key));
    let key = data["result"]["key"].as_str().filter(|_| status.is_success());
    let Some(key) = key else {
        match data["error"]["message"].as_str().filter(|m| !m.is_empty()).filter(safe) {
            Some(m) => bail!("{url} did not pair this machine: {m}"),
            None => bail!("pairing with {url} failed (HTTP {})", status.as_u16()),
        }
    };
    // The pairing reply names the device the key can use. Only accept a plain device
    // name, even if a remote home sends an unexpected agent or echoes a credential.
    let device = if let Some(computer) = &p.computer {
        let computer = device_name(Some(computer));
        let assigned = data["result"]["agent"]
            .as_str()
            .and_then(|s| s.strip_prefix("agent@"))
            .filter(|s| {
                *s == device
                    || previous.as_ref().is_some_and(|cfg| *s == cfg.device)
                    || *s == computer
                    || *s == format!("{computer}-app")
                    || (2..=99).any(|i| *s == format!("{computer}-app-{i}"))
            })
            .context("The home did not assign a valid device name.")?;
        assigned.to_owned()
    } else {
        device
    };
    let workspace =
        data["result"]["workspace"].as_str().filter(safe).filter(|s| !s.contains(key)).unwrap_or("KRNL OS").to_owned();

    let mut agents: Map<String, Value> = old.get("agents").and_then(Value::as_object).cloned().unwrap_or_default();
    for (name, preset) in &presets {
        agents.insert(name.clone(), json!({ "preset": preset }));
    }
    for (name, program) in &p.agents {
        let program = if program.contains('/') {
            std::path::absolute(program).map(|p| p.to_string_lossy().into_owned()).unwrap_or(program.clone())
        } else {
            program.clone()
        };
        agents.insert(name.clone(), json!({ "cmd": [program, "{prompt}"] }));
    }
    let mut dirs = old.get("dirs").and_then(Value::as_object).cloned().filter(|d| !home_only(d)).unwrap_or_default();
    if let Some(projects) = &p.projects {
        let folder = std::path::absolute(projects)?;
        dirs = Map::from_iter([("default".to_string(), json!(folder.to_string_lossy()))]);
    }
    let first = presets.first().map(|(n, _)| n.clone()).or_else(|| p.agents.first().map(|(n, _)| n.clone()));
    let mut cfg = json!({
        "url": url,
        "key": key,
        "workspace": workspace,
        "device": device,
        "agent": format!("{}@{device}", first.unwrap_or_default()),
        "agents": agents,
        "dirs": dirs,
        "maxConcurrent": old.get("maxConcurrent").cloned().unwrap_or(json!(1)),
        "timeoutMinutes": old.get("timeoutMinutes").cloned().unwrap_or(json!(60)),
    });
    // The owner's opt-out survives pairing again: an absent setting would load as on.
    if let Some(auto) = old.get("autoUpdate").filter(|a| a.is_boolean()) {
        cfg["autoUpdate"] = auto.clone();
    }
    // So does the app's core's socket.
    if let Some(socket) = &socket {
        cfg["coreSocket"] = json!(socket.to_string_lossy());
    }
    let text = serde_json::to_string_pretty(&cfg)? + "\n";
    write_private(&config, text.as_bytes()).with_context(|| format!("could not write {}", config.display()))?;
    // What was written must load, so `serve --runner` never meets a config pairing made.
    load_config(&config)?;
    Ok(Paired { workspace, device, config, found })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_home_is_kept_in_a_file_named_after_its_address() {
        let s = Path::new("/s");
        let f = |u: &str| file_for(s, u).unwrap().file_name().unwrap().to_string_lossy().into_owned();
        assert_eq!(f("http://127.0.0.1:47105"), "127.0.0.1-47105.json");
        assert_eq!(f("http://127.0.0.1:47105/"), "127.0.0.1-47105.json");
        assert_eq!(f("https://os.krnl.studio"), "os.krnl.studio.json");
        assert_eq!(f("https://OS.krnl.studio:443/"), "os.krnl.studio.json");
        assert_eq!(f("https://vps.example:8443/team/a"), "vps.example-8443-team-a.json");
        assert_eq!(f("http://[::1]:9"), "1-9.json");
        assert_eq!(file_for(s, "https://x.example").unwrap().parent().unwrap(), Path::new("/s/homes"));
    }

    #[test]
    fn a_key_never_crosses_the_network_in_the_clear() {
        for ok in ["http://127.0.0.1:1", "http://localhost:2", "http://[::1]:3", "https://os.krnl.studio"] {
            home_url(ok).unwrap();
        }
        let e = home_url("http://192.168.1.4:8080").unwrap_err().to_string();
        assert!(e.contains("plain http"), "{e}");
        for bad in
            ["ftp://x", "os.krnl.studio", "https://u:p@x.example", "https://x.example/?a=1", "https://x.example/#a"]
        {
            assert!(home_url(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn a_home_that_moved_port_keeps_its_key_and_leaves_nothing_at_the_old_port() {
        let t = std::env::temp_dir().join(format!("krnld-rehome-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&t);
        crate::paths::private_dir(&dir(&t)).unwrap();
        let old = file_for(&t, "http://127.0.0.1:4001").unwrap();
        let key = "atlas_k_0123456789abcdef0123";
        let cfg = json!({ "url": "http://127.0.0.1:4001", "key": key, "device": "lab",
                          "agents": { "agent": { "cmd": ["/bin/true", "{prompt}"] } } });
        write_private(&old, cfg.to_string().as_bytes()).unwrap();
        let kept = crate::runner::state_path_of(&old);
        std::fs::create_dir_all(&kept).unwrap();
        std::fs::write(kept.join("status.json"), "{}").unwrap();

        // Another host is never given the key.
        let e = rehome(&t, "http://127.0.0.1:4001", "http://localhost:4002").unwrap_err().to_string();
        assert!(e.contains("different hosts"), "{e}");
        assert!(old.is_file());

        let new = rehome(&t, "http://127.0.0.1:4001", "http://127.0.0.1:4002/").unwrap();
        assert_eq!(new.file_name().unwrap(), "127.0.0.1-4002.json");
        assert!(!old.exists(), "the old address still has a config");
        let moved: Value = serde_json::from_slice(&std::fs::read(&new).unwrap()).unwrap();
        assert_eq!(moved["url"], "http://127.0.0.1:4002");
        assert_eq!(moved["key"], key);
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(std::fs::metadata(&new).unwrap().permissions().mode() & 0o777, 0o600);
        assert!(crate::runner::state_path_of(&new).join("status.json").is_file());
        assert!(!kept.exists());
        let urls: Vec<String> = list(&t).into_iter().map(|h| h.url).collect();
        assert_eq!(urls, ["http://127.0.0.1:4002"]);

        // Nothing to move, or a home already at the new address, is refused and changes nothing.
        assert!(rehome(&t, "http://127.0.0.1:4001", "http://127.0.0.1:4003").is_err());
        write_private(&old, cfg.to_string().as_bytes()).unwrap();
        assert!(rehome(&t, "http://127.0.0.1:4001", "http://127.0.0.1:4002").is_err());
        assert!(old.is_file());
        std::fs::remove_dir_all(&t).unwrap();
    }

    #[test]
    fn a_device_is_named_as_the_atlas_runner_names_it() {
        assert_eq!(device_name(Some("Rohan's MacBook")), "rohan-s-macbook");
        assert_eq!(device_name(Some("--")), "device");
        assert_eq!(device_name(Some("lab_1")), "lab-1");
        let here = device_name(None);
        assert!(!here.is_empty() && here.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-'));
    }
}

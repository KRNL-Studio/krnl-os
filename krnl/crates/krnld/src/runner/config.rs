//! The runner's config, `~/.atlas/agent.json`, and finding programs (TS: atlas-runner.mjs
//! loadConfig and what it calls).

use std::collections::BTreeMap;
use std::fmt;
use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};

use anyhow::{anyhow, bail};

use super::js::Js;
use super::tools::{Level, RunPresets};

/// The built-in agents: the claude and codex CLIs.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Preset {
    Claude,
    Codex,
}

impl Preset {
    fn named(name: &str) -> Option<Preset> {
        match name {
            "claude" => Some(Preset::Claude),
            "codex" => Some(Preset::Codex),
            _ => None,
        }
    }

    /// TS: PRESET_BIN
    pub fn bin(self) -> &'static str {
        match self {
            Preset::Claude => "claude",
            Preset::Codex => "codex",
        }
    }
}

/// A usable config, as TS loadConfig returns it.
#[derive(Clone)]
pub struct Config {
    /// TS: CONFIG_PATH
    pub path: PathBuf,
    pub url: String,
    pub key: String,
    pub device: String,
    /// Each agent's command line for an edit run, in the order the config names them.
    pub agents: Vec<(String, Vec<String>)>,
    /// The command line for a chat run: presets only.
    pub chat: BTreeMap<String, Vec<String>>,
    pub presets: BTreeMap<String, Preset>,
    pub dirs: Vec<(String, String)>,
    pub max_concurrent: u64,
    pub timeout_minutes: f64,
    pub auto_update: bool,
    /// The KRNL OS app's core on this computer, when this home is it: every request goes through
    /// this socket and never over TCP (`crate::core_socket`).
    pub core_socket: Option<PathBuf>,
}

impl fmt::Debug for Config {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Config")
            .field("path", &self.path)
            .field("url", &self.url)
            .field("device", &self.device)
            .field("agents", &self.agents)
            .field("dirs", &self.dirs)
            .field("max_concurrent", &self.max_concurrent)
            .field("core_socket", &self.core_socket)
            .finish_non_exhaustive()
    }
}

/// TS: CONFIG_PATH, from `--config`, else ATLAS_CONFIG, else `~/.atlas/agent.json`.
pub fn config_path(flag: Option<&str>) -> PathBuf {
    let env = std::env::var("ATLAS_CONFIG").ok();
    let home = join(&[homedir().as_str(), ".atlas", "agent.json"]);
    let chosen = [flag, env.as_deref()].into_iter().flatten().find(|p| !p.is_empty()).unwrap_or(home.as_str());
    PathBuf::from(resolve(chosen))
}

/// TS: TEMPLATE, as JSON.stringify(…, null, 2) writes it, with this machine's name as the device.
const TEMPLATE: &str = r#"{
  "url": "https://os.krnl.studio",
  "key": "<key from Settings → Agents>",
  "device": DEVICE,
  "agents": {
    "claude-code": {
      "preset": "claude"
    },
    "codex": {
      "preset": "codex"
    }
  },
  "dirs": {
    "default": "~/code"
  },
  "maxConcurrent": 1,
  "timeoutMinutes": 60
}"#;

fn template() -> String {
    let host = hostname().split('.').next().unwrap_or("").to_lowercase();
    let device: String = host.chars().filter(|c| matches!(c, 'a'..='z' | '0'..='9' | '-')).collect();
    TEMPLATE.replace("DEVICE", &serde_json::Value::from(device).to_string())
}

/// TS: atlas-runner.mjs loadConfig. Every refusal is an error with the TS wording.
pub fn load_config(path: &Path) -> anyhow::Result<Config> {
    let shown = path.display();
    let raw = match fs::read(path) {
        Ok(bytes) => String::from_utf8_lossy(&bytes).into_owned(),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            bail!("no config at {shown}. Write one (chmod 600):\n\n{}\n", template())
        }
        Err(e) => bail!("cannot read {shown}: {e}"),
    };
    // It holds the key. Another account on this machine being able to read it is a refusal, not a warning.
    if fs::metadata(path)?.permissions().mode() & 0o077 != 0 {
        bail!("{shown} can be read by other accounts. Run: chmod 600 {shown}");
    }
    let c = Js::parse(&raw).map_err(|e| anyhow!("{shown} is not valid JSON: {e}"))?;
    let mut bad: Vec<String> = Vec::new();
    let url = c.get("url").and_then(Js::as_str).filter(|u| u.starts_with("http://") || u.starts_with("https://"));
    if url.is_none() {
        bad.push("url must be the KRNL OS address (https://os.krnl.studio)".into());
    }
    // The key goes with every poll. Over plain http to another machine anyone on the way reads it, as the
    // address `krnld pair` saves already refuses (homes.rs `home_url`). This computer's own core is fine.
    let off_machine_http =
        |u: &str| u.starts_with("http://") && !reqwest::Url::parse(u).is_ok_and(|u| crate::homes::is_loopback(&u));
    if url.is_some_and(off_machine_http) {
        bad.push("url is plain http, and the key would cross the network unencrypted. Use its https:// address".into());
    }
    let key = c.get("key").and_then(Js::as_str).filter(|k| k.encode_utf16().count() >= 20);
    if key.is_none() {
        bad.push("key must be a key from Settings → Agents".into());
    }
    let device = c
        .get("device")
        .and_then(Js::as_str)
        .filter(|d| !d.is_empty() && d.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-'));
    if device.is_none() {
        bad.push("device must be a short name with no spaces or \"@\"".into());
    }
    // Set by the desktop app when it pairs krnld with its own core. Only that home may have one: any
    // other is reached over https.
    let core_socket = match c.get("coreSocket") {
        None | Some(Js::Null) => None,
        Some(socket) => {
            let socket = socket.as_str().map(PathBuf::from).filter(|s| s.is_absolute());
            if socket.is_none() {
                bad.push("coreSocket must be the absolute path of the KRNL OS app's socket".into());
            }
            if url.is_some_and(|u| !crate::core_socket::may_have_socket(u)) {
                bad.push(
                    "coreSocket is only for the KRNL OS app on this computer, at its http://127.0.0.1 address".into(),
                );
            }
            socket
        }
    };
    // TS: MCP_PATH, the kit's atlas-mcp.mjs under Node. krnld serves a run's KRNL OS tools itself
    // (`krnld mcp`, mcp.rs), so a machine with krnld needs no Node kit. The folder that holds this
    // config holds its key, so a run never uploads a file from it.
    let (command, args) = mcp_command(path, core_socket.as_deref());
    let presets_for = RunPresets { command: command.clone(), args: args.clone(), level: Level::Edit };
    let chat_presets = RunPresets { command, args, level: Level::Chat };
    let named = |a: &Js| a.get("preset").filter(|p| p.truthy()).map(|p| p.as_str().and_then(Preset::named));
    let mut agents = Vec::new();
    // The command line for a chat run: presets only (atlas-tools.mjs runPresets).
    let mut chat = BTreeMap::new();
    let mut presets = BTreeMap::new();
    for (name, a) in c.get("agents").filter(|a| a.truthy()).map(Js::entries).unwrap_or_default() {
        if name.is_empty() || !name.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-')) {
            bad.push(format!("agent name \"{name}\" must have no spaces or \"@\""));
        } else if let Some(preset) = named(&a) {
            match preset {
                None => bad.push(format!("agents[\"{name}\"].preset must be \"claude\" or \"codex\"")),
                Some(p) => {
                    let bin = resolve_command(p.bin()).unwrap_or_else(|| p.bin().into());
                    agents.push((name.clone(), presets_for.get(p, &bin)));
                    chat.insert(name.clone(), chat_presets.get(p, &bin));
                    presets.insert(name, p);
                }
            }
        } else {
            let cmd: Option<Vec<String>> = match a.get("cmd") {
                Some(Js::Arr(cmd)) if !cmd.is_empty() => {
                    cmd.iter().map(|x| x.as_str().filter(|x| !x.is_empty()).map(String::from)).collect()
                }
                _ => None,
            };
            match cmd {
                Some(cmd) => agents.push((name, cmd)),
                None => bad.push(format!("agents[\"{name}\"] needs a preset (\"claude\" or \"codex\") or a cmd array")),
            }
        }
    }
    if agents.is_empty() {
        bad.push("agents needs at least one entry".into());
    }
    let dirs: Option<Vec<(String, String)>> = match c.get("dirs") {
        None => Some(Vec::new()),
        Some(Js::Obj(dirs)) => {
            dirs.iter().map(|(n, d)| d.as_str().filter(|d| !d.is_empty()).map(|d| (n.clone(), d.to_owned()))).collect()
        }
        Some(_) => None,
    };
    if dirs.is_none() {
        bad.push("dirs must name folders, e.g. {\"default\": \"~/code\"}; edit runs work only inside these".into());
    }
    let max_concurrent = c.get("maxConcurrent").map_or(1.0, Js::number);
    let timeout_minutes = c.get("timeoutMinutes").map_or(60.0, Js::number);
    let whole = max_concurrent.is_finite() && max_concurrent.trunc() == max_concurrent;
    if !whole || max_concurrent < 1.0 {
        bad.push("maxConcurrent must be a whole number ≥ 1".into());
    }
    if timeout_minutes.is_nan() || timeout_minutes <= 0.0 {
        bad.push("timeoutMinutes must be positive".into());
    }
    let auto_update = c.get("autoUpdate");
    if auto_update.is_some_and(|a| !matches!(a, Js::Bool(_))) {
        bad.push("autoUpdate must be true or false".into());
    }
    let (Some(url), Some(key), Some(device), Some(dirs), true) = (url, key, device, dirs, bad.is_empty()) else {
        bail!("{shown} is not usable:\n  - {}\n\nThe shape is:\n\n{}\n", bad.join("\n  - "), template());
    };
    Ok(Config {
        path: path.to_owned(),
        url: url.trim_end_matches('/').to_owned(),
        key: key.to_owned(),
        device: device.to_owned(),
        agents,
        chat,
        presets,
        dirs,
        max_concurrent: max_concurrent as u64,
        timeout_minutes,
        auto_update: auto_update != Some(&Js::Bool(false)),
        core_socket,
    })
}

/// TS: atlas-runner.mjs homeOnly. The `{"default": "~"}` older setups wrote: agents anywhere in
/// the home folder. It counts as no projects folder (KOB-11).
pub(crate) fn home_only(dirs: &[(String, Js)]) -> bool {
    match dirs {
        [(name, dir)] => {
            name == "default"
                && dir.as_str().is_some_and(|d| {
                    let d = d.trim_matches(|c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}');
                    matches!(d, "~" | "~/" | "~\\")
                })
        }
        _ => false,
    }
}

/// TS: atlas-runner.mjs projectDirs. The folders edit runs may work in, read from the config each
/// time, so --projects takes effect without a restart. The whole home folder that older setups
/// gave is none.
pub fn project_dirs(cfg: &Config) -> Vec<(String, String)> {
    let reread = fs::read(&cfg.path).ok().and_then(|b| Js::parse(&String::from_utf8_lossy(&b)).ok());
    let dirs: Vec<(String, Js)> = match reread {
        // Unreadable for now (or `null`, which TS cannot read either): the folders it had when the runner started.
        None | Some(Js::Null) => cfg.dirs.iter().map(|(n, d)| (n.clone(), Js::Str(d.clone()))).collect(),
        Some(c) => match c.get("dirs") {
            Some(Js::Obj(dirs)) => dirs.clone(),
            _ => Vec::new(),
        },
    };
    if home_only(&dirs) {
        return Vec::new();
    }
    dirs.into_iter().filter_map(|(n, d)| d.as_str().filter(|d| !d.is_empty()).map(|d| (n, d.to_owned()))).collect()
}

/// The command a run's CLI starts for the KRNL OS tools: this krnld, as `krnld mcp`, kept out of
/// the folder that holds `config`.
fn mcp_command(config: &Path, core_socket: Option<&Path>) -> (String, Vec<String>) {
    let exe = std::env::current_exe().map(|p| p.to_string_lossy().into_owned()).unwrap_or_else(|_| "krnld".into());
    // Linux names a binary that was replaced while it ran "<path> (deleted)"; the path is where its
    // update now is.
    let exe = exe.strip_suffix(" (deleted)").map(str::to_owned).unwrap_or(exe);
    let folder = config.parent().filter(|p| !p.as_os_str().is_empty()).unwrap_or(Path::new("."));
    let folder = fs::canonicalize(folder).unwrap_or_else(|_| folder.to_path_buf());
    let mut args = vec!["mcp".into(), "--keep-out".into(), folder.to_string_lossy().into_owned()];
    // A run's tools reach the app's own core as the runner does, through its socket.
    if let Some(socket) = core_socket {
        args.extend(["--core-socket".into(), socket.to_string_lossy().into_owned()]);
    }
    (exe, args)
}

/// TS: os.homedir()
pub(super) fn homedir() -> String {
    std::env::home_dir().map(|h| h.to_string_lossy().into_owned()).unwrap_or_default()
}

/// TS: os.hostname()
pub(super) fn hostname() -> String {
    let mut buf = [0u8; 256];
    // SAFETY: gethostname(2) writes at most `buf.len()` bytes into `buf`.
    if unsafe { libc::gethostname(buf.as_mut_ptr().cast(), buf.len()) } != 0 {
        return String::new();
    }
    let end = buf.iter().position(|&b| b == 0).unwrap_or(buf.len());
    String::from_utf8_lossy(&buf[..end]).into_owned()
}

/// TS: atlas-runner.mjs expandHome
pub fn expand_home(p: &str) -> String {
    if p == "~" || p.starts_with("~/") {
        join(&[homedir().as_str(), &p[1..]])
    } else {
        p.to_owned()
    }
}

/// TS: atlas-runner.mjs resolveCommand, on unix: a path with a slash in it as it is, a bare name
/// from PATH. The first that is a file.
pub fn resolve_command(cmd0: &str) -> Option<String> {
    let candidates: Vec<String> = if cmd0.contains('/') {
        vec![resolve(&expand_home(cmd0))]
    } else {
        let path = std::env::var_os("PATH").map(|p| p.to_string_lossy().into_owned()).unwrap_or_default();
        path.split(':').filter(|d| !d.is_empty()).map(|d| join(&[d, cmd0])).collect()
    };
    candidates.into_iter().find(|c| fs::metadata(c).is_ok_and(|m| m.is_file()))
}

/// Node's path.normalize's core: `.` and empty segments dropped, `..` taken back where it can be.
fn normalize_string(p: &str, above_root: bool) -> String {
    let mut out: Vec<&str> = Vec::new();
    for seg in p.split('/') {
        match seg {
            "" | "." => {}
            ".." if out.last().is_some_and(|l| *l != "..") => {
                out.pop();
            }
            ".." if above_root => out.push(".."),
            ".." => {}
            seg => out.push(seg),
        }
    }
    out.join("/")
}

/// Node's path.normalize (posix).
fn normalize(p: &str) -> String {
    if p.is_empty() {
        return ".".into();
    }
    let absolute = p.starts_with('/');
    let mut out = normalize_string(p, !absolute);
    if out.is_empty() && !absolute {
        out = ".".into();
    }
    if !out.is_empty() && p.ends_with('/') {
        out.push('/');
    }
    if absolute {
        format!("/{out}")
    } else {
        out
    }
}

/// Node's path.join (posix).
pub(crate) fn join(parts: &[&str]) -> String {
    let joined = parts.iter().filter(|p| !p.is_empty()).copied().collect::<Vec<_>>().join("/");
    if joined.is_empty() {
        ".".into()
    } else {
        normalize(&joined)
    }
}

/// Node's path.resolve (posix), against the working directory.
pub(crate) fn resolve(p: &str) -> String {
    let whole = if p.starts_with('/') {
        p.to_owned()
    } else {
        let cwd = std::env::current_dir().map(|c| c.to_string_lossy().into_owned()).unwrap_or_else(|_| "/".into());
        format!("{cwd}/{p}")
    };
    format!("/{}", normalize_string(&whole, false))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A folder of the test's own, removed when it ends.
    struct Temp(PathBuf);

    impl Temp {
        fn new() -> Temp {
            let dir = std::env::temp_dir().join(format!("krnld-test-config-{}", uuid::Uuid::now_v7().simple()));
            fs::create_dir_all(&dir).unwrap();
            Temp(dir)
        }

        /// Writes `text` as agent.json, this account's alone.
        fn config(&self, text: &str) -> PathBuf {
            let path = self.0.join("agent.json");
            fs::write(&path, text).unwrap();
            fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).unwrap();
            path
        }
    }

    impl Drop for Temp {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    const KEY: &str = "atlas_0123456789abcdefghij";

    #[test]
    fn paths_are_joined_and_resolved_as_node_does() {
        assert_eq!(normalize("/a//b/./c/../d/"), "/a/b/d/");
        assert_eq!(normalize("a/../../b"), "../b");
        assert_eq!(normalize("/../a"), "/a");
        assert_eq!(normalize("./"), "./");
        assert_eq!(join(&["/home/x", "/code/"]), "/home/x/code/");
        assert_eq!(join(&["/home/x", ""]), "/home/x");
        assert_eq!(resolve("/a/b/../c/"), "/a/c");
        assert_eq!(resolve("/"), "/");
        let cwd = std::env::current_dir().unwrap();
        assert_eq!(resolve("x/./y"), format!("{}/x/y", cwd.display()));
    }

    #[test]
    fn a_tilde_is_the_home_folder() {
        let home = homedir();
        assert_eq!(expand_home("~"), home);
        assert_eq!(expand_home("~/code"), format!("{home}/code"));
        assert_eq!(expand_home("~bob/code"), "~bob/code");
        assert_eq!(expand_home("/srv"), "/srv");
    }

    #[test]
    fn the_whole_home_folder_counts_as_no_projects_folder() {
        let d = |n: &str, v: &str| (n.to_string(), Js::Str(v.to_string()));
        assert!(home_only(&[d("default", "~")]));
        assert!(home_only(&[d("default", " ~/ ")]));
        assert!(home_only(&[d("default", "~\\")]));
        assert!(!home_only(&[d("default", "~/code")]));
        assert!(!home_only(&[d("work", "~")]));
        assert!(!home_only(&[d("default", "~"), d("x", "/x")]));
        assert!(!home_only(&[("default".to_string(), Js::Num(1.0))]));
        assert!(!home_only(&[]));
    }

    #[test]
    fn a_command_is_found_by_its_path_or_on_path() {
        let t = Temp::new();
        let tool = t.0.join("my-tool");
        fs::write(&tool, "").unwrap();
        let shown = tool.to_string_lossy().into_owned();
        assert_eq!(resolve_command(&shown), Some(shown.clone()));
        assert_eq!(resolve_command(&format!("{}/./my-tool", t.0.display())), Some(shown));
        assert_eq!(resolve_command(&format!("{}/none", t.0.display())), None);
        // A folder is not a command.
        assert_eq!(resolve_command(&t.0.to_string_lossy()), None);
        assert!(resolve_command("sh").is_some_and(|p| p.ends_with("/sh")));
        assert_eq!(resolve_command("krnld-test-no-such-command"), None);
    }

    #[test]
    fn a_usable_config_loads_with_its_defaults() {
        let t = Temp::new();
        let path = t.config(&format!(
            r#"{{"url": "https://os.example//", "key": "{KEY}", "device": "rog_1", "agents": {{
                "codex": {{"preset": "codex"}},
                "my-tool": {{"cmd": ["my-tool", "{{prompt}}"]}},
                "claude-code": {{"preset": "claude"}}}}}}"#
        ));
        let c = load_config(&path).unwrap();
        assert_eq!(c.url, "https://os.example");
        assert_eq!(c.device, "rog_1");
        let names: Vec<_> = c.agents.iter().map(|(n, _)| n.as_str()).collect();
        assert_eq!(names, ["codex", "my-tool", "claude-code"]);
        assert_eq!(c.agents[1].1, ["my-tool", "{prompt}"]);
        assert!(c.agents[0].1[0].ends_with("codex"));
        assert_eq!(c.chat.keys().collect::<Vec<_>>(), ["claude-code", "codex"]);
        assert_eq!(c.presets.get("claude-code"), Some(&Preset::Claude));
        assert!(c.dirs.is_empty());
        assert_eq!((c.max_concurrent, c.timeout_minutes, c.auto_update), (1, 60.0, true));
        // The MCP server a preset hands its CLI is this krnld, kept out of the config's folder, never
        // the Node kit's.
        let exe = std::env::current_exe().unwrap().to_string_lossy().into_owned();
        let folder = fs::canonicalize(path.parent().unwrap()).unwrap().to_string_lossy().into_owned();
        let server = serde_json::json!({"command": exe, "args": ["mcp", "--keep-out", folder]});
        for (name, cmd) in [("claude-code", &c.agents[2].1), ("chat claude-code", &c.chat["claude-code"])] {
            let config = &cmd[cmd.iter().position(|a| a == "--mcp-config").unwrap() + 1];
            let config: serde_json::Value = serde_json::from_str(config).unwrap();
            let mut got = config["mcpServers"]["krnl-os"].clone();
            got.as_object_mut().unwrap().remove("env");
            assert_eq!(got, server, "{name}");
        }
        let codex = &c.agents[0].1;
        assert!(codex.contains(&format!("mcp_servers.krnl-os.command={}", serde_json::json!(exe))));
        assert!(codex.contains(&format!("mcp_servers.krnl-os.args={}", server["args"])));
        assert!(!codex.iter().chain(&c.agents[2].1).any(|a| a.contains("atlas-mcp.mjs")));
    }

    #[test]
    fn only_the_apps_own_core_has_a_socket_and_a_runs_tools_go_through_it() {
        let t = Temp::new();
        let with = |url: &str, socket: &str| {
            t.config(&format!(
                r#"{{"url": "{url}", "key": "{KEY}", "device": "lab", "coreSocket": {socket},
                    "agents": {{"claude-code": {{"preset": "claude"}}, "codex": {{"preset": "codex"}}}}}}"#
            ))
        };
        let c = load_config(&with("http://127.0.0.1:4001", r#""/run/krnl/core.sock""#)).unwrap();
        assert_eq!(c.core_socket.as_deref(), Some(Path::new("/run/krnl/core.sock")));
        let tail = ["--core-socket", "/run/krnl/core.sock"];
        let config = &c.agents[0].1[c.agents[0].1.iter().position(|a| a == "--mcp-config").unwrap() + 1];
        let config: serde_json::Value = serde_json::from_str(config).unwrap();
        let args = config["mcpServers"]["krnl-os"]["args"].as_array().unwrap().clone();
        assert_eq!(args[args.len() - 2..], tail.map(serde_json::Value::from), "{args:?}");
        let codex = c.agents[1].1.iter().find(|a| a.starts_with("mcp_servers.krnl-os.args=")).unwrap();
        assert!(codex.ends_with(r#""--core-socket","/run/krnl/core.sock"]"#), "{codex}");
        assert_eq!(load_config(&with("http://127.0.0.1:4001", "null")).unwrap().core_socket, None);

        // A home elsewhere is reached over https, never through a socket, and a socket is a whole path.
        for (url, socket, why) in [
            ("https://os.example", r#""/run/krnl/core.sock""#, "coreSocket is only for the KRNL OS app"),
            ("http://127.0.0.1:4001", r#""core.sock""#, "coreSocket must be the absolute path"),
            ("http://127.0.0.1:4001", "3", "coreSocket must be the absolute path"),
        ] {
            let e = load_config(&with(url, socket)).unwrap_err().to_string();
            assert!(e.contains(why), "{url} {socket}: {e}");
        }
    }

    #[test]
    fn every_reason_a_config_is_not_usable_is_given_at_once() {
        let t = Temp::new();
        let path = t.config(
            r#"{"url": "os.example", "key": "short", "device": "my mac",
                "agents": {"bad name": {}, "x": {"preset": "gpt"}, "y": {"cmd": []}, "z": {"cmd": ["ok", ""]}},
                "dirs": {"default": 3}, "maxConcurrent": 1.5, "timeoutMinutes": 0, "autoUpdate": "yes"}"#,
        );
        let e = load_config(&path).unwrap_err().to_string();
        let shown = path.display();
        let expected = format!(
            "{shown} is not usable:\n  - url must be the KRNL OS address (https://os.krnl.studio)\n  - key must be a key from \
             Settings → Agents\n  - device must be a short name with no spaces or \"@\"\n  - agent name \"bad name\" must \
             have no spaces or \"@\"\n  - agents[\"x\"].preset must be \"claude\" or \"codex\"\n  - agents[\"y\"] needs a \
             preset (\"claude\" or \"codex\") or a cmd array\n  - agents[\"z\"] needs a preset (\"claude\" or \"codex\") or \
             a cmd array\n  - agents needs at least one entry\n  - dirs must name folders, e.g. {{\"default\": \
             \"~/code\"}}; edit runs work only inside these\n  - maxConcurrent must be a whole number ≥ 1\n  - \
             timeoutMinutes must be positive\n  - autoUpdate must be true or false\n\nThe shape is:\n\n"
        );
        assert!(e.starts_with(&expected), "{e}");
        assert!(e.ends_with("  \"timeoutMinutes\": 60\n}\n"), "{e}");
    }

    #[test]
    fn a_config_that_is_missing_unreadable_or_not_json_is_refused() {
        let t = Temp::new();
        let missing = t.0.join("agent.json");
        let e = load_config(&missing).unwrap_err().to_string();
        assert!(e.starts_with(&format!("no config at {}. Write one (chmod 600):\n\n{{\n", missing.display())), "{e}");
        let path = t.config("{not json");
        let e = load_config(&path).unwrap_err().to_string();
        assert!(e.starts_with(&format!("{} is not valid JSON: ", path.display())), "{e}");
        fs::set_permissions(&path, fs::Permissions::from_mode(0o640)).unwrap();
        let e = load_config(&path).unwrap_err().to_string();
        assert_eq!(e, format!("{0} can be read by other accounts. Run: chmod 600 {0}", path.display()));
    }

    #[test]
    fn the_template_names_this_machine_and_is_a_config_in_the_ts_order() {
        let t = Js::parse(&template()).unwrap();
        let keys: Vec<String> = t.entries().into_iter().map(|(k, _)| k).collect();
        assert_eq!(keys, ["url", "key", "device", "agents", "dirs", "maxConcurrent", "timeoutMinutes"]);
        let host = hostname().split('.').next().unwrap_or("").to_lowercase();
        let device: String = host.chars().filter(|c| matches!(c, 'a'..='z' | '0'..='9' | '-')).collect();
        assert_eq!(t.get("device"), Some(&Js::Str(device)));
    }

    #[test]
    fn a_hub_over_plain_http_is_only_this_computer() {
        let t = Temp::new();
        let at = |url: &str| {
            t.config(&format!(
                r#"{{"url": "{url}", "key": "{KEY}", "device": "d", "agents": {{"a": {{"cmd": ["a"]}}}}}}"#
            ))
        };
        for url in ["http://hub.example", "http://192.168.1.20:4001", "http://127.0.0.1.evil.example", "http://"] {
            let e = load_config(&at(url)).unwrap_err().to_string();
            assert!(e.contains("url is plain http, and the key would cross the network unencrypted"), "{url}: {e}");
        }
        for url in ["https://hub.example", "http://127.0.0.1:4001", "http://localhost:4001", "http://[::1]:4001"] {
            assert!(load_config(&at(url)).is_ok(), "{url}");
        }
    }

    #[test]
    fn project_folders_are_read_again_from_the_config() {
        let t = Temp::new();
        let path = t.config(&format!(
            r#"{{"url": "https://os.example", "key": "{KEY}", "device": "d",
                "agents": {{"a": {{"cmd": ["a"]}}}}, "dirs": {{"default": "/srv/code"}}}}"#
        ));
        let cfg = load_config(&path).unwrap();
        assert_eq!(project_dirs(&cfg), [("default".to_string(), "/srv/code".to_string())]);
        fs::write(&path, r#"{"dirs": {"default": "~"}}"#).unwrap();
        assert!(project_dirs(&cfg).is_empty());
        fs::write(&path, r#"{"dirs": {"a": "/a", "b": 4, "c": ""}}"#).unwrap();
        assert_eq!(project_dirs(&cfg), [("a".to_string(), "/a".to_string())]);
        fs::write(&path, "{broken").unwrap();
        assert_eq!(project_dirs(&cfg), [("default".to_string(), "/srv/code".to_string())]);
        fs::write(&path, "[]").unwrap();
        assert!(project_dirs(&cfg).is_empty());
    }
}

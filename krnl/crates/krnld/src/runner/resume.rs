//! Finding and resuming CLI sessions (TS: atlas-runner.mjs).

use std::collections::HashSet;
use std::fs;
use std::io::Read;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};

use anyhow::bail;
use serde_json::Value;

use super::api::truthy;
use super::config::join;
use super::cwd::{mtime_ms, now_ms, resolve_cwd, resume_cwd, system_ms};
use super::js::string_number;
use super::tools::Level;
use super::{Config, Hub, Preset, Run};

// TS: atlas-runner.mjs RESUME_FAIL_MS
const RESUME_FAIL_MS: f64 = 30_000.0;

// TS: atlas-runner.mjs RESUME_FAIL_MS
#[allow(dead_code, reason = "launch, not ported yet, is its caller")]
pub(super) fn resume_fail_ms() -> f64 {
    resume_fail_value(std::env::var("ATLAS_RUNNER_RESUME_FAIL_MS").ok().as_deref())
}

fn resume_fail_value(value: Option<&str>) -> f64 {
    let n = value.map_or(f64::NAN, string_number);
    if n == 0.0 || n.is_nan() {
        RESUME_FAIL_MS
    } else {
        n
    }
}

// TS: atlas-runner.mjs SESSION_ID, /^[A-Za-z0-9_-]{8,80}$/
fn session_id(id: &str) -> bool {
    (8..=80).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
}

// TS: atlas-runner.mjs CODEX_FILE, /-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i
fn codex_file(name: &str) -> Option<&str> {
    let start = name.len().checked_sub(43)?;
    if name.as_bytes()[start] != b'-' || !name.get(name.len() - 6..)?.eq_ignore_ascii_case(".jsonl") {
        return None;
    }
    let id = name.get(start + 1..start + 37)?;
    id.bytes()
        .enumerate()
        .all(|(i, b)| if matches!(i, 8 | 13 | 18 | 23) { b == b'-' } else { b.is_ascii_hexdigit() })
        .then_some(id)
}

// TS: atlas-runner.mjs CODEX_TIME, /^rollout-(\d{4})-(\d\d)-(\d\d)T(\d\d)-(\d\d)-(\d\d)-/
fn codex_time(name: &str) -> Option<[i32; 6]> {
    if !name.starts_with("rollout-") || name.len() < 28 {
        return None;
    }
    let bytes = name.as_bytes();
    if [12, 15, 21, 24, 27].into_iter().any(|i| bytes[i] != b'-') || bytes[18] != b'T' {
        return None;
    }
    let mut parts = [0; 6];
    for (i, (a, b)) in [(8, 12), (13, 15), (16, 18), (19, 21), (22, 24), (25, 27)].into_iter().enumerate() {
        let digits = &bytes[a..b];
        if !digits.iter().all(u8::is_ascii_digit) {
            return None;
        }
        parts[i] = digits.iter().fold(0, |n, b| n * 10 + i32::from(b - b'0'));
    }
    Some(parts)
}

// TS: atlas-runner.mjs RESUME_REFUSED,
// /no conversation found|session[^\n]{0,40}not found|no (?:such )?(?:session|conversation|thread)|could not (?:find|load|resume)[^\n]{0,40}(?:session|conversation|thread|rollout)/i
fn resume_refused(text: &str) -> bool {
    let text = text.to_ascii_lowercase();
    if text.contains("no conversation found") {
        return true;
    }
    if text.match_indices("session").any(|(at, _)| after_gap(&text[at + 7..], &["not found"])) {
        return true;
    }
    for such in ["", "such "] {
        for kind in ["session", "conversation", "thread"] {
            if text.contains(&format!("no {such}{kind}")) {
                return true;
            }
        }
    }
    for (at, _) in text.match_indices("could not ") {
        for verb in ["find", "load", "resume"] {
            if text[at + 10..]
                .strip_prefix(verb)
                .is_some_and(|rest| after_gap(rest, &["session", "conversation", "thread", "rollout"]))
            {
                return true;
            }
        }
    }
    false
}

fn after_gap(text: &str, words: &[&str]) -> bool {
    let mut units = 0;
    for (at, c) in text.char_indices() {
        if words.iter().any(|w| text[at..].starts_with(w)) {
            return true;
        }
        if c == '\n' {
            return false;
        }
        units += c.len_utf16();
        if units > 40 {
            return false;
        }
    }
    false
}

#[derive(Debug, Default)]
#[allow(dead_code, reason = "launch, not ported yet, is its caller")]
pub(super) struct SessionEnv {
    pub claude_config_dir: Option<String>,
    pub codex_home: Option<String>,
}

impl SessionEnv {
    #[allow(dead_code, reason = "launch, not ported yet, is its caller")]
    pub(super) fn from_env() -> Self {
        Self {
            claude_config_dir: std::env::var("CLAUDE_CONFIG_DIR").ok(),
            codex_home: std::env::var("CODEX_HOME").ok(),
        }
    }
}

// TS: atlas-runner.mjs claudeHome
fn claude_home(home: &Path, env: &SessionEnv) -> PathBuf {
    env.claude_config_dir
        .as_deref()
        .filter(|p| !p.is_empty())
        .map_or_else(|| PathBuf::from(join(&[&home.to_string_lossy(), ".claude"])), PathBuf::from)
}

// TS: atlas-runner.mjs codexHome
fn codex_home(home: &Path, env: &SessionEnv) -> PathBuf {
    env.codex_home
        .as_deref()
        .filter(|p| !p.is_empty())
        .map_or_else(|| PathBuf::from(join(&[&home.to_string_lossy(), ".codex"])), PathBuf::from)
}

// TS: atlas-runner.mjs head
fn head(file: &Path, bytes: usize) -> String {
    let read = || -> std::io::Result<String> {
        let mut file = fs::File::open(file)?;
        let mut buf = vec![0; bytes];
        let n = file.read(&mut buf)?;
        Ok(String::from_utf8_lossy(&buf[..n]).into_owned())
    };
    read().unwrap_or_default()
}

// TS: atlas-runner.mjs codexDays
fn codex_days(since: f64) -> Vec<String> {
    let mut out = Vec::new();
    for t in [since, now_ms()] {
        for utc in [false, true] {
            let day = date_parts(t, utc).map_or_else(
                || "NaN/NaN/NaN".into(),
                |d| {
                    join(&[
                        &(d.tm_year + 1900).to_string(),
                        &format!("{:02}", d.tm_mon + 1),
                        &format!("{:02}", d.tm_mday),
                    ])
                },
            );
            if !out.contains(&day) {
                out.push(day);
            }
        }
    }
    out
}

fn date_parts(ms: f64, utc: bool) -> Option<libc::tm> {
    if !ms.is_finite() || ms.abs() > 8_640_000_000_000_000.0 {
        return None;
    }
    let seconds = (ms.trunc() / 1000.0).floor() as libc::time_t;
    let mut out = std::mem::MaybeUninit::uninit();
    // SAFETY: both functions read seconds and initialise out when they return a non-null pointer.
    let ptr = unsafe {
        if utc {
            libc::gmtime_r(&seconds, out.as_mut_ptr())
        } else {
            libc::localtime_r(&seconds, out.as_mut_ptr())
        }
    };
    if ptr.is_null() {
        None
    } else {
        // SAFETY: the successful conversion initialised out above.
        Some(unsafe { out.assume_init() })
    }
}

fn local_ms(parts: [i32; 6]) -> f64 {
    local_ms_with(parts, |seconds| date_parts(seconds * 1000.0, false).map(|d| d.tm_gmtoff as f64))
}

fn local_ms_with(parts: [i32; 6], offset: impl Fn(f64) -> Option<f64>) -> f64 {
    let [year, month, day, hour, minute, second] = parts;
    // SAFETY: a zeroed tm is valid; its input fields are all set before timegm reads it.
    let mut t: libc::tm = unsafe { std::mem::zeroed() };
    t.tm_year = if (0..=99).contains(&year) { year } else { year - 1900 };
    t.tm_mon = month - 1;
    t.tm_mday = day;
    t.tm_hour = hour;
    t.tm_min = minute;
    t.tm_sec = second;
    // SAFETY: t is a valid, writable tm. timegm normalises the calendar without choosing a local offset.
    let wall = unsafe { libc::timegm(&mut t) as f64 };
    let candidates: Vec<_> =
        [-86_400.0, 0.0, 86_400.0].into_iter().filter_map(|d| offset(wall + d).map(|offset| wall - offset)).collect();
    // Date chooses the earlier instant in a fold and moves forwards across a gap. mktime's
    // default fold choice depends on its previous calls, so use the offsets around the day.
    candidates
        .iter()
        .copied()
        .filter(|&candidate| offset(candidate).is_some_and(|offset| candidate + offset == wall))
        .min_by(f64::total_cmp)
        .or_else(|| candidates.iter().copied().max_by(f64::total_cmp))
        .map_or(f64::NAN, |seconds| seconds * 1000.0)
}

#[derive(Debug)]
struct CodexFile {
    id: String,
    file: PathBuf,
    at: f64,
}

fn ls(dir: &Path) -> Vec<String> {
    let mut names: Vec<_> = fs::read_dir(dir)
        .and_then(|entries| {
            entries
                .map(|e| e.map(|e| e.file_name().to_string_lossy().into_owned()))
                .collect::<std::io::Result<Vec<_>>>()
        })
        .unwrap_or_default();
    names.sort();
    names
}

// TS: atlas-runner.mjs codexFiles
fn codex_files(home: &Path, env: &SessionEnv, days: Option<&[String]>) -> Vec<CodexFile> {
    let root = PathBuf::from(join(&[&codex_home(home, env).to_string_lossy(), "sessions"]));
    let days = match days {
        Some(days) => days.to_vec(),
        None => {
            let mut days = Vec::new();
            for y in ls(&root) {
                for m in ls(&root.join(&y)) {
                    for d in ls(&root.join(&y).join(&m)) {
                        days.push(join(&[&y, &m, &d]));
                    }
                }
            }
            days
        }
    };
    let mut out = Vec::new();
    for day in days {
        let dir = PathBuf::from(join(&[&root.to_string_lossy(), &day]));
        for name in ls(&dir) {
            let m = codex_file(&name);
            let t = codex_time(&name);
            let at = t.map_or(f64::NAN, local_ms);
            if let Some(id) = m {
                out.push(CodexFile { id: id.to_owned(), file: dir.join(&name), at });
            }
        }
    }
    out
}

// TS: atlas-runner.mjs hasSession
pub(super) fn has_session(home: &Path, env: &SessionEnv, preset: Preset, id: &str) -> bool {
    if preset == Preset::Codex {
        return codex_files(home, env, None).iter().any(|f| f.id == id);
    }
    let projects = PathBuf::from(join(&[&claude_home(home, env).to_string_lossy(), "projects"]));
    for dir in ls(&projects) {
        if Path::new(&join(&[&projects.to_string_lossy(), &dir, &format!("{id}.jsonl")])).is_file() {
            return true;
        }
    }
    false
}

fn payload(o: &Value) -> &Value {
    o.get("payload").filter(|p| !p.is_null()).unwrap_or(o)
}

// TS: atlas-runner.mjs sessionCwd
pub(super) fn session_cwd(home: &Path, env: &SessionEnv, preset: Preset, id: &str) -> Option<String> {
    let cwd_of = |line: &str| -> Option<String> {
        let o: Value = serde_json::from_str(line).ok()?;
        payload(&o).get("cwd")?.as_str().filter(|s| !s.is_empty()).map(str::to_owned)
    };
    if preset == Preset::Codex {
        let f = codex_files(home, env, None).into_iter().find(|f| f.id == id)?;
        return cwd_of(head(&f.file, 1 << 20).split('\n').next().unwrap_or_default());
    }
    let projects = PathBuf::from(join(&[&claude_home(home, env).to_string_lossy(), "projects"]));
    for dir in ls(&projects) {
        let file = PathBuf::from(join(&[&projects.to_string_lossy(), &dir, &format!("{id}.jsonl")]));
        if !file.is_file() {
            continue;
        }
        for line in head(&file, 1 << 20).split('\n') {
            if let Some(cwd) = cwd_of(line) {
                return Some(cwd);
            }
        }
    }
    None
}

// TS: atlas-runner.mjs sessionOpen
pub(super) async fn session_open(home: &Path, id: &str) -> bool {
    let dir = PathBuf::from(join(&[&home.to_string_lossy(), ".atlas", "sessions"]));
    for name in ls(&dir) {
        let Some(digits) =
            name.strip_suffix(".json").filter(|s| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit()))
        else {
            continue;
        };
        let pid = string_number(digits);
        if pid == 0.0 {
            continue;
        }
        let read: anyhow::Result<bool> = async {
            let text = String::from_utf8_lossy(&tokio::fs::read(dir.join(&name)).await?).into_owned();
            let o: Value = serde_json::from_str(&text)?;
            if o.get("id").and_then(Value::as_str) != Some(id) {
                return Ok(false);
            }
            if !(1.0..=f64::from(i32::MAX)).contains(&pid) || pid.fract() != 0.0 {
                return Ok(false);
            }
            // SAFETY: signal 0 only checks whether this positive pid exists and is accessible.
            let result = unsafe { libc::kill(pid as libc::pid_t, 0) };
            Ok(result == 0 || std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM))
        }
        .await;
        if read.unwrap_or(false) {
            return true;
        }
    }
    false
}

// TS: atlas-runner.mjs codexSessionOf
#[allow(dead_code, reason = "launch, not ported yet, is its caller")]
pub(super) fn codex_session_of(
    home: &Path,
    env: &SessionEnv,
    cwd: &str,
    since: f64,
    prompt: &str,
    taken: &HashSet<String>,
) -> Option<String> {
    let quoted = serde_json::to_string(prompt).expect("a string serialises");
    let needle = &quoted[1..quoted.len() - 1];
    let mut hits = HashSet::new();
    for f in codex_files(home, env, Some(&codex_days(since))) {
        if taken.contains(&f.id) {
            continue;
        }
        let Ok(st) = fs::metadata(&f.file) else { continue };
        if mtime_ms(&st) < since {
            continue;
        }
        let text = head(&f.file, 4 << 20);
        let line = text.split_once('\n').map_or(text.as_str(), |(first, _)| first);
        let Ok(meta) = serde_json::from_str::<Value>(line) else { continue };
        let m = payload(&meta);
        if m.get("id").and_then(Value::as_str) == Some(f.id.as_str())
            && m.get("cwd").and_then(Value::as_str) == Some(cwd)
            && text.contains(needle)
        {
            hits.insert(f.id);
        }
    }
    if hits.len() != 1 {
        return None;
    }
    let id = hits.into_iter().next().unwrap();
    // Every file sharing the id must be new, including copies outside the candidate days.
    for f in codex_files(home, env, None) {
        if f.id != id {
            continue;
        }
        let Ok(st) = fs::metadata(&f.file) else { return None };
        let at_least_since = f.at >= since;
        if !at_least_since {
            return None;
        }
        let birth = st.created().map(system_ms).unwrap_or(0.0);
        let made = if birth != 0.0 { birth } else { st.ctime() as f64 * 1000.0 + st.ctime_nsec() as f64 / 1_000_000.0 };
        if made < since {
            return None;
        }
    }
    Some(id)
}

// TS: atlas-runner.mjs resumeFailed
#[allow(dead_code, reason = "launch, not ported yet, is its caller")]
pub(super) async fn resume_failed(hub: &Hub, run: &Run, ring: &str) -> bool {
    let answer = hub.api("run_update", &serde_json::json!({ "id": run.id })).await.ok();
    resume_failed_reply(answer.as_ref(), ring)
}

fn resume_failed_reply(hub: Option<&Value>, ring: &str) -> bool {
    if let Some(hub) = hub.filter(|h| truthy(h)) {
        if hub.get("status").and_then(Value::as_str) != Some("running") {
            return false;
        }
    }
    if let Some(acted) = hub.and_then(|h| h.get("acted")).and_then(Value::as_bool) {
        return !acted;
    }
    resume_refused(ring)
}

// TS: atlas-runner.mjs codexResume
pub(super) fn codex_resume(cmd: &[String], id: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut i = 0;
    while i < cmd.len() {
        match cmd[i].as_str() {
            "exec" => out.extend(["exec".into(), "resume".into()]),
            "--sandbox" => {
                i += 1;
                let value = cmd
                    .get(i)
                    .map_or_else(|| "undefined".into(), |s| serde_json::to_string(s).expect("a string serialises"));
                out.extend(["-c".into(), format!("sandbox_mode={value}")]);
            }
            "{prompt}" => out.extend([id.to_owned(), cmd[i].clone()]),
            _ => out.push(cmd[i].clone()),
        }
        i += 1;
    }
    out
}

#[derive(Debug, Default)]
#[allow(dead_code, reason = "launch, not ported yet, is its caller")]
pub(super) struct Attempt {
    pub fresh: bool,
    pub note: Option<String>,
}

#[derive(Debug)]
#[allow(dead_code, reason = "launch, not ported yet, is its caller")]
pub(super) struct Session {
    pub preset: Option<Preset>,
    pub id: Option<String>,
    pub resumed: bool,
    pub note: Option<String>,
}

#[derive(Debug)]
#[allow(dead_code, reason = "launch, not ported yet, is its caller")]
pub(super) struct SessionPlan {
    pub cmd: Vec<String>,
    pub cwd: PathBuf,
    pub session: Session,
}

// TS: atlas-runner.mjs sessionFor
#[allow(dead_code, reason = "launch, not ported yet, is its caller")]
pub(super) async fn session_for(
    cfg: &Config,
    home: &Path,
    env: &SessionEnv,
    agent: &str,
    run: &Run,
    attempt: &Attempt,
    level: Level,
) -> anyhow::Result<SessionPlan> {
    let cmd = if level == Level::Edit {
        cfg.agents.iter().find(|(name, _)| name == agent).map(|(_, cmd)| cmd)
    } else {
        cfg.chat.get(agent)
    };
    let Some(cmd) = cmd else {
        bail!("this run may use the KRNL OS tools only, and {agent} has a command line of its own in {}, which cannot be held to that. Only the claude and codex presets take chat-only runs.", cfg.path.display());
    };
    let preset = cfg.presets.get(agent).copied();
    let cwd = resolve_cwd(cfg, home, run, level).await?;
    let Some(preset) = preset else {
        return Ok(SessionPlan {
            cmd: cmd.clone(),
            cwd,
            session: Session { preset: None, id: None, resumed: false, note: None },
        });
    };
    let mut note = attempt.note.clone();
    let want = run.resume.as_ref().filter(|want| !attempt.fresh && truthy(want));
    if let Some(want) = want {
        let id = want.get("sessionId").and_then(Value::as_str).filter(|id| session_id(id));
        let live = want.get("live").is_some_and(truthy);
        let made = if let Some(id) = id.filter(|_| live) {
            session_cwd(home, env, preset, id)
        } else {
            want.get("cwd").and_then(Value::as_str).map(str::to_owned)
        };
        let there =
            if let Some(made) = id.and(made.as_deref()) { resume_cwd(cfg, home, made, level).await } else { None };
        let open = if let Some(id) = id.filter(|_| live) { session_open(home, id).await } else { false };
        if open {
            note = Some("its session is still open on this device; started a fresh one".into());
        } else if there.is_none() || (run.cwd.as_ref().is_some_and(|s| !s.is_empty()) && there.as_ref() != Some(&cwd)) {
            note = Some("its conversation was in a directory this run cannot use; started a fresh one".into());
        } else if !has_session(home, env, preset, id.unwrap()) {
            note = Some("its conversation is no longer on this device; started a fresh one".into());
        } else {
            let id = id.unwrap();
            let cmd = if preset == Preset::Claude {
                [cmd.as_slice(), &["--resume".into(), id.into()]].concat()
            } else {
                codex_resume(cmd, id)
            };
            return Ok(SessionPlan {
                cmd,
                cwd: there.unwrap(),
                session: Session { preset: Some(preset), id: Some(id.into()), resumed: true, note: None },
            });
        }
    }
    let id = (preset == Preset::Claude).then(super::random_uuid);
    let cmd =
        if let Some(id) = &id { [cmd.as_slice(), &["--session-id".into(), id.clone()]].concat() } else { cmd.clone() };
    Ok(SessionPlan { cmd, cwd, session: Session { preset: Some(preset), id, resumed: false, note } })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;
    use std::time::{Duration, UNIX_EPOCH};

    const ID: &str = "12345678-1234-1234-1234-123456789abc";
    const OTHER: &str = "abcdef01-abcd-abcd-abcd-abcdef012345";
    const PROMPT: &str = "the whole \"prompt\"\nwith a backslash \\ and 😀";

    struct Temp(PathBuf);

    impl Temp {
        fn new() -> Self {
            let dir = std::env::temp_dir().join(format!("krnld-test-resume-{}", uuid::Uuid::now_v7().simple()));
            fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }

        fn write(&self, path: &str, text: &str) -> PathBuf {
            let file = self.0.join(path);
            fs::create_dir_all(file.parent().unwrap()).unwrap();
            fs::write(&file, text).unwrap();
            file
        }

        fn dir(&self, path: &str) -> PathBuf {
            let dir = self.0.join(path);
            fs::create_dir_all(&dir).unwrap();
            dir
        }

        fn claude(&self, id: &str, text: &str) -> PathBuf {
            self.write(&format!(".claude/projects/project/{id}.jsonl"), text)
        }

        fn codex(&self, id: &str, at: f64, cwd: &str, prompt: &str) -> PathBuf {
            let d = date_parts(at, false).unwrap();
            self.write(
                &format!(
                    ".codex/sessions/{:04}/{:02}/{:02}/rollout-{:04}-{:02}-{:02}T{:02}-{:02}-{:02}-{id}.jsonl",
                    d.tm_year + 1900,
                    d.tm_mon + 1,
                    d.tm_mday,
                    d.tm_year + 1900,
                    d.tm_mon + 1,
                    d.tm_mday,
                    d.tm_hour,
                    d.tm_min,
                    d.tm_sec,
                ),
                &format!(
                    "{}\n{}\n",
                    serde_json::json!({ "payload": { "id": id, "cwd": cwd } }),
                    serde_json::json!({ "prompt": prompt })
                ),
            )
        }

        fn config(&self) -> Config {
            let code = self.dir("code");
            Config {
                path: self.0.join("agent.json"),
                url: String::new(),
                key: String::new(),
                device: String::new(),
                agents: vec![
                    ("claude".into(), strings(&["claude", "--edit", "{prompt}"])),
                    ("codex".into(), strings(&["codex", "exec", "--sandbox", "workspace-write", "{prompt}"])),
                    ("custom".into(), strings(&["custom", "{prompt}"])),
                ],
                chat: [
                    ("claude".into(), strings(&["claude", "--chat", "{prompt}"])),
                    ("codex".into(), strings(&["codex", "exec", "--chat", "{prompt}"])),
                ]
                .into(),
                presets: [("claude".into(), Preset::Claude), ("codex".into(), Preset::Codex)].into(),
                dirs: vec![("default".into(), code.to_string_lossy().into_owned())],
                max_concurrent: 1,
                timeout_minutes: 60.0,
                auto_update: false,
            }
        }

        async fn plan(&self, cfg: &Config, agent: &str, run: &Run, level: Level) -> SessionPlan {
            session_for(cfg, &self.0, &SessionEnv::default(), agent, run, &Attempt::default(), level).await.unwrap()
        }
    }

    impl Drop for Temp {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn strings(args: &[&str]) -> Vec<String> {
        args.iter().map(|s| s.to_string()).collect()
    }

    fn run() -> Run {
        serde_json::from_str(r#"{"id":"test-run", "agent":"claude", "prompt":"hello"}"#).unwrap()
    }

    fn modified(file: &Path, at: f64) {
        let at = UNIX_EPOCH + Duration::from_secs_f64(at / 1000.0);
        fs::File::open(file).unwrap().set_times(fs::FileTimes::new().set_modified(at)).unwrap();
    }

    #[test]
    fn session_ids_use_only_the_named_characters_with_both_length_bounds() {
        for id in ["Ab_09-xy".to_owned(), "x".repeat(8), "Z".repeat(80)] {
            assert!(session_id(&id), "{id:?}");
        }
        for id in [
            "".to_owned(),
            "x".repeat(7),
            "x".repeat(81),
            "abcdefgh\n".into(),
            "a.bcd_09".into(),
            "abcdefgh ".into(),
            "abcdefgé".into(),
        ] {
            assert!(!session_id(&id), "{id:?}");
        }
    }

    #[test]
    fn codex_names_match_the_uuid_suffix_and_exact_time_prefix_independently() {
        let name = format!("rollout-2026-11-06T03-04-05-{ID}.jsonl");
        assert_eq!(codex_file(&name), Some(ID));
        assert_eq!(codex_file(&name.to_uppercase()), Some(ID.to_uppercase().as_str()));
        assert_eq!(codex_time(&name), Some([2026, 11, 6, 3, 4, 5]));
        assert_eq!(codex_file(&format!("anything-{ID}.jsonl")), Some(ID));
        assert_eq!(codex_time("rollout-0000-99-00T99-99-99-arbitrary"), Some([0, 99, 0, 99, 99, 99]));
        for bad in [
            format!("{ID}.jsonl"),
            format!("x-{ID}xjsonl"),
            format!("x-{ID}.jsonl.bak"),
            format!("x-{ID}.jsonl\n"),
            format!("x-{}.jsonl", ID.replace('a', "g")),
            format!("x-{}.jsonl", &ID[1..]),
            format!("x-{}.jsonl", ID.replace('-', "_")),
        ] {
            assert_eq!(codex_file(&bad), None, "{bad}");
        }
        for bad in [
            "Rollout-2026-11-06T03-04-05-",
            "xrollout-2026-11-06T03-04-05-",
            "rollout-26-11-06T03-04-05-",
            "rollout-2026-1-06T03-04-05-",
            "rollout-2026-11-06t03-04-05-",
            "rollout-2026-11-06T03-04-05",
            "rollout-2026-11-06T03-0x-05-",
        ] {
            assert_eq!(codex_time(bad), None, "{bad}");
        }
        assert_eq!(local_ms([99, 1, 1, 0, 0, 0]), local_ms([1999, 1, 1, 0, 0, 0]));
        assert_eq!(local_ms([2026, 1, 1, 24, 0, 0]), local_ms([2026, 1, 2, 0, 0, 0]));
        assert_eq!(local_ms([2026, 13, 0, 0, 0, 0]), local_ms([2026, 12, 31, 0, 0, 0]));
    }

    #[test]
    fn local_dates_use_javascripts_choice_in_folds_gaps_and_date_line_changes() {
        let ny =
            |seconds| Some(if (1_710_054_000.0..1_730_613_600.0).contains(&seconds) { -14_400.0 } else { -18_000.0 });
        for (parts, expected) in [
            ([2024, 1, 1, 0, 0, 0], 1_704_085_200_000.0),
            ([2024, 11, 3, 1, 30, 0], 1_730_611_800_000.0),
            ([2024, 7, 1, 0, 0, 0], 1_719_806_400_000.0),
            ([2024, 11, 3, 1, 30, 0], 1_730_611_800_000.0),
            ([2024, 3, 10, 2, 30, 0], 1_710_055_800_000.0),
        ] {
            assert_eq!(local_ms_with(parts, ny), expected);
        }
        let at = 946_684_800.0;
        assert_eq!(
            local_ms_with([2000, 1, 1, 0, 15, 0], |t| Some(if t < at { 1800.0 } else { 0.0 })),
            946_683_900_000.0
        );
        assert_eq!(
            local_ms_with([2000, 1, 1, 0, 15, 0], |t| Some(if t < at { 0.0 } else { 1800.0 })),
            946_685_700_000.0
        );
        assert_eq!(
            local_ms_with([2000, 1, 1, 12, 0, 0], |t| Some(if t < at { 50_400.0 } else { -36_000.0 })),
            946_677_600_000.0
        );
        assert_eq!(
            local_ms_with([2000, 1, 1, 12, 0, 0], |t| Some(if t < at { -36_000.0 } else { 50_400.0 })),
            946_764_000_000.0
        );
        assert!(local_ms_with([2000, 1, 1, 0, 0, 0], |_| None).is_nan());
    }

    #[test]
    fn resume_refusals_cover_every_alternative_and_gap_boundary() {
        assert!(resume_refused("prefix NO CONVERSATION FOUND suffix"));
        assert!(resume_refused("sessionnot found"));
        assert!(resume_refused(&format!("session{}not found", "x".repeat(40))));
        assert!(!resume_refused(&format!("session{}not found", "x".repeat(41))));
        assert!(resume_refused(&format!("session{}not found", "😀".repeat(20))));
        assert!(!resume_refused(&format!("session{}not found", "😀".repeat(21))));
        assert!(resume_refused("Session\rnot found"));
        assert!(!resume_refused("Session\nnot found"));
        for such in ["", "such "] {
            for kind in ["session", "conversation", "thread"] {
                assert!(resume_refused(&format!("no {such}{kind}")));
            }
        }
        for verb in ["find", "load", "resume"] {
            for kind in ["session", "conversation", "thread", "rollout"] {
                assert!(resume_refused(&format!("Could not {verb}{kind}")));
                assert!(resume_refused(&format!("could not {verb}{}{kind}", "x".repeat(40))));
                assert!(!resume_refused(&format!("could not {verb}{}{kind}", "x".repeat(41))));
                assert!(!resume_refused(&format!("could not {verb}\n{kind}")));
            }
        }
        for text in [
            "session found",
            "no discussions here",
            "no such rollout",
            "could not open session",
            "could not find file",
            "no  session",
            "resuming a conversation",
        ] {
            assert!(!resume_refused(text), "{text}");
        }
    }

    #[test]
    fn resume_failure_delay_uses_number_or_default_without_timer_clamping() {
        for value in [None, Some(""), Some("0"), Some("NaN"), Some("bad")] {
            assert_eq!(resume_fail_value(value), 30_000.0);
        }
        for (value, expected) in [(" 250 ", 250.0), ("0x10", 16.0), ("-5", -5.0), ("Infinity", f64::INFINITY)] {
            assert_eq!(resume_fail_value(Some(value)), expected);
        }
    }

    #[test]
    fn home_overrides_are_explicit_and_empty_overrides_fall_back_to_the_temp_home() {
        let t = Temp::new();
        let mut env = SessionEnv::default();
        assert_eq!(claude_home(&t.0, &env), t.0.join(".claude"));
        assert_eq!(codex_home(&t.0, &env), t.0.join(".codex"));
        env.claude_config_dir = Some(String::new());
        env.codex_home = Some(String::new());
        assert_eq!(claude_home(&t.0, &env), t.0.join(".claude"));
        assert_eq!(codex_home(&t.0, &env), t.0.join(".codex"));
        let claude = t.dir("claude-override");
        let codex = t.dir("codex-override");
        env.claude_config_dir = Some(claude.to_string_lossy().into_owned());
        env.codex_home = Some(codex.to_string_lossy().into_owned());
        t.write("claude-override/projects/p/abcdefgh.jsonl", r#"{"cwd":"from-override"}"#);
        t.write(&format!("codex-override/sessions/2026/11/06/other-{ID}.jsonl"), r#"{"cwd":"codex-override"}"#);
        assert_eq!(claude_home(&t.0, &env), claude);
        assert_eq!(codex_home(&t.0, &env), codex);
        assert!(has_session(&t.0, &env, Preset::Claude, "abcdefgh"));
        assert_eq!(session_cwd(&t.0, &env, Preset::Claude, "abcdefgh").as_deref(), Some("from-override"));
        assert!(has_session(&t.0, &env, Preset::Codex, ID));
        assert_eq!(session_cwd(&t.0, &env, Preset::Codex, ID).as_deref(), Some("codex-override"));
    }

    #[test]
    fn head_reads_only_the_requested_bytes_and_replaces_cut_utf8() {
        let t = Temp::new();
        let file = t.write("text", "aé\nrest");
        assert_eq!(head(&file, 0), "");
        assert_eq!(head(&file, 2), "a�");
        assert_eq!(head(&file, 4), "aé\n");
        assert_eq!(head(&file, 100), "aé\nrest");
        assert_eq!(head(&t.0.join("gone"), 100), "");
        assert_eq!(head(&t.0, 100), "");
    }

    #[test]
    fn codex_days_keep_local_and_utc_endpoints_once_in_insertion_order() {
        let since = 946_684_800_000.0;
        let days = codex_days(since);
        let local = date_parts(since, false).unwrap();
        assert_eq!(days[0], format!("{}/{:02}/{:02}", local.tm_year + 1900, local.tm_mon + 1, local.tm_mday));
        assert!(days.contains(&"2000/01/01".to_owned()));
        assert_eq!(days.iter().collect::<HashSet<_>>().len(), days.len());
        assert!((2..=4).contains(&days.len()));
        assert_eq!(codex_days(f64::NAN)[0], "NaN/NaN/NaN");
        assert!(date_parts(8_640_000_000_000_001.0, false).is_none());
        let utc = date_parts(-1.0, true).unwrap();
        assert_eq!((utc.tm_year + 1900, utc.tm_mon + 1, utc.tm_mday, utc.tm_sec), (1969, 12, 31, 59));
    }

    #[test]
    fn codex_files_walk_exactly_three_levels_or_only_the_requested_days() {
        let t = Temp::new();
        let env = SessionEnv::default();
        assert!(codex_files(&t.0, &env, None).is_empty());
        let first = t.write(&format!(".codex/sessions/2026/11/05/rollout-2026-11-05T12-13-14-{ID}.jsonl"), "{}");
        let second = t.write(&format!(".codex/sessions/2026/11/06/unknown-{OTHER}.jsonl"), "{}");
        t.write(".codex/sessions/2026/11/06/ignored.jsonl", "{}");
        t.write(&format!(".codex/sessions/flat-{ID}.jsonl"), "{}");
        t.write(&format!(".codex/sessions/2026/11/06/deeper/rollout-{ID}.jsonl"), "{}");
        let files = codex_files(&t.0, &env, None);
        assert_eq!(
            files.iter().map(|f| (f.id.as_str(), &f.file)).collect::<Vec<_>>(),
            [(ID, &first), (OTHER, &second)]
        );
        assert_eq!(files[0].at, local_ms([2026, 11, 5, 12, 13, 14]));
        assert!(files[1].at.is_nan());
        let only = codex_files(&t.0, &env, Some(&["2026/11/06".into(), "missing".into()]));
        assert_eq!(only.len(), 1);
        assert_eq!(only[0].id, OTHER);
        assert!(codex_files(&t.0, &env, Some(&[])).is_empty());
        t.dir(&format!(".codex/sessions/2026/11/06/directory-{ID}.jsonl"));
        assert_eq!(codex_files(&t.0, &env, Some(&["2026/11/06".into()])).len(), 2);
    }

    #[test]
    fn has_session_uses_claude_files_but_codex_names_and_ids_are_case_sensitive() {
        let t = Temp::new();
        let env = SessionEnv::default();
        for preset in [Preset::Claude, Preset::Codex] {
            assert!(!has_session(&t.0, &env, preset, ID));
        }
        let claude = t.claude(ID, "{}");
        assert!(has_session(&t.0, &env, Preset::Claude, ID));
        fs::remove_file(claude).unwrap();
        t.dir(&format!(".claude/projects/project/{ID}.jsonl"));
        assert!(!has_session(&t.0, &env, Preset::Claude, ID));
        let target = t.write("transcript", "{}");
        let linked = t.0.join(format!(".claude/projects/project/{OTHER}.jsonl"));
        symlink(&target, linked).unwrap();
        assert!(has_session(&t.0, &env, Preset::Claude, OTHER));
        t.codex(ID, now_ms(), "cwd", "prompt");
        assert!(has_session(&t.0, &env, Preset::Codex, ID));
        assert!(!has_session(&t.0, &env, Preset::Codex, &ID.to_uppercase()));
    }

    #[test]
    fn session_cwd_scans_claude_lines_but_only_the_first_codex_line() {
        let t = Temp::new();
        let env = SessionEnv::default();
        assert_eq!(session_cwd(&t.0, &env, Preset::Claude, ID), None);
        assert_eq!(session_cwd(&t.0, &env, Preset::Codex, ID), None);
        t.claude(ID, "{cut\nnull\n{\"cwd\":\"\"}\n{\"cwd\":4}\n{\"payload\":false,\"cwd\":\"ignored\"}\n{\"payload\":null,\"cwd\":\"first\"}\n{\"cwd\":\"second\"}\n");
        assert_eq!(session_cwd(&t.0, &env, Preset::Claude, ID).as_deref(), Some("first"));
        t.claude(ID, &format!("{}\n{{\"cwd\":\"too-late\"}}", " ".repeat(1 << 20)));
        assert_eq!(session_cwd(&t.0, &env, Preset::Claude, ID), None);
        t.claude(ID, r#"{"payload":{"cwd":"wrapped"}}"#);
        assert_eq!(session_cwd(&t.0, &env, Preset::Claude, ID).as_deref(), Some("wrapped"));
        let file = t.codex(ID, now_ms(), "codex-first", "prompt");
        assert_eq!(session_cwd(&t.0, &env, Preset::Codex, ID).as_deref(), Some("codex-first"));
        fs::write(&file, "{cut\n{\"cwd\":\"later\"}\n").unwrap();
        assert_eq!(session_cwd(&t.0, &env, Preset::Codex, ID), None);
        fs::write(&file, r#"{"payload":null,"cwd":"unwrapped"}"#).unwrap();
        assert_eq!(session_cwd(&t.0, &env, Preset::Codex, ID).as_deref(), Some("unwrapped"));
    }

    #[tokio::test]
    async fn session_open_uses_only_matching_pid_notes_in_the_temp_home() {
        let t = Temp::new();
        assert!(!session_open(&t.0, ID).await);
        for name in [
            "0.json",
            "invalid.json",
            "+1.json",
            "1.JSON",
            "2147483648.json",
            "999999999999999999999999999999999999999999999999999999999999999999999999999999999999.json",
        ] {
            t.write(&format!(".atlas/sessions/{name}"), &serde_json::json!({ "id": ID }).to_string());
        }
        t.write(".atlas/sessions/2147483647.json", &serde_json::json!({ "id": ID }).to_string());
        assert!(!session_open(&t.0, ID).await);
        let pid = std::process::id();
        let file = t.write(&format!(".atlas/sessions/{pid}.json"), "{bad");
        assert!(!session_open(&t.0, ID).await);
        fs::write(&file, serde_json::json!({ "id": OTHER }).to_string()).unwrap();
        assert!(!session_open(&t.0, ID).await);
        fs::write(&file, serde_json::json!({ "id": ID }).to_string()).unwrap();
        assert!(session_open(&t.0, ID).await);
        assert!(!session_open(&t.0, OTHER).await);
    }

    #[test]
    fn codex_session_requires_one_whole_prompt_match_and_a_new_matching_file() {
        let t = Temp::new();
        let env = SessionEnv::default();
        let cwd = t.dir("code").to_string_lossy().into_owned();
        let at = (now_ms() / 1000.0).floor() * 1000.0;
        let since = at - 60_000.0;
        let find = |taken: &HashSet<String>| codex_session_of(&t.0, &env, &cwd, since, PROMPT, taken);
        assert_eq!(find(&HashSet::new()), None);
        let file = t.codex(ID, at, &cwd, PROMPT);
        assert_eq!(find(&HashSet::new()).as_deref(), Some(ID));
        assert_eq!(find(&[ID.into()].into()), None);
        assert_eq!(codex_session_of(&t.0, &env, "different", since, PROMPT, &HashSet::new()), None);
        modified(&file, since - 1000.0);
        assert_eq!(find(&HashSet::new()), None);
        modified(&file, at);
        t.codex(OTHER, at, &cwd, PROMPT);
        assert_eq!(find(&HashSet::new()), None);
        assert_eq!(find(&[OTHER.into()].into()).as_deref(), Some(ID));
    }

    #[test]
    fn codex_session_rejects_bad_metadata_and_text_beyond_the_head_limit() {
        let t = Temp::new();
        let env = SessionEnv::default();
        let cwd = t.dir("code").to_string_lossy().into_owned();
        let at = (now_ms() / 1000.0).floor() * 1000.0;
        let since = at - 60_000.0;
        let file = t.codex(ID, at, &cwd, PROMPT);
        let find = || codex_session_of(&t.0, &env, &cwd, since, PROMPT, &HashSet::new());
        for text in [
            format!("{{cut\n{}", serde_json::json!({ "id": ID, "cwd": cwd, "prompt": PROMPT })),
            serde_json::json!({ "id": OTHER, "cwd": cwd, "prompt": PROMPT }).to_string(),
            serde_json::json!({ "id": ID, "cwd": "elsewhere", "prompt": PROMPT }).to_string(),
            serde_json::json!({ "id": ID, "cwd": cwd, "prompt": "only part" }).to_string(),
            serde_json::json!({ "payload": false, "id": ID, "cwd": cwd, "prompt": PROMPT }).to_string(),
            format!(
                "{}\n{}{}",
                serde_json::json!({ "id": ID, "cwd": cwd }),
                " ".repeat(4 << 20),
                serde_json::to_string(PROMPT).unwrap()
            ),
        ] {
            fs::write(&file, text).unwrap();
            assert_eq!(find(), None);
        }
        fs::write(&file, serde_json::json!({ "payload": null, "id": ID, "cwd": cwd, "prompt": PROMPT }).to_string())
            .unwrap();
        assert_eq!(find().as_deref(), Some(ID));
        assert_eq!(codex_session_of(&t.0, &env, &cwd, since, "", &HashSet::new()).as_deref(), Some(ID));
    }

    #[test]
    fn codex_session_checks_every_copy_for_old_missing_or_unknown_times() {
        let t = Temp::new();
        let env = SessionEnv::default();
        let cwd = t.dir("code").to_string_lossy().into_owned();
        let at = (now_ms() / 1000.0).floor() * 1000.0;
        let since = at - 60_000.0;
        t.codex(ID, at, &cwd, PROMPT);
        let find = || codex_session_of(&t.0, &env, &cwd, since, PROMPT, &HashSet::new());
        let duplicate = t.codex(ID, at + 1000.0, &cwd, PROMPT);
        assert_eq!(find().as_deref(), Some(ID));
        fs::remove_file(duplicate).unwrap();
        let old = t.write(&format!(".codex/sessions/1900/01/01/rollout-1900-01-01T00-00-00-{ID}.jsonl"), "{}");
        assert_eq!(find(), None);
        fs::remove_file(old).unwrap();
        let unknown = t.write(&format!(".codex/sessions/1900/01/01/no-time-{ID}.jsonl"), "{}");
        assert_eq!(find(), None);
        fs::remove_file(unknown).unwrap();
        let missing = t.0.join(format!(".codex/sessions/1900/01/01/missing-{ID}.jsonl"));
        symlink(t.0.join("gone"), missing).unwrap();
        assert_eq!(find(), None);
    }

    #[test]
    fn codex_session_cannot_use_a_file_born_before_since_even_if_mtime_and_name_are_new() {
        let t = Temp::new();
        let env = SessionEnv::default();
        let cwd = t.dir("code").to_string_lossy().into_owned();
        let since = (now_ms() / 1000.0).floor() * 1000.0 + 60_000.0;
        let file = t.codex(ID, since + 1000.0, &cwd, PROMPT);
        modified(&file, since + 1000.0);
        assert_eq!(codex_session_of(&t.0, &env, &cwd, since, PROMPT, &HashSet::new()), None);
    }

    #[test]
    fn hub_status_then_acted_then_the_cli_words_decide_a_resume_failure() {
        let refused = "no such session";
        for reply in [
            None,
            Some(Value::Null),
            Some(Value::Bool(false)),
            Some(serde_json::json!({ "status": "running" })),
            Some(serde_json::json!({ "status": "running", "acted": "false" })),
        ] {
            assert!(resume_failed_reply(reply.as_ref(), refused));
            assert!(!resume_failed_reply(reply.as_ref(), "completed work"));
        }
        for reply in [
            serde_json::json!({ "status": "done", "acted": false }),
            serde_json::json!({ "acted": false }),
            Value::Array(Vec::new()),
        ] {
            assert!(!resume_failed_reply(Some(&reply), refused));
        }
        assert!(resume_failed_reply(
            Some(&serde_json::json!({ "status": "running", "acted": false })),
            "completed work"
        ));
        assert!(!resume_failed_reply(Some(&serde_json::json!({ "status": "running", "acted": true })), refused));
    }

    #[test]
    fn codex_resume_rewrites_exec_sandbox_and_only_exact_prompt_elements() {
        assert_eq!(
            codex_resume(&strings(&["codex", "exec", "--sandbox", "workspace-write", "--flag", "{prompt}"]), ID),
            strings(&["codex", "exec", "resume", "-c", "sandbox_mode=\"workspace-write\"", "--flag", ID, "{prompt}"])
        );
        assert_eq!(
            codex_resume(
                &strings(&["exec", "exec", "--sandbox", "a\"\\\nb", "pre{prompt}", "{prompt}", "{prompt}"]),
                ID
            ),
            strings(&[
                "exec",
                "resume",
                "exec",
                "resume",
                "-c",
                "sandbox_mode=\"a\\\"\\\\\\nb\"",
                "pre{prompt}",
                ID,
                "{prompt}",
                ID,
                "{prompt}"
            ])
        );
        assert_eq!(
            codex_resume(&strings(&["codex", "--sandbox"]), ID),
            strings(&["codex", "-c", "sandbox_mode=undefined"])
        );
        assert!(codex_resume(&[], ID).is_empty());
    }

    #[tokio::test]
    async fn fresh_sessions_name_claude_up_front_and_leave_codex_to_be_found_later() {
        let t = Temp::new();
        let cfg = t.config();
        let r = run();
        let attempt = Attempt { fresh: false, note: Some("earlier attempt".into()) };
        let claude =
            session_for(&cfg, &t.0, &SessionEnv::default(), "claude", &r, &attempt, Level::Edit).await.unwrap();
        let id = claude.session.id.as_deref().unwrap();
        assert_eq!(uuid::Uuid::parse_str(id).unwrap().get_version_num(), 4);
        assert_eq!(claude.session.preset, Some(Preset::Claude));
        assert!(!claude.session.resumed);
        assert_eq!(claude.session.note.as_deref(), Some("earlier attempt"));
        assert_eq!(&claude.cmd[claude.cmd.len() - 2..], ["--session-id", id]);
        assert_eq!(claude.cwd, t.0.join("code"));
        let codex = t.plan(&cfg, "codex", &r, Level::Edit).await;
        assert_eq!(codex.cmd, cfg.agents[1].1);
        assert_eq!(codex.session.preset, Some(Preset::Codex));
        assert_eq!(codex.session.id, None);
        assert!(!codex.session.resumed);
        let chat = t.plan(&cfg, "claude", &r, Level::Chat).await;
        assert_eq!(&chat.cmd[..3], cfg.chat["claude"]);
        assert_eq!(chat.cwd, t.0.join("runs/test-run"));
    }

    #[tokio::test]
    async fn custom_commands_skip_resume_and_chat_refusals_happen_before_resolving_cwd() {
        let t = Temp::new();
        let cfg = t.config();
        let mut r = run();
        r.resume = Some(serde_json::json!({ "sessionId": ID, "live": true }));
        let attempt = Attempt { note: Some("ignored".into()), ..Attempt::default() };
        let custom =
            session_for(&cfg, &t.0, &SessionEnv::default(), "custom", &r, &attempt, Level::Edit).await.unwrap();
        assert_eq!(custom.cmd, cfg.agents[2].1);
        assert_eq!(custom.session.preset, None);
        assert_eq!(custom.session.id, None);
        assert_eq!(custom.session.note, None);
        assert!(!custom.session.resumed);
        r.cwd = Some(t.0.join("gone").to_string_lossy().into_owned());
        let e = session_for(&cfg, &t.0, &SessionEnv::default(), "custom", &r, &attempt, Level::Chat).await.unwrap_err();
        assert_eq!(e.to_string(), format!("this run may use the KRNL OS tools only, and custom has a command line of its own in {}, which cannot be held to that. Only the claude and codex presets take chat-only runs.", cfg.path.display()));
        assert!(!t.0.join("runs").exists());
        let e = session_for(&cfg, &t.0, &SessionEnv::default(), "claude", &r, &attempt, Level::Edit).await.unwrap_err();
        assert!(e.to_string().starts_with("working directory "));
    }

    #[tokio::test]
    async fn session_for_resumes_both_presets_and_drops_attempt_notes_on_success() {
        let t = Temp::new();
        let cfg = t.config();
        let cwd = t.0.join("code").to_string_lossy().into_owned();
        t.claude(ID, "{}");
        t.codex(ID, now_ms(), &cwd, PROMPT);
        let mut r = run();
        r.resume = Some(serde_json::json!({ "sessionId": ID, "cwd": cwd }));
        for agent in ["claude", "codex"] {
            let attempt = Attempt { note: Some("ignored".into()), ..Attempt::default() };
            let p = session_for(&cfg, &t.0, &SessionEnv::default(), agent, &r, &attempt, Level::Edit).await.unwrap();
            assert!(p.session.resumed);
            assert_eq!(p.session.id.as_deref(), Some(ID));
            assert_eq!(p.session.note, None);
            assert_eq!(p.cwd, t.0.join("code"));
            if agent == "claude" {
                assert_eq!(&p.cmd[p.cmd.len() - 2..], ["--resume", ID]);
            } else {
                assert_eq!(
                    p.cmd,
                    strings(&["codex", "exec", "resume", "-c", "sandbox_mode=\"workspace-write\"", ID, "{prompt}"])
                );
            }
        }
    }

    #[tokio::test]
    async fn session_for_keeps_the_refusal_order_and_exact_notes() {
        let t = Temp::new();
        let cfg = t.config();
        let cwd = t.0.join("code").to_string_lossy().into_owned();
        let mut r = run();
        let forbidden = "its conversation was in a directory this run cannot use; started a fresh one";
        for want in [
            serde_json::json!({ "sessionId": "short", "cwd": cwd }),
            serde_json::json!({ "sessionId": 42, "cwd": cwd }),
            serde_json::json!({ "sessionId": ID, "cwd": t.0.join("gone") }),
            serde_json::json!({ "sessionId": ID, "cwd": 42 }),
            serde_json::json!(true),
        ] {
            r.resume = Some(want);
            let p = t.plan(&cfg, "claude", &r, Level::Edit).await;
            assert!(!p.session.resumed);
            assert_eq!(p.session.note.as_deref(), Some(forbidden));
        }
        r.resume = Some(serde_json::json!({ "sessionId": ID, "cwd": cwd }));
        let p = t.plan(&cfg, "claude", &r, Level::Edit).await;
        assert_eq!(
            p.session.note.as_deref(),
            Some("its conversation is no longer on this device; started a fresh one")
        );
        t.claude(ID, "{}");
        let other = t.dir("code/other");
        r.resume = Some(serde_json::json!({ "sessionId": ID, "cwd": other }));
        r.cwd = Some(cwd);
        assert_eq!(t.plan(&cfg, "claude", &r, Level::Edit).await.session.note.as_deref(), Some(forbidden));
        r.cwd = Some(String::new());
        assert!(t.plan(&cfg, "claude", &r, Level::Edit).await.session.resumed);
    }

    #[tokio::test]
    async fn live_sessions_use_transcript_cwd_and_an_open_pid_overrides_a_bad_directory() {
        let t = Temp::new();
        let cfg = t.config();
        let cwd = t.0.join("code").to_string_lossy().into_owned();
        let mut r = run();
        r.resume = Some(serde_json::json!({ "sessionId": ID, "cwd": t.0.join("gone"), "live": "yes" }));
        let transcript = t.claude(ID, &serde_json::json!({ "cwd": cwd }).to_string());
        assert!(t.plan(&cfg, "claude", &r, Level::Edit).await.session.resumed);
        fs::write(&transcript, serde_json::json!({ "cwd": t.0.join("outside") }).to_string()).unwrap();
        t.write(&format!(".atlas/sessions/{}.json", std::process::id()), &serde_json::json!({ "id": ID }).to_string());
        let p = t.plan(&cfg, "claude", &r, Level::Edit).await;
        assert!(!p.session.resumed);
        assert_eq!(p.session.note.as_deref(), Some("its session is still open on this device; started a fresh one"));
        let attempt = Attempt { fresh: true, note: Some("fresh requested".into()) };
        let p = session_for(&cfg, &t.0, &SessionEnv::default(), "claude", &r, &attempt, Level::Edit).await.unwrap();
        assert!(!p.session.resumed);
        assert_eq!(p.session.note.as_deref(), Some("fresh requested"));
    }

    #[tokio::test]
    async fn live_sessions_need_the_transcript_even_if_the_hub_names_a_valid_directory() {
        let t = Temp::new();
        let cfg = t.config();
        let mut r = run();
        r.resume = Some(serde_json::json!({ "sessionId": ID, "cwd": t.0.join("code"), "live": true }));
        let p = t.plan(&cfg, "claude", &r, Level::Edit).await;
        assert_eq!(
            p.session.note.as_deref(),
            Some("its conversation was in a directory this run cannot use; started a fresh one")
        );
        t.codex(ID, now_ms(), &t.0.join("code").to_string_lossy(), PROMPT);
        assert!(t.plan(&cfg, "codex", &r, Level::Edit).await.session.resumed);
    }

    #[tokio::test]
    async fn chat_resumes_only_scratch_children_and_an_explicit_cwd_still_constrains_it() {
        let t = Temp::new();
        let cfg = t.config();
        let previous = t.dir("runs/previous");
        t.claude(ID, "{}");
        let mut r = run();
        r.resume = Some(serde_json::json!({ "sessionId": ID, "cwd": previous }));
        let p = t.plan(&cfg, "claude", &r, Level::Chat).await;
        assert!(p.session.resumed);
        assert_eq!(p.cwd, previous);
        r.cwd = Some("ignored-by-resolve-cwd".into());
        assert!(!t.plan(&cfg, "claude", &r, Level::Chat).await.session.resumed);
        r.cwd = None;
        r.resume = Some(serde_json::json!({ "sessionId": ID, "cwd": t.0.join("code") }));
        assert!(!t.plan(&cfg, "claude", &r, Level::Chat).await.session.resumed);
    }

    #[tokio::test]
    async fn falsy_resume_values_leave_the_attempt_note_alone() {
        let t = Temp::new();
        let cfg = t.config();
        let mut r = run();
        let attempt = Attempt { note: Some("unchanged".into()), ..Attempt::default() };
        for resume in [Value::Null, Value::Bool(false), serde_json::json!(0), serde_json::json!("")] {
            r.resume = Some(resume);
            let p = session_for(&cfg, &t.0, &SessionEnv::default(), "codex", &r, &attempt, Level::Edit).await.unwrap();
            assert!(!p.session.resumed);
            assert_eq!(p.session.note.as_deref(), Some("unchanged"));
        }
    }
}

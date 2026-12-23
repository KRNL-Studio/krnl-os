//! Every agent process on this machine, with what it belongs to: a session of this krnld, an app
//! or terminal it was started from, or a leftover that outlived its session. Agents are known by
//! their command line (`KINDS`), and a process inside an agent's tree counts towards that agent,
//! not as an agent of its own.

use std::collections::HashMap;
use std::path::Path;

use sysinfo::{Pid, ProcessRefreshKind, ProcessesToUpdate, System, UpdateKind};

use crate::protocol::{Agent, BelongsTo, Origin, SessionView, State};

/// One process, as a scan reads it.
#[derive(Debug, Clone, Default)]
pub struct Proc {
    pub pid: u32,
    pub parent: Option<u32>,
    pub cmd: Vec<String>,
    pub cwd: String,
    pub memory: u64,
    pub started_at: i64,
    /// `KRNL_SESSION` from its environment, set in every process a krnld session starts.
    pub session: Option<String>,
    /// `ATLAS_RUN_ID` from its environment, set by today's runner (atlas-runner.mjs).
    pub atlas_run: Option<String>,
}

/// Reads the processes on this machine. Keep one and call `scan` again: an agent's environment,
/// which does not change, is read once. Only agents' environments and folders are read.
pub struct Scanner {
    system: System,
}

impl Default for Scanner {
    fn default() -> Self {
        // sysinfo would otherwise keep a file open per process it has seen, up to half the
        // descriptors krnld may have, and a krnld out of descriptors cannot keep output.
        sysinfo::set_open_files_limit(0);
        Scanner { system: System::new() }
    }
}

impl Scanner {
    pub fn scan(&mut self) -> Vec<Proc> {
        let every = ProcessRefreshKind::nothing().with_cmd(UpdateKind::Always).with_memory();
        self.system.refresh_processes_specifics(ProcessesToUpdate::All, true, every);
        let mut procs: Vec<Proc> = self
            .system
            .processes()
            .values()
            .filter(|p| p.thread_kind().is_none())
            .map(|p| Proc {
                pid: p.pid().as_u32(),
                parent: p.parent().map(|q| q.as_u32()),
                cmd: p.cmd().iter().map(|a| a.to_string_lossy().into_owned()).collect(),
                memory: p.memory(),
                started_at: p.start_time() as i64 * 1000,
                ..Proc::default()
            })
            .collect();
        let agents: Vec<Pid> = procs.iter().filter(|p| kind_of(p).is_some()).map(|p| Pid::from_u32(p.pid)).collect();
        let more = every.with_cwd(UpdateKind::Always).with_environ(UpdateKind::OnlyIfNotSet);
        self.system.refresh_processes_specifics(ProcessesToUpdate::Some(&agents), false, more);
        for proc in procs.iter_mut().filter(|p| kind_of(p).is_some()) {
            let Some(p) = self.system.process(Pid::from_u32(proc.pid)) else { continue };
            let env = |name: &str| {
                let prefix = format!("{name}=");
                p.environ().iter().find_map(|e| e.to_str()?.strip_prefix(&prefix).map(String::from))
            };
            proc.cwd = p.cwd().map(|c| c.display().to_string()).unwrap_or_default();
            proc.session = env("KRNL_SESSION");
            proc.atlas_run = env("ATLAS_RUN_ID");
        }
        procs
    }
}

/// How one kind of agent is known.
struct Kind {
    kind: &'static str,
    label: &'static str,
    /// The app it runs inside, when the command line says so.
    app: Option<&'static str>,
    matches: fn(&Line) -> bool,
}

/// A command line: the program's own name, and the script it runs when the program is an
/// interpreter (`node .../codex.js`, `sh ./claude`).
struct Line {
    program: String,
    script: String,
    whole: String,
}

const INTERPRETERS: &[&str] = &["node", "bun", "deno", "sh", "bash", "zsh", "dash", "python", "python3"];

impl Line {
    fn of(cmd: &[String]) -> Line {
        let program = cmd.first().map(|p| file_name(p)).unwrap_or_default();
        let script = match INTERPRETERS.contains(&program.as_str()) {
            true => cmd.iter().skip(1).find(|a| !a.starts_with('-')).map(|a| file_name(a)).unwrap_or_default(),
            false => String::new(),
        };
        Line { program, script, whole: cmd.join(" ") }
    }

    fn runs(&self, name: &str) -> bool {
        self.program == name || [name, &format!("{name}.js"), &format!("{name}.mjs")].contains(&self.script.as_str())
    }
}

fn file_name(p: &str) -> String {
    Path::new(p).file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default()
}

/// Most specific first: the first kind that matches names the agent.
const KINDS: &[Kind] = &[
    Kind {
        kind: "claude",
        label: "Claude Code",
        app: Some("Claude desktop"),
        matches: |l| l.whole.contains("/.claude/remote/ccd-cli/") || l.whole.contains("/.config/Claude/claude-code/"),
    },
    Kind {
        kind: "claude",
        label: "Claude Code",
        app: None,
        matches: |l| {
            l.runs("claude")
                || l.whole.contains("/.local/share/claude/versions/")
                || l.whole.contains("/@anthropic-ai/claude-code/")
        },
    },
    Kind {
        kind: "codex",
        label: "Codex",
        app: Some("ChatGPT desktop"),
        matches: |l| l.whole.contains("/chatgpt/resources/codex"),
    },
    Kind {
        kind: "codex",
        label: "Codex",
        app: None,
        matches: |l| l.runs("codex") || l.whole.contains("/@openai/codex/"),
    },
    Kind { kind: "cursor", label: "Cursor agent", app: None, matches: |l| l.runs("cursor-agent") },
    Kind { kind: "gemini", label: "Gemini CLI", app: None, matches: |l| l.runs("gemini") },
    Kind { kind: "opencode", label: "OpenCode", app: None, matches: |l| l.runs("opencode") },
    Kind { kind: "aider", label: "Aider", app: None, matches: |l| l.runs("aider") },
];

/// Programs an agent a person started may run under, by program name, nearest ancestor first.
const HOSTS: &[(&str, &str)] = &[
    ("tmux", "tmux"),
    ("screen", "screen"),
    ("zellij", "zellij"),
    ("sshd", "ssh"),
    ("sshd-session", "ssh"),
    ("code", "VS Code"),
    ("cursor", "Cursor"),
    ("gnome-terminal-server", "Terminal"),
    ("ptyxis-agent", "Terminal"),
    ("kitty", "kitty"),
    ("alacritty", "Alacritty"),
    ("wezterm-gui", "WezTerm"),
    ("ghostty", "Ghostty"),
    ("iTerm2", "iTerm2"),
    ("Terminal", "Terminal"),
];

fn kind_of(p: &Proc) -> Option<&'static Kind> {
    let line = Line::of(&p.cmd);
    KINDS.iter().find(|k| (k.matches)(&line))
}

/// Some hosts rewrite their command line into one string (`sshd-session: rohan@pts/3`,
/// `tmux: server`), so the program is what comes before a colon or space.
fn host_of(p: &Proc) -> Option<&'static str> {
    let first = p.cmd.first().map(String::as_str).unwrap_or_default();
    let program = file_name(first.split([':', ' ']).next().unwrap_or_default());
    HOSTS.iter().find(|(name, _)| *name == program).map(|(_, host)| *host)
}

/// Whether agent `inner`, under agent `outer`, is part of it. A krnld session is a boundary: an
/// agent in a session is its own agent even when krnld itself runs under another one.
fn nested(inner: &Proc, outer: &Proc) -> bool {
    kind_of(outer).is_some() && inner.session == outer.session
}

/// The agents among `procs`, oldest first. `session` looks up a krnld session by id.
pub fn agents(procs: &[Proc], session: impl Fn(&str) -> Option<SessionView>) -> Vec<Agent> {
    let by_pid: HashMap<u32, &Proc> = procs.iter().map(|p| (p.pid, p)).collect();
    let mut children: HashMap<u32, Vec<u32>> = HashMap::new();
    for p in procs {
        if let Some(parent) = p.parent {
            children.entry(parent).or_default().push(p.pid);
        }
    }
    let ancestors = |p: &Proc| {
        let mut chain: Vec<&Proc> = Vec::new();
        let mut at = p.parent;
        while let Some(pid) = at {
            match by_pid.get(&pid) {
                Some(q) if chain.len() < 64 && q.pid != p.pid && !chain.iter().any(|c| c.pid == pid) => {
                    chain.push(q);
                    at = q.parent;
                }
                _ => break,
            }
        }
        chain
    };

    let mut out = Vec::new();
    for p in procs {
        let Some(kind) = kind_of(p) else { continue };
        let chain = ancestors(p);
        if chain.iter().any(|a| nested(p, a)) {
            continue;
        }
        let (mut memory, mut processes) = (0, 0);
        let mut stack = vec![p.pid];
        let mut seen = std::collections::HashSet::new();
        while let Some(pid) = stack.pop() {
            if !seen.insert(pid) {
                continue;
            }
            let Some(q) = by_pid.get(&pid) else { continue };
            if q.pid != p.pid && kind_of(q).is_some() && !nested(q, p) {
                continue;
            }
            memory += q.memory;
            processes += 1;
            stack.extend(children.get(&pid).into_iter().flatten());
        }
        let mut belongs = BelongsTo { app: kind.app.map(String::from), ..BelongsTo::default() };
        let origin = match p.session.as_deref() {
            Some(id) => {
                belongs.session = Some(id.to_string());
                match session(id) {
                    Some(view) => {
                        belongs.run = view.run.map(|r| r.id);
                        if view.state == State::Running {
                            Origin::Krnld
                        } else {
                            Origin::Leftover
                        }
                    }
                    None => Origin::Leftover,
                }
            }
            None => {
                if let Some(run) = &p.atlas_run {
                    belongs.run = Some(run.clone());
                    belongs.app.get_or_insert_with(|| "KRNL runner".into());
                }
                Origin::Other
            }
        };
        if origin == Origin::Other && belongs.app.is_none() {
            belongs.via = chain.iter().find_map(|a| host_of(a)).map(String::from);
        }
        out.push(Agent {
            pid: p.pid,
            kind: kind.kind.into(),
            label: kind.label.into(),
            cwd: p.cwd.clone(),
            started_at: p.started_at,
            memory,
            processes,
            belongs_to: belongs,
            origin,
        });
    }
    out.sort_by_key(|a| (a.started_at, a.pid));
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::{Kind as SessionKind, RunRef};

    fn proc(pid: u32, parent: u32, cmd: &str) -> Proc {
        Proc {
            pid,
            parent: Some(parent),
            cmd: cmd.split(' ').map(String::from).collect(),
            memory: 100,
            started_at: pid as i64,
            ..Proc::default()
        }
    }

    fn view(id: &str, state: State, run: Option<&str>) -> SessionView {
        SessionView {
            id: id.into(),
            title: String::new(),
            kind: SessionKind::Claude,
            run: run.map(|r| RunRef { id: r.into(), hub: "https://hub".into() }),
            key: None,
            cwd: String::new(),
            pid: None,
            state,
            exit: None,
            cols: 80,
            rows: 24,
            started_at: 0,
            ended_at: None,
            end: 0,
            viewers: 0,
        }
    }

    fn none(_: &str) -> Option<SessionView> {
        None
    }

    #[test]
    fn the_command_line_names_the_agent_and_its_app() {
        let procs = [
            proc(10, 1, "/home/r/.local/bin/claude remote-control --name ROG"),
            proc(11, 1, "/home/r/.claude/remote/ccd-cli/2.1.317 --output-format stream-json"),
            proc(12, 1, "/usr/lib/chatgpt/resources/codex app-server"),
            proc(13, 1, "/home/r/.local/bin/codex app-server"),
            proc(14, 1, "node /usr/lib/node_modules/@anthropic-ai/claude-code/cli.js"),
            proc(15, 1, "/bin/sh ./claude"),
            proc(16, 1, "vim claude"),
            proc(17, 1, "cat notes/codex.md"),
            proc(18, 1, "cursor-agent --print"),
        ];
        let found = agents(&procs, none);
        let got: Vec<_> = found.iter().map(|a| (a.pid, a.kind.as_str(), a.belongs_to.app.as_deref())).collect();
        assert_eq!(
            got,
            [
                (10, "claude", None),
                (11, "claude", Some("Claude desktop")),
                (12, "codex", Some("ChatGPT desktop")),
                (13, "codex", None),
                (14, "claude", None),
                (15, "claude", None),
                (18, "cursor", None),
            ]
        );
    }

    #[test]
    fn a_process_under_an_agent_counts_towards_it() {
        let procs = [
            proc(10, 1, "claude"),
            proc(11, 10, "node mcp-server.js"),
            proc(12, 11, "codex exec"),
            proc(13, 12, "bash -c ls"),
            proc(20, 1, "bash"),
        ];
        let found = agents(&procs, none);
        assert_eq!(found.len(), 1, "{found:?}");
        assert_eq!((found[0].pid, found[0].processes, found[0].memory), (10, 4, 400));
    }

    #[test]
    fn a_session_says_whether_its_agent_is_krnlds_or_left_over() {
        let mut ours = proc(10, 5, "claude");
        ours.session = Some("s_run".into());
        let mut left = proc(11, 1, "codex");
        left.session = Some("s_done".into());
        let mut gone = proc(12, 1, "claude");
        gone.session = Some("s_swept".into());
        let sessions = |id: &str| match id {
            "s_run" => Some(view(id, State::Running, Some("r_1"))),
            "s_done" => Some(view(id, State::Ended, None)),
            _ => None,
        };
        let found = agents(&[ours, left, gone], sessions);
        let got: Vec<_> = found.iter().map(|a| (a.pid, a.origin, a.belongs_to.run.as_deref())).collect();
        assert_eq!(got, [(10, Origin::Krnld, Some("r_1")), (11, Origin::Leftover, None), (12, Origin::Leftover, None)]);
        assert_eq!(found[0].belongs_to.session.as_deref(), Some("s_run"));
    }

    #[test]
    fn an_agent_a_person_started_names_its_terminal_or_todays_runner() {
        let tmux = proc(5, 1, "tmux: server");
        let shell = proc(6, 5, "-bash");
        let by_hand = proc(10, 6, "claude");
        let ssh = Proc { cmd: vec!["sshd-session: rohan@pts/3".into()], ..proc(7, 1, "") };
        let over_ssh = proc(11, 7, "codex");
        let mut runner = proc(12, 1, "claude -p go");
        runner.atlas_run = Some("r_9".into());
        let found = agents(&[tmux, shell, by_hand, ssh, over_ssh, runner], none);
        let got: Vec<_> = found
            .iter()
            .map(|a| {
                (a.pid, a.origin, a.belongs_to.via.as_deref(), a.belongs_to.app.as_deref(), a.belongs_to.run.as_deref())
            })
            .collect();
        assert_eq!(
            got,
            [
                (10, Origin::Other, Some("tmux"), None, None),
                (11, Origin::Other, Some("ssh"), None, None),
                (12, Origin::Other, None, Some("KRNL runner"), Some("r_9")),
            ]
        );
    }

    #[test]
    fn a_session_is_a_boundary_even_under_another_agent() {
        let outer = proc(10, 1, "claude");
        let krnld = proc(11, 10, "krnld serve");
        let shell = Proc { session: Some("s_1".into()), ..proc(12, 11, "bash") };
        let inner = Proc { session: Some("s_1".into()), ..proc(13, 12, "codex") };
        let sessions = |id: &str| Some(view(id, State::Running, None));
        let found = agents(&[outer, krnld, shell, inner], sessions);
        let got: Vec<_> = found.iter().map(|a| (a.pid, a.processes, a.origin)).collect();
        assert_eq!(got, [(10, 3, Origin::Other), (13, 1, Origin::Krnld)]);
    }

    #[test]
    fn a_parent_loop_in_a_racy_scan_still_ends() {
        let found = agents(&[proc(10, 11, "claude"), proc(11, 10, "bash")], none);
        let got: Vec<_> = found.iter().map(|a| (a.pid, a.processes)).collect();
        assert_eq!(got, [(10, 2)]);
    }
}

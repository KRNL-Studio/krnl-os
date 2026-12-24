//! The KRNL OS tools a run may use and the command lines of the built-in agents (TS:
//! `hub/public/agent/atlas-tools.mjs` SERVER, runTools, CODEX_REACH and runPresets).

/// What the device's MCP server is called to Claude Code and Codex, so they show "krnl-os: issue".
pub const SERVER: &str = "krnl-os";

/// The tools that read a file on the device (a path), to upload it. A chat run has neither (KOB-11).
const LOCAL_FILE_ACTIONS: &[&str] = &["board_image", "db_row_file"];

/// How far a run reaches: an edit run has a shell and files, a chat run the KRNL OS tools only.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum Level {
    #[default]
    Edit,
    Chat,
}

/// TS: atlas-tools.mjs runTools. The KRNL OS tools a run may use: all of them but the owner's
/// private history, and a chat run has none that read the device's files. Read from the catalogue
/// itself (krnl-mcp), so a new tool reaches every run.
pub fn run_tools(level: Level) -> Vec<&'static str> {
    // A run never reads History, and never deletes anything for good, a chat message included (the hub refuses it too).
    krnl_mcp::kit_tools()
        .iter()
        .filter(|t| !t.action.contains("history") && !matches!(t.action.as_str(), "delete_forever" | "delete_message"))
        .filter(|t| level == Level::Edit || !LOCAL_FILE_ACTIONS.contains(&t.action.as_str()))
        .map(|t| t.name.as_str())
        .collect()
}

/// The names of the tools a run is shown: a merged tool stands for its family (krnl-mcp).
pub fn shown_tools(level: Level) -> Vec<String> {
    let may = run_tools(level);
    let tools: Vec<_> = krnl_mcp::kit_tools().iter().filter(|t| may.contains(&t.name.as_str())).collect();
    krnl_mcp::shown(&tools, true, |_| Some(String::new())).into_iter().map(|t| t.name).collect()
}

/// Codex features that reach past the KRNL OS tools: a shell, code, a browser, the screen, apps,
/// plugins, other agents, images on disk. A chat run turns them all off. Given as config, which a
/// Codex that lacks one ignores.
pub const CODEX_REACH: &[&str] = &[
    "shell_tool",
    "unified_exec",
    "code_mode",
    "code_mode_host",
    "view_image",
    "image_generation",
    "browser_use",
    "browser_use_external",
    "browser_use_full_cdp_access",
    "in_app_browser",
    "in_app_local_automation",
    "computer_use",
    "apps",
    "plugins",
    "remote_plugin",
    "multi_agent",
    "multi_agent_v2",
    "skill_mcp_dependency_install",
    "workspace_dependencies",
    "worktrees",
    "tool_suggest",
    "memories",
];

/// TS: atlas-tools.mjs runPresets. The command line for a built-in agent. The KRNL OS MCP server
/// (`command args...`) is handed to the CLI for this run only; the run's token reaches it through
/// the environment, and the run's level as ATLAS_RUN_LEVEL. The kit's is `node atlas-mcp.mjs`;
/// krnld's is itself, `krnld mcp` (mcp.rs), so a run needs no Node kit.
pub struct RunPresets {
    pub command: String,
    pub args: Vec<String>,
    pub level: Level,
}

impl RunPresets {
    pub fn get(&self, preset: super::Preset, bin: &str) -> Vec<String> {
        match preset {
            super::Preset::Claude => self.claude(bin),
            super::Preset::Codex => self.codex(bin),
        }
    }

    pub fn claude(&self, bin: &str) -> Vec<String> {
        let chat = self.level == Level::Chat;
        let tools = format!("mcp__{SERVER}");
        let mut out: Vec<String> = vec![bin.into(), "-p".into(), "{prompt}".into()];
        if chat {
            out.extend(
                ["--tools", "", "--restricted", "--permission-mode", "dontAsk", "--allowedTools"].map(String::from),
            );
            out.push(tools);
        } else {
            out.extend(["--permission-mode", "acceptEdits", "--allowedTools"].map(String::from));
            out.push(tools);
            out.push("--settings".into());
            out.push(r#"{"sandbox":{"enabled":true,"autoAllowBashIfSandboxed":true}}"#.into());
        }
        out.push("--strict-mcp-config".into());
        out.push("--mcp-config".into());
        out.push(format!(
            r#"{{"mcpServers":{{"{SERVER}":{{"command":{},"args":{},"env":{{"ATLAS_AGENT":"{{agent}}"}}}}}}}}"#,
            json(&self.command),
            serde_json::Value::from(self.args.clone())
        ));
        out
    }

    pub fn codex(&self, bin: &str) -> Vec<String> {
        let chat = self.level == Level::Chat;
        let tools = shown_tools(self.level);
        let mut out: Vec<String> = vec![bin.into()];
        out.extend(["-a", "never", "exec", "--skip-git-repo-check", "--sandbox"].map(String::from));
        out.push(if chat { "read-only" } else { "workspace-write" }.into());
        if chat {
            out.extend(["--ignore-user-config", "-c", r#"web_search="disabled""#].map(String::from));
            for f in CODEX_REACH {
                out.push("-c".into());
                out.push(format!("features.{f}=false"));
            }
        }
        let config = [
            format!("mcp_servers.{SERVER}.enabled=true"),
            format!("mcp_servers.{SERVER}.command={}", json(&self.command)),
            format!("mcp_servers.{SERVER}.args={}", serde_json::Value::from(self.args.clone())),
            format!(
                r#"mcp_servers.{SERVER}.env_vars=["ATLAS_AGENT","ATLAS_URL","ATLAS_KEY","ATLAS_RUN_ID","ATLAS_RUN_TOKEN","ATLAS_RUN_LEVEL"]"#
            ),
            format!("mcp_servers.{SERVER}.enabled_tools={}", serde_json::Value::from(tools.clone())),
        ];
        for c in config {
            out.push("-c".into());
            out.push(c);
        }
        for t in tools {
            out.push("-c".into());
            out.push(format!(r#"mcp_servers.{SERVER}.tools.{t}.approval_mode="approve""#));
        }
        out.push("{prompt}".into());
        out
    }
}

/// TS: JSON.stringify of a string.
fn json(s: &str) -> String {
    serde_json::Value::from(s).to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::runner::Preset;

    #[test]
    fn a_run_never_has_history_or_deletes_for_good_and_a_chat_run_reads_no_files() {
        let edit = run_tools(Level::Edit);
        let chat = run_tools(Level::Chat);
        // All of the kit's tools but these four, and two more in a chat run.
        let all = krnl_mcp::kit_tools().len();
        assert_eq!((edit.len(), chat.len()), (all - 4, all - 6));
        for gone in ["search_history", "history_session", "delete_forever", "delete_message"] {
            assert!(!edit.contains(&gone), "{gone}");
        }
        assert!(edit.contains(&"board_image") && edit.contains(&"db_row_file"));
        assert!(!chat.contains(&"board_image") && !chat.contains(&"db_row_file"));
    }

    /// testdata/presets.json is what atlas-tools.mjs runPresets gives for these paths, so each command
    /// line is the TS one, argument for argument. hub/tests/agent-run-tools.test.ts writes it and fails
    /// when it is out of date.
    #[test]
    fn the_presets_are_atlas_tools_command_lines() {
        let golden: serde_json::Value = serde_json::from_str(include_str!("testdata/presets.json")).unwrap();
        for (level, name) in [(Level::Edit, "edit"), (Level::Chat, "chat")] {
            let p = RunPresets { command: "/usr/bin/node".into(), args: vec!["/k/atlas-mcp.mjs".into()], level };
            assert_eq!(serde_json::json!(p.get(Preset::Claude, "/usr/bin/claude")), golden[name]["claude"], "{name}");
            assert_eq!(serde_json::json!(p.get(Preset::Codex, "/usr/bin/codex")), golden[name]["codex"], "{name}");
        }
    }
}

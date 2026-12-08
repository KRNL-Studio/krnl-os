//! The KRNL OS tools a run may use and the command lines of the built-in agents (TS:
//! `hub/public/agent/atlas-tools.mjs` SERVER, runTools, CODEX_REACH and runPresets).

/// What the device's MCP server is called to Claude Code and Codex, so they show "krnl-os: issue".
pub const SERVER: &str = "krnl-os";

/// TS: atlas-tools.mjs createTools, each tool's name and the agent API action it calls, in the
/// catalogue's order.
const CATALOGUE: &[(&str, &str)] = &[
    ("db_list", "db_list"),
    ("db_templates", "db_templates"),
    ("db_property_update", "db_property_update"),
    ("db_property_remove", "db_property_remove"),
    ("db_properties_update", "db_properties_update"),
    ("db_properties_order", "db_properties_order"),
    ("db_property_convert", "db_property_convert"),
    ("db_property_convert_cancel", "db_property_convert_cancel"),
    ("db_row_file", "db_row_file"),
    ("db_row_files", "db_row_files"),
    ("db_form_save", "db_form_save"),
    ("db_form_delete", "db_form_delete"),
    ("db_view_save", "db_view_save"),
    ("db_view_delete", "db_view_delete"),
    ("db_template_save", "db_template_save"),
    ("db_template_duplicate", "db_template_duplicate"),
    ("db_template_delete", "db_template_delete"),
    ("db_templates_set", "db_templates_set"),
    ("db_forms", "db_forms"),
    ("db_schema", "db_schema"),
    ("db_query", "db_query"),
    ("db_rows_duplicate", "db_rows_duplicate"),
    ("db_rows_add", "db_rows_add"),
    ("db_import_sheet", "db_import_sheet"),
    ("db_rows_update", "db_rows_update"),
    ("db_row_page", "db_row_page"),
    ("db_row_move", "db_row_move"),
    ("db_row_comments", "db_row_comments"),
    ("db_row_comment", "db_row_comment"),
    ("db_row_comment_delete", "db_row_comment_delete"),
    ("db_create", "db_create"),
    ("db_property_add", "db_property_add"),
    ("db_update", "db_update"),
    ("checkin", "checkin"),
    ("done", "done"),
    ("post", "post"),
    ("messages", "messages"),
    ("thread", "thread"),
    ("resolve", "resolve"),
    ("delete_message", "delete_message"),
    ("message_edit", "message_edit"),
    ("issues", "issues"),
    ("issue", "issue"),
    ("issue_add", "issue_add"),
    ("issue_update", "issue_update"),
    ("issue_move", "issue_move"),
    ("issue_undo", "issue_undo"),
    ("issue_comment", "issue_comment"),
    ("issue_check", "issue_check"),
    ("review_add", "review_add"),
    ("review_list", "review_list"),
    ("work_queue", "work_queue"),
    ("work_result", "work_result"),
    ("projects", "projects"),
    ("workspace_update", "workspace_update"),
    ("project_update", "project_update"),
    ("project_add", "project_add"),
    ("members", "members"),
    ("invites", "invites"),
    ("invite_create", "invite_create"),
    ("invite_revoke", "invite_revoke"),
    ("member_role", "member_role"),
    ("member_access", "member_access"),
    ("member_remove", "member_remove"),
    ("devmode_sites", "devmode_sites"),
    ("devmode_site_save", "devmode_site_save"),
    ("devmode_site_remove", "devmode_site_remove"),
    ("github_status", "github_status"),
    ("github_repos", "github_repos"),
    ("github_link", "github_link"),
    ("github_unlink", "github_unlink"),
    ("github_automation", "github_automation"),
    ("github_no_repository", "github_no_repository"),
    ("github_dismiss_stray", "github_dismiss_stray"),
    ("github_import_issues", "github_import_issues"),
    ("github_proposals", "github_proposals"),
    ("release_status", "release_status"),
    ("release_products", "release_products"),
    ("release_enable", "release_enable"),
    ("release_unlink", "release_unlink"),
    ("release_drafts", "release_drafts"),
    ("release_capture", "release_capture"),
    ("release_feeds", "release_feeds"),
    ("release_feed_set", "release_feed_set"),
    ("release_feed_retry", "release_feed_retry"),
    ("github_proposals_decide", "github_proposals_decide"),
    ("folders", "folders"),
    ("folder_add", "folder_add"),
    ("folder_update", "folder_update"),
    ("folder_delete", "folder_delete"),
    ("folder_access", "folder_access"),
    ("file", "file"),
    ("channel_add", "channel_add"),
    ("channel_update", "channel_update"),
    ("mention_share", "mention_share"),
    ("docs", "docs"),
    ("doc_read", "doc_read"),
    ("doc_write", "doc_write"),
    ("boards", "boards"),
    ("board_read", "board_read"),
    ("board_comments", "board_comments"),
    ("board_comment", "board_comment"),
    ("board_comment_delete", "board_comment_delete"),
    ("board_create", "board_create"),
    ("board_add", "board_add"),
    ("board_edit", "board_edit"),
    ("board_image", "board_image"),
    ("board_update", "board_update"),
    ("search_history", "history_search"),
    ("history_session", "history_session"),
    ("knowledge_search", "knowledge_search"),
    ("knowledge_fetch", "knowledge_fetch"),
    ("docs_page", "docs_page"),
    ("docs_list", "docs_list"),
    ("docs_get", "docs_get"),
    ("docs_check", "docs_check"),
    ("stale_list", "stale_list"),
    ("facts_get", "facts_get"),
    ("facts_usage", "facts_usage"),
    ("doc_file_remove", "doc_file_remove"),
    ("doc_details", "doc_details"),
    ("doc_metadata", "doc_metadata"),
    ("doc_move", "doc_move"),
    ("doc_update", "doc_update"),
    ("delete_forever", "delete_forever"),
    ("archive", "archive"),
    ("doc_revisions", "doc_revisions"),
    ("doc_restore", "doc_restore"),
    ("knowledge_import", "knowledge_import"),
    ("knowledge_export", "knowledge_export"),
    ("file_read", "file_read"),
    ("summon", "summon"),
    ("runs", "runs"),
    ("run_cancel", "run_cancel"),
];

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
/// private history, and a chat run has none that read the device's files.
pub fn run_tools(level: Level) -> Vec<&'static str> {
    // A run never reads History, and never deletes anything for good, a chat message included (the hub refuses it too).
    CATALOGUE
        .iter()
        .filter(|(_, action)| !action.contains("history") && *action != "delete_forever" && *action != "delete_message")
        .filter(|(_, action)| level == Level::Edit || !LOCAL_FILE_ACTIONS.contains(action))
        .map(|(name, _)| *name)
        .collect()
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
        let tools = run_tools(self.level);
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
        assert_eq!((CATALOGUE.len(), edit.len(), chat.len()), (134, 130, 128));
        for gone in ["search_history", "history_session", "delete_forever", "delete_message"] {
            assert!(!edit.contains(&gone), "{gone}");
        }
        assert!(edit.contains(&"board_image") && edit.contains(&"db_row_file"));
        assert!(!chat.contains(&"board_image") && !chat.contains(&"db_row_file"));
    }

    /// testdata/presets.json is what atlas-tools.mjs runPresets gives for these paths (written by
    /// running it under Node), so each command line is the TS one, argument for argument.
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

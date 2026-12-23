//! What an AI may do, in the groups a person sets for each connection: Allow, Ask me or Off.
//!
//! `WRITES` is the one list of write actions. Each has one group, or none when it is the agent's own
//! upkeep (its check-in, its run) or About me, which has its own setting. It also says whether a personal connection is offered the action, so
//! the MCP lists, the calls it accepts and the gate cannot disagree. To add a write action, add a row
//! here: until then the gate refuses it, and a test in krnl-api names it.

use serde_json::{json, Map, Value};

/// A kind of change a person allows, is asked about, or turns off.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Group {
    Issues,
    Docs,
    Chat,
    Databases,
    Boards,
    Pages,
    Handoffs,
    Workspace,
    Agents,
    Delete,
}

/// What a connection may do in one group.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Setting {
    Allow,
    Ask,
    Off,
}

impl Group {
    pub const ALL: [Group; 10] = [
        Group::Issues,
        Group::Docs,
        Group::Chat,
        Group::Databases,
        Group::Boards,
        Group::Pages,
        Group::Handoffs,
        Group::Workspace,
        Group::Agents,
        Group::Delete,
    ];

    /// How the app and the store name it.
    pub fn key(self) -> &'static str {
        match self {
            Group::Issues => "issues",
            Group::Docs => "docs",
            Group::Chat => "chat",
            Group::Databases => "databases",
            Group::Boards => "boards",
            Group::Pages => "pages",
            Group::Handoffs => "handoffs",
            Group::Workspace => "workspace",
            Group::Agents => "agents",
            Group::Delete => "delete",
        }
    }

    /// How a person reads it.
    pub fn label(self) -> &'static str {
        match self {
            Group::Issues => "Issues",
            Group::Docs => "Docs",
            Group::Chat => "Chat",
            Group::Databases => "Databases",
            Group::Boards => "Canvases",
            Group::Pages => "App pages",
            Group::Handoffs => "Hand-offs",
            Group::Workspace => "Projects and settings",
            Group::Agents => "Start agents",
            Group::Delete => "Delete",
        }
    }

    pub fn from_key(key: &str) -> Option<Group> {
        Group::ALL.into_iter().find(|g| g.key() == key)
    }

    /// What a connection that may edit starts with, and what one from before this setting has.
    pub fn default_setting(self) -> Setting {
        match self {
            Group::Agents | Group::Delete => Setting::Ask,
            _ => Setting::Allow,
        }
    }
}

impl Setting {
    pub fn key(self) -> &'static str {
        match self {
            Setting::Allow => "allow",
            Setting::Ask => "ask",
            Setting::Off => "off",
        }
    }

    pub fn from_key(key: &str) -> Option<Setting> {
        [Setting::Allow, Setting::Ask, Setting::Off].into_iter().find(|s| s.key() == key)
    }
}

/// One connection's settings: the defaults, with what its owner changed laid over them.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Permissions(Vec<(Group, Setting)>);

impl Permissions {
    /// The `permissions` a connection's row holds. A setting it cannot read is Off, never Allow.
    pub fn stored(value: Option<&Value>) -> Permissions {
        let read = |v: &Value| v.as_str().and_then(Setting::from_key).unwrap_or(Setting::Off);
        let set = |g: Group| match value {
            None => None,
            Some(Value::Object(map)) => map.get(g.key()).map(read),
            Some(_) => Some(Setting::Off),
        };
        Permissions(Group::ALL.into_iter().filter_map(|g| Some((g, set(g)?))).collect())
    }

    pub fn of(&self, group: Group) -> Setting {
        self.0.iter().find(|(g, _)| *g == group).map_or(group.default_setting(), |(_, s)| *s)
    }

    /// The row's value with one group changed. It holds only what the person has set.
    pub fn with(&self, group: Group, setting: Setting) -> Value {
        let mut map: Map<String, Value> = self.0.iter().map(|(g, s)| (g.key().into(), json!(s.key()))).collect();
        map.insert(group.key().into(), json!(setting.key()));
        Value::Object(map)
    }

    /// What these settings give a space nobody has set them for: the stricter of each and its default, so
    /// a yes given in one space is never a yes in another. None when that is the defaults.
    pub fn elsewhere(&self) -> Option<Value> {
        let strict = |s: Setting| match s {
            Setting::Allow => 0,
            Setting::Ask => 1,
            Setting::Off => 2,
        };
        let kept: Map<String, Value> = Group::ALL
            .into_iter()
            .filter(|g| strict(self.of(*g)) > strict(g.default_setting()))
            .map(|g| (g.key().into(), json!(self.of(g).key())))
            .collect();
        (!kept.is_empty()).then_some(Value::Object(kept))
    }

    /// Each group with its setting, in the order a person reads them.
    pub fn listed(&self) -> Value {
        let row = |g: Group| json!({ "group": g.key(), "name": g.label(), "setting": self.of(g).key() });
        Value::Array(Group::ALL.into_iter().map(row).collect())
    }
}

/// One write action.
pub struct WriteAction {
    pub action: &'static str,
    /// None is what no connection is asked about: the agent's own upkeep, and About me.
    pub group: Option<Group>,
    /// Whether a person's own connection is offered it.
    pub personal: bool,
    /// What it does, after "wants to".
    pub does: &'static str,
}

const fn both(action: &'static str, group: Group, does: &'static str) -> WriteAction {
    WriteAction { action, group: Some(group), personal: true, does }
}

const fn agent(action: &'static str, group: Group, does: &'static str) -> WriteAction {
    WriteAction { action, group: Some(group), personal: false, does }
}

/// About me has a setting of its own, for all of a person's AIs at once (write, suggest or read), so no
/// connection asks for it a second time.
const fn about_me(action: &'static str) -> WriteAction {
    WriteAction { action, group: None, personal: true, does: "" }
}

const fn upkeep(action: &'static str) -> WriteAction {
    WriteAction { action, group: None, personal: false, does: "" }
}

pub const WRITES: &[WriteAction] = &[
    both("issue_add", Group::Issues, "file an issue"),
    both("issue_update", Group::Issues, "change an issue"),
    both("issue_move", Group::Issues, "move issues to another project or folder"),
    both("issue_undo", Group::Issues, "undo its change to several issues"),
    both("issue_comment", Group::Issues, "comment on an issue"),
    both("issue_check", Group::Issues, "tick an item on an issue"),
    agent("review_add", Group::Issues, "record a review of an issue"),
    agent("work_result", Group::Issues, "submit a queue job for review"),
    agent("github_import_issues", Group::Issues, "import issues from GitHub"),
    agent("github_proposals_decide", Group::Issues, "decide on links between pull requests and issues"),
    both("doc_write", Group::Docs, "write a document"),
    both("doc_metadata", Group::Docs, "change a document's details"),
    both("doc_move", Group::Docs, "move a document"),
    both("doc_restore", Group::Docs, "restore an earlier version of a document"),
    both("knowledge_import", Group::Docs, "import a document"),
    both("decision_write", Group::Docs, "save a decision"),
    agent("doc_update", Group::Docs, "rename, archive or restore a document"),
    agent("knowledge_restore", Group::Docs, "restore documents from an export"),
    both("post", Group::Chat, "post in chat"),
    agent("message_edit", Group::Chat, "edit its message"),
    agent("resolve", Group::Chat, "mark a question as answered"),
    agent("channel_add", Group::Chat, "make a channel"),
    agent("channel_update", Group::Chat, "change a channel"),
    both("db_create", Group::Databases, "make a database"),
    both("db_property_add", Group::Databases, "add a property to a database"),
    both("db_rows_add", Group::Databases, "add rows to a database"),
    both("db_rows_update", Group::Databases, "change rows in a database"),
    both("db_row_page", Group::Databases, "write a database row's page"),
    both("db_import_sheet", Group::Databases, "import a Google Sheet"),
    agent("db_query", Group::Databases, "store a database's calculated values"),
    agent("db_update", Group::Databases, "change a database"),
    agent("db_property_update", Group::Databases, "change a database property"),
    agent("db_properties_update", Group::Databases, "change several database properties"),
    agent("db_properties_order", Group::Databases, "reorder a database's properties"),
    agent("db_property_convert", Group::Databases, "change a database property's type"),
    agent("db_property_convert_cancel", Group::Databases, "stop changing a database property's type"),
    agent("db_rows_duplicate", Group::Databases, "copy database rows"),
    agent("db_row_move", Group::Databases, "move a database row"),
    agent("db_row_file", Group::Databases, "add a file to a database row"),
    agent("db_row_files", Group::Databases, "change the files on a database row"),
    agent("db_row_comment", Group::Databases, "comment on a database row"),
    agent("db_form_save", Group::Databases, "save a database form"),
    agent("db_view_save", Group::Databases, "save a database view"),
    agent("db_template_save", Group::Databases, "save a row template"),
    agent("db_template_duplicate", Group::Databases, "copy a row template"),
    agent("db_templates_set", Group::Databases, "set a database's row templates"),
    both("board_create", Group::Boards, "make a canvas"),
    both("board_add", Group::Boards, "add to a canvas"),
    both("board_edit", Group::Boards, "change a canvas"),
    agent("board_update", Group::Boards, "rename, archive or restore a canvas"),
    agent("board_image", Group::Boards, "add an image to a canvas"),
    agent("board_upload_url", Group::Boards, "upload an image for a canvas"),
    agent("board_comment", Group::Boards, "comment on a canvas"),
    both("ui_page_create", Group::Pages, "make an app page"),
    both("ui_page_update", Group::Pages, "change an app page"),
    both("ui_widget_save", Group::Pages, "save a widget"),
    both("template_install", Group::Pages, "install a page template"),
    both("handoff_write", Group::Handoffs, "leave a hand-off"),
    both("handoff_take", Group::Handoffs, "take a hand-off"),
    both("handoff_close", Group::Handoffs, "close a hand-off"),
    agent("project_add", Group::Workspace, "make a project"),
    agent("project_update", Group::Workspace, "change a project"),
    agent("folder_add", Group::Workspace, "make a folder"),
    agent("folder_update", Group::Workspace, "change a folder"),
    agent("folder_access", Group::Workspace, "change who a folder lets in"),
    agent("file", Group::Workspace, "file something in a folder"),
    agent("archive", Group::Workspace, "archive or restore several things"),
    agent("mention_share", Group::Workspace, "let someone into a channel"),
    agent("workspace_update", Group::Workspace, "rename the workspace"),
    agent("invite_create", Group::Workspace, "make an invite"),
    agent("member_role", Group::Workspace, "change someone's role"),
    agent("member_access", Group::Workspace, "change someone's access"),
    agent("devmode_site_save", Group::Workspace, "save a dev mode site"),
    agent("github_link", Group::Workspace, "connect a GitHub repository"),
    agent("github_automation", Group::Workspace, "change what GitHub moves"),
    agent("github_no_repository", Group::Workspace, "say a project has no repository"),
    agent("github_dismiss_stray", Group::Workspace, "say a repository is not for a project"),
    agent("release_enable", Group::Workspace, "connect a product's releases"),
    agent("release_capture", Group::Workspace, "record a change in a product's log"),
    agent("release_feed_set", Group::Workspace, "set a release feed"),
    agent("release_feed_retry", Group::Workspace, "retry a release feed"),
    agent("agent_wake_set", Group::Workspace, "set an agent's doorbell"),
    agent("agent_wake_clear", Group::Workspace, "remove an agent's doorbell"),
    both("summon", Group::Agents, "start an agent"),
    both("run_cancel", Group::Agents, "stop an agent's run"),
    both("delete_forever", Group::Delete, "delete something forever"),
    agent("delete_message", Group::Delete, "delete its message"),
    agent("doc_file_remove", Group::Delete, "remove a file from a document"),
    agent("folder_delete", Group::Delete, "delete a folder"),
    agent("db_property_remove", Group::Delete, "delete a database property"),
    agent("db_form_delete", Group::Delete, "delete a database form"),
    agent("db_view_delete", Group::Delete, "delete a database view"),
    agent("db_template_delete", Group::Delete, "delete a row template"),
    agent("db_row_comment_delete", Group::Delete, "delete a comment on a database row"),
    agent("board_comment_delete", Group::Delete, "delete a comment on a canvas"),
    agent("member_remove", Group::Delete, "remove someone from the workspace"),
    agent("invite_revoke", Group::Delete, "revoke an invite"),
    agent("devmode_site_remove", Group::Delete, "remove a dev mode site"),
    agent("github_unlink", Group::Delete, "disconnect a GitHub repository"),
    agent("release_unlink", Group::Delete, "disconnect a product's releases"),
    about_me("about_me_write"),
    upkeep("checkin"),
    upkeep("done"),
    upkeep("session_waiting"),
    upkeep("session_end"),
    upkeep("runner_poll"),
    upkeep("run_claim"),
    upkeep("run_update"),
];

/// Calls that can start an agent on the way: a mention, or an issue given to one. The run itself asks
/// (`Group::Agents`), wherever it starts; this list only tells the AI beforehand.
const CAN_START: &[&str] = &["post", "message_edit", "issue_add", "issue_update", "issue_comment"];

pub fn write_action(action: &str) -> Option<&'static WriteAction> {
    WRITES.iter().find(|w| w.action == action)
}

/// The groups this very call falls in, and the strictest setting among them counts. Three actions do more
/// with some arguments: a board edit that takes a card or part away, a new property type, which clears the
/// values that do not fit it, and an issue that makes its project.
pub fn groups_of_call(write: &WriteAction, args: &Value) -> Vec<Group> {
    let also = match write.action {
        "board_edit" => args["edits"]
            .as_array()
            .is_some_and(|edits| edits.iter().any(|e| matches!(e["op"].as_str(), Some("delete" | "remove_part"))))
            .then_some(Group::Delete),
        // A call with a cursor carries on the one that was allowed, and is refused when there is none.
        "db_property_convert" => args.get("cursor").is_none().then_some(Group::Delete),
        "issue_add" => {
            let makes = |v: &Value| v["create_project"] == json!(true);
            (makes(args) || args["issues"].as_array().is_some_and(|issues| issues.iter().any(makes)))
                .then_some(Group::Workspace)
        }
        _ => None,
    };
    also.into_iter().chain(write.group).collect()
}

/// What a tool's description adds for a connection that is asked about, or may not do, part of what the
/// tool does. None is a tool turned off, which is not listed at all.
pub fn listed_note(action: &str, permissions: &Permissions) -> Option<String> {
    let Some(write) = write_action(action) else { return Some(String::new()) };
    let Some(group) = write.group else { return Some(String::new()) };
    let mut note = match permissions.of(group) {
        Setting::Off => return None,
        Setting::Ask => {
            " The person is asked first: this answers with a request id, then approval waits for the answer."
        }
        Setting::Allow => "",
    }
    .to_owned();
    let mut part = |what: &str, group: Group| match permissions.of(group) {
        Setting::Allow => {}
        Setting::Ask => note.push_str(&format!(" {what} asks the person first, with a request id for approval.")),
        Setting::Off => note.push_str(&format!(" {what} is turned off.")),
    };
    if CAN_START.contains(&action) {
        part("Starting an agent with it", Group::Agents);
    }
    match action {
        "board_edit" => part("Taking a card or part away", Group::Delete),
        "db_property_convert" => part("Starting a conversion", Group::Delete),
        "issue_add" => part("Making a project with it", Group::Workspace),
        _ => {}
    }
    Some(note)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn each_write_action_is_listed_once_and_says_what_it_does() {
        let mut seen = std::collections::HashSet::new();
        for w in WRITES {
            assert!(seen.insert(w.action), "{} is listed twice", w.action);
            assert_eq!(w.group.is_none(), w.does.is_empty(), "{}", w.action);
        }
    }

    #[test]
    fn an_unset_connection_asks_before_deleting_and_starting_agents_and_allows_the_rest() {
        let unset = Permissions::stored(None);
        for g in Group::ALL {
            let asks = matches!(g, Group::Delete | Group::Agents);
            assert_eq!(unset.of(g), if asks { Setting::Ask } else { Setting::Allow }, "{}", g.key());
        }
    }

    #[test]
    fn a_change_keeps_the_other_settings_and_one_it_cannot_read_is_off() {
        let one = Permissions::stored(Some(&Permissions::default().with(Group::Docs, Setting::Off)));
        let two = Permissions::stored(Some(&one.with(Group::Delete, Setting::Allow)));
        assert_eq!((two.of(Group::Docs), two.of(Group::Delete)), (Setting::Off, Setting::Allow));
        assert_eq!(two.with(Group::Delete, Setting::Ask), json!({ "docs": "off", "delete": "ask" }));
        assert_eq!(Permissions::stored(Some(&json!({ "docs": "maybe" }))).of(Group::Docs), Setting::Off);
        assert_eq!(Permissions::stored(Some(&json!("allow"))).of(Group::Issues), Setting::Off);
    }

    #[test]
    fn what_was_set_in_one_space_only_ever_makes_another_stricter() {
        let set = json!({ "delete": "allow", "agents": "off", "docs": "ask", "chat": "allow" });
        let there = Permissions::stored(Some(&set)).elsewhere();
        assert_eq!(there, Some(json!({ "agents": "off", "docs": "ask" })));
        assert_eq!(Permissions::stored(Some(&json!({ "delete": "allow" }))).elsewhere(), None);
        let unreadable = Permissions::stored(Some(&json!("allow"))).elsewhere().unwrap();
        assert!(Group::ALL.into_iter().all(|g| unreadable[g.key()] == "off"));
    }

    #[test]
    fn a_tool_says_when_it_asks_and_one_turned_off_is_not_listed() {
        let unset = Permissions::default();
        assert_eq!(listed_note("doc_write", &unset).as_deref(), Some(""));
        assert_eq!(listed_note("issues", &unset).as_deref(), Some(""));
        assert!(listed_note("delete_forever", &unset).unwrap().contains("The person is asked first"));
        assert!(listed_note("post", &unset).unwrap().contains("Starting an agent with it asks the person first"));
        assert!(listed_note("board_edit", &unset).unwrap().contains("Taking a card or part away asks"));
        let off = Permissions::stored(Some(&unset.with(Group::Docs, Setting::Off)));
        assert_eq!(listed_note("doc_write", &off), None);
    }

    #[test]
    fn a_call_that_does_more_than_its_action_says_falls_in_that_group_as_well() {
        use Group::{Boards, Databases, Delete, Issues, Workspace};
        for (action, args, groups) in [
            ("board_edit", json!({"edits":[{"op":"text"},{"op":"move"}]}), vec![Boards]),
            ("board_edit", json!({"edits":[{"op":"text"},{"op":"delete"}]}), vec![Delete, Boards]),
            ("board_edit", json!({"edits":[{"op":"remove_part"}]}), vec![Delete, Boards]),
            ("db_property_convert", json!({"property":"A","batch_id":"b"}), vec![Delete, Databases]),
            ("db_property_convert", json!({"batch_id":"b","cursor":"c"}), vec![Databases]),
            ("issue_add", json!({"title":"A","create_project":false}), vec![Issues]),
            ("issue_add", json!({"title":"A","create_project":true}), vec![Workspace, Issues]),
            ("issue_add", json!({"issues":[{"title":"A","create_project":true}]}), vec![Workspace, Issues]),
            ("checkin", json!({}), vec![]),
        ] {
            assert_eq!(groups_of_call(write_action(action).unwrap(), &args), groups, "{action} {args}");
        }
    }
}

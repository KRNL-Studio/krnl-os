//! The tools: the device kit's catalog (hub/public/agent/atlas-tools.mjs `createTools()`, written to
//! `tools.json` by `catalog.mjs`), and the two catalogs hub/server/handler.ts serves over MCP, one for
//! agents and one for people connected with OAuth.

use std::sync::LazyLock;

use serde::Deserialize;
use serde_json::{json, Map, Value};

/// One tool (mcp.ts `McpTool`).
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Tool {
    pub name: String,
    /// Old names that still call this tool but are never listed (until 2027-01-31, approved by Rohit).
    #[serde(default)]
    pub aliases: Vec<String>,
    /// Arguments still accepted from older prompts but no longer listed.
    #[serde(default)]
    pub quiet: Vec<String>,
    pub description: String,
    pub input_schema: Value,
    pub action: String,
    pub read_only: bool,
    /// The properties of `input_schema` in the kit's order, which refusals list them in.
    #[serde(default)]
    pub property_order: Vec<String>,
}

impl Tool {
    /// mcp.ts `isNamed`: its own name, or an old one.
    pub fn is_named(&self, name: &str) -> bool {
        self.name == name || self.aliases.iter().any(|a| a == name)
    }

    fn properties(&self) -> Option<&Map<String, Value>> {
        self.input_schema.get("properties").and_then(Value::as_object)
    }

    /// As tools/list shows it: no action, read-only flag, old names or quiet arguments.
    pub fn listed(&self) -> Map<String, Value> {
        let mut m = Map::new();
        m.insert("name".into(), json!(self.name));
        m.insert("description".into(), json!(self.description));
        m.insert("inputSchema".into(), self.input_schema.clone());
        m
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Kit {
    tools: Vec<Tool>,
    local_file_actions: Vec<String>,
}

static KIT: LazyLock<Kit> =
    LazyLock::new(|| serde_json::from_str(include_str!("tools.json")).expect("tools.json is the kit's catalog"));

/// atlas-tools.mjs `createTools()`, with its default agent name.
pub fn kit_tools() -> &'static [Tool] {
    &KIT.tools
}

/// atlas-tools.mjs `findTool`: by its name, or by its old name.
pub fn find_tool<'t>(tools: &'t [Tool], name: &str) -> Option<&'t Tool> {
    tools.iter().find(|t| t.name == name).or_else(|| tools.iter().find(|t| t.aliases.iter().any(|a| a == name)))
}

/// atlas-tools.mjs `unknownArguments`: the arguments a call passes, in the order given, that its tool does
/// not define. `agent` is always allowed, because the remote catalog leaves it out while prompts written
/// for the device kit still send it. A schema that lists no properties takes any.
pub fn unknown_arguments<'k>(tool: &Tool, keys: impl IntoIterator<Item = &'k str>) -> Vec<String> {
    let Some(known) = tool.properties() else { return vec![] };
    keys.into_iter()
        .filter(|k| *k != "agent" && !known.contains_key(*k) && !tool.quiet.iter().any(|q| q == k))
        .map(str::to_owned)
        .collect()
}

/// atlas-tools.mjs `API_ONLY`: fields the agent API takes for an action beyond what its tool lists.
fn api_only(action: &str) -> &'static [&'static str] {
    match action {
        "board_image" => &["storageId"],
        "messages" => &["max_text"],
        "file_read" => &["docId"],
        "doc_read" | "doc_write" | "doc_restore" | "knowledge_import" | "knowledge_export" => &["workspaceId"],
        _ => &[],
    }
}

/// atlas-tools.mjs `unknownApiArguments`: the same for a call to the agent API.
pub fn unknown_api_arguments<'k>(tool: &Tool, keys: impl IntoIterator<Item = &'k str>) -> Vec<String> {
    let extra = api_only(&tool.action);
    unknown_arguments(tool, keys).into_iter().filter(|k| !extra.contains(&k.as_str())).collect()
}

/// atlas-tools.mjs `unknownArgumentsError`: names each one, and what the tool takes.
pub fn unknown_arguments_error(tool: &Tool, names: &[String]) -> String {
    let order: Vec<&str> = if tool.property_order.is_empty() {
        tool.properties().map(|p| p.keys().map(String::as_str).collect()).unwrap_or_default()
    } else {
        tool.property_order.iter().map(String::as_str).collect()
    };
    let takes: Vec<&str> = order.into_iter().filter(|k| *k != "agent").collect();
    let which: Vec<String> = names.iter().map(|n| format!("\"{n}\"")).collect();
    let tail = if takes.is_empty() {
        "It takes no arguments.".to_string()
    } else {
        format!("It takes: {}.", takes.join(", "))
    };
    format!("{} does not take {}. {tail}", tool.name, which.join(", "))
}

/// handler.ts `withoutAgentArg`: the remote catalogs name the caller by its key or connection.
fn without_agent_arg(tool: &Tool) -> Tool {
    let mut t = tool.clone();
    if let Some(p) = t.input_schema.get_mut("properties").and_then(Value::as_object_mut) {
        p.remove("agent");
    }
    let required: Vec<Value> = t
        .input_schema
        .get("required")
        .and_then(Value::as_array)
        .map(|r| r.iter().filter(|k| k.as_str() != Some("agent")).cloned().collect())
        .unwrap_or_default();
    if let Some(s) = t.input_schema.as_object_mut() {
        s.insert("required".into(), Value::Array(required));
    }
    t.property_order.retain(|k| k != "agent");
    t
}

const FORMULA: &str = " To filter, sort, group or total on a formula or rollup";

/// handler.ts `withoutPrepare`: a person's connection cannot store a query's formula and rollup values
/// (agentApi.ts remoteMember), so its db_query neither takes prepare nor suggests it.
fn without_prepare(tool: Tool) -> Tool {
    if tool.action != "db_query" {
        return tool;
    }
    let mut t = tool;
    if let Some(p) = t.input_schema.get_mut("properties").and_then(Value::as_object_mut) {
        p.remove("prepare");
    }
    t.property_order.retain(|k| k != "prepare");
    let before = t.description.split(FORMULA).next().unwrap_or_default().to_string();
    t.description =
        format!("{before}{FORMULA}, open a view with that filter in KRNL OS once, which stores those values.");
    t
}

/// handler.ts `KNOWLEDGE_PAIR`: the search and fetch ChatGPT's knowledge connectors and deep research call.
fn knowledge_pair() -> Vec<Tool> {
    let tool = |name: &str, description: &str, arg: &str| Tool {
        name: name.into(),
        aliases: vec![],
        quiet: vec![],
        description: description.into(),
        input_schema: json!({ "type": "object", "properties": { arg: { "type": "string" } }, "required": [arg] }),
        action: name.into(),
        read_only: true,
        property_order: vec![arg.into()],
    };
    vec![
        tool(
            "search",
            "Search the user's KRNL OS knowledge base (documents, database rows, chat, issues, boards). Returns result ids for fetch.",
            "query",
        ),
        tool("fetch", "Read the full text of one KRNL OS search result by its id.", "id"),
    ]
}

static AGENT: LazyLock<Vec<Tool>> = LazyLock::new(|| {
    let local = &KIT.local_file_actions;
    knowledge_pair()
        .into_iter()
        .chain(
            kit_tools()
                .iter()
                .filter(|t| !local.contains(&t.action) && !t.action.contains("history"))
                .map(without_agent_arg),
        )
        .collect()
});

static REMOTE: LazyLock<Vec<Tool>> = LazyLock::new(|| {
    knowledge_pair().into_iter().chain(kit_tools().iter().map(without_agent_arg).map(without_prepare)).collect()
});

/// handler.ts `agentTools()`: search and fetch and the kit's whole catalog, named by the key or the
/// connection instead of an `agent` argument. Not the uploads, which read a local file, nor the
/// owner's history.
pub fn agent_tools() -> &'static [Tool] {
    &AGENT
}

/// handler.ts `remoteTools()`: the catalog for a person's connection, before mcp.ts keeps what their
/// grant allows.
pub fn remote_tools() -> &'static [Tool] {
    &REMOTE
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tool(name: &str) -> &'static Tool {
        kit_tools().iter().find(|t| t.name == name).unwrap()
    }

    #[test]
    fn the_kit_catalog_names_each_tool_once_with_its_old_name_hidden() {
        let mut seen = std::collections::HashSet::new();
        for t in kit_tools() {
            assert!(seen.insert(t.name.as_str()), "{} is listed twice", t.name);
            assert_eq!(t.aliases, [format!("atlas_{}", t.name)]);
            let props: Vec<&String> = t.input_schema["properties"].as_object().unwrap().keys().collect();
            let mut order: Vec<&String> = t.property_order.iter().collect();
            order.sort();
            assert_eq!(props, order, "{}", t.name);
        }
        assert!(kit_tools().len() > 100);
    }

    #[test]
    fn refusals_name_the_arguments_in_the_order_sent_and_what_it_takes_in_the_kits_order() {
        let issues = tool("issues");
        let names = unknown_arguments(issues, ["label", "folderz", "agent", "sort"]);
        assert_eq!(names, ["folderz", "sort"]);
        assert_eq!(
            unknown_arguments_error(issues, &names),
            "issues does not take \"folderz\", \"sort\". It takes: project, folder, status, assignee, label, open, cursor."
        );
        assert_eq!(
            unknown_arguments_error(tool("members"), &["x".into()]),
            "members does not take \"x\". It takes no arguments."
        );
    }

    #[test]
    fn the_agent_api_takes_its_own_extra_fields() {
        assert!(unknown_api_arguments(tool("messages"), ["max_text"]).is_empty());
        assert_eq!(unknown_arguments(tool("messages"), ["max_text"]), ["max_text"]);
    }

    #[test]
    fn agents_get_no_history_or_local_files_and_no_agent_argument() {
        let names: Vec<&str> = agent_tools().iter().map(|t| t.name.as_str()).collect();
        assert_eq!(&names[..2], ["search", "fetch"]);
        for gone in ["history_search", "history_session", "board_image", "db_row_file"] {
            assert!(!names.contains(&gone), "{gone}");
        }
        for t in agent_tools() {
            assert!(t.input_schema["properties"].get("agent").is_none(), "{}", t.name);
            assert!(!t.property_order.iter().any(|k| k == "agent"), "{}", t.name);
        }
    }

    #[test]
    fn people_get_every_tool_and_a_db_query_that_does_not_prepare() {
        assert_eq!(remote_tools().len(), kit_tools().len() + 2);
        let q = remote_tools().iter().find(|t| t.action == "db_query").unwrap();
        assert!(q.input_schema["properties"].get("prepare").is_none());
        assert!(q.description.ends_with(
            " To filter, sort, group or total on a formula or rollup, open a view with that filter in KRNL OS once, which stores those values."
        ));
        assert_eq!(q.description.matches(FORMULA).count(), 1);
    }
}

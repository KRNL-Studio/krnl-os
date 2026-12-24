//! The merged tools (atlas-tools.mjs `families`): each stands for a family of tools, and one argument, `op` or
//! `what`, says which of them a call means. They keep the list an AI carries short.
//!
//! A call to one becomes the call to the tool behind it (`meant`) before anything is checked. So a person's
//! settings, a read-only connection, a run's limits and the arguments are judged as they always were, and nothing
//! gets through here that the tool itself would refuse. The tools of a family still answer to their own names. They
//! are only not listed.

use serde::Deserialize;
use serde_json::{json, Map, Value};

use crate::catalog::{merged_tools, Tool};

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Merged {
    pub name: String,
    pub description: String,
    /// The argument that says which tool a call means.
    pub arg: String,
    /// What a call that leaves it out means.
    pub fallback: Option<String>,
    /// It only reads. Such a family is apart from the one that writes, so an app that asks before a write does not
    /// ask before a read.
    pub read_only: bool,
    pub ops: Vec<Op>,
    pub properties: Map<String, Value>,
}

/// One thing a merged tool does.
#[derive(Clone, Debug, Deserialize)]
pub struct Op {
    pub op: String,
    /// The tool it calls.
    pub tool: String,
    /// The arguments it takes.
    pub takes: Vec<String>,
    /// Its line in the description.
    pub says: String,
}

/// A tool as a caller is shown it.
#[derive(Clone, Debug, PartialEq)]
pub struct Shown {
    pub name: String,
    pub description: String,
    pub input_schema: Value,
    /// The actions a call to it can come to.
    pub actions: Vec<String>,
    pub merged: bool,
    pub read_only: bool,
}

/// atlas-tools.mjs `listTools`: what a caller that may use `tools` is shown. A merged tool with the ops it may use
/// stands in the place of its family. With one op left there is nothing to choose, so that tool is listed itself.
/// `writes` is false for a connection that only reads. `note` is what the description of an action adds for this
/// caller, or None for a write it turned off. Reading is never turned off.
pub fn shown(tools: &[&Tool], writes: bool, note: impl Fn(&str) -> Option<String>) -> Vec<Shown> {
    let find = |name: &str| tools.iter().copied().find(|t| t.name == name);
    // Each family with the ops this caller may use: the tool behind the op, and its note.
    let families: Vec<Family> = merged_tools()
        .iter()
        .filter(|m| writes || m.read_only)
        .map(|m| {
            let behind = |o: &'static Op| {
                let tool = find(&o.tool)?;
                Some((o, tool, if m.read_only { String::new() } else { note(&tool.action)? }))
            };
            (m, m.ops.iter().filter_map(behind).collect())
        })
        .collect();
    let mut out: Vec<Shown> = vec![];
    for tool in tools {
        // A tool that reads and writes (db_row_page) is in two families.
        let its = || families.iter().filter(|(_, ops)| ops.iter().any(|(_, t, _)| t.name == tool.name));
        let in_a_family = merged_tools().iter().any(|m| m.ops.iter().any(|o| o.tool == tool.name));
        if !in_a_family || its().any(|(_, ops)| ops.len() == 1) {
            if let Some(note) = note(&tool.action) {
                out.push(Shown {
                    name: tool.name.clone(),
                    description: format!("{}{note}", tool.description),
                    input_schema: tool.input_schema.clone(),
                    actions: vec![tool.action.clone()],
                    merged: false,
                    read_only: tool.read_only,
                });
            }
        }
        for (m, ops) in its().filter(|(_, ops)| ops.len() > 1) {
            if !out.iter().any(|s| s.name == m.name) {
                out.push(listed_as(m, ops));
            }
        }
    }
    out
}

type Family<'t> = (&'static Merged, Vec<(&'static Op, &'t Tool, String)>);

/// atlas-tools.mjs `listedAs`.
fn listed_as(m: &Merged, ops: &[(&Op, &Tool, String)]) -> Shown {
    let mut description = m.description.clone();
    for (op, _, note) in ops {
        description.push_str(&format!("\n{}{note}", op.says));
    }
    let names: Vec<&str> = ops.iter().map(|(o, ..)| o.op.as_str()).collect();
    let takes = |o: &Op, name: &str| o.takes.iter().any(|t| t == name);
    let taken = m.properties.iter().filter(|(name, _)| ops.iter().any(|(o, ..)| takes(o, name)));
    let mut properties: Map<String, Value> = taken.map(|(k, v)| (k.clone(), v.clone())).collect();
    properties.insert(m.arg.clone(), json!({ "type": "string", "enum": names }));
    // A connection to all of a person's spaces names the space on every tool.
    if let Some(space) = ops.iter().find_map(|(_, t, _)| t.input_schema.pointer("/properties/space")) {
        properties.insert("space".into(), space.clone());
    }
    let mut required = vec![];
    if m.fallback.is_none() {
        required.push(m.arg.as_str());
    }
    if ops.iter().all(|(o, ..)| takes(o, "database")) {
        required.push("database");
    }
    Shown {
        name: m.name.clone(),
        description,
        input_schema: json!({ "type": "object", "properties": properties, "required": required }),
        actions: ops.iter().map(|(_, t, _)| t.action.clone()).collect(),
        merged: true,
        read_only: m.read_only,
    }
}

/// A call as the name and arguments of the tool that answers it.
pub type Call = (&'static str, Map<String, Value>);

/// atlas-tools.mjs `mergedCall`: the call a merged tool's call means, as the name and arguments of the tool behind
/// it, which `tools`, the ones the caller may use, may or may not have. None when `name` is no merged tool. An error
/// says how to put the call right.
pub fn meant(tools: &[&Tool], name: &str, args: &Map<String, Value>) -> Option<Result<Call, String>> {
    let m = merged_tools().iter().find(|m| m.name == name)?;
    let mut args = args.clone();
    let said = args.remove(&m.arg).unwrap_or_else(|| json!(m.fallback));
    let Some(op) = m.ops.iter().find(|o| said == json!(o.op)) else {
        let may = |o: &&Op| tools.iter().any(|t| t.name == o.tool);
        let ops: Vec<&str> = m.ops.iter().filter(may).map(|o| o.op.as_str()).collect();
        // A caller that may use none of it is told what it is told of any tool it does not have.
        let refused = || Err(format!("{name} needs {}, one of: {}.", m.arg, ops.join(", ")));
        return (!ops.is_empty()).then(refused);
    };
    // `agent` and `space` are for the tool behind it to take or refuse, as on every tool.
    let known = |k: &String| op.takes.contains(k) || k == "agent" || k == "space";
    let unknown: Vec<String> = args.keys().filter(|k| !known(k)).map(|k| format!("\"{k}\"")).collect();
    if !unknown.is_empty() {
        let (which, takes) = (unknown.join(", "), op.takes.join(", "));
        return Some(Err(format!("{name} with {} {} does not take {which}. It takes: {takes}.", m.arg, op.op)));
    }
    Some(Ok((&op.tool, args)))
}

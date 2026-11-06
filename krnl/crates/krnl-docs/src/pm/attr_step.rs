//! prosemirror-transform's attribute steps (prosemirror-transform 1.12, `src/attr_step.ts`):
//! `fromJSON` and `apply` of AttrStep and DocAttrStep.

use serde_json::Value;

use super::model::{js_value, Fragment, Node, PmError, PmResult};
use super::replace::Slice;
use super::step::{from_replace, position, StepResult};

/// The node's attributes with `attr` set to `value`, as today copies them into a new object. A
/// name the type does not have is set on that object and then dropped by `NodeType.create`.
fn with_attr(node: &Node, attr: &str, value: &Option<Value>) -> Vec<Option<Value>> {
    let mut attrs = node.attrs.to_vec();
    if let Some(i) = node.node_type().attr_index(attr) {
        attrs[i] = value.clone();
    }
    attrs
}

/// `json.attr`, which must be a string.
fn attr_name(json: &Value, step: &str) -> PmResult<String> {
    match json.get("attr") {
        Some(Value::String(s)) => Ok(s.clone()),
        _ => Err(PmError(format!("Invalid input for {step}.fromJSON"))),
    }
}

#[derive(Clone, Debug)]
pub struct AttrStep {
    pub pos: i64,
    pub attr: String,
    /// `None` is `undefined`: the step's JSON had no value.
    pub value: Option<Value>,
}

impl AttrStep {
    /// TS: attr_step.ts:46 AttrStep.fromJSON.
    pub fn from_json(json: &Value) -> PmResult<AttrStep> {
        let pos = position(json, "pos", "AttrStep")?;
        Ok(AttrStep { pos, attr: attr_name(json, "AttrStep")?, value: json.get("value").cloned().map(js_value) })
    }

    /// TS: attr_step.ts:19 apply.
    pub fn apply(&self, doc: &Node) -> StepResult {
        let Some(node) = doc.node_at(self.pos)? else {
            return Err(PmError("No node at attribute step's position".into()));
        };
        let attrs = with_attr(&node, &self.attr, &self.value);
        let updated = Node::create_from_attrs(node.ty, &attrs, Fragment::empty(), node.marks.to_vec())?;
        let open_end = if node.is_leaf() { 0 } else { 1 };
        from_replace(doc, self.pos, self.pos + 1, &Slice::new(Fragment::from_node(updated), 0, open_end))
    }
}

#[derive(Clone, Debug)]
pub struct DocAttrStep {
    pub attr: String,
    /// `None` is `undefined`: the step's JSON had no value.
    pub value: Option<Value>,
}

impl DocAttrStep {
    /// TS: attr_step.ts:91 DocAttrStep.fromJSON.
    pub fn from_json(json: &Value) -> PmResult<DocAttrStep> {
        Ok(DocAttrStep { attr: attr_name(json, "DocAttrStep")?, value: json.get("value").cloned().map(js_value) })
    }

    /// TS: attr_step.ts:67 apply: the document made again with the attribute set, unchecked.
    pub fn apply(&self, doc: &Node) -> StepResult {
        let attrs = with_attr(doc, &self.attr, &self.value);
        Node::create_from_attrs(doc.ty, &attrs, doc.content.clone(), doc.marks.to_vec())
    }
}

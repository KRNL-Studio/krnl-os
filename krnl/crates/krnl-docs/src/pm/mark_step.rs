//! prosemirror-transform's mark steps (prosemirror-transform 1.12, `src/mark_step.ts`): `fromJSON`
//! and `apply` of AddMarkStep, RemoveMarkStep, AddNodeMarkStep and RemoveNodeMarkStep.

use serde_json::Value;

use super::model::{Fragment, Mark, Node, PmError, PmResult};
use super::replace::Slice;
use super::step::{from_replace, position, StepResult};

/// TS: mark_step.ts:5 mapFragment: `f` applied to every inline node, with its parent.
fn map_fragment(fragment: &Fragment, f: &dyn Fn(&Node, &Node) -> Node, parent: &Node) -> Fragment {
    let mut mapped = Vec::with_capacity(fragment.child_count());
    for original in fragment.iter() {
        let mut child = original.clone();
        if child.content.size() > 0 {
            child = child.copy(map_fragment(&child.content, f, original));
        }
        if child.is_inline() {
            child = f(&child, parent);
        }
        mapped.push(child);
    }
    Fragment::from_array(mapped)
}

/// `schema.markFromJSON(json.mark)`.
fn mark_from_json(json: &Value) -> PmResult<Mark> {
    Mark::from_json(json.get("mark").unwrap_or(&Value::Null))
}

#[derive(Clone, Debug)]
pub struct AddMarkStep {
    pub from: i64,
    pub to: i64,
    pub mark: Mark,
}

impl AddMarkStep {
    /// TS: mark_step.ts:65 AddMarkStep.fromJSON.
    pub fn from_json(json: &Value) -> PmResult<AddMarkStep> {
        let (from, to) = (position(json, "from", "AddMarkStep")?, position(json, "to", "AddMarkStep")?);
        Ok(AddMarkStep { from, to, mark: mark_from_json(json)? })
    }

    /// TS: mark_step.ts:30 apply: the mark on every atom between `from` and `to` whose parent
    /// allows it.
    pub fn apply(&self, doc: &Node) -> StepResult {
        let old = doc.slice(self.from, self.to)?;
        let rfrom = doc.resolve(self.from)?;
        let parent = rfrom.node(rfrom.shared_depth(self.to)?)?;
        let mark = &self.mark;
        let content = map_fragment(
            &old.content,
            &|node, parent| {
                if !node.is_atom() || !parent.node_type().allows_mark_type(mark.ty) {
                    return node.clone();
                }
                node.mark(mark.add_to_set(&node.marks))
            },
            parent,
        );
        from_replace(doc, self.from, self.to, &Slice::new(content, old.open_start, old.open_end))
    }
}

#[derive(Clone, Debug)]
pub struct RemoveMarkStep {
    pub from: i64,
    pub to: i64,
    pub mark: Mark,
}

impl RemoveMarkStep {
    /// TS: mark_step.ts:121 RemoveMarkStep.fromJSON.
    pub fn from_json(json: &Value) -> PmResult<RemoveMarkStep> {
        let (from, to) = (position(json, "from", "RemoveMarkStep")?, position(json, "to", "RemoveMarkStep")?);
        Ok(RemoveMarkStep { from, to, mark: mark_from_json(json)? })
    }

    /// TS: mark_step.ts:88 apply.
    pub fn apply(&self, doc: &Node) -> StepResult {
        let old = doc.slice(self.from, self.to)?;
        let mark = &self.mark;
        let content = map_fragment(&old.content, &|node, _| node.mark(mark.remove_from_set(&node.marks)), doc);
        from_replace(doc, self.from, self.to, &Slice::new(content, old.open_start, old.open_end))
    }
}

/// TS: mark_step.ts:142 and 194: the node at `pos` made again with other marks, put in place of
/// its start (and open at its end, so its content stays).
fn remark_node(doc: &Node, pos: i64, marks: impl FnOnce(&[Mark]) -> Vec<Mark>) -> StepResult {
    let Some(node) = doc.node_at(pos)? else {
        return Err(PmError("No node at mark step's position".into()));
    };
    let updated = Node::create_from_attrs(node.ty, &node.attrs, Fragment::empty(), marks(&node.marks))?;
    let open_end = if node.is_leaf() { 0 } else { 1 };
    from_replace(doc, pos, pos + 1, &Slice::new(Fragment::from_node(updated), 0, open_end))
}

#[derive(Clone, Debug)]
pub struct AddNodeMarkStep {
    pub pos: i64,
    pub mark: Mark,
}

impl AddNodeMarkStep {
    /// TS: mark_step.ts:173 AddNodeMarkStep.fromJSON.
    pub fn from_json(json: &Value) -> PmResult<AddNodeMarkStep> {
        Ok(AddNodeMarkStep { pos: position(json, "pos", "AddNodeMarkStep")?, mark: mark_from_json(json)? })
    }

    /// TS: mark_step.ts:142 apply.
    pub fn apply(&self, doc: &Node) -> StepResult {
        remark_node(doc, self.pos, |marks| self.mark.add_to_set(marks))
    }
}

#[derive(Clone, Debug)]
pub struct RemoveNodeMarkStep {
    pub pos: i64,
    pub mark: Mark,
}

impl RemoveNodeMarkStep {
    /// TS: mark_step.ts:217 RemoveNodeMarkStep.fromJSON.
    pub fn from_json(json: &Value) -> PmResult<RemoveNodeMarkStep> {
        Ok(RemoveNodeMarkStep { pos: position(json, "pos", "RemoveNodeMarkStep")?, mark: mark_from_json(json)? })
    }

    /// TS: mark_step.ts:194 apply.
    pub fn apply(&self, doc: &Node) -> StepResult {
        remark_node(doc, self.pos, |marks| self.mark.remove_from_set(marks))
    }
}

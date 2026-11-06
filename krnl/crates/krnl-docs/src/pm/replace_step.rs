//! prosemirror-transform's `ReplaceStep` and `ReplaceAroundStep` (prosemirror-transform 1.12,
//! `src/replace_step.ts`): `fromJSON` and `apply`.

use serde_json::Value;

use super::model::{truthy, Node, PmError, PmResult};
use super::replace::Slice;
use super::step::{from_replace, position, StepResult};

fn fail<T>(message: &str) -> PmResult<T> {
    Err(PmError(message.into()))
}

/// Replaces `from..to` with a slice. With `structure`, it may not overwrite content.
#[derive(Clone, Debug)]
pub struct ReplaceStep {
    pub from: i64,
    pub to: i64,
    pub slice: Slice,
    pub structure: bool,
}

impl ReplaceStep {
    /// TS: replace_step.ts:73 ReplaceStep.fromJSON.
    pub fn from_json(json: &Value) -> PmResult<ReplaceStep> {
        let (from, to) = (position(json, "from", "ReplaceStep")?, position(json, "to", "ReplaceStep")?);
        Ok(ReplaceStep {
            from,
            to,
            slice: Slice::from_json(json.get("slice"))?,
            structure: truthy(json.get("structure")),
        })
    }

    /// TS: replace_step.ts:28 apply.
    pub fn apply(&self, doc: &Node) -> StepResult {
        if self.structure && content_between(doc, self.from, self.to)? {
            return fail("Structure replace would overwrite content");
        }
        from_replace(doc, self.from, self.to, &self.slice)
    }
}

/// Replaces `from..to` with a slice, keeping `gapFrom..gapTo` and putting it into the slice at
/// `insert`.
#[derive(Clone, Debug)]
pub struct ReplaceAroundStep {
    pub from: i64,
    pub to: i64,
    pub gap_from: i64,
    pub gap_to: i64,
    pub slice: Slice,
    pub insert: i64,
    pub structure: bool,
}

impl ReplaceAroundStep {
    /// TS: replace_step.ts:161 ReplaceAroundStep.fromJSON.
    pub fn from_json(json: &Value) -> PmResult<ReplaceAroundStep> {
        let at = |key| position(json, key, "ReplaceAroundStep");
        let (from, to, gap_from, gap_to, insert) =
            (at("from")?, at("to")?, at("gapFrom")?, at("gapTo")?, at("insert")?);
        Ok(ReplaceAroundStep {
            from,
            to,
            gap_from,
            gap_to,
            slice: Slice::from_json(json.get("slice"))?,
            insert,
            structure: truthy(json.get("structure")),
        })
    }

    /// TS: replace_step.ts:118 apply.
    pub fn apply(&self, doc: &Node) -> StepResult {
        if self.structure
            && (content_between(doc, self.from, self.gap_from)? || content_between(doc, self.gap_to, self.to)?)
        {
            return fail("Structure gap-replace would overwrite content");
        }
        let gap = doc.slice(self.gap_from, self.gap_to)?;
        if gap.open_start != 0 || gap.open_end != 0 {
            return fail("Gap is not a flat range");
        }
        let Some(inserted) = self.slice.insert_at(self.insert, &gap.content)? else {
            return fail("Content does not fit in gap");
        };
        from_replace(doc, self.from, self.to, &inserted)
    }
}

/// TS: replace_step.ts:172 contentBetween: whether anything but the ends of nodes lies between
/// `from` and `to`.
fn content_between(doc: &Node, from: i64, to: i64) -> PmResult<bool> {
    let rfrom = doc.resolve(from)?;
    let (mut dist, mut depth) = (to - from, rfrom.depth);
    while dist > 0 && depth > 0 && rfrom.index_after(depth)? == rfrom.node(depth)?.child_count() {
        depth -= 1;
        dist -= 1;
    }
    if dist > 0 {
        let mut next = rfrom.node(depth)?.maybe_child(rfrom.index_after(depth)?).cloned();
        while dist > 0 {
            match next {
                Some(node) if !node.is_leaf() => next = node.first_child().cloned(),
                _ => return Ok(true),
            }
            dist -= 1;
        }
    }
    Ok(false)
}

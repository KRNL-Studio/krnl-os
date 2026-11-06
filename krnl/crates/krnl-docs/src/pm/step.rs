//! prosemirror-transform's `Step` and `StepResult` (prosemirror-transform 1.12, `src/step.ts`): a step
//! read from its JSON, with today's registry of step types, and applied to a document. Only
//! `fromJSON` and `apply`: no step maps, inverting or merging.

use serde_json::Value;

use super::attr_step::{AttrStep, DocAttrStep};
use super::mark_step::{AddMarkStep, AddNodeMarkStep, RemoveMarkStep, RemoveNodeMarkStep};
use super::model::{js_string, truthy, whole_number, Node, PmError, PmResult};
use super::replace::Slice;
use super::replace_step::{ReplaceAroundStep, ReplaceStep};

#[derive(Clone, Debug)]
pub enum Step {
    Replace(ReplaceStep),
    ReplaceAround(ReplaceAroundStep),
    AddMark(AddMarkStep),
    RemoveMark(RemoveMarkStep),
    AddNodeMark(AddNodeMarkStep),
    RemoveNodeMark(RemoveNodeMarkStep),
    Attr(AttrStep),
    DocAttr(DocAttrStep),
}

/// TS: step.ts:71 StepResult: the document a step made, or why it failed. A failed result ends a
/// transform just as a thrown error does (Transform.step throws it), so both are an `Err`.
pub type StepResult = PmResult<Node>;

/// TS: step.ts:89 StepResult.fromReplace.
pub fn from_replace(doc: &Node, from: i64, to: i64, slice: &Slice) -> StepResult {
    doc.replace(from, to, slice)
}

/// `typeof json[key] == "number"`, which every step's fromJSON checks of its positions.
pub(crate) fn position(json: &Value, key: &str, step: &str) -> PmResult<i64> {
    match json.get(key) {
        Some(Value::Number(n)) => whole_number(n),
        _ => Err(PmError(format!("Invalid input for {step}.fromJSON"))),
    }
}

impl Step {
    /// TS: step.ts:50 Step.fromJSON. The step type is looked up as a property name
    /// (`stepsByID[json.stepType]`), so `["replace"]` names `replace` as it does today.
    pub fn from_json(json: &Value) -> PmResult<Step> {
        let step_type = json.get("stepType");
        if !truthy(Some(json)) || !truthy(step_type) {
            return Err(PmError("Invalid input for Step.fromJSON".into()));
        }
        // The registry each step module fills with Step.jsonID.
        match js_string(step_type).as_str() {
            "replace" => ReplaceStep::from_json(json).map(Step::Replace),
            "replaceAround" => ReplaceAroundStep::from_json(json).map(Step::ReplaceAround),
            "addMark" => AddMarkStep::from_json(json).map(Step::AddMark),
            "removeMark" => RemoveMarkStep::from_json(json).map(Step::RemoveMark),
            "addNodeMark" => AddNodeMarkStep::from_json(json).map(Step::AddNodeMark),
            "removeNodeMark" => RemoveNodeMarkStep::from_json(json).map(Step::RemoveNodeMark),
            "attr" => AttrStep::from_json(json).map(Step::Attr),
            "docAttr" => DocAttrStep::from_json(json).map(Step::DocAttr),
            other => Err(PmError(format!("No step type {other} defined"))),
        }
    }

    pub fn apply(&self, doc: &Node) -> StepResult {
        match self {
            Step::Replace(s) => s.apply(doc),
            Step::ReplaceAround(s) => s.apply(doc),
            Step::AddMark(s) => s.apply(doc),
            Step::RemoveMark(s) => s.apply(doc),
            Step::AddNodeMark(s) => s.apply(doc),
            Step::RemoveNodeMark(s) => s.apply(doc),
            Step::Attr(s) => s.apply(doc),
            Step::DocAttr(s) => s.apply(doc),
        }
    }
}

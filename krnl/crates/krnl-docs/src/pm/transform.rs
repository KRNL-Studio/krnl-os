//! prosemirror-transform's `Transform.step` (prosemirror-transform 1.12, `src/transform.ts`): steps
//! applied one after another to a document.

use super::model::{Node, PmResult};
use super::step::Step;

pub struct Transform {
    pub doc: Node,
}

impl Transform {
    pub fn new(doc: Node) -> Transform {
        Transform { doc }
    }

    /// TS: transform.ts:48 step: a step that fails throws, and the document stays as it was.
    pub fn step(&mut self, step: &Step) -> PmResult<()> {
        self.doc = step.apply(&self.doc)?;
        Ok(())
    }
}

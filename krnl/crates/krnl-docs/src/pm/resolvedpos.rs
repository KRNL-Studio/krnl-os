//! prosemirror-model's `ResolvedPos` (prosemirror-model 1.25, `src/resolvedpos.ts`): a position with
//! the nodes on the way down to it. Only the parts steps use.

use super::model::{Node, PmError, PmResult};

#[derive(Clone, Debug)]
pub struct ResolvedPos {
    /// The position that was resolved.
    pub pos: usize,
    /// For each level from the root: the node, the index into it, and the position of that child
    /// (today's `path`, three entries a level).
    path: Vec<(Node, usize, usize)>,
    /// The offset this position has into its parent node.
    pub parent_offset: usize,
    /// How many levels the parent node is below the root.
    pub depth: usize,
}

impl ResolvedPos {
    /// TS: resolvedpos.ts:218 ResolvedPos.resolve.
    pub fn resolve(doc: &Node, pos: i64) -> PmResult<ResolvedPos> {
        if pos < 0 || pos as usize > doc.content.size() {
            return Err(PmError(format!("Position {pos} out of range")));
        }
        let mut path = Vec::new();
        let (mut start, mut parent_offset) = (0, pos as usize);
        let mut node = doc.clone();
        loop {
            let (index, offset) = node.content.find_index(parent_offset)?;
            let rem = parent_offset - offset;
            path.push((node.clone(), index, start + offset));
            if rem == 0 {
                break;
            }
            // Inside the child at `index`, so there is one.
            node = node.child(index).clone();
            if node.is_text() {
                break;
            }
            parent_offset = rem - 1;
            start += offset + 1;
        }
        Ok(ResolvedPos { pos: pos as usize, depth: path.len() - 1, path, parent_offset })
    }

    /// A level of the path. Past this position's depth today reads `undefined`, which fails as soon
    /// as it is used (the callers that carry on past it use `index_at`).
    fn level(&self, depth: usize) -> PmResult<&(Node, usize, usize)> {
        self.path.get(depth).ok_or_else(|| PmError(format!("No depth {depth} at position {}", self.pos)))
    }

    /// The ancestor node at `depth`.
    pub fn node(&self, depth: usize) -> PmResult<&Node> {
        Ok(&self.level(depth)?.0)
    }

    /// The index into the ancestor at `depth`.
    pub fn index(&self, depth: usize) -> PmResult<usize> {
        Ok(self.level(depth)?.1)
    }

    /// `index(depth)` where today goes on with `undefined` past this position's depth.
    pub fn index_at(&self, depth: usize) -> Option<usize> {
        self.path.get(depth).map(|level| level.1)
    }

    /// The node the position points into.
    pub fn parent(&self) -> &Node {
        &self.path[self.depth].0
    }

    /// TS: resolvedpos.ts:56 indexAfter.
    pub fn index_after(&self, depth: usize) -> PmResult<usize> {
        Ok(self.index(depth)? + usize::from(!(depth == self.depth && self.text_offset() == 0)))
    }

    /// TS: resolvedpos.ts:63 start: where the content of the ancestor at `depth` starts.
    pub fn start(&self, depth: usize) -> PmResult<usize> {
        if depth == 0 {
            Ok(0)
        } else {
            Ok(self.level(depth - 1)?.2 + 1)
        }
    }

    /// TS: resolvedpos.ts:70 end: where the content of the ancestor at `depth` ends.
    pub fn end(&self, depth: usize) -> PmResult<usize> {
        Ok(self.start(depth)? + self.node(depth)?.content.size())
    }

    /// How far into a text node the position is, or 0 between nodes.
    pub fn text_offset(&self) -> usize {
        self.pos - self.path[self.depth].2
    }

    /// TS: resolvedpos.ts:100 nodeAfter: the node after the position, cut where it is in text.
    pub fn node_after(&self) -> PmResult<Option<Node>> {
        let (parent, index) = (self.parent(), self.path[self.depth].1);
        let Some(child) = parent.maybe_child(index) else { return Ok(None) };
        let d_off = self.text_offset();
        Ok(Some(if d_off > 0 { child.cut_node(d_off, None)? } else { child.clone() }))
    }

    /// TS: resolvedpos.ts:110 nodeBefore: the node before the position, cut where it is in text.
    pub fn node_before(&self) -> PmResult<Option<Node>> {
        let (parent, index) = (self.parent(), self.path[self.depth].1);
        let d_off = self.text_offset();
        if d_off > 0 {
            // Inside a text node, so there is one at `index`.
            return Ok(Some(parent.child(index).cut_node(0, Some(d_off))?));
        }
        Ok(index.checked_sub(1).map(|i| parent.child(i).clone()))
    }

    /// TS: resolvedpos.ts:173 sharedDepth: the deepest level whose node holds both this position
    /// and `pos`.
    pub fn shared_depth(&self, pos: i64) -> PmResult<usize> {
        for depth in (1..=self.depth).rev() {
            if self.start(depth)? as i64 <= pos && self.end(depth)? as i64 >= pos {
                return Ok(depth);
            }
        }
        Ok(0)
    }
}

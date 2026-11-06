//! prosemirror-model's `Slice` and `replace` (prosemirror-model 1.25, `src/replace.ts`): a piece cut
//! out of a document, open to some depth at each side, and putting one in place of a range.
//!
//! Open depths are whole numbers that may be negative, as JSON can give them. Where they take a
//! replacement past the depth of a position, today reads `undefined` there; most such reads fail at
//! once and are errors here, and the one that carries on (`add_range`) carries on here too.

use serde_json::Value;

use super::model::{compatible_content, truthy, valid_content, whole_number, Fragment, Node, PmError, PmResult};
use super::resolvedpos::ResolvedPos;

fn replace_error<T>(message: impl Into<String>) -> PmResult<T> {
    Err(PmError(message.into()))
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Slice {
    pub content: Fragment,
    pub open_start: i64,
    pub open_end: i64,
}

impl Slice {
    pub fn new(content: Fragment, open_start: i64, open_end: i64) -> Slice {
        Slice { content, open_start, open_end }
    }

    /// `Slice.empty`.
    pub fn empty() -> Slice {
        Slice::default()
    }

    /// TS: replace.ts:34 size: what the slice adds when inserted.
    pub fn size(&self) -> i64 {
        self.content.size() as i64 - self.open_start - self.open_end
    }

    /// TS: replace.ts:39 insertAt: `fragment` put into the slice at `pos`, or `None` where it does
    /// not fit.
    pub fn insert_at(&self, pos: i64, fragment: &Fragment) -> PmResult<Option<Slice>> {
        let content =
            insert_into(&self.content, pos + self.open_start, fragment, self.open_start + 1, self.open_end + 1, None)?;
        Ok(content.map(|content| Slice::new(content, self.open_start, self.open_end)))
    }

    /// TS: replace.ts:45 removeBetween.
    pub fn remove_between(&self, from: i64, to: i64) -> PmResult<Slice> {
        let content = remove_range(&self.content, from + self.open_start, to + self.open_start)?;
        Ok(Slice::new(content, self.open_start, self.open_end))
    }

    /// TS: replace.ts:69 Slice.fromJSON. `json.openStart || 0`: a missing or falsy open depth is 0.
    pub fn from_json(json: Option<&Value>) -> PmResult<Slice> {
        let Some(json) = json.filter(|j| truthy(Some(j))) else { return Ok(Slice::empty()) };
        let open = |key: &str| match json.get(key) {
            v if !truthy(v) => Ok(0),
            Some(Value::Number(n)) => whole_number(n),
            _ => replace_error("Invalid input for Slice.fromJSON"),
        };
        let (open_start, open_end) = (open("openStart")?, open("openEnd")?);
        Ok(Slice::new(Fragment::from_json(json.get("content"))?, open_start, open_end))
    }
}

/// A position in a fragment as today's `findIndex` takes it: a negative one is outside it.
fn find_index(content: &Fragment, pos: i64) -> PmResult<(usize, usize)> {
    if pos < 0 {
        return replace_error(format!("Position {pos} outside of fragment"));
    }
    content.find_index(pos as usize)
}

/// TS: replace.ts:90 removeRange.
fn remove_range(content: &Fragment, from: i64, to: i64) -> PmResult<Fragment> {
    let (index, offset) = find_index(content, from)?;
    let (index_to, offset_to) = find_index(content, to)?;
    let child = content.maybe_child(index);
    if offset as i64 == from || child.is_some_and(Node::is_text) {
        if offset_to as i64 != to && !content.maybe_child(index_to).is_some_and(Node::is_text) {
            return replace_error("Removing non-flat range");
        }
        return Ok(content.cut(0, Some(from as usize))?.append(&content.cut(to as usize, None)?));
    }
    if index != index_to {
        return replace_error("Removing non-flat range");
    }
    let child = child.expect("a child holds the range");
    let inner = remove_range(&child.content, from - offset as i64 - 1, to - offset as i64 - 1)?;
    Ok(content.replace_child(index, child.copy(inner)))
}

/// TS: replace.ts:101 insertInto.
fn insert_into(
    content: &Fragment,
    dist: i64,
    insert: &Fragment,
    open_start: i64,
    open_end: i64,
    parent: Option<&Node>,
) -> PmResult<Option<Fragment>> {
    let (index, offset) = find_index(content, dist)?;
    let child = content.maybe_child(index);
    match child {
        Some(child) if offset as i64 != dist && !child.is_text() => {
            let inner = insert_into(
                &child.content,
                dist - offset as i64 - 1,
                insert,
                if index == 0 { open_start - 1 } else { 0 },
                if index == content.child_count() - 1 { open_end - 1 } else { 0 },
                Some(child),
            )?;
            Ok(inner.map(|inner| content.replace_child(index, child.copy(inner))))
        }
        _ => {
            if let Some(parent) = parent {
                if open_start <= 0
                    && open_end <= 0
                    && !parent.can_replace(index, index, insert, 0, insert.child_count())?
                {
                    return Ok(None);
                }
            }
            let dist = dist as usize;
            Ok(Some(content.cut(0, Some(dist))?.append(insert).append(&content.cut(dist, None)?)))
        }
    }
}

/// TS: replace.ts:113 replace.
pub fn replace(from: &ResolvedPos, to: &ResolvedPos, slice: &Slice) -> PmResult<Node> {
    if slice.open_start > from.depth as i64 {
        return replace_error("Inserted content deeper than insertion position");
    }
    if from.depth as i64 - slice.open_start != to.depth as i64 - slice.open_end {
        return replace_error("Inconsistent open depths");
    }
    replace_outer(from, to, slice, 0)
}

/// TS: replace.ts:121 replaceOuter.
fn replace_outer(from: &ResolvedPos, to: &ResolvedPos, slice: &Slice, depth: usize) -> PmResult<Node> {
    // Past the depth of either position (which only negative open depths reach) today reads
    // `undefined` for a node there, and every way on from it fails.
    if depth > from.depth || depth > to.depth {
        return replace_error("Inserted content deeper than insertion position");
    }
    let (index, node) = (from.index(depth)?, from.node(depth)?);
    if index == to.index(depth)? && (depth as i64) < from.depth as i64 - slice.open_start {
        let inner = replace_outer(from, to, slice, depth + 1)?;
        Ok(node.copy(node.content.replace_child(index, inner)))
    } else if slice.content.size() == 0 {
        close(node, replace_two_way(from, to, depth)?)
    } else if slice.open_start == 0 && slice.open_end == 0 && from.depth == depth && to.depth == depth {
        // The simple, flat case.
        let (parent, content) = (from.parent(), &from.parent().content);
        let joined = content
            .cut(0, Some(from.parent_offset))?
            .append(&slice.content)
            .append(&content.cut(to.parent_offset, None)?);
        close(parent, joined)
    } else {
        let (start, end) = prepare_slice_for_replace(slice, from)?;
        close(node, replace_three_way(from, &start, &end, to, depth)?)
    }
}

/// TS: replace.ts:137 checkJoin.
fn check_join(main: &Node, sub: &Node) -> PmResult<()> {
    if !compatible_content(sub.ty, main.ty) {
        return replace_error(format!("Cannot join {} onto {}", sub.type_name(), main.type_name()));
    }
    Ok(())
}

/// TS: replace.ts:142 joinable.
fn joinable(before: &ResolvedPos, after: &ResolvedPos, depth: usize) -> PmResult<Node> {
    let node = before.node(depth)?;
    check_join(node, after.node(depth)?)?;
    Ok(node.clone())
}

/// TS: replace.ts:148 addNode: text joins the text before it when their marks are the same.
fn add_node(child: Node, target: &mut Vec<Node>) {
    match target.last_mut() {
        Some(last) if child.is_text() && child.same_markup(last) => {
            let text = format!("{}{}", last.text().unwrap_or(""), child.text().unwrap_or(""));
            *last = child.with_text(text);
        }
        _ => target.push(child),
    }
}

/// TS: replace.ts:156 addRange. Where `start` or `end` is not as deep as `depth`, today's index there
/// is `undefined` and its loop adds nothing, which is kept.
fn add_range(
    start: Option<&ResolvedPos>,
    end: Option<&ResolvedPos>,
    depth: usize,
    target: &mut Vec<Node>,
) -> PmResult<()> {
    let base = end.or(start).expect("a start or an end");
    let end_index = match end {
        Some(end) => end.index_at(depth),
        None => Some(base.node(depth)?.child_count()),
    };
    let mut start_index = Some(0);
    if let Some(start) = start {
        start_index = start.index_at(depth);
        if start.depth > depth {
            start_index = start_index.map(|i| i + 1);
        } else if start.text_offset() > 0 {
            if let Some(after) = start.node_after()? {
                add_node(after, target);
            }
            start_index = start_index.map(|i| i + 1);
        }
    }
    if let (Some(from), Some(to)) = (start_index, end_index) {
        let node = base.node(depth)?;
        for i in from..to {
            add_node(node.child(i).clone(), target);
        }
    }
    if let Some(end) = end {
        if end.depth == depth && end.text_offset() > 0 {
            if let Some(before) = end.node_before()? {
                add_node(before, target);
            }
        }
    }
    Ok(())
}

/// TS: replace.ts:173 close.
fn close(node: &Node, content: Fragment) -> PmResult<Node> {
    if !valid_content(node.ty, &content) {
        return replace_error(format!("Invalid content for node {}", node.type_name()));
    }
    Ok(node.copy(content))
}

/// TS: replace.ts:179 replaceThreeWay.
fn replace_three_way(
    from: &ResolvedPos,
    start: &ResolvedPos,
    end: &ResolvedPos,
    to: &ResolvedPos,
    depth: usize,
) -> PmResult<Fragment> {
    let open_start = if from.depth > depth { Some(joinable(from, start, depth + 1)?) } else { None };
    let open_end = if to.depth > depth { Some(joinable(end, to, depth + 1)?) } else { None };

    let mut content = Vec::new();
    add_range(None, Some(from), depth, &mut content)?;
    match (&open_start, &open_end) {
        (Some(open_start), Some(open_end)) if start.index(depth)? == end.index(depth)? => {
            check_join(open_start, open_end)?;
            add_node(close(open_start, replace_three_way(from, start, end, to, depth + 1)?)?, &mut content);
        }
        _ => {
            if let Some(open_start) = &open_start {
                add_node(close(open_start, replace_two_way(from, start, depth + 1)?)?, &mut content);
            }
            add_range(Some(start), Some(end), depth, &mut content)?;
            if let Some(open_end) = &open_end {
                add_node(close(open_end, replace_two_way(end, to, depth + 1)?)?, &mut content);
            }
        }
    }
    add_range(Some(to), None, depth, &mut content)?;
    Ok(Fragment::new(content))
}

/// TS: replace.ts:199 replaceTwoWay.
fn replace_two_way(from: &ResolvedPos, to: &ResolvedPos, depth: usize) -> PmResult<Fragment> {
    let mut content = Vec::new();
    add_range(None, Some(from), depth, &mut content)?;
    if from.depth > depth {
        let ty = joinable(from, to, depth + 1)?;
        add_node(close(&ty, replace_two_way(from, to, depth + 1)?)?, &mut content);
    }
    add_range(Some(to), None, depth, &mut content)?;
    Ok(Fragment::new(content))
}

/// TS: replace.ts:210 prepareSliceForReplace: the slice wrapped in copies of the nodes above
/// `along`, and its start and end resolved in that.
fn prepare_slice_for_replace(slice: &Slice, along: &ResolvedPos) -> PmResult<(ResolvedPos, ResolvedPos)> {
    // `replace` made sure the open start is no deeper than `along`; a negative one reaches past it.
    let extra = along.depth as i64 - slice.open_start;
    let parent = along.node(usize::try_from(extra).unwrap_or(usize::MAX))?;
    let extra = extra as usize;
    let mut node = parent.copy(slice.content.clone());
    for i in (0..extra).rev() {
        node = along.node(i)?.copy(Fragment::from_node(node));
    }
    let start = node.resolve(slice.open_start + extra as i64)?;
    let end = node.resolve(node.content.size() as i64 - slice.open_end - extra as i64)?;
    Ok((start, end))
}

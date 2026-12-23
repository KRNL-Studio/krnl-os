//! The smallest edit that turns a page into another.
//!
//! An AI writes a whole page at a time, and most of it is the page it read. Sent as one replacement of the whole
//! page, that edit throws out the caret, the undo history and any unsent typing of everyone who has it open. So
//! only what differs is replaced: a block that says the same keeps its place and its id, and a changed block
//! changes only the words that differ.

use std::collections::{HashMap, HashSet};
use std::hash::{DefaultHasher, Hash, Hasher};

use serde::Deserialize;
use serde_json::{json, Value};

use crate::pm::model::{Node, PmError, PmResult};
use crate::pm::step::Step;
use crate::pm::transform::Transform;

/// The most steps one edit is cut into. A page changed in more places than this is replaced whole.
const MAX_STEPS: usize = 200;
/// The most pairs of blocks compared by their words in one changed stretch.
const MAX_PAIRS: usize = 10_000;

/// One change, at a place in the page as it was. They are kept in page order and applied last first, so each
/// place still holds.
enum Change {
    Replace {
        from: usize,
        to: usize,
        nodes: Vec<Node>,
    },
    Attribute {
        pos: usize,
        name: String,
        value: Option<Value>,
    },
    /// Another kind of block round the same words: `to` counts the words as they are after the edit.
    Retype {
        from: usize,
        to: usize,
        node: Node,
    },
}

impl Change {
    fn step(&self) -> String {
        match self {
            Change::Replace { from, to, nodes } if nodes.is_empty() => {
                format!(r#"{{"stepType":"replace","from":{from},"to":{to}}}"#)
            }
            Change::Replace { from, to, nodes } => {
                let nodes = nodes.iter().map(Node::to_json_string).collect::<Vec<_>>().join(",");
                format!(r#"{{"stepType":"replace","from":{from},"to":{to},"slice":{{"content":[{nodes}]}}}}"#)
            }
            Change::Attribute { pos, name, value } => {
                let mut step = json!({ "stepType": "attr", "pos": pos, "attr": name });
                if let Some(value) = value {
                    step["value"] = value.clone();
                }
                step.to_string()
            }
            Change::Retype { from, to, node } => format!(
                r#"{{"stepType":"replaceAround","from":{from},"to":{to},"gapFrom":{},"gapTo":{},"insert":1,"slice":{{"content":[{}]}},"structure":true}}"#,
                from + 1,
                to - 1,
                node.to_json_string()
            ),
        }
    }
}

/// The steps that turn `old` into `new`, and the page they make. It says what `new` says; a block that was
/// already there keeps the id it had. With nothing to change there are no steps. `None` when the page changed in
/// too many places to be worth it.
pub fn smallest_edit(old: &Node, new: &Node) -> PmResult<Option<(Vec<String>, Node)>> {
    let mut diff = Diff { old_ids: ids(old), new_ids: ids(new), changes: Vec::new() };
    diff.node(old, new, None);
    if diff.changes.len() > MAX_STEPS {
        return Ok(None);
    }
    let mut transform = Transform::new(old.clone());
    let mut steps = Vec::with_capacity(diff.changes.len());
    for change in diff.changes.iter().rev() {
        let text = change.step();
        let mut de = serde_json::Deserializer::from_str(&text);
        de.disable_recursion_limit();
        let json = Value::deserialize(&mut de).map_err(|e| PmError(e.to_string()))?;
        if transform.step(&Step::from_json(&json)?).is_err() {
            return Ok(None);
        }
        steps.push(text);
    }
    Ok(same(&transform.doc, new).then_some((steps, transform.doc)))
}

/// Every block id in a page.
fn ids(doc: &Node) -> HashSet<String> {
    fn walk(node: &Node, found: &mut HashSet<String>) {
        found.extend(id(node).map(str::to_owned));
        node.content.iter().filter(|child| !child.is_text()).for_each(|child| walk(child, found));
    }
    let mut found = HashSet::new();
    walk(doc, &mut found);
    found
}

fn id(node: &Node) -> Option<&str> {
    node.attr("id").and_then(Value::as_str)
}

/// The attributes that differ, by place, without the id.
fn changed_attributes<'a>(old: &'a Node, new: &'a Node) -> impl Iterator<Item = usize> + 'a {
    let specs = &old.node_type().attrs;
    (0..specs.len()).filter(move |&i| specs[i].name != "id" && old.attrs[i] != new.attrs[i])
}

/// Whether two nodes say the same, whatever their ids.
fn same(a: &Node, b: &Node) -> bool {
    a.same_object(b)
        || (a.ty == b.ty
            && a.marks == b.marks
            && a.text() == b.text()
            && a.child_count() == b.child_count()
            && changed_attributes(a, b).next().is_none()
            && a.content.iter().zip(b.content.iter()).all(|(a, b)| same(a, b)))
}

/// Equal for nodes that are `same`.
fn print(node: &Node) -> u64 {
    fn walk(node: &Node, into: &mut DefaultHasher) {
        (node.type_name(), node.text(), node.child_count()).hash(into);
        for (spec, value) in node.node_type().attrs.iter().zip(node.attrs.iter()) {
            if spec.name != "id" {
                value.as_ref().map(Value::to_string).hash(into);
            }
        }
        node.content.iter().for_each(|child| walk(child, into));
    }
    let mut hasher = DefaultHasher::new();
    walk(node, &mut hasher);
    hasher.finish()
}

/// A block's own words, or a line's.
fn words(node: &Node) -> String {
    if node.is_textblock() {
        node.text_content()
    } else {
        node.first_child().map(words).unwrap_or_default()
    }
}

/// Whether two blocks are likely the same one, edited: the same kind, with at least half their words' letters
/// shared at the two ends.
fn alike(a: &Node, b: &Node) -> bool {
    if kind(a) != kind(b) {
        return false;
    }
    let (a, b) = (words(a).chars().collect::<Vec<_>>(), words(b).chars().collect::<Vec<_>>());
    let start = a.iter().zip(&b).take_while(|(a, b)| a == b).count();
    let end = a[start..].iter().rev().zip(b[start..].iter().rev()).take_while(|(a, b)| a == b).count();
    let longest = a.len().max(b.len());
    longest > 0 && (start + end) * 2 >= longest
}

/// What kind of block a container holds.
fn kind(node: &Node) -> (&'static str, Option<&'static str>) {
    (node.type_name(), node.first_child().filter(|child| !child.is_text()).map(Node::type_name))
}

struct Diff {
    old_ids: HashSet<String>,
    new_ids: HashSet<String>,
    changes: Vec<Change>,
}

impl Diff {
    /// Whether the two may stand for one block: the same id, or ids neither page has twice. A block keeps the id
    /// it had, so this is what stops an id from being used twice.
    fn may_pair(&self, old: &Node, new: &Node) -> bool {
        match (id(old), id(new)) {
            (Some(a), Some(b)) => a == b || (!self.new_ids.contains(a) && !self.old_ids.contains(b)),
            (a, b) => a == b,
        }
    }

    fn equal(&self, old: &Node, new: &Node) -> bool {
        self.may_pair(old, new) && same(old, new)
    }

    /// The nodes of a list that stand for the same thing in both, in order: those that are the same, those with
    /// the same id, then the likely edits between them.
    fn pairs(&self, old: &[Node], new: &[Node]) -> Vec<(usize, usize)> {
        let short = old.len().min(new.len());
        let head = (0..short).take_while(|&i| self.equal(&old[i], &new[i])).count();
        let tail = (1..=short - head).take_while(|&i| self.equal(&old[old.len() - i], &new[new.len() - i])).count();
        let mut pairs: Vec<(usize, usize)> = (0..head).map(|i| (i, i)).collect();
        let (old_end, new_end) = (old.len() - tail, new.len() - tail);
        for (from, to) in self.fixed(&old[head..old_end], &new[head..new_end]) {
            let (from, to) = (from + head, to + head);
            self.fill(old, new, &mut pairs, (from, to));
            pairs.push((from, to));
        }
        self.fill(old, new, &mut pairs, (old_end, new_end));
        pairs.extend((0..tail).map(|i| (old_end + i, new_end + i)));
        pairs
    }

    /// Pairs known by their id, or by what they say when only one says it, without the ones that moved.
    fn fixed(&self, old: &[Node], new: &[Node]) -> Vec<(usize, usize)> {
        let mut by_id = HashMap::new();
        let mut by_print: HashMap<u64, Option<usize>> = HashMap::new();
        for (i, node) in old.iter().enumerate() {
            id(node).map(|id| by_id.insert(id, i));
            by_print.entry(print(node)).and_modify(|at| *at = None).or_insert(Some(i));
        }
        let prints: Vec<u64> = new.iter().map(print).collect();
        let mut repeats: HashMap<u64, usize> = HashMap::new();
        prints.iter().for_each(|print| *repeats.entry(*print).or_default() += 1);
        let found = new.iter().enumerate().filter_map(|(to, node)| {
            let from = id(node).and_then(|id| by_id.get(id).copied()).or_else(|| {
                let from = (repeats[&prints[to]] == 1).then(|| by_print.get(&prints[to]).copied().flatten())??;
                self.equal(&old[from], node).then_some(from)
            })?;
            Some((from, to))
        });
        rising(found.collect())
    }

    /// Pairs in the stretch between the last pair and `end`: the same on from either side, then the likely edits.
    fn fill(&self, old: &[Node], new: &[Node], pairs: &mut Vec<(usize, usize)>, end: (usize, usize)) {
        let (mut from, mut to) = pairs.last().map_or((0, 0), |&(from, to)| (from + 1, to + 1));
        while from < end.0 && to < end.1 && self.equal(&old[from], &new[to]) {
            pairs.push((from, to));
            (from, to) = (from + 1, to + 1);
        }
        let (mut from_end, mut to_end) = end;
        while from < from_end && to < to_end && self.equal(&old[from_end - 1], &new[to_end - 1]) {
            (from_end, to_end) = (from_end - 1, to_end - 1);
        }
        let (left, right) = (&old[from..from_end], &new[to..to_end]);
        if let ([a], [b]) = (left, right) {
            if a.ty == b.ty && self.may_pair(a, b) {
                pairs.push((from, to));
            }
        } else if left.len() * right.len() <= MAX_PAIRS {
            let mut next = 0;
            for (i, a) in left.iter().enumerate() {
                if let Some(j) = (next..right.len()).find(|&j| self.may_pair(a, &right[j]) && alike(a, &right[j])) {
                    pairs.push((from + i, to + j));
                    next = j + 1;
                }
            }
        }
        pairs.extend((from_end..end.0).zip(to_end..end.1));
    }

    /// The changes that turn what is in one node, starting at `pos`, into what is in the other.
    fn children(&mut self, old: &Node, new: &Node, pos: usize) {
        let block = old.type_name() == "blockContainer";
        let (old, new) = (old.content.nodes(), new.content.nodes());
        let mut starts = Vec::with_capacity(old.len() + 1);
        starts.push(pos);
        old.iter().for_each(|node| starts.push(starts[starts.len() - 1] + node.node_size()));
        let (mut from, mut to) = (0, 0);
        // A block is its own line, then the blocks under it.
        let mut pairs =
            if block { (0..old.len().min(new.len())).map(|i| (i, i)).collect() } else { self.pairs(old, new) };
        pairs.push((old.len(), new.len()));
        for (i, j) in pairs {
            if from < i || to < j {
                self.changes.push(Change::Replace { from: starts[from], to: starts[i], nodes: new[to..j].to_vec() });
            }
            if i < old.len() {
                self.node(&old[i], &new[j], Some(starts[i]));
            }
            (from, to) = (i + 1, j + 1);
        }
    }

    /// The changes that turn one node, at `at`, into the other. The page itself has no place.
    fn node(&mut self, old: &Node, new: &Node, at: Option<usize>) {
        if same(old, new) {
            return;
        }
        let inside = at.map_or(0, |pos| pos + 1);
        if let Some(pos) = at {
            let words =
                old.is_textblock() && new.is_textblock() && old.node_type().mark_set == new.node_type().mark_set;
            if old.ty == new.ty && old.marks == new.marks {
                for i in changed_attributes(old, new) {
                    let name = old.node_type().attrs[i].name.to_string();
                    self.changes.push(Change::Attribute { pos, name, value: new.attrs[i].clone() });
                }
            } else if words && old.marks == new.marks {
                let to = pos + new.node_size();
                self.changes.push(Change::Retype { from: pos, to, node: new.copy(Default::default()) });
            } else {
                self.changes.push(Change::Replace { from: pos, to: pos + old.node_size(), nodes: vec![new.clone()] });
                return;
            }
        }
        if old.is_textblock() {
            self.line(old, new, inside);
        } else {
            self.children(old, new, inside);
        }
    }

    /// The one stretch of a line that differs.
    fn line(&mut self, old: &Node, new: &Node, pos: usize) {
        let (a, b) = (letters(old), letters(new));
        let start = a.iter().zip(&b).take_while(|(a, b)| a.0 == b.0).count();
        let end = a[start..].iter().rev().zip(b[start..].iter().rev()).take_while(|(a, b)| a.0 == b.0).count();
        if start + end == a.len() && a.len() == b.len() {
            return;
        }
        let before: usize = a[..start].iter().map(|(_, size)| size).sum();
        let after: usize = a[a.len() - end..].iter().map(|(_, size)| size).sum();
        // The cut is between whole letters, so it cannot fail.
        let nodes = new.content.cut(before, Some(new.content.size() - after)).map(|cut| cut.nodes().to_vec());
        self.changes.push(Change::Replace {
            from: pos + before,
            to: pos + old.content.size() - after,
            nodes: nodes.unwrap_or_default(),
        });
    }
}

#[derive(PartialEq)]
enum Letter<'a> {
    Text(char, &'a [crate::pm::model::Mark]),
    Node(&'a Node),
}

/// A line's letters and the things that stand among them, each with its size in the page.
fn letters(line: &Node) -> Vec<(Letter<'_>, usize)> {
    let mut found = Vec::with_capacity(line.content.size());
    for node in line.content.iter() {
        match node.text() {
            Some(text) => found.extend(text.chars().map(|c| (Letter::Text(c, &node.marks), c.len_utf16()))),
            None => found.push((Letter::Node(node), node.node_size())),
        }
    }
    found
}

/// The longest run of pairs that rises on both sides. `pairs` already rises on the second.
fn rising(pairs: Vec<(usize, usize)>) -> Vec<(usize, usize)> {
    let mut ends: Vec<usize> = Vec::new();
    let mut before = vec![None; pairs.len()];
    for (at, &(from, _)) in pairs.iter().enumerate() {
        let length = ends.partition_point(|&end| pairs[end].0 < from);
        before[at] = length.checked_sub(1).map(|i| ends[i]);
        if length == ends.len() {
            ends.push(at);
        } else {
            ends[length] = at;
        }
    }
    let mut kept = Vec::with_capacity(ends.len());
    let mut at = ends.last().copied();
    while let Some(i) = at {
        kept.push(pairs[i]);
        at = before[i];
    }
    kept.reverse();
    kept
}

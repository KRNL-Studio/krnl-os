//! prosemirror-model's `Node`, `Fragment` and `Mark` (prosemirror-model 1.25, `src/node.ts`,
//! `src/fragment.ts`, `src/mark.ts`): persistent trees whose children are shared, so a change copies
//! only the path to it. Positions and text lengths count UTF-16 units, as JavaScript strings do.

use std::fmt::Write as _;
use std::sync::Arc;

use serde_json::Value;

use super::replace::{replace, Slice};
use super::resolvedpos::ResolvedPos;
use super::schema::{schema, Attr, MarkTypeId, MatchId, NodeTypeId, Schema};

/// What `nodes_between` and `descendants` call: node, position, parent, index in the parent;
/// false skips the node's children.
pub type Visit<'a> = dyn FnMut(&Node, usize, Option<&Node>, usize) -> bool + 'a;

/// What prosemirror-model throws as a `RangeError` (and the few plain `Error`s on these paths).
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("{0}")]
pub struct PmError(pub String);

pub type PmResult<T> = Result<T, PmError>;

fn err<T>(message: impl Into<String>) -> PmResult<T> {
    Err(PmError(message.into()))
}

/// A node's or mark's attributes, one per attribute of its type, in the type's order. `None` is
/// `undefined`, which JSON leaves out.
pub type Attrs = Arc<[Option<Value>]>;

/// A JSON value as JavaScript holds it: every number is a double, so `1` and `1.0` are equal and an
/// integer past 2^53 is rounded as `JSON.parse` rounds it. Whole numbers below 2^53 are kept as
/// integers.
pub fn js_value(value: Value) -> Value {
    match value {
        Value::Number(n) => {
            let f = n.as_f64().unwrap_or(f64::NAN);
            if f.fract() == 0.0 && f.abs() < 9.007_199_254_740_992e15 {
                Value::from(f as i64)
            } else if n.is_f64() {
                Value::Number(n)
            } else {
                serde_json::Number::from_f64(f).map_or(Value::Null, Value::Number)
            }
        }
        Value::Array(items) => Value::Array(items.into_iter().map(js_value).collect()),
        Value::Object(map) => Value::Object(map.into_iter().map(|(k, v)| (k, js_value(v))).collect()),
        other => other,
    }
}

/// JavaScript truthiness of a JSON value (`undefined` is `None`).
pub fn truthy(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64().is_some_and(|n| n != 0.0 && !n.is_nan()),
        Some(Value::String(s)) => !s.is_empty(),
        Some(_) => true,
    }
}

/// JavaScript's `Number.prototype.toString()` for a finite number, which is how `JSON.stringify`
/// writes one: `1e+21`, `1.5e-7`, `0.000001`, `123456789012345680000`. TS: ECMA-262 Number::toString.
pub fn js_number(f: f64) -> String {
    if f == 0.0 {
        return "0".into();
    }
    if f < 0.0 {
        return format!("-{}", js_number(-f));
    }
    // Rust writes the shortest digits that read back as the same double, as JavaScript does.
    let exp = format!("{f:e}");
    let (mantissa, e) = exp.split_once('e').expect("an exponent");
    let digits: String = mantissa.chars().filter(|c| *c != '.').collect();
    let k = digits.len() as i64;
    let n = e.parse::<i64>().expect("a whole exponent") + 1;
    if k <= n && n <= 21 {
        format!("{digits}{}", "0".repeat((n - k) as usize))
    } else if 0 < n && n <= 21 {
        format!("{}.{}", &digits[..n as usize], &digits[n as usize..])
    } else if -6 < n && n <= 0 {
        format!("0.{}{digits}", "0".repeat((-n) as usize))
    } else {
        let rest = if k > 1 { format!(".{}", &digits[1..]) } else { String::new() };
        format!("{}{rest}e{}{}", &digits[..1], if n > 0 { "+" } else { "-" }, (n - 1).abs())
    }
}

/// A JSON number used as a position or an open depth. Today takes any number there, and a fraction
/// or a number past 2^53 can still make a document (see `tests/steps.rs`); only whole numbers are
/// taken here.
pub fn whole_number(n: &serde_json::Number) -> PmResult<i64> {
    let f = n.as_f64().unwrap_or(f64::NAN);
    if f.fract() == 0.0 && f.abs() <= 9_007_199_254_740_991.0 {
        Ok(f as i64)
    } else {
        err(format!("{f} is not a whole number"))
    }
}

/// The length of a string in UTF-16 units, as JavaScript's `length`.
pub fn len16(s: &str) -> usize {
    s.chars().map(char::len_utf16).sum()
}

/// The byte offset of UTF-16 offset `n` in `s`. An offset inside a surrogate pair (which a
/// JavaScript string can be cut at, leaving half a character) is refused.
pub fn byte_at16(s: &str, n: usize) -> PmResult<usize> {
    let mut units = 0;
    for (i, c) in s.char_indices() {
        if units == n {
            return Ok(i);
        }
        units += c.len_utf16();
        if units > n {
            return err("Position inside a character");
        }
    }
    if units == n {
        Ok(s.len())
    } else {
        err("Position outside of the text")
    }
}

/// `slice(from, to)` of a string, in UTF-16 units.
pub fn slice16(s: &str, from: usize, to: usize) -> PmResult<&str> {
    let (a, b) = (byte_at16(s, from)?, byte_at16(s, to)?);
    Ok(&s[a..b.max(a)])
}

/// TS: schema.ts computeAttrs and NodeType.computeAttrs. Every attribute in today's schema has a
/// default, so attributes that are not an object (or are missing) give the defaults.
pub fn compute_attrs(specs: &[Attr], value: Option<&Value>) -> PmResult<Attrs> {
    let given = |name: &str| -> Option<Value> {
        if !truthy(value) {
            return None;
        }
        value?.as_object()?.get(name).cloned().map(js_value)
    };
    let mut built = Vec::with_capacity(specs.len());
    for attr in specs {
        match given(&attr.name) {
            Some(v) => built.push(Some(v)),
            None if attr.has_default => built.push(attr.default.clone()),
            None => return err(format!("No value supplied for attribute {}", attr.name)),
        }
    }
    Ok(built.into())
}

/// Attributes as a JSON object, leaving out `undefined` ones, as `JSON.stringify` does.
pub fn attrs_json(specs: &[Attr], attrs: &[Option<Value>]) -> Value {
    Value::Object(specs.iter().zip(attrs.iter()).filter_map(|(a, v)| v.clone().map(|v| (a.name.clone(), v))).collect())
}

// ---------------------------------------------------------------- marks

#[derive(Clone, Debug)]
pub struct Mark {
    pub ty: MarkTypeId,
    pub attrs: Attrs,
}

impl PartialEq for Mark {
    /// `Mark.eq`: the same type and deeply equal attributes.
    fn eq(&self, other: &Mark) -> bool {
        self.ty == other.ty && self.attrs == other.attrs
    }
}

impl Mark {
    pub fn new(ty: MarkTypeId, attrs: Option<&Value>) -> PmResult<Mark> {
        Ok(Mark { ty, attrs: compute_attrs(&schema().mark(ty).attrs, attrs)? })
    }

    pub fn named(name: &str, attrs: Option<&Value>) -> PmResult<Mark> {
        match schema().mark_type(name) {
            Some(t) => Mark::new(t.id, attrs),
            None => err(format!("There is no mark type {name} in this schema")),
        }
    }

    pub fn name(&self) -> &'static str {
        &schema().mark(self.ty).name
    }

    /// The attribute named `name`, if the type has it and it is not `undefined`.
    pub fn attr(&self, name: &str) -> Option<&Value> {
        let i = schema().mark(self.ty).attr_index(name)?;
        self.attrs[i].as_ref()
    }

    pub fn attrs_json(&self) -> Value {
        attrs_json(&schema().mark(self.ty).attrs, &self.attrs)
    }

    /// TS: mark.ts Mark.addToSet.
    pub fn add_to_set(&self, set: &[Mark]) -> Vec<Mark> {
        let s = schema();
        let this = s.mark(self.ty);
        let mut copy: Option<Vec<Mark>> = None;
        let mut placed = false;
        for (i, other) in set.iter().enumerate() {
            if self == other {
                return set.to_vec();
            }
            if this.excludes(other.ty) {
                copy.get_or_insert_with(|| set[..i].to_vec());
            } else if s.mark(other.ty).excludes(self.ty) {
                return set.to_vec();
            } else {
                if !placed && s.mark(other.ty).rank > this.rank {
                    copy.get_or_insert_with(|| set[..i].to_vec()).push(self.clone());
                    placed = true;
                }
                if let Some(copy) = copy.as_mut() {
                    copy.push(other.clone());
                }
            }
        }
        let mut copy = copy.unwrap_or_else(|| set.to_vec());
        if !placed {
            copy.push(self.clone());
        }
        copy
    }

    /// TS: mark.ts Mark.removeFromSet.
    pub fn remove_from_set(&self, set: &[Mark]) -> Vec<Mark> {
        match set.iter().position(|m| m == self) {
            Some(i) => set[..i].iter().chain(&set[i + 1..]).cloned().collect(),
            None => set.to_vec(),
        }
    }

    pub fn is_in_set(&self, set: &[Mark]) -> bool {
        set.contains(self)
    }

    /// `Mark.setFrom`: sorted by rank, keeping the given order among equals.
    pub fn set_from(mut marks: Vec<Mark>) -> Vec<Mark> {
        let s = schema();
        marks.sort_by_key(|m| s.mark(m.ty).rank);
        marks
    }

    /// TS: mark.ts Mark.fromJSON.
    pub fn from_json(json: &Value) -> PmResult<Mark> {
        if !truthy(Some(json)) {
            return err("Invalid input for Mark.fromJSON");
        }
        let name = match json.get("type") {
            Some(Value::String(s)) => s.clone(),
            other => js_string(other),
        };
        Mark::named(&name, json.get("attrs"))
    }

    pub fn to_json(&self) -> Value {
        let mut obj = serde_json::Map::new();
        obj.insert("type".into(), Value::String(self.name().into()));
        if !self.attrs.is_empty() {
            obj.insert("attrs".into(), self.attrs_json());
        }
        Value::Object(obj)
    }

    fn write_json(&self, out: &mut String) {
        out.push_str("{\"type\":");
        write_str(out, self.name());
        let specs = &schema().mark(self.ty).attrs;
        if !specs.is_empty() {
            out.push_str(",\"attrs\":");
            write_attrs(out, specs, &self.attrs);
        }
        out.push('}');
    }
}

/// `Mark.sameSet`.
pub fn same_set(a: &[Mark], b: &[Mark]) -> bool {
    a == b
}

/// JavaScript's `String(value)`, which is how a value becomes a property name: today looks a step,
/// node or mark type up as `stepsByID[json.stepType]`, so `["replace"]` names `replace`.
pub fn js_string(value: Option<&Value>) -> String {
    match value {
        None => "undefined".into(),
        Some(Value::Null) => "null".into(),
        Some(Value::Bool(b)) => b.to_string(),
        Some(Value::Number(n)) => js_number(n.as_f64().unwrap_or(0.0)),
        Some(Value::String(s)) => s.clone(),
        // Array.prototype.join: `null` items are empty.
        Some(Value::Array(items)) => items
            .iter()
            .map(|item| if item.is_null() { String::new() } else { js_string(Some(item)) })
            .collect::<Vec<_>>()
            .join(","),
        Some(Value::Object(_)) => "[object Object]".into(),
    }
}

// ---------------------------------------------------------------- fragments

#[derive(Clone, Debug, Default)]
pub struct Fragment {
    nodes: Arc<Vec<Node>>,
    size: usize,
    /// The most `Node::nesting` of its nodes. Not today's: kept so a page's nesting needs no walk.
    nesting: usize,
}

impl PartialEq for Fragment {
    /// `Fragment.eq`.
    fn eq(&self, other: &Fragment) -> bool {
        Arc::ptr_eq(&self.nodes, &other.nodes) || self.nodes == other.nodes
    }
}

impl Fragment {
    pub fn empty() -> Fragment {
        Fragment::default()
    }

    /// A fragment of exactly these nodes, without joining text (`new Fragment(content)`).
    pub fn new(nodes: Vec<Node>) -> Fragment {
        let size = nodes.iter().map(Node::node_size).sum();
        Fragment::sized(nodes, size)
    }

    /// `new Fragment(content, size)`.
    fn sized(nodes: Vec<Node>, size: usize) -> Fragment {
        let nesting = nodes.iter().map(Node::nesting).max().unwrap_or(0);
        Fragment { nodes: Arc::new(nodes), size, nesting }
    }

    /// `Fragment.from(node)`: a fragment of one node.
    pub fn from_node(node: Node) -> Fragment {
        Fragment::new(vec![node])
    }

    /// TS: fragment.ts Fragment.fromArray: adjacent text nodes with the same marks are joined.
    pub fn from_array(nodes: Vec<Node>) -> Fragment {
        let mut joined: Vec<Node> = Vec::with_capacity(nodes.len());
        for node in nodes {
            match joined.last_mut() {
                Some(last) if node.is_text() && last.same_markup(&node) => {
                    let text = format!("{}{}", last.text().unwrap(), node.text().unwrap());
                    *last = node.with_text(text);
                }
                _ => joined.push(node),
            }
        }
        Fragment::new(joined)
    }

    pub fn size(&self) -> usize {
        self.size
    }
    pub fn child_count(&self) -> usize {
        self.nodes.len()
    }
    pub fn child(&self, i: usize) -> &Node {
        &self.nodes[i]
    }
    pub fn maybe_child(&self, i: usize) -> Option<&Node> {
        self.nodes.get(i)
    }
    pub fn first_child(&self) -> Option<&Node> {
        self.nodes.first()
    }
    pub fn last_child(&self) -> Option<&Node> {
        self.nodes.last()
    }
    pub fn nodes(&self) -> &[Node] {
        &self.nodes
    }
    pub fn iter(&self) -> std::slice::Iter<'_, Node> {
        self.nodes.iter()
    }

    /// TS: fragment.ts Fragment.append.
    pub fn append(&self, other: &Fragment) -> Fragment {
        if other.size == 0 {
            return self.clone();
        }
        if self.size == 0 {
            return other.clone();
        }
        let mut content = self.nodes.to_vec();
        let mut rest = other.nodes.iter();
        let (last, first) = (content.last().unwrap(), other.nodes.first().unwrap());
        if last.is_text() && last.same_markup(first) {
            let text = format!("{}{}", last.text().unwrap(), first.text().unwrap());
            let joined = last.with_text(text);
            *content.last_mut().unwrap() = joined;
            rest.next();
        }
        content.extend(rest.cloned());
        Fragment::sized(content, self.size + other.size)
    }

    /// TS: fragment.ts Fragment.cut.
    pub fn cut(&self, from: usize, to: Option<usize>) -> PmResult<Fragment> {
        let to = to.unwrap_or(self.size);
        if from == 0 && to == self.size {
            return Ok(self.clone());
        }
        let mut result = Vec::new();
        if to > from {
            let mut pos = 0;
            for child in self.nodes.iter() {
                if pos >= to {
                    break;
                }
                let end = pos + child.node_size();
                if end > from {
                    let child = if pos < from || end > to {
                        if child.is_text() {
                            child.cut_text(from.saturating_sub(pos), (to - pos).min(child.text_len()))?
                        } else {
                            child.cut(from.saturating_sub(pos + 1), Some((to - pos - 1).min(child.content.size)))?
                        }
                    } else {
                        child.clone()
                    };
                    result.push(child);
                }
                pos = end;
            }
        }
        Ok(Fragment::new(result))
    }

    /// TS: fragment.ts Fragment.cutByIndex.
    pub fn cut_by_index(&self, from: usize, to: usize) -> Fragment {
        if from == to {
            return Fragment::empty();
        }
        if from == 0 && to == self.nodes.len() {
            return self.clone();
        }
        Fragment::new(self.nodes[from..to].to_vec())
    }

    /// TS: fragment.ts Fragment.replaceChild.
    pub fn replace_child(&self, index: usize, node: Node) -> Fragment {
        let mut copy = self.nodes.to_vec();
        let size = self.size + node.node_size() - copy[index].node_size();
        copy[index] = node;
        Fragment::sized(copy, size)
    }

    pub fn add_to_start(&self, node: Node) -> Fragment {
        let size = self.size + node.node_size();
        let mut copy = Vec::with_capacity(self.nodes.len() + 1);
        copy.push(node);
        copy.extend(self.nodes.iter().cloned());
        Fragment::sized(copy, size)
    }

    pub fn add_to_end(&self, node: Node) -> Fragment {
        let size = self.size + node.node_size();
        let mut copy = self.nodes.to_vec();
        copy.push(node);
        Fragment::sized(copy, size)
    }

    /// TS: fragment.ts Fragment.findIndex: the child at `pos` and its start, or the end.
    pub fn find_index(&self, pos: usize) -> PmResult<(usize, usize)> {
        if pos == 0 {
            return Ok((0, 0));
        }
        if pos == self.size {
            return Ok((self.nodes.len(), pos));
        }
        if pos > self.size {
            return err(format!("Position {pos} outside of fragment"));
        }
        let mut cur = 0;
        for (i, child) in self.nodes.iter().enumerate() {
            let end = cur + child.node_size();
            if end >= pos {
                if end == pos {
                    return Ok((i + 1, end));
                }
                return Ok((i, cur));
            }
            cur = end;
        }
        unreachable!()
    }

    /// TS: fragment.ts Fragment.fromJSON.
    pub fn from_json(value: Option<&Value>) -> PmResult<Fragment> {
        match value {
            None | Some(Value::Null) => Ok(Fragment::empty()),
            Some(v) if !truthy(Some(v)) => Ok(Fragment::empty()),
            Some(Value::Array(items)) => {
                Ok(Fragment::from_array(items.iter().map(Node::from_json).collect::<PmResult<Vec<_>>>()?))
            }
            Some(_) => err("Invalid input for Fragment.fromJSON"),
        }
    }

    pub fn to_json(&self) -> Option<Value> {
        (!self.nodes.is_empty()).then(|| Value::Array(self.nodes.iter().map(Node::to_json).collect()))
    }

    /// Calls `f` with every node between `from` and `to` and its position; `f` returning false
    /// skips that node's children. TS: fragment.ts Fragment.nodesBetween.
    pub fn nodes_between(&self, from: usize, to: usize, f: &mut Visit<'_>, node_start: usize, parent: Option<&Node>) {
        let mut pos = 0;
        for (i, child) in self.nodes.iter().enumerate() {
            if pos >= to {
                break;
            }
            let end = pos + child.node_size();
            if end > from && f(child, node_start + pos, parent, i) && child.content.size > 0 {
                let start = pos + 1;
                child.content.nodes_between(
                    from.saturating_sub(start),
                    child.content.size.min(to.saturating_sub(start)),
                    f,
                    node_start + start,
                    Some(child),
                );
            }
            pos = end;
        }
    }

    /// The text of the text nodes between `from` and `to`, in order. TS: fragment.ts textBetween,
    /// with no block separator; no node type in today's schema has its own leaf text.
    pub fn text_between(&self, from: usize, to: usize) -> String {
        let mut text = String::new();
        self.nodes_between(
            from,
            to,
            &mut |node, pos, _, _| {
                if let Some(t) = node.text() {
                    let a = from.saturating_sub(pos);
                    let b = (to - pos).min(node.text_len());
                    text.push_str(slice16(t, a, b).unwrap_or(""));
                }
                true
            },
            0,
            None,
        );
        text
    }
}

// ---------------------------------------------------------------- nodes

#[derive(Clone, Debug)]
pub struct Node {
    pub ty: NodeTypeId,
    pub attrs: Attrs,
    pub content: Fragment,
    pub marks: Arc<[Mark]>,
    text: Option<Arc<str>>,
    size: usize,
}

impl PartialEq for Node {
    /// `Node.eq` (and `TextNode.eq`).
    fn eq(&self, other: &Node) -> bool {
        self.same_markup(other) && self.text == other.text && self.content == other.content
    }
}

impl Node {
    /// `new Node(type, attrs, content, marks)`, unchecked.
    pub fn new(ty: NodeTypeId, attrs: Attrs, content: Fragment, marks: Vec<Mark>) -> Node {
        let size = if schema().node(ty).is_leaf() { 1 } else { 2 + content.size };
        Node { ty, attrs, content, marks: marks.into(), text: None, size }
    }

    /// `schema.text(text, marks)`.
    pub fn text_node(text: impl Into<String>, marks: Vec<Mark>) -> PmResult<Node> {
        let text: String = text.into();
        if text.is_empty() {
            return err("Empty text nodes are not allowed");
        }
        let s = schema();
        Ok(Node {
            ty: s.text,
            attrs: Vec::new().into(),
            content: Fragment::empty(),
            marks: Mark::set_from(marks).into(),
            size: len16(&text),
            text: Some(text.into()),
        })
    }

    /// `NodeType.create`: no content check.
    pub fn create(ty: NodeTypeId, attrs: Option<&Value>, content: Fragment, marks: Vec<Mark>) -> PmResult<Node> {
        let t = schema().node(ty);
        if t.is_text {
            return err("NodeType.create can't construct text nodes");
        }
        Ok(Node::new(ty, compute_attrs(&t.attrs, attrs)?, content, Mark::set_from(marks)))
    }

    /// `NodeType.createChecked`.
    pub fn create_checked(
        ty: NodeTypeId,
        attrs: Option<&Value>,
        content: Fragment,
        marks: Vec<Mark>,
    ) -> PmResult<Node> {
        check_content(ty, &content)?;
        let t = schema().node(ty);
        Ok(Node::new(ty, compute_attrs(&t.attrs, attrs)?, content, Mark::set_from(marks)))
    }

    /// `NodeType.create(attrs)` with an attribute object a step built from a node's own, one value
    /// for each attribute of the type: an `undefined` one takes the type's default.
    pub fn create_from_attrs(
        ty: NodeTypeId,
        attrs: &[Option<Value>],
        content: Fragment,
        marks: Vec<Mark>,
    ) -> PmResult<Node> {
        let t = schema().node(ty);
        if t.is_text {
            return err("NodeType.create can't construct text nodes");
        }
        let mut built = Vec::with_capacity(t.attrs.len());
        for (spec, value) in t.attrs.iter().zip(attrs) {
            match value {
                Some(v) => built.push(Some(v.clone())),
                None if spec.has_default => built.push(spec.default.clone()),
                None => return err(format!("No value supplied for attribute {}", spec.name)),
            }
        }
        Ok(Node::new(ty, built.into(), content, Mark::set_from(marks)))
    }

    /// JavaScript's `===` on nodes: the same object, not an equal one. Clones share every part, so
    /// a node a step leaves alone stays the same object, as it does in ProseMirror.
    pub fn same_object(&self, other: &Node) -> bool {
        let text = match (&self.text, &other.text) {
            (Some(a), Some(b)) => Arc::ptr_eq(a, b),
            (None, None) => true,
            _ => false,
        };
        self.ty == other.ty
            && text
            && Arc::ptr_eq(&self.attrs, &other.attrs)
            && Arc::ptr_eq(&self.marks, &other.marks)
            && Arc::ptr_eq(&self.content.nodes, &other.content.nodes)
    }

    pub fn type_name(&self) -> &'static str {
        &schema().node(self.ty).name
    }
    pub fn node_type(&self) -> &'static super::schema::NodeType {
        schema().node(self.ty)
    }
    pub fn is_text(&self) -> bool {
        self.text.is_some()
    }
    pub fn is_block(&self) -> bool {
        self.node_type().is_block
    }
    pub fn is_inline(&self) -> bool {
        self.node_type().is_inline()
    }
    pub fn is_leaf(&self) -> bool {
        self.node_type().is_leaf()
    }
    pub fn is_textblock(&self) -> bool {
        self.node_type().is_textblock()
    }
    pub fn is_atom(&self) -> bool {
        self.node_type().is_atom()
    }
    pub fn inline_content(&self) -> bool {
        self.node_type().inline_content
    }
    pub fn text(&self) -> Option<&str> {
        self.text.as_deref()
    }
    pub fn text_len(&self) -> usize {
        if self.text.is_some() {
            self.size
        } else {
            0
        }
    }
    pub fn node_size(&self) -> usize {
        self.size
    }
    pub fn child_count(&self) -> usize {
        self.content.child_count()
    }
    pub fn child(&self, i: usize) -> &Node {
        self.content.child(i)
    }
    pub fn first_child(&self) -> Option<&Node> {
        self.content.first_child()
    }

    /// The attribute named `name`, if the type has it and it is not `undefined`.
    pub fn attr(&self, name: &str) -> Option<&Value> {
        let i = self.node_type().attr_index(name)?;
        self.attrs[i].as_ref()
    }

    pub fn attrs_json(&self) -> Value {
        attrs_json(&self.node_type().attrs, &self.attrs)
    }

    /// `textContent`.
    pub fn text_content(&self) -> String {
        match self.text() {
            Some(t) => t.to_string(),
            None => self.content.text_between(0, self.content.size()),
        }
    }

    /// `sameMarkup`: the same type, attributes and marks.
    pub fn same_markup(&self, other: &Node) -> bool {
        self.ty == other.ty && self.attrs == other.attrs && self.marks == other.marks
    }

    /// `hasMarkup(type, attrs, marks)`.
    pub fn has_markup(&self, ty: NodeTypeId, attrs: &[Option<Value>], marks: &[Mark]) -> bool {
        self.ty == ty && &*self.attrs == attrs && &*self.marks == marks
    }

    /// `copy(content)`.
    pub fn copy(&self, content: Fragment) -> Node {
        Node::new(self.ty, self.attrs.clone(), content, self.marks.to_vec())
    }

    /// `mark(marks)`: this node with other marks, in the order given.
    pub fn mark(&self, marks: Vec<Mark>) -> Node {
        Node { marks: marks.into(), ..self.clone() }
    }

    /// `TextNode.withText`.
    pub fn with_text(&self, text: String) -> Node {
        Node { size: len16(&text), text: Some(text.into()), ..self.clone() }
    }

    /// `cut(from, to)` of a non-text node's content.
    pub fn cut(&self, from: usize, to: Option<usize>) -> PmResult<Node> {
        let to = to.unwrap_or(self.content.size);
        if from == 0 && to == self.content.size {
            return Ok(self.clone());
        }
        Ok(self.copy(self.content.cut(from, Some(to))?))
    }

    /// `TextNode.cut(from, to)`.
    pub fn cut_text(&self, from: usize, to: usize) -> PmResult<Node> {
        if from == 0 && to == self.size {
            return Ok(self.clone());
        }
        Ok(self.with_text(slice16(self.text().unwrap(), from, to)?.to_string()))
    }

    /// `cut(from, to)` of any node: a text node cuts its text (`TextNode.cut`), others their content.
    pub fn cut_node(&self, from: usize, to: Option<usize>) -> PmResult<Node> {
        match to {
            _ if self.is_text() => self.cut_text(from, to.unwrap_or(self.size)),
            to => self.cut(from, to),
        }
    }

    /// `maybeChild(index)`.
    pub fn maybe_child(&self, index: usize) -> Option<&Node> {
        self.content.maybe_child(index)
    }

    /// TS: node.ts:211 resolve (uncached: the cache only saves time).
    pub fn resolve(&self, pos: i64) -> PmResult<ResolvedPos> {
        ResolvedPos::resolve(self, pos)
    }

    /// TS: node.ts:159 Node.slice, without `includeParents`.
    pub fn slice(&self, from: i64, to: i64) -> PmResult<Slice> {
        if from == to {
            return Ok(Slice::empty());
        }
        let (rfrom, rto) = (self.resolve(from)?, self.resolve(to)?);
        let depth = rfrom.shared_depth(to)?;
        let (start, node) = (rfrom.start(depth)?, rfrom.node(depth)?);
        let content = node.content.cut(rfrom.pos - start, Some(rto.pos - start))?;
        Ok(Slice::new(content, rfrom.depth as i64 - depth as i64, rto.depth as i64 - depth as i64))
    }

    /// TS: node.ts:175 Node.replace.
    pub fn replace(&self, from: i64, to: i64, slice: &Slice) -> PmResult<Node> {
        replace(&self.resolve(from)?, &self.resolve(to)?, slice)
    }

    /// TS: node.ts:180 Node.nodeAt: the node directly after `pos`, or the text node around it.
    pub fn node_at(&self, pos: i64) -> PmResult<Option<Node>> {
        let (mut node, mut pos) = (self, pos);
        loop {
            if pos < 0 {
                return err(format!("Position {pos} outside of fragment"));
            }
            let (index, offset) = node.content.find_index(pos as usize)?;
            let Some(child) = node.maybe_child(index) else { return Ok(None) };
            if offset as i64 == pos || child.is_text() {
                return Ok(Some(child.clone()));
            }
            pos -= offset as i64 + 1;
            node = child;
        }
    }

    /// TS: node.ts:265 Node.contentMatchAt.
    pub fn content_match_at(&self, index: usize) -> PmResult<MatchId> {
        match match_fragment(self.node_type().content, &self.content, 0, index) {
            Some(m) => Ok(m),
            None => err("Called contentMatchAt on a node with invalid content"),
        }
    }

    /// TS: node.ts:276 Node.canReplace.
    pub fn can_replace(
        &self,
        from: usize,
        to: usize,
        replacement: &Fragment,
        start: usize,
        end: usize,
    ) -> PmResult<bool> {
        let s = schema();
        let one = match_fragment(self.content_match_at(from)?, replacement, start, end);
        let two = one.and_then(|m| match_fragment(m, &self.content, to, self.child_count()));
        if !two.is_some_and(|m| s.valid_end(m)) {
            return Ok(false);
        }
        let t = self.node_type();
        Ok((start..end).all(|i| replacement.child(i).marks.iter().all(|m| t.allows_mark_type(m.ty))))
    }

    /// How many levels of nodes with content this node is, itself included: none for a leaf.
    pub fn nesting(&self) -> usize {
        if self.is_leaf() {
            0
        } else {
            self.content.nesting + 1
        }
    }

    /// TS: node.ts Node.check.
    pub fn check(&self) -> PmResult<()> {
        check_content(self.ty, &self.content)?;
        let mut copy: Vec<Mark> = Vec::new();
        for mark in self.marks.iter() {
            copy = mark.add_to_set(&copy);
        }
        if !same_set(&copy, &self.marks) {
            let names: Vec<&str> = self.marks.iter().map(Mark::name).collect();
            return err(format!("Invalid collection of marks for node {}: {}", self.type_name(), names.join(",")));
        }
        for child in self.content.iter() {
            child.check()?;
        }
        Ok(())
    }

    /// Calls `f` with every descendant and its position. TS: node.ts Node.descendants.
    pub fn descendants(&self, f: &mut Visit<'_>) {
        self.content.nodes_between(0, self.content.size, f, 0, Some(self));
    }

    /// TS: node.ts Node.fromJSON.
    pub fn from_json(json: &Value) -> PmResult<Node> {
        if !truthy(Some(json)) {
            return err("Invalid input for Node.fromJSON");
        }
        let mut marks = Vec::new();
        if let Some(m) = json.get("marks").filter(|m| truthy(Some(m))) {
            let Value::Array(items) = m else { return err("Invalid mark data for Node.fromJSON") };
            for item in items {
                marks.push(Mark::from_json(item)?);
            }
        }
        let type_name = js_string(json.get("type"));
        if type_name == "text" {
            let Some(Value::String(text)) = json.get("text") else { return err("Invalid text node in JSON") };
            return Node::text_node(text.clone(), marks);
        }
        let content = Fragment::from_json(json.get("content"))?;
        let Some(t) = schema().node_type(&type_name) else { return err(format!("Unknown node type: {type_name}")) };
        Node::create(t.id, json.get("attrs"), content, marks)
    }

    /// `toJSON()` as a value.
    pub fn to_json(&self) -> Value {
        let mut obj = serde_json::Map::new();
        obj.insert("type".into(), Value::String(self.type_name().into()));
        if !self.attrs.is_empty() {
            obj.insert("attrs".into(), self.attrs_json());
        }
        if let Some(content) = self.content.to_json() {
            obj.insert("content".into(), content);
        }
        if !self.marks.is_empty() {
            obj.insert("marks".into(), Value::Array(self.marks.iter().map(Mark::to_json).collect()));
        }
        if let Some(text) = self.text() {
            obj.insert("text".into(), Value::String(text.into()));
        }
        Value::Object(obj)
    }

    /// `JSON.stringify(node.toJSON())`, with JavaScript's key order.
    pub fn to_json_string(&self) -> String {
        let mut out = String::new();
        self.write_json(&mut out);
        out
    }

    fn write_json(&self, out: &mut String) {
        let t = self.node_type();
        out.push_str("{\"type\":");
        write_str(out, &t.name);
        if !t.attrs.is_empty() {
            out.push_str(",\"attrs\":");
            write_attrs(out, &t.attrs, &self.attrs);
        }
        if self.content.size > 0 {
            out.push_str(",\"content\":[");
            for (i, child) in self.content.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                child.write_json(out);
            }
            out.push(']');
        }
        if !self.marks.is_empty() {
            out.push_str(",\"marks\":[");
            for (i, mark) in self.marks.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                mark.write_json(out);
            }
            out.push(']');
        }
        if let Some(text) = self.text() {
            out.push_str(",\"text\":");
            write_str(out, text);
        }
        out.push('}');
    }
}

fn write_str(out: &mut String, s: &str) {
    out.push_str(&serde_json::to_string(s).expect("a string serialises"));
}

fn write_attrs(out: &mut String, specs: &[Attr], attrs: &[Option<Value>]) {
    out.push('{');
    let mut first = true;
    for (spec, value) in specs.iter().zip(attrs.iter()) {
        let Some(value) = value else { continue };
        if !first {
            out.push(',');
        }
        first = false;
        write_str(out, &spec.name);
        out.push(':');
        write_value(out, value);
    }
    out.push('}');
}

/// `JSON.stringify` of an attribute's value. An object's keys come out sorted, where JavaScript
/// keeps the order they were written in (see `tests/steps.rs`).
fn write_value(out: &mut String, value: &Value) {
    match value {
        Value::Number(n) => out.push_str(&js_number(n.as_f64().unwrap_or(0.0))),
        Value::String(s) => write_str(out, s),
        Value::Array(items) => {
            out.push('[');
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                write_value(out, item);
            }
            out.push(']');
        }
        Value::Object(map) => {
            out.push('{');
            for (i, (key, item)) in map.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                write_str(out, key);
                out.push(':');
                write_value(out, item);
            }
            out.push('}');
        }
        Value::Null | Value::Bool(_) => {
            let _ = write!(out, "{value}");
        }
    }
}

/// `NodeType.validContent`.
pub fn valid_content(ty: NodeTypeId, content: &Fragment) -> bool {
    let s: &Schema = schema();
    let t = s.node(ty);
    match s.match_types(t.content, content.iter().map(|n| n.ty)) {
        Some(m) if s.valid_end(m) => {}
        _ => return false,
    }
    content.iter().all(|child| child.marks.iter().all(|m| t.allows_mark_type(m.ty)))
}

/// `NodeType.checkContent`.
pub fn check_content(ty: NodeTypeId, content: &Fragment) -> PmResult<()> {
    if valid_content(ty, content) {
        Ok(())
    } else {
        err(format!("Invalid content for node {}", schema().node(ty).name))
    }
}

/// TS: content.ts ContentMatch.matchFragment over `frag`'s children from `start` to `end`.
pub fn match_fragment(m: MatchId, frag: &Fragment, start: usize, end: usize) -> Option<MatchId> {
    let s = schema();
    (start..end).try_fold(m, |cur, i| s.match_type(cur, frag.child(i).ty))
}

/// `NodeType.compatibleContent`.
pub fn compatible_content(a: NodeTypeId, b: NodeTypeId) -> bool {
    let s = schema();
    a == b || s.compatible(s.node(a).content, s.node(b).content)
}

/// `NodeType.allowedMarks`.
pub fn allowed_marks(ty: NodeTypeId, marks: Vec<Mark>) -> Vec<Mark> {
    let t = schema().node(ty);
    marks.into_iter().filter(|m| t.allows_mark_type(m.ty)).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn json_round_trips_in_javascript_order() {
        let doc = json!({"type":"doc","content":[{"type":"blockGroup","content":[{"type":"blockContainer","attrs":{"id":"a"},"content":[{"type":"paragraph","attrs":{"textAlignment":"left","backgroundColor":"default","textColor":"default"},"content":[{"type":"text","text":"Hi "},{"type":"text","marks":[{"type":"italic"},{"type":"bold"}],"text":"there"},{"type":"text","marks":[{"type":"bold"},{"type":"italic"}],"text":"!"}]}]}]}]});
        let node = Node::from_json(&doc).unwrap();
        node.check().unwrap();
        assert_eq!(
            node.to_json_string(),
            r#"{"type":"doc","content":[{"type":"blockGroup","content":[{"type":"blockContainer","attrs":{"id":"a"},"content":[{"type":"paragraph","attrs":{"backgroundColor":"default","textColor":"default","textAlignment":"left"},"content":[{"type":"text","text":"Hi "},{"type":"text","marks":[{"type":"bold"},{"type":"italic"}],"text":"there!"}]}]}]}]}"#
        );
    }

    #[test]
    fn code_excludes_links() {
        let code = Mark::named("code", None).unwrap();
        let link = Mark::named("link", Some(&json!({"href": "x"}))).unwrap();
        let text = Node::text_node("x", vec![code, link]).unwrap();
        assert!(text.check().unwrap_err().0.starts_with("Invalid collection of marks"));
    }

    #[test]
    fn numbers_are_written_as_javascript_writes_them() {
        for (n, js) in [
            (1e21, "1e+21"),
            (1.5, "1.5"),
            (0.1, "0.1"),
            (1e-7, "1e-7"),
            (0.000001, "0.000001"),
            (123456789012345680000.0, "123456789012345680000"),
            (5e-324, "5e-324"),
            (1.7976931348623157e308, "1.7976931348623157e+308"),
            (-1.5e-7, "-1.5e-7"),
            (100.0, "100"),
            (-0.0, "0"),
            (2.5e21, "2.5e+21"),
            (123.456, "123.456"),
        ] {
            assert_eq!(js_number(n), js, "{n:e}");
        }
        assert_eq!(js_string(Some(&serde_json::json!([["replace"]]))), "replace");
        assert_eq!(js_string(Some(&serde_json::json!(["a", null, 1e21]))), "a,,1e+21");
        let big: Value = serde_json::from_str("12345678901234567890").unwrap();
        assert_eq!(js_value(big), serde_json::json!(12345678901234567000.0));
    }

    #[test]
    fn text_counts_utf16_units() {
        let text = Node::text_node("a😀b", vec![]).unwrap();
        assert_eq!(text.node_size(), 4);
        assert_eq!(text.cut_text(1, 3).unwrap().text(), Some("😀"));
        assert!(text.cut_text(2, 3).is_err());
    }
}

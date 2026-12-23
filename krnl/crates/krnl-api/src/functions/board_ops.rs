//! The canvas's operations, inverses and replay. TS: hub/convex/lib/boardOps.ts.
//! Objects keep insertion order here because a rebuilt board is saved as JSON text.

use super::agent_api::args::js_number_json;
use super::js::{js_len, truthy};
use super::text_merge::merge_text;
use krnl_core::{AppError, AppResult};
use krnl_docs::js::JsValue;
use krnl_docs::knowledge::rich_text_with_limit;
use serde::de::{self, Deserialize, Deserializer, MapAccess, SeqAccess, Visitor};
use serde_json::Value;
use std::collections::HashMap;
use std::fmt;

pub const MAX_BOARD: usize = 900_000;
pub const MAX_OP: usize = 200_000;
pub const MAX_REPLAY_CHARS: usize = 5_000_000;
pub const BOARD_OP_TYPES: &[&str] = &[
    "setChrome",
    "moveCards",
    "moveCard",
    "resizeCard",
    "addComponent",
    "removeComponent",
    "placeComponent",
    "moveComponent",
    "patchComponent",
    "createCard",
    "deleteCard",
    "createArrow",
    "deleteArrow",
    "setTheme",
    "setBoard",
    "setFrame",
    "noop",
];

// JSON objects cannot use serde_json's sorted map: their own key order survives replay.
#[derive(Debug, PartialEq)]
pub enum Node {
    Undefined,
    Function,
    Scalar(Value),
    Array(Vec<Node>),
    Object(Vec<(String, Node)>),
}
const NULL: Node = Node::Scalar(Value::Null);
static UNDEFINED: Node = Node::Undefined;
static FUNCTION: Node = Node::Function;
static PROTOTYPE: Node = Node::Object(Vec::new());
impl Clone for Node {
    fn clone(&self) -> Self {
        let mut out = Self::Undefined;
        let mut pending = vec![(self, &mut out)];
        while let Some((source, target)) = pending.pop() {
            *target = match source {
                Self::Undefined => Self::Undefined,
                Self::Function => Self::Function,
                Self::Scalar(value) => Self::Scalar(value.clone()),
                Self::Array(items) => Self::Array(items.iter().map(|_| Self::Undefined).collect()),
                Self::Object(fields) => {
                    Self::Object(fields.iter().map(|(key, _)| (key.clone(), Self::Undefined)).collect())
                }
            };
            match (source, target) {
                (Self::Array(source), Self::Array(target)) => pending.extend(source.iter().zip(target)),
                (Self::Object(source), Self::Object(target)) => {
                    pending.extend(source.iter().zip(target).map(|((_, s), (_, t))| (s, t)));
                }
                _ => {}
            }
        }
        out
    }
}
impl Drop for Node {
    fn drop(&mut self) {
        // Legacy snapshots can outlive the write depth limit, including when an edit replaces a subtree.
        fn drain(node: &mut Node, pending: &mut Vec<Node>) {
            match node {
                Node::Array(items) => pending.append(items),
                Node::Object(fields) => pending.extend(fields.drain(..).map(|(_, value)| value)),
                _ => {}
            }
        }
        let mut pending = Vec::new();
        drain(self, &mut pending);
        while let Some(mut node) = pending.pop() {
            drain(&mut node, &mut pending);
        }
    }
}
impl<'de> Deserialize<'de> for Node {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = Node;
            fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
                f.write_str("JSON")
            }
            fn visit_unit<E: de::Error>(self) -> Result<Node, E> {
                Ok(NULL)
            }
            fn visit_bool<E: de::Error>(self, v: bool) -> Result<Node, E> {
                Ok(Node::Scalar(v.into()))
            }
            fn visit_i64<E: de::Error>(self, v: i64) -> Result<Node, E> {
                Ok(Node::Scalar(v.into()))
            }
            fn visit_u64<E: de::Error>(self, v: u64) -> Result<Node, E> {
                Ok(Node::Scalar(v.into()))
            }
            fn visit_f64<E: de::Error>(self, v: f64) -> Result<Node, E> {
                Ok(Node::Scalar(Value::from(v)))
            }
            fn visit_str<E: de::Error>(self, v: &str) -> Result<Node, E> {
                Ok(Node::text(v))
            }
            fn visit_seq<A: SeqAccess<'de>>(self, mut a: A) -> Result<Node, A::Error> {
                let mut out = vec![];
                while let Some(v) = a.next_element()? {
                    out.push(v);
                }
                Ok(Node::Array(out))
            }
            fn visit_map<A: MapAccess<'de>>(self, mut a: A) -> Result<Node, A::Error> {
                let mut out = ObjectReader::default();
                while let Some((k, v)) = a.next_entry::<String, Node>()? {
                    out.put(k, v);
                }
                Ok(out.finish())
            }
        }
        d.deserialize_any(V)
    }
}
#[cfg(test)]
thread_local! {
    /// How often `Node::index_key` ran on this thread, so a test can see how much work a parse did.
    static INDEX_KEYS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

/// An object as it is read from JSON. A repeated key keeps its first place and takes the later value, as
/// JSON.parse does, found through `at` rather than a scan, and the keys are put in JS order once, at the
/// end. `Node::set` per key scanned the object for the key and sorted it again on every new key, so a
/// board of 100,000 keys (well inside MAX_BOARD) took minutes to read, some of it inside a write.
#[derive(Default)]
struct ObjectReader {
    entries: Vec<(String, Node)>,
    at: HashMap<String, usize>,
}

impl ObjectReader {
    fn put(&mut self, k: String, v: Node) {
        if let Some(&i) = self.at.get(&k) {
            self.entries[i].1 = v;
        } else {
            self.at.insert(k.clone(), self.entries.len());
            self.entries.push((k, v));
        }
    }

    /// Integer keys first, ascending, then the others in the order they came (the sort is stable).
    fn finish(mut self) -> Node {
        self.entries.sort_by_cached_key(|(k, _)| Node::index_key(k));
        Node::Object(self.entries)
    }
}

impl Node {
    pub(crate) fn object() -> Self {
        Self::Object(vec![])
    }
    pub(crate) fn text(s: &str) -> Self {
        Self::Scalar(Value::String(s.into()))
    }
    pub(crate) fn num(n: usize) -> Self {
        Self::Scalar(Value::from(n))
    }
    pub(crate) fn get(&self, k: &str) -> &Node {
        if let Some((_, v)) = self.entries().iter().find(|(key, _)| key == k) {
            return v;
        }
        // JSON objects inherit these properties even though assignments use own properties.
        if self.obj() {
            match k {
                "__proto__" => return &PROTOTYPE,
                "constructor"
                | "toString"
                | "toLocaleString"
                | "valueOf"
                | "hasOwnProperty"
                | "isPrototypeOf"
                | "propertyIsEnumerable"
                | "__defineGetter__"
                | "__defineSetter__"
                | "__lookupGetter__"
                | "__lookupSetter__" => return &FUNCTION,
                _ => {}
            }
        }
        &UNDEFINED
    }
    pub(crate) fn has(&self, k: &str) -> bool {
        self.entries().iter().any(|(key, _)| key == k)
    }
    pub(crate) fn entries(&self) -> &[(String, Node)] {
        match self {
            Self::Object(o) => o,
            _ => &[],
        }
    }
    pub(crate) fn arr(&self) -> &[Node] {
        match self {
            Self::Array(a) => a,
            _ => &[],
        }
    }
    pub(crate) fn array(&self) -> bool {
        matches!(self, Self::Array(_))
    }
    fn index_key(k: &str) -> (u8, u32) {
        #[cfg(test)]
        INDEX_KEYS.with(|n| n.set(n.get() + 1));
        k.parse::<u32>().ok().filter(|n| *n != u32::MAX && n.to_string() == k).map_or((1, 0), |n| (0, n))
    }
    pub(crate) fn obj(&self) -> bool {
        matches!(self, Self::Object(_))
    }
    pub(crate) fn str(&self) -> Option<&str> {
        match self {
            Self::Scalar(Value::String(s)) => Some(s),
            _ => None,
        }
    }
    pub(crate) fn scalar(&self) -> Option<&Value> {
        match self {
            Self::Scalar(value) => Some(value),
            _ => None,
        }
    }
    pub(crate) fn yes(&self) -> bool {
        match self {
            Self::Undefined => false,
            Self::Scalar(v) => truthy(Some(v)),
            _ => true,
        }
    }
    pub(crate) fn set(&mut self, k: &str, v: Node) {
        if let Self::Object(o) = self {
            if let Some((_, old)) = o.iter_mut().find(|(key, _)| key == k) {
                *old = v;
            } else {
                o.push((k.into(), v));
                o.sort_by_key(|(k, _)| Self::index_key(k));
            }
        }
    }
    fn drop(&mut self, k: &str) {
        if let Self::Object(o) = self {
            o.retain(|(key, _)| key != k);
        }
    }
    fn at_mut(&mut self, path: &[String]) -> &mut Node {
        if path.is_empty() {
            return self;
        }
        let next = match self {
            Self::Object(o) => &mut o.iter_mut().find(|(k, _)| k == &path[0]).unwrap().1,
            Self::Array(a) => &mut a[path[0].parse::<usize>().unwrap()],
            _ => unreachable!(),
        };
        next.at_mut(&path[1..])
    }
    pub(crate) fn at(&self, path: &[String]) -> &Node {
        if path.is_empty() {
            return self;
        }
        match self {
            Self::Object(_) => self.get(&path[0]).at(&path[1..]),
            Self::Array(a) => a[path[0].parse::<usize>().unwrap()].at(&path[1..]),
            _ => &UNDEFINED,
        }
    }
    fn list_mut(&mut self) -> &mut Vec<Node> {
        match self {
            Self::Array(a) => a,
            _ => unreachable!(),
        }
    }
    pub fn json(&self) -> String {
        self.stringify(false)
    }

    // TS: hub/convex/lib/boardOps.ts:410 (stringifyBoard)
    pub(crate) fn stringify(&self, keep_undefined: bool) -> String {
        enum Entry<'a> {
            Value(&'a Node),
            Key(&'a str),
            Delimiter(char),
        }
        let mut pending = vec![Entry::Value(self)];
        let mut out = String::new();
        while let Some(entry) = pending.pop() {
            match entry {
                Entry::Delimiter(c) => out.push(c),
                Entry::Key(key) => {
                    out.push_str(&serde_json::to_string(key).expect("JSON string"));
                    out.push(':');
                }
                Entry::Value(Self::Undefined | Self::Function) => out.push_str("null"),
                Entry::Value(Self::Scalar(Value::Number(n))) => out.push_str(&js_number_json(n.as_f64().unwrap())),
                Entry::Value(Self::Scalar(v)) => out.push_str(&v.to_string()),
                Entry::Value(Self::Array(items)) => {
                    out.push('[');
                    pending.push(Entry::Delimiter(']'));
                    for (i, value) in items.iter().enumerate().rev() {
                        pending.push(Entry::Value(value));
                        if i > 0 {
                            pending.push(Entry::Delimiter(','));
                        }
                    }
                }
                Entry::Value(Self::Object(fields)) => {
                    out.push('{');
                    pending.push(Entry::Delimiter('}'));
                    let mut keys: Vec<_> = fields
                        .iter()
                        .filter(|(_, v)| {
                            !matches!(v, Self::Function) && (keep_undefined || !matches!(v, Self::Undefined))
                        })
                        .collect();
                    keys.sort_by_key(|(k, _)| Self::index_key(k));
                    for (i, (key, value)) in keys.into_iter().enumerate().rev() {
                        pending.push(Entry::Value(value));
                        pending.push(Entry::Key(key));
                        if i > 0 {
                            pending.push(Entry::Delimiter(','));
                        }
                    }
                }
            }
        }
        out
    }
}
fn obj(fields: &[(&str, Node)]) -> Node {
    Node::Object(fields.iter().map(|(k, v)| (k.to_string(), v.clone())).collect())
}
fn inverse(t: &str, fields: &[(&str, Node)]) -> Node {
    let mut o = obj(&[("type", Node::text(t))]);
    for (k, v) in fields {
        o.set(k, v.clone());
    }
    o
}
fn copy(target: &mut Node, k: &str, source: &Node, from: &str) {
    target.set(k, source.get(from).clone());
}
fn nullish(x: &Node) -> bool {
    matches!(x, Node::Undefined | Node::Scalar(Value::Null))
}
pub(crate) fn strict_eq(a: &Node, b: &Node) -> bool {
    match (a, b) {
        (Node::Undefined, Node::Undefined) => true,
        (Node::Scalar(Value::Number(a)), Node::Scalar(Value::Number(b))) => a.as_f64() == b.as_f64(),
        (Node::Scalar(a), Node::Scalar(b)) => a == b,
        _ => false,
    }
}

fn spread(x: &Node) -> Node {
    let mut o = Node::object();
    assign(&mut o, x);
    o
}
fn assign(target: &mut Node, patch: &Node) {
    match patch {
        Node::Object(o) => {
            for (k, v) in o {
                target.set(k, v.clone());
            }
        }
        Node::Array(a) => {
            for (i, v) in a.iter().enumerate() {
                target.set(&i.to_string(), v.clone());
            }
        }
        Node::Scalar(Value::String(s)) => {
            for (i, c) in s.chars().enumerate() {
                target.set(&i.to_string(), Node::text(&c.to_string()));
            }
        }
        _ => {}
    }
}
fn unset(op: &Node) -> Vec<String> {
    op.get("unset").arr().iter().filter_map(|v| v.str().map(str::to_owned)).collect()
}
fn keys(op: &Node) -> Vec<String> {
    op.get("patch").entries().iter().map(|(k, _)| k.clone()).chain(unset(op)).collect()
}
fn drop_keys(target: &mut Node, keys: &[String]) {
    for k in keys {
        target.drop(k);
    }
}
fn patch_inverse(t: &str, fields: &[(&str, Node)], mut before: Node, mut gone: Vec<String>) -> Node {
    for (k, v) in before.entries().to_vec() {
        if matches!(v, Node::Undefined) {
            before.drop(&k);
            gone.push(k);
        }
    }
    let mut out = inverse(t, fields);
    out.set("patch", before);
    let mut unique = vec![];
    for k in gone {
        if !unique.contains(&k) {
            unique.push(k);
        }
    }
    if !unique.is_empty() {
        out.set("unset", Node::Array(unique.iter().map(|k| Node::text(k)).collect()));
    }
    out
}
fn bad(s: &str) -> AppError {
    AppError::app("bad_request", s)
}
fn deep() -> AppError {
    bad("Canvas nesting is too deep")
}
#[derive(Clone, Debug)]
pub struct Found {
    pub path: Vec<String>,
    pub parent: Option<Vec<String>>,
}
// TS: hub/convex/lib/boardOps.ts:39 (findCard)
pub fn find_card(board: &Node, id: &Node) -> AppResult<Option<Found>> {
    fn walk(
        b: &Node,
        id: &Node,
        path: Vec<String>,
        parent: Option<Vec<String>>,
        depth: usize,
    ) -> AppResult<Option<Found>> {
        if depth > 100 {
            return Err(deep());
        }
        for (i, c) in b.at(&path).arr().iter().enumerate() {
            if !c.obj() {
                continue;
            }
            let mut p = path.clone();
            p.push(i.to_string());
            if strict_eq(c.get("id"), id) {
                return Ok(Some(Found { path: p, parent }));
            }
            let mut kids = p.clone();
            kids.push("children".into());
            if let Some(f) = walk(b, id, kids, Some(p), depth + 1)? {
                return Ok(Some(f));
            }
        }
        Ok(None)
    }
    walk(board, id, vec!["cards".into()], None, 0)
}
fn card_of(board: &Node, id: &Node) -> AppResult<Option<Found>> {
    if id.yes() {
        find_card(board, id)
    } else {
        Ok(None)
    }
}
// TS: hub/convex/lib/boardOps.ts:59 (findPart)
pub(crate) fn find_part(card: &Node, id: &Node) -> AppResult<Option<Vec<String>>> {
    fn walk(c: &Node, id: &Node, path: Vec<String>, depth: usize) -> AppResult<Option<Vec<String>>> {
        if depth > 100 {
            return Err(deep());
        }
        for (i, x) in c.at(&path).arr().iter().enumerate() {
            if !x.obj() {
                continue;
            }
            let mut p = path.clone();
            p.push(i.to_string());
            if strict_eq(x.get("id"), id) {
                return Ok(Some(p));
            }
            if x.get("children").array() {
                p.push("children".into());
                if let Some(p) = walk(c, id, p, depth + 1)? {
                    return Ok(Some(p));
                }
            }
        }
        Ok(None)
    }
    walk(card, id, vec!["components".into()], 0)
}
fn owner(card: &Node, p: &[String]) -> Node {
    if p.len() > 2 {
        let id = card.at(&p[..p.len() - 2]).get("id");
        if nullish(id) {
            NULL
        } else {
            id.clone()
        }
    } else {
        NULL
    }
}
fn number(x: &Node) -> f64 {
    if matches!(x, Node::Undefined) {
        return f64::NAN;
    }
    super::agent_api::args::js_to_number(Some(&serde_json::from_str::<Value>(&x.json()).unwrap_or(Value::Null)))
}
fn at(x: &Node, len: usize, absent_end: bool) -> usize {
    if nullish(x) && absent_end {
        return len;
    }
    let n = number(x);
    if n.is_nan() {
        0
    } else {
        n.max(0.0).min(len as f64).trunc() as usize
    }
}
fn splice_at(x: &Node, len: usize) -> usize {
    let n = number(x);
    if n < 0.0 {
        (len as f64 + n.trunc()).max(0.0) as usize
    } else {
        at(x, len, false)
    }
}
fn target_parts(card: &mut Node, parent: &Node) -> AppResult<Vec<String>> {
    if parent.yes() {
        if let Some(mut p) = find_part(card, parent)? {
            let cmp = card.at_mut(&p);
            if !cmp.get("children").array() {
                cmp.set("children", Node::Array(vec![]));
            }
            p.push("children".into());
            return Ok(p);
        }
    }
    Ok(vec!["components".into()])
}
// As in the canvas and boardOps.ts, both ends of an arrow must name a card.
fn arrow_ok(arrow: &Node) -> bool {
    ["from", "to"].iter().all(|end| arrow.get(end).get("cardId").str().is_some())
}

// TS: hub/convex/lib/boardOps.ts (applyBoardOp)
pub fn apply_board_op(board: &mut Node, op: &Node) -> AppResult<Option<Node>> {
    let t = op.get("type").str().unwrap_or("");
    if !BOARD_OP_TYPES.contains(&t) {
        return Err(bad("Unsupported canvas change; save a canvas snapshot first"));
    }
    let noop = || Some(inverse("noop", &[]));
    let cid = op.get("cardId");
    match t {
        "noop" => Ok(noop()),
        "setChrome" => {
            let Some(f) = card_of(board, cid)? else { return Ok(None) };
            let card = board.at_mut(&f.path);
            if !card.get("chrome").obj() {
                return Ok(None);
            }
            let before = card.get("chrome").clone();
            let gone = keys(op).into_iter().filter(|k| !before.has(k)).collect();
            let mut chrome = before.clone();
            assign(&mut chrome, op.get("patch"));
            drop_keys(&mut chrome, &unset(op));
            card.set("chrome", chrome);
            Ok(Some(patch_inverse(t, &[("cardId", cid.clone())], before, gone)))
        }
        "moveCard" | "resizeCard" => {
            let Some(f) = card_of(board, cid)? else { return Ok(None) };
            let card = board.at_mut(&f.path);
            let mut inv = inverse(t, &[("cardId", cid.clone())]);
            for k in if t == "moveCard" { ["x", "y"] } else { ["width", "height"] } {
                if t == "resizeCard" {
                    inv.set(k, spread(card.get(k)));
                    if op.get(k).yes() {
                        card.set(k, spread(op.get(k)));
                    }
                } else {
                    copy(&mut inv, k, card, k);
                    copy(card, k, op, k);
                }
            }
            Ok(Some(inv))
        }
        "moveCards" => {
            let moves = op.get("moves");
            if !moves.array() || !moves.arr().iter().all(Node::obj) {
                return Ok(None);
            }
            let mut before = vec![];
            for m in moves.arr() {
                if let Some(f) = card_of(board, m.get("cardId"))? {
                    let c = board.at(&f.path);
                    let mut b = obj(&[("cardId", m.get("cardId").clone())]);
                    for k in ["x", "y"] {
                        copy(&mut b, k, c, k);
                    }
                    before.push(b);
                }
            }
            for m in moves.arr() {
                if let Some(f) = card_of(board, m.get("cardId"))? {
                    for k in ["x", "y"] {
                        copy(board.at_mut(&f.path), k, m, k);
                    }
                }
            }
            Ok(Some(inverse(t, &[("moves", Node::Array(before))])))
        }
        "addComponent" | "removeComponent" | "placeComponent" | "moveComponent" | "patchComponent" => {
            let Some(f) = card_of(board, cid)? else { return Ok(noop()) };
            let card = board.at_mut(&f.path);
            if t == "addComponent" {
                if !op.get("component").obj() || !card.get("components").array() {
                    return Ok(None);
                }
                let p = target_parts(card, op.get("parentCmpId"))?;
                let parts = card.at_mut(&p).list_mut();
                let i = if nullish(op.get("index")) { parts.len() } else { splice_at(op.get("index"), parts.len()) };
                parts.insert(i, op.get("component").clone());
                let mut inv = inverse("removeComponent", &[("cardId", cid.clone())]);
                copy(&mut inv, "cmpId", op.get("component"), "id");
                return Ok(Some(inv));
            }
            let Some(p) = find_part(card, op.get("cmpId"))? else { return Ok(noop()) };
            if t == "patchComponent" {
                let cmp = card.at_mut(&p);
                let mut before = Node::object();
                let gone = vec![];
                for k in keys(op) {
                    before.set(&k, cmp.get(&k).clone());
                }
                let mut wrote = Node::object();
                for (k, v) in op.get("patch").entries() {
                    let from = op.get("base").get(k);
                    let now = cmp.get(k);
                    let next = match (v.str(), from.str(), now.str()) {
                        (Some(v), Some(base), Some(now)) => Node::text(&merge_text(base, now, v)),
                        _ => v.clone(),
                    };
                    cmp.set(k, next);
                    if v.str().is_some() && from.str().is_some() && before.get(k).str().is_some() {
                        wrote.set(k, cmp.get(k).clone());
                    }
                }
                drop_keys(cmp, &unset(op));
                let mut inv =
                    patch_inverse(t, &[("cardId", cid.clone()), ("cmpId", op.get("cmpId").clone())], before, gone);
                if !wrote.entries().is_empty() {
                    inv.set("base", wrote);
                }
                return Ok(Some(inv));
            }
            let i = p.last().unwrap().parse::<usize>().unwrap();
            let parent = owner(card, &p);
            let list = &p[..p.len() - 1];
            let to = at(op.get("to"), card.at(list).arr().len().saturating_sub(1), false);
            let cmp = card.at_mut(list).list_mut().remove(i);
            if t == "removeComponent" {
                return Ok(Some(inverse(
                    "addComponent",
                    &[("cardId", cid.clone()), ("parentCmpId", parent), ("index", Node::num(i)), ("component", cmp)],
                )));
            }
            if t == "moveComponent" {
                card.at_mut(list).list_mut().insert(to, cmp);
                return Ok(Some(inverse(
                    t,
                    &[("cardId", cid.clone()), ("cmpId", op.get("cmpId").clone()), ("to", Node::num(i))],
                )));
            }
            let target = target_parts(card, op.get("parentCmpId"))?;
            let parts = card.at_mut(&target).list_mut();
            let to = at(op.get("index"), parts.len(), false);
            parts.insert(to, cmp);
            Ok(Some(inverse(
                t,
                &[
                    ("cardId", cid.clone()),
                    ("cmpId", op.get("cmpId").clone()),
                    ("parentCmpId", parent),
                    ("index", Node::num(i)),
                ],
            )))
        }
        "createCard" => {
            let p = if op.get("parentId").yes() {
                match card_of(board, op.get("parentId"))? {
                    Some(mut f) => {
                        f.path.push("children".into());
                        f.path
                    }
                    None => return Ok(noop()),
                }
            } else {
                vec!["cards".into()]
            };
            if !board.at(&p).array() {
                return Ok(noop());
            }
            if op.get("card").get("id").str().is_none_or(str::is_empty) {
                return Ok(None);
            }
            let cards = board.at_mut(&p).list_mut();
            let i = at(op.get("index"), cards.len(), true);
            cards.insert(i, op.get("card").clone());
            if !op.get("arrows").arr().is_empty() {
                if !board.get("arrows").array() {
                    board.set("arrows", Node::Array(vec![]));
                }
                let arrows = board.at_mut(&["arrows".into()]).list_mut();
                for entry in op.get("arrows").arr() {
                    if entry.obj() && entry.get("arrow").yes() {
                        let arrow = entry.get("arrow");
                        if arrow_ok(arrow) {
                            let i = at(entry.get("index"), arrows.len(), false);
                            arrows.insert(i, arrow.clone());
                        }
                    } else if arrow_ok(entry) {
                        arrows.push(entry.clone());
                    }
                }
            }
            let mut inv = inverse("deleteCard", &[]);
            copy(&mut inv, "cardId", op.get("card"), "id");
            Ok(Some(inv))
        }
        "deleteCard" => {
            let Some(f) = find_card(board, cid)? else { return Ok(noop()) };
            let i = f.path.last().unwrap().parse::<usize>().unwrap();
            let parent = f.parent.as_ref().map_or(NULL, |p| {
                let id = board.at(p).get("id");
                if nullish(id) {
                    NULL
                } else {
                    id.clone()
                }
            });
            let gone = board.at_mut(&f.path[..f.path.len() - 1]).list_mut().remove(i);
            let mut arrows = board.get("arrows").arr().to_vec();
            let mut orphaned = vec![];
            for i in (0..arrows.len()).rev() {
                if ["from", "to"].iter().any(|k| strict_eq(arrows[i].get(k).get("cardId"), cid)) {
                    orphaned.insert(0, obj(&[("index", Node::num(i)), ("arrow", arrows.remove(i))]));
                }
            }
            board.set("arrows", Node::Array(arrows));
            Ok(Some(inverse(
                "createCard",
                &[("parentId", parent), ("index", Node::num(i)), ("card", gone), ("arrows", Node::Array(orphaned))],
            )))
        }
        "createArrow" => {
            if !arrow_ok(op.get("arrow")) {
                return Ok(None);
            }
            if !board.get("arrows").array() {
                board.set("arrows", Node::Array(vec![]));
            }
            let arrows = board.at_mut(&["arrows".into()]).list_mut();
            let i = at(op.get("index"), arrows.len(), true);
            arrows.insert(i, op.get("arrow").clone());
            let mut inv = inverse("deleteArrow", &[]);
            copy(&mut inv, "arrowId", op.get("arrow"), "id");
            Ok(Some(inv))
        }
        "deleteArrow" => {
            let Some(i) =
                board.get("arrows").arr().iter().position(|a| a.obj() && strict_eq(a.get("id"), op.get("arrowId")))
            else {
                return Ok(noop());
            };
            let gone = board.at_mut(&["arrows".into()]).list_mut().remove(i);
            Ok(Some(inverse("createArrow", &[("index", Node::num(i)), ("arrow", gone)])))
        }
        "setTheme" => {
            let mut inv = inverse(t, &[]);
            copy(&mut inv, "theme", board, "theme");
            copy(board, "theme", op, "theme");
            Ok(Some(inv))
        }
        "setBoard" => {
            let mut before = Node::object();
            let gone = vec![];
            for k in keys(op) {
                before.set(&k, board.get(&k).clone());
            }
            assign(board, op.get("patch"));
            drop_keys(board, &unset(op));
            Ok(Some(patch_inverse(t, &[], before, gone)))
        }
        "setFrame" => {
            if op.get("frameId").str().is_none() || (!nullish(op.get("frame")) && !op.get("frame").obj()) {
                return Ok(None);
            }
            let mut frames = board.get("frames").arr().to_vec();
            let i = frames.iter().position(|f| f.obj() && strict_eq(f.get("id"), op.get("frameId")));
            let before = i.map(|i| frames.remove(i));
            if op.get("frame").yes() {
                let index = if nullish(op.get("index")) {
                    i.unwrap_or(frames.len())
                } else {
                    at(op.get("index"), frames.len(), true)
                };
                let mut f = spread(op.get("frame"));
                f.set("id", op.get("frameId").clone());
                frames.insert(index, f);
            }
            board.set("frames", Node::Array(frames));
            let mut inv = inverse(t, &[("frameId", op.get("frameId").clone())]);
            if let Some(f) = before {
                inv.set("frame", f);
                inv.set("index", Node::num(i.unwrap()));
            }
            Ok(Some(inv))
        }
        _ => unreachable!(),
    }
}
// TS: hub/convex/lib/boardOps.ts:339 (safeIds)
fn safe_ids(root: &mut Node) {
    let mut pending = vec![root];
    while let Some(x) = pending.pop() {
        match x {
            Node::Array(items) => pending.extend(items.iter_mut().filter(|v| v.obj() || v.array())),
            Node::Object(fields) => {
                for (k, v) in fields {
                    if let Some(s) = v.str() {
                        if (k == "id" || k.ends_with("Id"))
                            && !((1..=64).contains(&s.len())
                                && s.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-'))
                        {
                            let safe: String = s
                                .encode_utf16()
                                .map(|c| {
                                    if c < 128 && ((c as u8).is_ascii_alphanumeric() || c == 95 || c == 45) {
                                        char::from_u32(c as u32).unwrap()
                                    } else {
                                        '_'
                                    }
                                })
                                .take(64)
                                .collect();
                            *v = Node::text(if safe.is_empty() { "_" } else { &safe });
                        }
                    } else if v.obj() || v.array() {
                        pending.push(v);
                    }
                }
            }
            _ => {}
        }
    }
}
// TS: hub/convex/lib/boardOps.ts:354 (replayBoard)
pub fn replay_board(snapshot: &str, operations: &[String]) -> AppResult<Node> {
    if js_len(snapshot) + operations.iter().map(|s| js_len(s)).sum::<usize>() > MAX_REPLAY_CHARS {
        return Err(bad("Canvas changes are too large to read; open the canvas in KRNL OS to save it first"));
    }
    let mut b = parse_board_snapshot(snapshot, "Invalid canvas snapshot")?;
    if !b.obj() || (b.has("cards") && !b.get("cards").array()) {
        return Err(bad("Invalid canvas content"));
    }
    if !b.get("cards").array() {
        b.set("cards", Node::Array(vec![]));
    }
    safe_ids(&mut b);
    for encoded in operations {
        let mut op: Node = parse_board_json(encoded, "Invalid canvas change")?;
        if !op.obj() {
            return Err(bad("Invalid canvas change"));
        }
        safe_ids(&mut op);
        apply_board_op(&mut b, &op)?;
    }
    Ok(b)
}

// TS: hub/convex/lib/knowledge.ts, boardText.
pub(crate) fn board_text(snapshot: &str, operations: &[String]) -> AppResult<String> {
    fn search_value(node: &Node, depth: usize) -> AppResult<JsValue> {
        if depth > MAX_JSON_DEPTH {
            return Err(bad("Content nesting is too deep to search"));
        }
        Ok(match node {
            Node::Undefined | Node::Function => JsValue::Null,
            Node::Scalar(value) => serde_json::from_value(value.clone())?,
            Node::Array(items) => {
                JsValue::Array(items.iter().map(|child| search_value(child, depth + 1)).collect::<AppResult<_>>()?)
            }
            Node::Object(entries) => JsValue::Object(
                entries
                    .iter()
                    .filter(|(_, child)| !matches!(child, Node::Undefined))
                    .map(|(name, child)| Ok((name.clone(), search_value(child, depth + 1)?)))
                    .collect::<AppResult<_>>()?,
            ),
        })
    }
    let board = replay_board(snapshot, operations)?;
    rich_text_with_limit(&search_value(&board, 0)?, MAX_JSON_DEPTH)
}

// TS: hub/convex/lib/boardOps.ts (placesAreNumbers). Places and sizes go into the canvas's markup as
// numbers. The canvas forces them to numbers when a board opens (safePlaces in public/canvas/app.js);
// the server refuses a board or change that holds any other value, on the same keys: x, y, w, h and a
// card's measured _w and _h anywhere but inside a text field's marks, and width and height, either a
// number or an object whose `value` is one. A missing place (null) is allowed.
pub const MAX_PLACE: f64 = 10_000_000.0;
pub const BAD_PLACE_OP: &str = "That change has a place or size that is not a number";
pub const BAD_PLACE_BOARD: &str = "That canvas has a place or size that is not a number";
fn is_place(v: &Node) -> bool {
    matches!(v, Node::Scalar(Value::Number(n)) if n.as_f64().is_some_and(|n| n.is_finite() && n.abs() <= MAX_PLACE))
}
/// Whether every place and size in a parsed board or op is a number the canvas can draw.
pub(crate) fn places_are_numbers(root: &Node) -> bool {
    let mut pending = vec![root];
    while let Some(x) = pending.pop() {
        match x {
            Node::Array(items) => pending.extend(items.iter().filter(|v| v.array() || v.obj())),
            Node::Object(fields) => {
                for (k, v) in fields {
                    match k.as_str() {
                        "marks" => {}
                        "x" | "y" | "w" | "h" | "_w" | "_h" => {
                            if !nullish(v) && !is_place(v) {
                                return false;
                            }
                        }
                        "width" | "height" => {
                            let value = if v.obj() { v.get("value") } else { v };
                            if !nullish(value) && !is_place(value) {
                                return false;
                            }
                        }
                        _ if v.array() || v.obj() => pending.push(v),
                        _ => {}
                    }
                }
            }
            _ => {}
        }
    }
    true
}

// TS: hub/convex/lib/boardOps.ts:373-403 (nesting and parseBoardJson)
const MAX_JSON_DEPTH: usize = 201;
fn board_depth(text: &str) -> usize {
    let mut depth = 0usize;
    let mut max = 0;
    let mut quoted = false;
    let mut bytes = text.bytes();
    while let Some(c) = bytes.next() {
        match c {
            b'\\' if quoted => {
                bytes.next();
            }
            b'"' => quoted = !quoted,
            b'[' | b'{' if !quoted => {
                depth += 1;
                max = max.max(depth);
            }
            b']' | b'}' if !quoted => depth = depth.saturating_sub(1),
            _ => {}
        }
    }
    max
}

pub(crate) fn assert_board_depth(text: &str, previous: Option<&str>, invalid: &str) -> AppResult<()> {
    let depth = board_depth(text);
    if depth <= MAX_JSON_DEPTH {
        return Ok(());
    }
    let previous = previous.map_or(0, board_depth);
    if depth <= previous {
        return Ok(());
    }
    // Keep the native refusal for extremely deep new JSON. A legacy snapshot can keep
    // its existing depth through the iterative reader, but a checkpoint cannot deepen it.
    let native_limit = krnl_docs::document::MAX_STORED_JSON_DEPTH;
    Err(if depth > native_limit && previous <= native_limit { bad(invalid) } else { deep() })
}

pub(crate) fn parse_board_json<'de, T: Deserialize<'de>>(text: &'de str, invalid: &str) -> AppResult<T> {
    assert_board_depth(text, None, invalid)?;
    decode_board_json(text, invalid)
}

fn decode_board_json<'de, T: Deserialize<'de>>(text: &'de str, invalid: &str) -> AppResult<T> {
    let mut de = serde_json::Deserializer::from_str(text);
    de.disable_recursion_limit();
    let value = T::deserialize(&mut de).map_err(|_| bad(invalid))?;
    de.end().map_err(|_| bad(invalid))?;
    Ok(value)
}

// TS: hub/convex/lib/boardOps.ts:405 (parseBoardSnapshot). serde_json's ignored-value walker validates
// the whole grammar without recursion. Build deeper trees with explicit frames and decode scalars
// with the same parser as ordinary snapshots.
pub(crate) fn parse_board_snapshot(mut text: &str, invalid: &str) -> AppResult<Node> {
    if board_depth(text) <= MAX_JSON_DEPTH {
        return decode_board_json(text, invalid);
    }
    decode_board_json::<de::IgnoredAny>(text, invalid)?;
    enum Open {
        Object(ObjectReader, Option<String>),
        Array(Vec<Node>),
    }
    let mut frames: Vec<Open> = Vec::new();
    loop {
        text = text.trim_start_matches([' ', '\n', '\r', '\t']);
        let value = match text.as_bytes().first().copied().ok_or_else(|| bad(invalid))? {
            b'{' | b'[' => {
                frames.push(if text.starts_with('{') {
                    Open::Object(ObjectReader::default(), None)
                } else {
                    Open::Array(vec![])
                });
                text = &text[1..];
                continue;
            }
            b',' | b':' => {
                text = &text[1..];
                continue;
            }
            b'}' | b']' => {
                text = &text[1..];
                match frames.pop().expect("validated container") {
                    Open::Object(object, _) => object.finish(),
                    Open::Array(items) => Node::Array(items),
                }
            }
            _ => {
                let mut stream = serde_json::Deserializer::from_str(text).into_iter::<Value>();
                let value = stream.next().expect("validated scalar").map_err(|_| bad(invalid))?;
                text = &text[stream.byte_offset()..];
                if let Some(Open::Object(_, key @ None)) = frames.last_mut() {
                    *key = Some(value.as_str().expect("validated object key").to_owned());
                    continue;
                }
                Node::Scalar(value)
            }
        };
        match frames.last_mut() {
            Some(Open::Array(items)) => items.push(value),
            Some(Open::Object(object, key)) => object.put(key.take().expect("validated object key"), value),
            None => return Ok(value),
        }
    }
}

#[cfg(test)]
mod tests;

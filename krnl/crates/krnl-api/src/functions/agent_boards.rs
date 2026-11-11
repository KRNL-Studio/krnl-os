//! Boards as agents write and read them (board_create, board_add, board_edit, board_image,
//! board_read). TS: hub/convex/lib/agentBoards.ts.
//!
//! An agent describes cards, arrows and edits in plain fields; this turns them into the canvas's own
//! operations (board_ops.rs), applied to the board as it stands, so each one carries its true inverse
//! and undoes like a person's change. Every field is checked: a value that is wrong or too long is
//! refused with its path (`cards[2].title`), never cut short or ignored.
//!
//! The TS file is split in four: the field checks here, cards and the writer in `cards.rs`, edits in
//! `edits.rs` and reading in `read.rs`. Everything works on `board_ops::Node`, which keeps a JSON
//! object's key order and JavaScript's reads of it, so the ops written match today's text.

mod cards;
mod edits;
mod read;

pub(crate) use cards::{arrows_from, card_from, cards_from, BoardWriter, CardNames, NewCard, PartLookups, Wanted};
pub(crate) use edits::apply_edit;
pub(crate) use read::read_board;

use super::agent_api::args::{count, js_number_json};
use super::board_ops::Node;
use super::js::{js_len, js_slice, js_trim};
use krnl_core::{AppError, AppResult};
use rand::Rng;
use serde_json::{Map, Value};

const LIMIT_KEY: usize = 80;
const LIMIT_TITLE: usize = 300;
const LIMIT_TEXT: usize = 5000;
const LIMIT_CODE: usize = 20000;
const LIMIT_ITEM: usize = 500;
const LIMIT_ITEMS: usize = 50;
const LIMIT_URL: usize = 2000;
const LIMIT_PARTS: usize = 40;
const LIMIT_DEPTH: i64 = 3;
const LIMIT_CARDS: usize = 200;
const MIN_WIDTH: f64 = 180.0;
const MAX_WIDTH: f64 = 1200.0;
const MAX_HEIGHT: f64 = 4000.0;
const MAX_COORD: f64 = 1_000_000.0;
const DEFAULT_WIDTH: f64 = 380.0;

/// Card colours as stored. `ink` is from before there were six and shows grey.
const FILLS: [&str; 6] = ["white", "butter", "sage", "sky", "blush", "paper"];
/// The words people use for them (TS `FILL_WORDS`).
fn fill_word(word: &str) -> Option<&'static str> {
    Some(match word {
        "white" => "white",
        "butter" | "yellow" => "butter",
        "sage" | "green" => "sage",
        "sky" | "blue" => "sky",
        "blush" | "pink" => "blush",
        "paper" | "grey" | "gray" | "ink" => "paper",
        _ => return None,
    })
}
const TEXT_SIZES: [&str; 3] = ["s", "m", "l"];
/// Shapes for diagrams (KOB-104), with the size the canvas gives a new one: width, height.
const SHAPES: [(&str, f64, f64); 3] =
    [("rectangle", 200.0, 110.0), ("ellipse", 200.0, 120.0), ("diamond", 220.0, 150.0)];
fn shape_size(name: &str) -> Option<(f64, f64)> {
    SHAPES.iter().find(|(n, _, _)| *n == name).map(|(_, w, h)| (*w, *h))
}
/// Parts whose words have a size (the canvas's TEXT_KINDS), in the TS Set's order.
const SIZED: [&str; 9] = ["title", "headline", "text", "bullets", "checklist", "quote", "code", "accordion", "toggle"];
/// Parts with one piece of text, and how long it may be, in the TS object's order.
const TEXT_PARTS: [(&str, usize); 7] = [
    ("title", LIMIT_TITLE),
    ("headline", LIMIT_TITLE),
    ("text", LIMIT_TEXT),
    ("quote", LIMIT_TEXT),
    ("code", LIMIT_CODE),
    ("toggle", LIMIT_TITLE),
    ("accordion", LIMIT_TITLE),
];
fn text_limit(kind: &str) -> Option<usize> {
    TEXT_PARTS.iter().find(|(k, _)| *k == kind).map(|(_, n)| *n)
}
const PART_KINDS: [&str; 12] = [
    "title",
    "headline",
    "text",
    "quote",
    "code",
    "bullets",
    "checklist",
    "link",
    "image",
    "divider",
    "toggle",
    "board",
];

/// Board media is named by its content hash, like images pasted in the canvas:
/// /^[a-f0-9]{16,64}\.(png|jpe?g|gif|webp)$/.
pub(crate) fn media_name(name: &str) -> bool {
    let Some((stem, ext)) = name.split_once('.') else { return false };
    (16..=64).contains(&stem.len())
        && stem.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        && matches!(ext, "png" | "jpg" | "jpeg" | "gif" | "webp")
}

const MAX_FRAME_NAME: usize = 80;
/// TS `LABELS`: what the History tab calls each op.
fn label_of(op_type: &str) -> &'static str {
    match op_type {
        "setChrome" => "Card style",
        "moveCard" => "Move card",
        "resizeCard" => "Resize card",
        "addComponent" => "Add component",
        "removeComponent" => "Remove component",
        "placeComponent" => "Move component",
        "patchComponent" => "Edit component",
        "createCard" => "Add card",
        "deleteCard" => "Delete card",
        "createArrow" => "Add arrow",
        "deleteArrow" => "Remove arrow",
        _ => "Change",
    }
}

// TS: hub/convex/lib/agentBoards.ts:98 (rid): `Math.random().toString(36).slice(2, 12)`.
pub(crate) fn rid(prefix: &str) -> String {
    const DIGITS: &[u8] = b"0123456789abcdefghijklmnopqrstuvwxyz";
    let mut rng = rand::thread_rng();
    let tail: String = (0..10).map(|_| DIGITS[rng.gen_range(0..36)] as char).collect();
    format!("{prefix}{tail}")
}

// ------------------------------------------------------------ Node values

pub(crate) fn text(s: &str) -> Node {
    Node::text(s)
}
pub(crate) fn number(n: f64) -> Node {
    Node::Scalar(super::js::js_number(n))
}
pub(crate) fn boolean(b: bool) -> Node {
    Node::Scalar(Value::Bool(b))
}
pub(crate) fn null() -> Node {
    Node::Scalar(Value::Null)
}
/// An object literal, its keys in the order given.
pub(crate) fn object(fields: Vec<(&str, Node)>) -> Node {
    let mut o = Node::object();
    for (k, v) in fields {
        o.set(k, v);
    }
    o
}
/// What an agent sent, as a Node. A missing field is `undefined`.
pub(crate) fn from_arg(v: Option<&Value>) -> Node {
    match v {
        None => Node::Undefined,
        Some(v) => serde::Deserialize::deserialize(v.clone()).unwrap_or(Node::Undefined),
    }
}
/// A Node as the JSON a reply carries: `undefined` and functions are left out, as JSON.stringify does.
pub(crate) fn value(n: &Node) -> Option<Value> {
    match n {
        Node::Undefined | Node::Function => None,
        Node::Scalar(v) => Some(v.clone()),
        Node::Array(a) => Some(Value::Array(a.iter().map(|x| value(x).unwrap_or(Value::Null)).collect())),
        Node::Object(o) => {
            Some(Value::Object(o.iter().filter_map(|(k, v)| value(v).map(|v| (k.clone(), v))).collect::<Map<_, _>>()))
        }
    }
}
/// `Math.round`: halves go up, towards positive infinity.
pub(crate) fn js_round(x: f64) -> f64 {
    let floor = x.floor();
    if x - floor >= 0.5 {
        floor + 1.0
    } else {
        floor
    }
}
/// `JSON.stringify(x, (_k, v) => v === undefined ? null : v)`: a missing value stays, as null.
pub(crate) fn json_keeping_undefined(n: &Node) -> String {
    match n {
        Node::Undefined => "null".into(),
        Node::Array(a) => format!(
            "[{}]",
            a.iter()
                .map(|x| if matches!(x, Node::Function) { "null".into() } else { json_keeping_undefined(x) })
                .collect::<Vec<_>>()
                .join(",")
        ),
        Node::Object(o) => {
            let mut keys: Vec<_> = o.iter().filter(|(_, v)| !matches!(v, Node::Function)).collect();
            keys.sort_by_key(|(k, _)| {
                k.parse::<u32>().ok().filter(|n| *n != u32::MAX && n.to_string() == *k).map_or((1, 0), |n| (0, n))
            });
            format!(
                "{{{}}}",
                keys.iter()
                    .map(|(k, v)| format!("{}:{}", Value::String(k.clone()), json_keeping_undefined(v)))
                    .collect::<Vec<_>>()
                    .join(",")
            )
        }
        other => other.json(),
    }
}
/// `String(x)`, for an id.
pub(crate) fn js_string(x: &Node) -> String {
    match x {
        Node::Undefined => "undefined".into(),
        Node::Function => "function Object() { [native code] }".into(),
        Node::Scalar(Value::String(s)) => s.clone(),
        Node::Scalar(Value::Number(n)) => js_number_json(n.as_f64().unwrap_or(f64::NAN)),
        Node::Scalar(v) => v.to_string(),
        Node::Array(a) => a
            .iter()
            .map(
                |v| if matches!(v, Node::Undefined | Node::Scalar(Value::Null)) { String::new() } else { js_string(v) },
            )
            .collect::<Vec<_>>()
            .join(","),
        Node::Object(_) => "[object Object]".into(),
    }
}

// ------------------------------------------------------------ checking fields

fn bad(at: &str, message: &str) -> AppError {
    AppError::app("bad_request", format!("{at}: {message}"))
}
fn fail(message: impl Into<String>) -> AppError {
    AppError::app("bad_request", message)
}
/// Over a limit, in the words every agent tool uses (KOB-63): `cards[1].title is 301 characters; the limit is 300`.
fn too_long(at: &str, length: usize, max: usize) -> AppError {
    fail(format!("{at} is {} characters; the limit is {}", count(length), count(max)))
}
fn too_many(at: &str, length: usize, max: usize, hint: &str) -> AppError {
    fail(format!("{at} has {} items; the limit is {}{hint}", count(length), count(max)))
}
/// A value from the board or the agent, as text for a message.
pub(crate) fn plain(x: &Node) -> String {
    match x {
        Node::Scalar(Value::String(s)) => s.clone(),
        Node::Scalar(Value::Number(n)) => js_number_json(n.as_f64().unwrap_or(f64::NAN)),
        Node::Scalar(Value::Bool(b)) => b.to_string(),
        Node::Undefined | Node::Function => String::new(),
        other => other.json(),
    }
}
fn shown(x: &Node) -> String {
    match x {
        Node::Scalar(Value::String(s)) if js_len(s) > 40 => format!("\"{}…\"", js_slice(s, 40)),
        Node::Scalar(Value::String(s)) => format!("\"{s}\""),
        Node::Undefined => "undefined".into(),
        other => other.json(),
    }
}
fn has(o: &Node, k: &str) -> bool {
    !matches!(o.get(k), Node::Undefined | Node::Scalar(Value::Null))
}
fn number_of(x: &Node) -> Option<f64> {
    match x {
        Node::Scalar(Value::Number(n)) => n.as_f64(),
        _ => None,
    }
}
fn type_of(x: &Node) -> &'static str {
    match x {
        Node::Undefined => "undefined",
        Node::Function => "function",
        Node::Scalar(Value::String(_)) => "string",
        Node::Scalar(Value::Number(_)) => "number",
        Node::Scalar(Value::Bool(_)) => "boolean",
        _ => "object",
    }
}

fn object_at<'a>(x: &'a Node, at: &str) -> AppResult<&'a Node> {
    if !x.obj() {
        let what = match x {
            Node::Scalar(Value::Null) => "null",
            Node::Array(_) => "a list",
            other => type_of(other),
        };
        return Err(bad(at, &format!("must be an object, not {what}")));
    }
    Ok(x)
}
fn only_fields(o: &Node, at: &str, allowed: &[&str]) -> AppResult<()> {
    for (k, _) in o.entries() {
        if !allowed.contains(&k.as_str()) {
            return Err(bad(&format!("{at}.{k}"), &format!("not a field here. Use: {}", allowed.join(", "))));
        }
    }
    Ok(())
}
fn text_at(o: &Node, k: &str, at: &str, max: usize) -> AppResult<Option<String>> {
    if !has(o, k) {
        return Ok(None);
    }
    let x = o.get(k);
    let Some(s) = x.str() else { return Err(bad(&format!("{at}.{k}"), &format!("must be text, not {}", shown(x)))) };
    if js_len(s) > max {
        return Err(too_long(&format!("{at}.{k}"), js_len(s), max));
    }
    Ok(Some(s.to_owned()))
}
fn bool_at(o: &Node, k: &str, at: &str) -> AppResult<Option<bool>> {
    if !has(o, k) {
        return Ok(None);
    }
    match o.get(k) {
        Node::Scalar(Value::Bool(b)) => Ok(Some(*b)),
        x => Err(bad(&format!("{at}.{k}"), &format!("must be true or false, not {}", shown(x)))),
    }
}
fn number_at(o: &Node, k: &str, at: &str, min: f64, max: f64) -> AppResult<Option<f64>> {
    if !has(o, k) {
        return Ok(None);
    }
    let x = o.get(k);
    let Some(n) = number_of(x) else {
        return Err(bad(&format!("{at}.{k}"), &format!("must be a number, not {}", shown(x))));
    };
    if n < min || n > max {
        return Err(bad(
            &format!("{at}.{k}"),
            &format!("must be from {} to {} (it is {})", js_number_json(min), js_number_json(max), plain(x)),
        ));
    }
    Ok(Some(js_round(n)))
}
fn list_at<'a>(o: &'a Node, k: &str, at: &str, max: usize) -> AppResult<Option<&'a [Node]>> {
    if !has(o, k) {
        return Ok(None);
    }
    let x = o.get(k);
    if !x.array() {
        return Err(bad(&format!("{at}.{k}"), &format!("must be a list, not {}", shown(x))));
    }
    let items = x.arr();
    if items.len() > max {
        return Err(too_many(&format!("{at}.{k}"), items.len(), max, ""));
    }
    Ok(Some(items))
}
fn word_of(x: &Node) -> String {
    x.str().map(|s| js_trim(s).to_lowercase()).unwrap_or_default()
}
fn fill_at(o: &Node, k: &str, at: &str) -> AppResult<Option<&'static str>> {
    if !has(o, k) {
        return Ok(None);
    }
    match fill_word(&word_of(o.get(k))) {
        Some(fill) => Ok(Some(fill)),
        None => {
            Err(bad(&format!("{at}.{k}"), &format!("must be one of {}, not {}", FILLS.join(", "), shown(o.get(k)))))
        }
    }
}
fn size_at(o: &Node, k: &str, at: &str) -> AppResult<Option<&'static str>> {
    if !has(o, k) {
        return Ok(None);
    }
    match TEXT_SIZES.iter().find(|s| o.get(k).str() == Some(**s)) {
        Some(s) => Ok(Some(s)),
        None => Err(bad(&format!("{at}.{k}"), &format!("must be s, m or l, not {}", shown(o.get(k))))),
    }
}
/// A shape's name; `none` too where a card can stop being one.
fn shape_at(o: &Node, k: &str, at: &str, none: bool) -> AppResult<Option<String>> {
    if !has(o, k) {
        return Ok(None);
    }
    let word = word_of(o.get(k));
    if shape_size(&word).is_none() && !(none && word == "none") {
        let names: Vec<&str> = SHAPES.iter().map(|(n, _, _)| *n).collect();
        return Err(bad(
            &format!("{at}.{k}"),
            &format!(
                "must be one of {}{}, not {}",
                names.join(", "),
                if none { " or none" } else { "" },
                shown(o.get(k))
            ),
        ));
    }
    Ok(Some(word))
}
/// A width or height: pixels, or "hug" to fit the content.
#[derive(Clone, Copy)]
enum Extent {
    Hug,
    Fixed(f64),
}
impl Extent {
    fn node(self) -> Node {
        match self {
            Extent::Hug => object(vec![("mode", text("hug"))]),
            Extent::Fixed(v) => object(vec![("mode", text("fixed")), ("value", number(v))]),
        }
    }
}
fn extent_at(o: &Node, k: &str, at: &str, min: f64, max: f64) -> AppResult<Option<Extent>> {
    if !has(o, k) {
        return Ok(None);
    }
    if o.get(k).str() == Some("hug") {
        return Ok(Some(Extent::Hug));
    }
    Ok(number_at(o, k, at, min, max)?.map(Extent::Fixed))
}
/// A list's items, and each one's tick where it was given one.
struct Items {
    items: Vec<String>,
    done: Vec<Option<bool>>,
}
fn items_at(o: &Node, k: &str, at: &str, ticks: bool) -> AppResult<Option<Items>> {
    let Some(raw) = list_at(o, k, at, LIMIT_ITEMS)? else { return Ok(None) };
    let mut out = Items { items: vec![], done: vec![] };
    for (i, x) in raw.iter().enumerate() {
        let here = format!("{at}.{k}[{i}]");
        if let Some(s) = x.str() {
            if js_len(s) > LIMIT_ITEM {
                return Err(too_long(&here, js_len(s), LIMIT_ITEM));
            }
            out.items.push(s.to_owned());
            out.done.push(None);
            continue;
        }
        if !ticks {
            return Err(bad(&here, &format!("must be text, not {}", shown(x))));
        }
        let item = object_at(x, &here)?;
        only_fields(item, &here, &["text", "done"])?;
        let Some(text) = text_at(item, "text", &here, LIMIT_ITEM)? else {
            return Err(bad(&format!("{here}.text"), "is required"));
        };
        out.items.push(text);
        out.done.push(bool_at(item, "done", &here)?);
    }
    Ok(Some(out))
}

// TS: hub/convex/lib/agentBoards.ts:218 (linkFrom)
fn link_from(
    url: &str,
    at: &str,
    title: Option<String>,
    description: Option<String>,
) -> AppResult<Vec<(&'static str, Node)>> {
    let parsed = url::Url::parse(url).ok().filter(|u| matches!(u.scheme(), "http" | "https"));
    let Some(parsed) = parsed else {
        return Err(bad(at, &format!("must be a web address starting http:// or https://, not {}", shown(&text(url)))));
    };
    let hostname = parsed.host_str().unwrap_or("");
    let host = hostname.strip_prefix("www.").unwrap_or(hostname).to_owned();
    let title = title.filter(|t| !t.is_empty()).unwrap_or_else(|| host.clone());
    let mut out = vec![("url", text(parsed.as_str())), ("title", text(&title)), ("host", text(&host))];
    if let Some(d) = description.filter(|d| !d.is_empty()) {
        out.push(("description", text(&d)));
    }
    Ok(out)
}

#[cfg(test)]
mod tests;

//! A board as an agent reads it. TS: hub/convex/lib/agentBoards.ts:1020-1119.

use super::super::board_ops::Node;
use super::cards::arrows_of;
use super::*;

fn str_value(x: &Node) -> Option<Value> {
    x.str().map(|s| Value::String(s.to_owned()))
}
fn strings(x: &Node) -> Vec<String> {
    x.arr().iter().map(plain).collect()
}

// TS: hub/convex/lib/agentBoards.ts:1026 (readPart)
fn read_part(p: &Node, depth: usize) -> Map<String, Value> {
    let mut out = Map::new();
    let kind = p.get("kind").str();
    for k in ["id", "kind"] {
        if let Some(v) = value(p.get(k)) {
            out.insert(k.into(), v);
        }
    }
    if let Some(t) = str_value(p.get("text")) {
        out.insert("text".into(), t);
    }
    if matches!(kind, Some("bullets" | "checklist")) {
        out.insert("items".into(), serde_json::json!(strings(p.get("items"))));
    }
    if kind == Some("checklist") {
        let done = p.get("done");
        let ticks: Vec<bool> = (0..strings(p.get("items")).len())
            .map(|i| done.array() && matches!(done.arr().get(i), Some(Node::Scalar(Value::Bool(true)))))
            .collect();
        out.insert("done".into(), serde_json::json!(ticks));
    }
    if kind == Some("link") {
        for k in ["url", "title"] {
            if let Some(v) = str_value(p.get(k)) {
                out.insert(k.into(), v);
            }
        }
        if let Some(d) = p.get("description").str().filter(|d| !d.is_empty()) {
            out.insert("description".into(), Value::String(d.into()));
        }
    }
    if kind == Some("image") {
        out.insert("image".into(), str_value(p.get("media")).unwrap_or(Value::Null));
    }
    if kind == Some("board") {
        let key = str_value(p.get("boardId")).unwrap_or(Value::Null);
        let name = str_value(p.get("boardName")).unwrap_or(Value::Null);
        out.insert("board".into(), serde_json::json!({ "key": key, "name": name }));
    }
    if kind == Some("accordion") {
        out.insert("body".into(), str_value(p.get("body")).unwrap_or_else(|| Value::String(String::new())));
    }
    if kind == Some("widget") {
        out.insert("file".into(), str_value(p.get("file")).unwrap_or(Value::Null));
    }
    if matches!(kind, Some("toggle" | "accordion")) {
        out.insert("open".into(), Value::Bool(matches!(p.get("open"), Node::Scalar(Value::Bool(true)))));
    }
    if let Some(size @ ("s" | "l")) = p.get("textSize").str() {
        out.insert("textSize".into(), Value::String(size.into()));
    }
    if p.get("children").array() && depth < 100 {
        let parts = p.get("children").arr().iter().filter(|c| c.obj()).map(|c| Value::Object(read_part(c, depth + 1)));
        out.insert("parts".into(), Value::Array(parts.collect()));
    }
    out
}

/// `Boolean(x)` of a read part's field.
fn truthy(x: Option<&Value>) -> bool {
    super::super::js::truthy(x)
}
fn text_of(x: Option<&Value>) -> String {
    match x {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Number(n)) => js_number_json(n.as_f64().unwrap_or(f64::NAN)),
        Some(Value::Bool(b)) => b.to_string(),
        Some(Value::Null) => "null".into(),
        None => String::new(),
        Some(other) => other.to_string(),
    }
}

/// A card's words as a person reads them, one part to a line.
fn words(parts: &[Value], depth: usize) -> String {
    let mut lines = vec![];
    for p in parts {
        let inner = match p.get("parts") {
            Some(Value::Array(inner)) if depth < 100 => words(inner, depth + 1),
            _ => String::new(),
        };
        let kind = p.get("kind").and_then(Value::as_str);
        let items = || p.get("items").and_then(Value::as_array).cloned().unwrap_or_default();
        let line = match kind {
            Some("checklist") => {
                let done = p.get("done").and_then(Value::as_array).cloned().unwrap_or_default();
                items()
                    .iter()
                    .enumerate()
                    .map(|(i, x)| {
                        let tick = if truthy(done.get(i)) { 'x' } else { ' ' };
                        format!("[{tick}] {}", text_of(Some(x)))
                    })
                    .collect::<Vec<_>>()
                    .join("\n")
            }
            Some("bullets") => items().iter().map(|x| format!("• {}", text_of(Some(x)))).collect::<Vec<_>>().join("\n"),
            Some("link") => {
                let title =
                    if truthy(p.get("title")) { format!("{} ", text_of(p.get("title"))) } else { String::new() };
                js_trim(&format!("Link: {title}{}", text_of(p.get("url")))).to_owned()
            }
            Some("board") => {
                let name = p.pointer("/board/name").and_then(Value::as_str).unwrap_or("a board");
                format!("Board: {name}")
            }
            Some("accordion") => [p.get("text"), p.get("body")]
                .into_iter()
                .filter(|x| truthy(*x))
                .map(text_of)
                .collect::<Vec<_>>()
                .join("\n"),
            _ => p.get("text").and_then(Value::as_str).unwrap_or("").to_owned(),
        };
        let both: Vec<String> = [line, inner].into_iter().filter(|s| !s.is_empty()).collect();
        let joined = both.join("\n");
        if !joined.is_empty() {
            lines.push(joined);
        }
    }
    lines.join("\n")
}

fn extent(x: &Node) -> Value {
    match x.get("value") {
        Node::Scalar(Value::Number(n)) if x.obj() && x.get("mode").str() == Some("fixed") => Value::Number(n.clone()),
        _ => Value::String("hug".into()),
    }
}

// TS: hub/convex/lib/agentBoards.ts:1073 (readBoard): every card (nested ones with their parent) with
// its parts, ids, colour, size and place, and every arrow with its id.
pub(crate) fn read_board(board: &Node) -> Map<String, Value> {
    fn walk(list: &Node, parent: Option<&str>, depth: usize, cards: &mut Vec<Value>) {
        if !list.array() || depth > 100 {
            return;
        }
        for c in list.arr() {
            if !c.obj() {
                continue;
            }
            let parts: Vec<Value> =
                c.get("components").arr().iter().filter(|p| p.obj()).map(|p| Value::Object(read_part(p, 0))).collect();
            let chrome = if c.get("chrome").obj() { c.get("chrome").clone() } else { Node::object() };
            let fill = match chrome.get("fill").str() {
                Some("ink") => "paper",
                Some(f) => f,
                None => "white",
            };
            let mut card = Map::new();
            if let Some(id) = value(c.get("id")) {
                card.insert("id".into(), id);
            }
            card.insert("text".into(), Value::String(words(&parts, 0)));
            if let Some(parent) = parent.filter(|p| !p.is_empty()) {
                card.insert("parent".into(), Value::String(parent.into()));
            }
            if let (Node::Scalar(Value::Number(x)), Node::Scalar(Value::Number(y))) = (c.get("x"), c.get("y")) {
                let round = |n: &serde_json::Number| super::super::js::js_number(js_round(n.as_f64().unwrap_or(0.0)));
                card.insert("x".into(), round(x));
                card.insert("y".into(), round(y));
            }
            card.insert("width".into(), extent(c.get("width")));
            card.insert("height".into(), extent(c.get("height")));
            card.insert("fill".into(), Value::String(fill.into()));
            card.insert(
                "border".into(),
                Value::Bool(!matches!(chrome.get("border"), Node::Scalar(Value::Bool(false)))),
            );
            if matches!(chrome.get("background"), Node::Scalar(Value::Bool(false))) {
                card.insert("bare".into(), Value::Bool(true));
            }
            if let Some(shape) = chrome.get("shape").str().filter(|s| shape_size(s).is_some()) {
                card.insert("shape".into(), Value::String(shape.into()));
            }
            card.insert("parts".into(), Value::Array(parts));
            cards.push(Value::Object(card));
            walk(c.get("children"), Some(&js_string(c.get("id"))), depth + 1, cards);
        }
    }
    let mut cards = vec![];
    walk(board.get("cards"), None, 0, &mut cards);
    let mut out = Map::new();
    out.insert("cards".into(), Value::Array(cards));
    out.insert("arrows".into(), Value::Array(arrows_of(board).iter().map(|a| a.json()).collect()));
    let frames = frames_of(board);
    if !frames.is_empty() {
        out.insert("frames".into(), Value::Array(frames));
    }
    out
}

// TS: hub/convex/lib/agentBoards.ts:1106 (framesOf): each names some cards, and Present shows it as
// one stop (KOB-105).
fn frames_of(board: &Node) -> Vec<Value> {
    let mut out = vec![];
    for f in board.get("frames").arr() {
        let Some(id) = f.get("id").str().filter(|_| f.obj()) else { continue };
        let name = f.get("name").str().map(js_trim).filter(|n| !n.is_empty()).unwrap_or("Frame");
        let cards: Vec<Value> = f
            .get("members")
            .arr()
            .iter()
            .filter(|m| m.obj())
            .filter_map(|m| m.get("cardId").str().map(|s| Value::String(s.into())))
            .collect();
        out.push(serde_json::json!({ "id": id, "name": name, "cards": cards }));
    }
    out
}

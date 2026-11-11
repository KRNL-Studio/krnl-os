//! Cards and parts from an agent's description, the names it gives them, and the writer that turns
//! them into ops. TS: hub/convex/lib/agentBoards.ts:231-590.

use super::super::board_ops::{apply_board_op, find_card, Node, MAX_BOARD, MAX_OP};
use super::super::js::{js_len, js_trim};
use super::*;

/// Where a part names a board image, so the caller can check the board has it.
pub(crate) struct Media {
    pub name: String,
    pub at: String,
}
/// Where a part links to a board, by the part's id: the caller fills it in once it has checked the
/// agent may see that board (TS keeps the part object itself).
pub(crate) struct BoardLink {
    pub part: String,
    pub reference: String,
    pub at: String,
}
/// What the caller still has to look up for the parts it was given: board images and board links.
#[derive(Default)]
pub(crate) struct PartLookups {
    pub media: Vec<Media>,
    pub boards: Vec<BoardLink>,
}
impl PartLookups {
    /// Each board link's `boardId` and `boardName`, found by the caller in the order of `boards`, set
    /// on its part wherever it is under `root` (TS `Object.assign(l.part, …)`).
    pub(crate) fn link(&self, root: &mut Node, found: &[(String, String)]) {
        fn walk(x: &mut Node, part: &str, key: &str, name: &str) -> bool {
            match x {
                Node::Object(fields) => {
                    if fields.iter().any(|(k, v)| k == "id" && v.str() == Some(part)) {
                        x.set("boardId", text(key));
                        x.set("boardName", text(name));
                        return true;
                    }
                    fields.iter_mut().any(|(_, v)| walk(v, part, key, name))
                }
                Node::Array(items) => items.iter_mut().any(|v| walk(v, part, key, name)),
                _ => false,
            }
        }
        for (l, (key, name)) in self.boards.iter().zip(found) {
            walk(root, &l.part, key, name);
        }
    }
}

/// Which fields each kind of part takes, besides kind and textSize (TS `PART_TAKES`).
fn part_takes(kind: &str) -> &'static [&'static str] {
    match kind {
        "title" | "headline" | "text" | "quote" | "code" => &["text"],
        "bullets" | "checklist" => &["items"],
        "link" => &["url", "title", "description"],
        "image" => &["image"],
        "toggle" => &["text", "open", "parts"],
        "board" => &["board"],
        _ => &[],
    }
}

// TS: hub/convex/lib/agentBoards.ts:270 (partFrom)
pub(crate) fn part_from(spec: &Node, at: &str, lookups: &mut PartLookups, depth: i64) -> AppResult<Node> {
    let kind = spec.get("kind");
    let Some(kind) = kind.str().filter(|k| PART_KINDS.contains(k)) else {
        return Err(bad(
            &format!("{at}.kind"),
            &format!("must be one of {}, not {}", PART_KINDS.join(", "), shown(kind)),
        ));
    };
    let mut allowed = vec!["kind"];
    allowed.extend_from_slice(part_takes(kind));
    if SIZED.contains(&kind) {
        allowed.push("textSize");
    }
    only_fields(spec, at, &allowed)?;
    let id = rid("k");
    let mut part = object(vec![("id", text(&id)), ("kind", text(kind))]);
    let size = size_at(spec, "textSize", at)?;
    if let Some(max) = text_limit(kind) {
        let Some(t) = text_at(spec, "text", at, max)? else { return Err(bad(&format!("{at}.text"), "is required")) };
        part.set("text", text(&t));
    }
    if kind == "bullets" || kind == "checklist" {
        let list = items_at(spec, "items", at, kind == "checklist")?;
        let Some(list) = list.filter(|l| !l.items.is_empty()) else {
            return Err(bad(&format!("{at}.items"), "needs at least one item"));
        };
        part.set("items", Node::Array(list.items.iter().map(|t| text(t)).collect()));
        if kind == "checklist" {
            part.set("done", Node::Array(list.done.iter().map(|d| boolean(*d == Some(true))).collect()));
        }
    }
    if kind == "link" {
        let Some(url) = text_at(spec, "url", at, LIMIT_URL)? else {
            return Err(bad(&format!("{at}.url"), "is required"));
        };
        let title = text_at(spec, "title", at, LIMIT_TITLE)?;
        let description = text_at(spec, "description", at, LIMIT_TEXT)?;
        for (k, v) in link_from(&url, &format!("{at}.url"), title, description)? {
            part.set(k, v);
        }
    }
    if kind == "image" {
        let name = text_at(spec, "image", at, 80)?;
        let Some(name) = name.filter(|n| media_name(n)) else {
            return Err(bad(&format!("{at}.image"), "must be a board media name from board_image or board_read"));
        };
        part.set("media", text(&name));
        lookups.media.push(Media { name, at: format!("{at}.image") });
    }
    if kind == "toggle" {
        part.set("open", boolean(bool_at(spec, "open", at)?.unwrap_or(true)));
        if depth >= LIMIT_DEPTH {
            return Err(bad(&format!("{at}.parts"), &format!("toggles nest at most {LIMIT_DEPTH} deep")));
        }
        let inner = list_at(spec, "parts", at, LIMIT_PARTS)?.unwrap_or(&[]);
        let mut children = vec![];
        for (i, p) in inner.iter().enumerate() {
            let here = format!("{at}.parts[{i}]");
            children.push(part_from(object_at(p, &here)?, &here, lookups, depth + 1)?);
        }
        part.set("children", Node::Array(children));
    }
    if kind == "board" {
        let reference = text_at(spec, "board", at, 120)?;
        let Some(reference) = reference.filter(|r| !r.is_empty()) else {
            return Err(bad(&format!("{at}.board"), "is required: a board id or name"));
        };
        // Filled in by the caller, which can check the agent may see that board.
        lookups.boards.push(BoardLink { part: id, reference, at: format!("{at}.board") });
    }
    if let Some(size) = size.filter(|s| *s != "m") {
        part.set("textSize", text(size));
    }
    Ok(part)
}

const CARD_FIELDS: [&str; 19] = [
    "key",
    "title",
    "headline",
    "text",
    "bullets",
    "checklist",
    "quote",
    "code",
    "link",
    "image",
    "parts",
    "fill",
    "border",
    "bare",
    "shape",
    "textSize",
    "width",
    "x",
    "y",
];

pub(crate) struct NewCard {
    pub card: Node,
    pub key: Option<String>,
}
impl NewCard {
    pub(crate) fn id(&self) -> String {
        self.card.get("id").str().unwrap_or_default().to_owned()
    }
}

// TS: hub/convex/lib/agentBoards.ts:353 (cardFrom). With no x and y the canvas lays the card out
// when it next opens, the way Tidy does.
pub(crate) fn card_from(spec: &Node, at: &str, lookups: &mut PartLookups) -> AppResult<NewCard> {
    only_fields(spec, at, &CARD_FIELDS)?;
    let mut parts: Vec<Node> = vec![];
    // An empty string means the agent left that field out.
    let given = |k: &str| has(spec, k) && spec.get(k).str() != Some("");
    let mut add = |parts: &mut Vec<Node>, kind: &str, fields: Vec<(&str, Node)>, here: &str| -> AppResult<()> {
        let mut spec = object(vec![("kind", text(kind))]);
        for (k, v) in fields {
            spec.set(k, v);
        }
        parts.push(part_from(&spec, here, lookups, 0)?);
        Ok(())
    };
    if given("image") {
        add(&mut parts, "image", vec![("image", spec.get("image").clone())], at)?;
    }
    for kind in ["title", "headline", "text"] {
        if given(kind) {
            let t = text_at(spec, kind, at, text_limit(kind).unwrap_or(0))?.unwrap_or_default();
            add(&mut parts, kind, vec![("text", text(&t))], at)?;
        }
    }
    for kind in ["bullets", "checklist"] {
        if !given(kind) {
            continue;
        }
        // Checked here, so a bad item is named as cards[i].bullets[j].
        let list = items_at(spec, kind, at, kind == "checklist")?.unwrap_or(Items { items: vec![], done: vec![] });
        if list.items.is_empty() {
            return Err(bad(&format!("{at}.{kind}"), "needs at least one item"));
        }
        let items = list
            .items
            .iter()
            .enumerate()
            .map(|(i, t)| {
                if kind == "checklist" {
                    object(vec![("text", text(t)), ("done", boolean(list.done[i].unwrap_or(false)))])
                } else {
                    text(t)
                }
            })
            .collect();
        add(&mut parts, kind, vec![("items", Node::Array(items))], at)?;
    }
    for kind in ["quote", "code"] {
        if given(kind) {
            let t = text_at(spec, kind, at, text_limit(kind).unwrap_or(0))?.unwrap_or_default();
            add(&mut parts, kind, vec![("text", text(&t))], at)?;
        }
    }
    if given("link") {
        let here = format!("{at}.link");
        let link = match spec.get("link") {
            Node::Scalar(Value::String(url)) => object(vec![("url", text(url))]),
            other => object_at(other, &here)?.clone(),
        };
        only_fields(&link, &here, &["url", "title", "description"])?;
        add(&mut parts, "link", link.entries().iter().map(|(k, v)| (k.as_str(), v.clone())).collect(), &here)?;
    }
    for (i, p) in list_at(spec, "parts", at, LIMIT_PARTS)?.unwrap_or(&[]).iter().enumerate() {
        let here = format!("{at}.parts[{i}]");
        parts.push(part_from(object_at(p, &here)?, &here, lookups, 0)?);
    }
    if parts.is_empty() {
        return Err(bad(
            at,
            "a card needs at least one of title, headline, text, bullets, checklist, quote, code, link, image or parts",
        ));
    }
    if parts.len() > LIMIT_PARTS {
        return Err(bad(at, &format!("at most {LIMIT_PARTS} parts on a card")));
    }

    if let Some(size) = size_at(spec, "textSize", at)?.filter(|s| *s != "m") {
        for p in &mut parts {
            if p.get("kind").str().is_some_and(|k| SIZED.contains(&k)) && matches!(p.get("textSize"), Node::Undefined) {
                p.set("textSize", text(size));
            }
        }
    }

    let bare = bool_at(spec, "bare", at)?.unwrap_or(false);
    let border = bool_at(spec, "border", at)?;
    if bare && border == Some(true) {
        return Err(bad(&format!("{at}.border"), "a bare card has no border; leave border out"));
    }
    let shape = shape_at(spec, "shape", at, false)?;
    let size = shape.as_deref().and_then(shape_size);
    if shape.is_some() && bare {
        return Err(bad(&format!("{at}.shape"), "a bare card has no outline to draw a shape with; leave bare out"));
    }
    let width = extent_at(spec, "width", at, MIN_WIDTH, MAX_WIDTH)?
        .unwrap_or(Extent::Fixed(size.map_or(DEFAULT_WIDTH, |(w, _)| w)));
    // A shape keeps its proportions: a wider one is taller too.
    let height = match size {
        Some((w, h)) => {
            let across = if let Extent::Fixed(v) = width { v } else { w };
            Extent::Fixed(js_round(across * h / w))
        }
        None => Extent::Hug,
    };
    let x = number_at(spec, "x", at, -MAX_COORD, MAX_COORD)?;
    let y = number_at(spec, "y", at, -MAX_COORD, MAX_COORD)?;
    if x.is_none() != y.is_none() {
        return Err(bad(at, "give both x and y, or neither (then the canvas places the card)"));
    }
    let key = key_at(spec, at)?;
    let id = rid("c");
    let fill = fill_at(spec, "fill", at)?.unwrap_or("white");
    let mut card = object(vec![("id", text(&id))]);
    if let (Some(x), Some(y)) = (x, y) {
        card.set("x", number(x));
        card.set("y", number(y));
    }
    let mut chrome = object(vec![
        ("background", boolean(!bare)),
        ("border", boolean(if bare { false } else { border.unwrap_or(true) })),
        ("fill", text(fill)),
    ]);
    if let Some(shape) = &shape {
        chrome.set("shape", text(shape));
    }
    card.set("width", width.node());
    card.set("height", height.node());
    card.set("chrome", chrome);
    card.set("components", Node::Array(parts));
    card.set("children", Node::Array(vec![]));
    Ok(NewCard { card, key })
}

// TS: hub/convex/lib/agentBoards.ts:433 (keyAt)
fn key_at(spec: &Node, at: &str) -> AppResult<Option<String>> {
    if !has(spec, "key") {
        return Ok(None);
    }
    let raw = spec.get("key");
    let Some(key) = raw.str().map(js_trim).filter(|k| !k.is_empty()) else {
        return Err(bad(&format!("{at}.key"), &format!("must be text, not {}", shown(raw))));
    };
    if js_len(key) > LIMIT_KEY {
        return Err(bad(&format!("{at}.key"), &format!("at most {LIMIT_KEY} characters")));
    }
    if key.bytes().all(|b| b.is_ascii_digit()) {
        return Err(bad(
            &format!("{at}.key"),
            "must not be only digits: a number names a card by its place in the list",
        ));
    }
    Ok(Some(key.to_owned()))
}

// TS: hub/convex/lib/agentBoards.ts:443 (cardsFrom): the cards of one call, in order, with their keys.
pub(crate) fn cards_from(raw: &Node, lookups: &mut PartLookups, required: bool) -> AppResult<Vec<NewCard>> {
    if matches!(raw, Node::Undefined | Node::Scalar(Value::Null)) {
        if required {
            return Err(fail("cards is required: [{ title, text, bullets, … }]"));
        }
        return Ok(vec![]);
    }
    if !raw.array() {
        return Err(bad("cards", &format!("must be a list, not {}", shown(raw))));
    }
    let list = raw.arr();
    if list.len() > LIMIT_CARDS {
        return Err(too_many("cards", list.len(), LIMIT_CARDS, ". Add the rest with board_add"));
    }
    if required && list.is_empty() {
        return Err(bad("cards", "needs at least one card"));
    }
    let mut out = vec![];
    for (i, spec) in list.iter().enumerate() {
        let here = format!("cards[{i}]");
        out.push(card_from(object_at(spec, &here)?, &here, lookups)?);
    }
    let mut seen = std::collections::HashSet::new();
    for (i, c) in out.iter().enumerate() {
        let Some(key) = &c.key else { continue };
        if !seen.insert(key.clone()) {
            return Err(bad(&format!("cards[{i}].key"), &format!("\"{key}\" is used by another card in this call")));
        }
    }
    Ok(out)
}

// ------------------------------------------------------------ naming cards

/// Names a card for an arrow or an edit. In order: a key of a card in this call, a place in this
/// call's cards (a number, or digits, from 0), or the id of a card on the board, nested ones included.
/// TS: hub/convex/lib/agentBoards.ts:468 (CardNames). The board is passed to each call, since the
/// writer changes it in between.
pub(crate) struct CardNames {
    keys: Vec<(String, String)>,
    fresh: Vec<String>,
}
impl CardNames {
    pub(crate) fn new(board: &Node, fresh: &[NewCard]) -> AppResult<CardNames> {
        let mut keys: Vec<(String, String)> = vec![];
        for c in fresh {
            let Some(key) = &c.key else { continue };
            if find_card(board, &text(key))?.is_some() {
                return Err(bad(
                    "cards",
                    &format!("key \"{key}\" is already the id of a card on the board; pick another key"),
                ));
            }
            match keys.iter_mut().find(|(k, _)| k == key) {
                Some(entry) => entry.1 = c.id(),
                None => keys.push((key.clone(), c.id())),
            }
        }
        Ok(CardNames { keys, fresh: fresh.iter().map(NewCard::id).collect() })
    }
    /// Keys of this call's cards, with the ids they became.
    pub(crate) fn key_map(&self) -> Value {
        Value::Object(self.keys.iter().map(|(k, v)| (k.clone(), Value::String(v.clone()))).collect())
    }
    fn place(&self, n: f64, at: &str) -> AppResult<String> {
        if n.fract() != 0.0 || n < 0.0 || n >= self.fresh.len() as f64 {
            return Err(bad(
                at,
                &format!(
                    "there is no card {} in this call's cards (it has {}, counted from 0)",
                    js_number_json(n),
                    self.fresh.len()
                ),
            ));
        }
        Ok(self.fresh[n as usize].clone())
    }
    pub(crate) fn resolve(&self, board: &Node, reference: &Node, at: &str) -> AppResult<String> {
        if let Some(n) = number_of(reference) {
            return self.place(n, at);
        }
        let Some(name) = reference.str().filter(|s| !s.is_empty()) else {
            return Err(bad(
                at,
                &format!("must name a card: a key, a place in cards, or a card id, not {}", shown(reference)),
            ));
        };
        let name = js_trim(name);
        if let Some((_, id)) = self.keys.iter().find(|(k, _)| k == name).filter(|(_, id)| !id.is_empty()) {
            return Ok(id.clone());
        }
        if !name.is_empty() && name.bytes().all(|b| b.is_ascii_digit()) {
            return self.place(name.parse::<f64>().unwrap_or(f64::NAN), at);
        }
        if find_card(board, &text(name))?.is_some() {
            return Ok(name.to_owned());
        }
        Err(bad(
            at,
            &format!(
                "no card \"{name}\" in this call or on the board. Use a key from cards, a place in cards (from 0), or a card id from board_read"
            ),
        ))
    }
}

// ------------------------------------------------------------ writing ops

pub(crate) struct Written {
    pub op: String,
    pub inv: String,
    pub label: String,
}

/// An arrow a call drew, or found already there.
pub(crate) struct Arrow {
    pub id: String,
    pub from: String,
    pub to: String,
    pub existed: bool,
}
impl Arrow {
    pub(crate) fn json(&self) -> Value {
        let mut out = serde_json::json!({ "id": self.id, "from": self.from, "to": self.to });
        if self.existed {
            out["existed"] = Value::Bool(true);
        }
        out
    }
}

/// Applies ops to the board as it stands, keeping each with its inverse for the history.
/// TS: hub/convex/lib/agentBoards.ts:510 (BoardWriter)
pub(crate) struct BoardWriter {
    pub board: Node,
    pub ops: Vec<Written>,
}
impl BoardWriter {
    pub(crate) fn new(board: Node) -> Self {
        BoardWriter { board, ops: vec![] }
    }

    pub(crate) fn apply(&mut self, op: Node, label: Option<&str>) -> AppResult<()> {
        let op_type = op.get("type").str().unwrap_or("").to_owned();
        let label = label.unwrap_or_else(|| label_of(&op_type)).to_owned();
        // The op is written down before it is applied: applying it puts its card or part on the board,
        // and a later edit in the same call must not change what was recorded.
        let written = op.json();
        let Some(inverse) = apply_board_op(&mut self.board, &op)? else {
            return Err(fail(format!("That change cannot be made to this board ({op_type})")));
        };
        // A patch lists a field it adds in `unset` (board_ops.rs). Elsewhere a value that was missing, a
        // card's place before it was placed, is stored as null, which the canvas reads as missing: JSON
        // would drop it.
        let inv = json_keeping_undefined(&inverse);
        if js_len(&written) + js_len(&inv) > MAX_OP {
            return Err(fail("One change is too large; make the card smaller"));
        }
        self.ops.push(Written { op: written, inv, label });
        Ok(())
    }

    /// Refuses before anything is written if the board would no longer fit in a snapshot.
    pub(crate) fn check_size(&self) -> AppResult<()> {
        let unplaced = count_cards(&self.board, &|c| matches!(c.get("x"), Node::Undefined));
        // The canvas adds a position to each card it places; leave room for it.
        let size = js_len(&self.board.json()) + unplaced * 40;
        if size > MAX_BOARD {
            return Err(fail(format!(
                "That would make the board {size} characters, over the {MAX_BOARD} it can hold. Put the rest on another board, or shorten some cards."
            )));
        }
        Ok(())
    }

    pub(crate) fn add_card(&mut self, card: &Node) -> AppResult<()> {
        self.apply(object(vec![("type", text("createCard")), ("parentId", null()), ("card", card.clone())]), None)
    }

    /// An arrow between two cards on the board. One that already joins them is reused, not doubled.
    pub(crate) fn connect(&mut self, from: &str, to: &str, at: &str) -> AppResult<Arrow> {
        if from == to {
            return Err(bad(at, "an arrow needs two different cards"));
        }
        if let Some(a) = arrows_of(&self.board).into_iter().find(|a| a.from == from && a.to == to) {
            return Ok(Arrow { existed: true, ..a });
        }
        let id = rid("a");
        let arrow = object(vec![
            ("id", text(&id)),
            ("from", object(vec![("cardId", text(from))])),
            ("to", object(vec![("cardId", text(to))])),
        ]);
        self.apply(object(vec![("type", text("createArrow")), ("arrow", arrow)]), None)?;
        Ok(Arrow { id, from: from.to_owned(), to: to.to_owned(), existed: false })
    }
}

fn count_cards(board: &Node, test: &dyn Fn(&Node) -> bool) -> usize {
    fn walk(cards: &Node, test: &dyn Fn(&Node) -> bool, n: &mut usize) {
        for c in cards.arr() {
            if c.obj() {
                if test(c) {
                    *n += 1;
                }
                walk(c.get("children"), test, n);
            }
        }
    }
    let mut n = 0;
    walk(board.get("cards"), test, &mut n);
    n
}

// TS: hub/convex/lib/agentBoards.ts:568 (arrowsOf)
pub(crate) fn arrows_of(board: &Node) -> Vec<Arrow> {
    board
        .get("arrows")
        .arr()
        .iter()
        .filter(|a| a.obj() && a.get("from").obj() && a.get("to").obj())
        .map(|a| Arrow {
            id: plain(a.get("id")),
            from: plain(a.get("from").get("cardId")),
            to: plain(a.get("to").get("cardId")),
            existed: false,
        })
        .collect()
}

/// An arrow an agent asked for, each end named as CardNames reads it.
pub(crate) struct Wanted {
    pub from: Node,
    pub to: Node,
    pub at: String,
}

// TS: hub/convex/lib/agentBoards.ts:578 (arrowsFrom): arrows from an agent, [{from, to}].
pub(crate) fn arrows_from(raw: &Node, field: &str, max: usize) -> AppResult<Vec<Wanted>> {
    if matches!(raw, Node::Undefined | Node::Scalar(Value::Null)) {
        return Ok(vec![]);
    }
    if !raw.array() {
        return Err(bad(field, &format!("must be a list of {{from, to}}, not {}", shown(raw))));
    }
    let list = raw.arr();
    if list.len() > max {
        return Err(too_many(field, list.len(), max, ""));
    }
    let mut out = vec![];
    for (i, x) in list.iter().enumerate() {
        let here = format!("{field}[{i}]");
        let arrow = object_at(x, &here)?;
        only_fields(arrow, &here, &["from", "to"])?;
        if !has(arrow, "from") || !has(arrow, "to") {
            return Err(bad(&here, "needs from and to"));
        }
        out.push(Wanted { from: arrow.get("from").clone(), to: arrow.get("to").clone(), at: here });
    }
    Ok(out)
}

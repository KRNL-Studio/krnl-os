//! board_edit's edits, each applied through the writer. TS: hub/convex/lib/agentBoards.ts:592-1018.

use super::super::board_ops::{find_card, find_part, strict_eq, Node};
use super::cards::{arrows_of, part_from, BoardWriter, PartLookups};
use super::*;

pub(super) const EDIT_OPS: [&str; 16] = [
    "text",
    "items",
    "tick",
    "style",
    "resize",
    "move",
    "delete",
    "add_part",
    "remove_part",
    "move_part",
    "connect",
    "disconnect",
    "board",
    "frame",
    "edit_frame",
    "remove_frame",
];
pub(super) const PART_FIELDS: [&str; 11] =
    ["kind", "text", "items", "url", "title", "description", "image", "board", "open", "parts", "textSize"];
pub(super) fn edit_fields(op: &str) -> Vec<&'static str> {
    let fixed: &[&str] = match op {
        "text" => &["card", "part", "text"],
        "items" => &["card", "part", "items"],
        "tick" => &["card", "part", "item", "done"],
        "style" => &["card", "part", "fill", "border", "bare", "shape", "textSize"],
        "resize" => &["card", "width", "height"],
        "move" => &["card", "x", "y"],
        "delete" => &["card"],
        "add_part" => &["card", "index", "inside"],
        "remove_part" => &["card", "part"],
        "move_part" => &["card", "part", "index", "inside"],
        "connect" => &["from", "to"],
        "disconnect" => &["arrow", "from", "to"],
        "board" => &["wrap", "overlap"],
        "frame" => &["name", "cards"],
        "edit_frame" => &["frame", "name", "cards"],
        "remove_frame" => &["frame"],
        _ => &[],
    };
    let mut out = vec!["op"];
    out.extend_from_slice(fixed);
    if op == "add_part" {
        out.extend_from_slice(&PART_FIELDS);
    }
    out
}

/// A part a call names: where it is on its card, and the part as it was found.
struct PartHit {
    path: Vec<String>,
    cmp: Node,
}
fn part_hit(card: &Node, id: &Node) -> AppResult<Option<PartHit>> {
    Ok(find_part(card, id)?.map(|path| PartHit { cmp: card.at(&path).clone(), path }))
}

fn card_at(board: &Node, e: &Node, at: &str, field: &str) -> AppResult<Node> {
    let reference = e.get(field);
    let Some(id) = reference.str().filter(|s| !s.is_empty()) else {
        return Err(bad(
            &format!("{at}.{field}"),
            &format!("must be a card id from board_read, not {}", shown(reference)),
        ));
    };
    match find_card(board, &text(id))? {
        Some(hit) => Ok(board.at(&hit.path).clone()),
        None => Err(bad(
            &format!("{at}.{field}"),
            &format!("no card \"{}\" on this board. board_read lists them", plain(reference)),
        )),
    }
}
fn id_of(card: &Node) -> String {
    plain(card.get("id"))
}

// TS: hub/convex/lib/agentBoards.ts:642 (frameAt): by its id from board_read, or by its name when only
// one has it.
fn frame_at(board: &Node, e: &Node, at: &str) -> AppResult<Node> {
    let reference = e.get("frame");
    if reference.str().is_none_or(str::is_empty) {
        return Err(bad(
            &format!("{at}.frame"),
            &format!("must be a frame id from board_read, not {}", shown(reference)),
        ));
    }
    let frames: Vec<&Node> = board.get("frames").arr().iter().filter(|f| f.obj()).collect();
    if let Some(f) = frames.iter().find(|f| strict_eq(f.get("id"), reference)) {
        return Ok((*f).clone());
    }
    let named: Vec<&&Node> = frames.iter().filter(|f| strict_eq(f.get("name"), reference)).collect();
    if named.len() > 1 {
        return Err(bad(
            &format!("{at}.frame"),
            &format!("{} frames are called \"{}\". Use its id from board_read", named.len(), plain(reference)),
        ));
    }
    match named.first() {
        Some(f) => Ok((**f).clone()),
        None => Err(bad(
            &format!("{at}.frame"),
            &format!("no frame \"{}\" on this board. board_read lists them", plain(reference)),
        )),
    }
}

fn frame_name_at(e: &Node, at: &str) -> AppResult<String> {
    let name = e.get("name").str().map(js_trim).unwrap_or("");
    if name.is_empty() {
        return Err(bad(&format!("{at}.name"), &format!("must be the frame's name, not {}", shown(e.get("name")))));
    }
    if js_len(name) > MAX_FRAME_NAME {
        return Err(bad(
            &format!("{at}.name"),
            &format!("is {} characters, and a frame's name has at most {MAX_FRAME_NAME}", js_len(name)),
        ));
    }
    Ok(name.to_owned())
}

/// `new Set(list)`: the first of each value. Objects and lists are never the same as another.
fn distinct(list: &[Node]) -> Vec<&Node> {
    let mut out: Vec<&Node> = vec![];
    for x in list {
        let scalar = matches!(x, Node::Scalar(_) | Node::Undefined);
        if !(scalar && out.iter().any(|y| strict_eq(x, y))) {
            out.push(x);
        }
    }
    out
}

// TS: hub/convex/lib/agentBoards.ts:662 (frameCardsAt). As in the canvas, a frame goes round cards on
// the board itself, not cards inside others.
fn frame_cards_at(board: &Node, e: &Node, at: &str) -> AppResult<Node> {
    if e.get("cards").arr().is_empty() {
        return Err(bad(&format!("{at}.cards"), "must list at least one card id from board_read"));
    }
    let top: Vec<&Node> = board.get("cards").arr().iter().map(|c| c.get("id")).collect();
    let mut out = vec![];
    for (i, reference) in distinct(e.get("cards").arr()).into_iter().enumerate() {
        let here = format!("{at}.cards[{i}]");
        let card = card_at(board, &object(vec![("card", reference.clone())]), &here, "card")?;
        if !top.iter().any(|id| strict_eq(id, card.get("id"))) {
            return Err(bad(
                &here,
                &format!(
                    "card \"{}\" is inside another card, and only cards on the board itself can be framed",
                    plain(reference)
                ),
            ));
        }
        out.push(object(vec![("cardId", card.get("id").clone())]));
    }
    Ok(Node::Array(out))
}

/// Every part on a card, inside toggles too, with where each one is.
fn parts_of(card: &Node) -> Vec<PartHit> {
    fn walk(list: &Node, path: &[String], out: &mut Vec<PartHit>) {
        for (i, p) in list.arr().iter().enumerate() {
            if p.obj() {
                let mut here = path.to_vec();
                here.push(i.to_string());
                out.push(PartHit { path: here.clone(), cmp: p.clone() });
                here.push("children".into());
                walk(p.get("children"), &here, out);
            }
        }
    }
    let mut out = vec![];
    walk(card.get("components"), &["components".to_owned()], &mut out);
    out
}

fn kind_in(p: &Node, kinds: &[&str]) -> bool {
    p.get("kind").str().is_some_and(|k| kinds.contains(&k))
}

// TS: hub/convex/lib/agentBoards.ts:689 (partAt): the part an edit names, or the only part of the
// right kind when it names none.
fn part_at(card: &Node, e: &Node, at: &str, kinds: &[&str], what: &str) -> AppResult<PartHit> {
    if has(e, "part") {
        let part = e.get("part");
        if part.str().is_none() {
            return Err(bad(&format!("{at}.part"), &format!("must be a part id from board_read, not {}", shown(part))));
        }
        let Some(hit) = part_hit(card, part)? else {
            return Err(bad(
                &format!("{at}.part"),
                &format!(
                    "no part \"{}\" on card {}. board_read lists each card's parts",
                    plain(part),
                    plain(card.get("id"))
                ),
            ));
        };
        if !kind_in(&hit.cmp, kinds) {
            return Err(bad(
                &format!("{at}.part"),
                &format!(
                    "part {} is {}; {what} works on {}",
                    plain(part),
                    shown(hit.cmp.get("kind")),
                    kinds.join(", ")
                ),
            ));
        }
        return Ok(hit);
    }
    let mut fits: Vec<PartHit> = parts_of(card).into_iter().filter(|p| kind_in(&p.cmp, kinds)).collect();
    // As TS, the first part with that id, which may be an earlier part of another kind. find_part only
    // misses an id that is an object or a list, where TS's === on the same object finds this part, so
    // its place is the TS answer; strict_eq stays as === is for ids read back from JSON.
    if fits.len() == 1 {
        return Ok(match part_hit(card, fits[0].cmp.get("id"))? {
            Some(hit) => hit,
            None => fits.remove(0),
        });
    }
    if fits.is_empty() {
        return Err(bad(
            at,
            &format!("card {} has no {} part; add one with add_part", plain(card.get("id")), kinds.join(" or ")),
        ));
    }
    Err(bad(
        &format!("{at}.part"),
        &format!(
            "card {} has {} parts this could be ({}); name one",
            plain(card.get("id")),
            fits.len(),
            fits.iter().map(|p| plain(p.cmp.get("id"))).collect::<Vec<_>>().join(", ")
        ),
    ))
}

/// A toggle on the card to put a part in, or none for the card itself.
fn inside_at(card: &Node, e: &Node, at: &str) -> AppResult<Option<PartHit>> {
    if !has(e, "inside") {
        return Ok(None);
    }
    let inside = e.get("inside");
    if inside.str().is_none() {
        return Err(bad(&format!("{at}.inside"), &format!("must be a toggle's part id, not {}", shown(inside))));
    }
    match part_hit(card, inside)? {
        Some(hit) if hit.cmp.get("kind").str() == Some("toggle") => Ok(Some(hit)),
        _ => Err(bad(
            &format!("{at}.inside"),
            &format!("no toggle \"{}\" on card {}", plain(inside), plain(card.get("id"))),
        )),
    }
}

/// How many toggles a part sits inside: 0 on the card itself.
fn level_of(card: &Node, cmp_id: &Node) -> i64 {
    fn walk(list: &Node, level: i64, cmp_id: &Node) -> i64 {
        if !list.array() || level > 100 {
            return -1;
        }
        for p in list.arr() {
            if !p.obj() {
                continue;
            }
            if strict_eq(p.get("id"), cmp_id) {
                return level;
            }
            let inner = walk(p.get("children"), level + 1, cmp_id);
            if inner >= 0 {
                return inner;
            }
        }
        -1
    }
    walk(card.get("components"), 0, cmp_id)
}

/// How many levels a part opens below itself: 0 for a plain part, 1 for an empty toggle, more for
/// toggles inside it.
fn height_of(part: &Node, depth: usize) -> i64 {
    let children = part.get("children");
    if part.get("kind").str() != Some("toggle") && !children.array() {
        return 0;
    }
    if !children.array() || depth > 100 {
        return 1;
    }
    1 + children.arr().iter().filter(|c| c.obj()).map(|c| height_of(c, depth + 1)).fold(0, i64::max)
}

/// The level a part put `inside` a toggle would sit at, refused past the nesting limit.
fn level_inside(card: &Node, inside: Option<&PartHit>, height: i64, at: &str) -> AppResult<i64> {
    let level = inside.map_or(0, |i| level_of(card, i.cmp.get("id")) + 1);
    if level + height > LIMIT_DEPTH {
        return Err(bad(
            &format!("{at}.inside"),
            &format!("toggles nest at most {LIMIT_DEPTH} deep, and this would put a part {} deep", level + height),
        ));
    }
    Ok(level)
}

fn index_at(e: &Node, at: &str, length: usize) -> AppResult<Option<f64>> {
    if !has(e, "index") {
        return Ok(None);
    }
    let index = e.get("index");
    let Some(n) = number_of(index).filter(|n| n.fract() == 0.0) else {
        return Err(bad(&format!("{at}.index"), &format!("must be a whole number, not {}", shown(index))));
    };
    if n < 0.0 || n > length as f64 {
        return Err(bad(&format!("{at}.index"), &format!("must be from 0 to {length} (it is {})", plain(index))));
    }
    Ok(Some(n))
}

/// The list a part goes into: a toggle's children, or the card's own parts. None is a toggle with no
/// list yet, which TS reads as a new empty one.
fn target_of(inside: Option<&PartHit>) -> Option<Vec<String>> {
    match inside {
        Some(i) if i.cmp.get("children").array() => {
            let mut p = i.path.clone();
            p.push("children".into());
            Some(p)
        }
        Some(_) => None,
        None => Some(vec!["components".into()]),
    }
}

fn op(fields: Vec<(&str, Node)>) -> Node {
    object(fields)
}
/// An edit's answer. A field that is None (TS `undefined`, a part or frame with no id) is left out, as
/// JSON leaves it out.
fn result(op: &str, fields: Vec<(&str, Option<Value>)>) -> Value {
    let mut out = Map::new();
    out.insert("op".into(), Value::String(op.into()));
    for (k, v) in fields {
        if let Some(v) = v {
            out.insert(k.into(), v);
        }
    }
    Value::Object(out)
}
fn id_value(x: &Node) -> Value {
    value(x).unwrap_or(Value::Null)
}

/// Board links a new part names: the caller looks up each one (TS `fill`) and gives back its key
/// and name, in order.
pub(crate) type Fill<'a> = dyn FnMut(&PartLookups) -> AppResult<Vec<(String, String)>> + 'a;

// TS: hub/convex/lib/agentBoards.ts:776 (applyEdit): one edit from board_edit, applied through the
// writer. `fill` looks up the images and board links a new part names, before its op is written down.
pub(crate) fn apply_edit(w: &mut BoardWriter, raw: &Node, at: &str, fill: &mut Fill<'_>) -> AppResult<Value> {
    let e = object_at(raw, at)?;
    let kind = e.get("op");
    let Some(name) = kind.str().filter(|o| EDIT_OPS.contains(o)) else {
        return Err(bad(&format!("{at}.op"), &format!("must be one of {}, not {}", EDIT_OPS.join(", "), shown(kind))));
    };
    only_fields(e, at, &edit_fields(name))?;
    let board = &w.board;
    match name {
        "text" => {
            let card = card_at(board, e, at, "card")?;
            let kinds: Vec<&str> = TEXT_PARTS.iter().map(|(k, _)| *k).collect();
            let hit = part_at(&card, e, at, &kinds, "text")?;
            // A part of another kind sharing the id has no limit, as `length > undefined` is never true.
            let max = text_limit(hit.cmp.get("kind").str().unwrap_or("")).unwrap_or(usize::MAX);
            let Some(t) = text_at(e, "text", at, max)? else { return Err(bad(&format!("{at}.text"), "is required")) };
            w.apply(
                op(vec![
                    ("type", text("patchComponent")),
                    ("cardId", card.get("id").clone()),
                    ("cmpId", hit.cmp.get("id").clone()),
                    ("patch", object(vec![("text", text(&t))])),
                ]),
                Some("Edit text"),
            )?;
            Ok(result(name, vec![("card", Some(Value::String(id_of(&card)))), ("part", value(hit.cmp.get("id")))]))
        }
        "items" => {
            let card = card_at(board, e, at, "card")?;
            let hit = part_at(&card, e, at, &["bullets", "checklist"], "items")?;
            let ticks = hit.cmp.get("kind").str() == Some("checklist");
            let list = items_at(e, "items", at, ticks)?;
            let Some(list) = list.filter(|l| !l.items.is_empty()) else {
                return Err(bad(&format!("{at}.items"), "needs at least one item"));
            };
            let items = Node::Array(list.items.iter().map(|t| text(t)).collect());
            let patch = if !ticks {
                object(vec![("items", items)])
            } else {
                // An item given as plain text keeps the tick it had, if it was there before.
                let mut was: Vec<(&str, bool)> = vec![];
                let old_done = hit.cmp.get("done").arr();
                for (i, t) in hit.cmp.get("items").arr().iter().enumerate() {
                    if let Some(t) = t.str() {
                        if !was.iter().any(|(k, _)| *k == t) {
                            let ticked = old_done.get(i).is_some_and(|d| matches!(d, Node::Scalar(Value::Bool(true))));
                            was.push((t, ticked));
                        }
                    }
                }
                let done = list
                    .items
                    .iter()
                    .enumerate()
                    .map(|(i, t)| {
                        boolean(
                            list.done[i]
                                .unwrap_or_else(|| was.iter().find(|(k, _)| k == t).is_some_and(|(_, ticked)| *ticked)),
                        )
                    })
                    .collect();
                object(vec![("items", items), ("done", Node::Array(done))])
            };
            w.apply(
                op(vec![
                    ("type", text("patchComponent")),
                    ("cardId", card.get("id").clone()),
                    ("cmpId", hit.cmp.get("id").clone()),
                    ("patch", patch),
                ]),
                Some("Edit list"),
            )?;
            Ok(result(name, vec![("card", Some(Value::String(id_of(&card)))), ("part", value(hit.cmp.get("id")))]))
        }
        "tick" => {
            let card = card_at(board, e, at, "card")?;
            let hit = part_at(&card, e, at, &["checklist"], "tick")?;
            let raw = hit.cmp.get("items").arr();
            let items: Vec<String> = raw.iter().map(plain).collect();
            let item = e.get("item");
            let at_item = match item {
                Node::Scalar(Value::Number(n)) if n.as_f64().is_some_and(|n| n.fract() == 0.0) => {
                    let n = n.as_f64().unwrap_or(0.0);
                    if n < 0.0 || n >= items.len() as f64 {
                        return Err(bad(
                            &format!("{at}.item"),
                            &format!(
                                "there is no item {} (the list has {}, counted from 0)",
                                js_number_json(n),
                                items.len()
                            ),
                        ));
                    }
                    n as usize
                }
                Node::Scalar(Value::String(s)) => match items.iter().position(|t| t == s) {
                    Some(i) => i,
                    None => {
                        let want = js_trim(s).to_lowercase();
                        let loose: Vec<usize> = items
                            .iter()
                            .enumerate()
                            .filter(|(_, t)| js_trim(t).to_lowercase() == want)
                            .map(|(i, _)| i)
                            .collect();
                        if loose.len() != 1 {
                            let listed: Vec<String> =
                                items.iter().enumerate().map(|(i, t)| format!("{i}: {t}")).collect();
                            return Err(bad(
                                &format!("{at}.item"),
                                &format!("no item {} in that checklist. Its items: {}", shown(item), listed.join("; ")),
                            ));
                        }
                        loose[0]
                    }
                },
                _ => {
                    return Err(bad(
                        &format!("{at}.item"),
                        &format!("must be the item's place (from 0) or its text, not {}", shown(item)),
                    ))
                }
            };
            let want = bool_at(e, "done", at)?.unwrap_or(true);
            // The canvas sends the whole list with every tick, its ticks made as long as its items.
            let old = hit.cmp.get("done");
            let mut done: Vec<bool> = (0..items.len())
                .map(|i| old.array() && matches!(old.arr().get(i), Some(Node::Scalar(Value::Bool(true)))))
                .collect();
            let (card_id, part) = (Some(Value::String(id_of(&card))), value(hit.cmp.get("id")));
            if done[at_item] == want {
                return Ok(result(
                    name,
                    vec![("card", card_id), ("part", part), ("unchanged", Some(Value::Bool(true)))],
                ));
            }
            done[at_item] = want;
            let patch = object(vec![
                ("items", Node::Array(raw.to_vec())),
                ("done", Node::Array(done.into_iter().map(boolean).collect())),
            ]);
            w.apply(
                op(vec![
                    ("type", text("patchComponent")),
                    ("cardId", card.get("id").clone()),
                    ("cmpId", hit.cmp.get("id").clone()),
                    ("patch", patch),
                ]),
                Some(if want { "Tick" } else { "Untick" }),
            )?;
            Ok(result(name, vec![("card", card_id), ("part", part)]))
        }
        "style" => {
            let card = card_at(board, e, at, "card")?;
            let fill = fill_at(e, "fill", at)?;
            let border = bool_at(e, "border", at)?;
            let bare = bool_at(e, "bare", at)?;
            let size = size_at(e, "textSize", at)?;
            let shape = shape_at(e, "shape", at, true)?;
            if fill.is_none() && border.is_none() && bare.is_none() && shape.is_none() && size.is_none() {
                return Err(bad(at, "give at least one of fill, border, bare, shape or textSize"));
            }
            if has(e, "part") && size.is_none() {
                return Err(bad(&format!("{at}.part"), "only textSize changes one part; the rest is the whole card"));
            }
            if bare == Some(true) && (fill.is_some() || border == Some(true)) {
                return Err(bad(at, "a bare card has no colour or border; leave fill and border out"));
            }
            if bare == Some(true) && shape.as_deref().is_some_and(|s| s != "none") {
                return Err(bad(at, "a bare card has no outline to draw a shape with"));
            }
            let card_id = card.get("id").clone();
            if let Some(shape) = &shape {
                let chrome = card.get("chrome");
                let was = if chrome.obj() { chrome.get("shape").str().unwrap_or("none") } else { "none" };
                if shape != was {
                    let patch = if shape == "none" {
                        op(vec![
                            ("type", text("setChrome")),
                            ("cardId", card_id.clone()),
                            ("patch", Node::object()),
                            ("unset", Node::Array(vec![text("shape")])),
                        ])
                    } else {
                        op(vec![
                            ("type", text("setChrome")),
                            ("cardId", card_id.clone()),
                            ("patch", object(vec![("shape", text(shape))])),
                        ])
                    };
                    w.apply(patch, Some("Card shape"))?;
                }
            }
            let mut patch = Node::object();
            if let Some(fill) = fill {
                patch.set("background", boolean(true));
                patch.set("fill", text(fill));
            }
            if let Some(border) = border {
                patch.set("border", boolean(border));
            }
            if bare == Some(true) {
                patch.set("background", boolean(false));
                patch.set("border", boolean(false));
            }
            if bare == Some(false) {
                patch.set("background", boolean(true));
                if border.is_none() {
                    patch.set("border", boolean(true));
                }
            }
            if !patch.entries().is_empty() {
                w.apply(
                    op(vec![("type", text("setChrome")), ("cardId", card_id.clone()), ("patch", patch)]),
                    Some(if fill.is_some() { "Card colour" } else { "Card style" }),
                )?;
            }
            if let Some(size) = size {
                let targets: Vec<Node> = if has(e, "part") {
                    vec![part_at(&card, e, at, &SIZED, "textSize")?.cmp]
                } else {
                    parts_of(&card).into_iter().filter(|p| kind_in(&p.cmp, &SIZED)).map(|p| p.cmp).collect()
                };
                for p in targets {
                    let now = p.get("textSize").str().filter(|s| matches!(*s, "s" | "l")).unwrap_or("m");
                    if now != size {
                        w.apply(
                            op(vec![
                                ("type", text("patchComponent")),
                                ("cardId", card_id.clone()),
                                ("cmpId", p.get("id").clone()),
                                ("patch", object(vec![("textSize", text(size))])),
                            ]),
                            Some("Text size"),
                        )?;
                    }
                }
            }
            Ok(result(name, vec![("card", Some(Value::String(id_of(&card))))]))
        }
        "resize" => {
            let card = card_at(board, e, at, "card")?;
            let width = extent_at(e, "width", at, MIN_WIDTH, MAX_WIDTH)?;
            let height = extent_at(e, "height", at, 60.0, MAX_HEIGHT)?;
            if width.is_none() && height.is_none() {
                return Err(bad(at, "give width, height or both: pixels, or \"hug\" to fit the content"));
            }
            let mut o = op(vec![("type", text("resizeCard")), ("cardId", card.get("id").clone())]);
            if let Some(width) = width {
                o.set("width", width.node());
            }
            if let Some(height) = height {
                o.set("height", height.node());
            }
            w.apply(o, None)?;
            Ok(result(name, vec![("card", Some(Value::String(id_of(&card))))]))
        }
        "move" => {
            let card = card_at(board, e, at, "card")?;
            let x = number_at(e, "x", at, -MAX_COORD, MAX_COORD)?;
            let y = number_at(e, "y", at, -MAX_COORD, MAX_COORD)?;
            let (Some(x), Some(y)) = (x, y) else { return Err(bad(at, "needs x and y")) };
            w.apply(
                op(vec![
                    ("type", text("moveCard")),
                    ("cardId", card.get("id").clone()),
                    ("x", number(x)),
                    ("y", number(y)),
                ]),
                None,
            )?;
            Ok(result(name, vec![("card", Some(Value::String(id_of(&card))))]))
        }
        "delete" => {
            let card = card_at(board, e, at, "card")?;
            w.apply(op(vec![("type", text("deleteCard")), ("cardId", card.get("id").clone())]), None)?;
            Ok(result(name, vec![("card", Some(Value::String(id_of(&card))))]))
        }
        "add_part" => {
            let card = card_at(board, e, at, "card")?;
            let inside = inside_at(&card, e, at)?;
            let length = target_of(inside.as_ref()).map_or(0, |p| card.at(&p).arr().len());
            let index = index_at(e, at, length)?;
            let mut spec = Node::object();
            for k in PART_FIELDS {
                if e.has(k) {
                    spec.set(k, e.get(k).clone());
                }
            }
            let mut lookups = PartLookups::default();
            let depth = level_inside(&card, inside.as_ref(), 0, at)?;
            let mut part = part_from(&spec, at, &mut lookups, depth)?;
            let found = fill(&lookups)?;
            lookups.link(&mut part, &found);
            let part_id = value(part.get("id"));
            let mut o = op(vec![
                ("type", text("addComponent")),
                ("cardId", card.get("id").clone()),
                ("parentCmpId", inside.as_ref().map_or_else(null, |i| nullish_or(i.cmp.get("id")))),
            ]);
            if let Some(index) = index {
                o.set("index", number(index));
            }
            o.set("component", part);
            w.apply(o, None)?;
            Ok(result(name, vec![("card", Some(Value::String(id_of(&card)))), ("part", part_id)]))
        }
        "remove_part" => {
            let card = card_at(board, e, at, "card")?;
            if !has(e, "part") {
                return Err(bad(&format!("{at}.part"), "is required"));
            }
            let kinds: Vec<&str> = PART_KINDS.iter().copied().chain(["accordion", "widget"]).collect();
            let hit = part_at(&card, e, at, &kinds, "remove_part")?;
            w.apply(
                op(vec![
                    ("type", text("removeComponent")),
                    ("cardId", card.get("id").clone()),
                    ("cmpId", hit.cmp.get("id").clone()),
                ]),
                None,
            )?;
            Ok(result(name, vec![("card", Some(Value::String(id_of(&card)))), ("part", value(hit.cmp.get("id")))]))
        }
        "move_part" => {
            let card = card_at(board, e, at, "card")?;
            if !has(e, "part") {
                return Err(bad(&format!("{at}.part"), "is required"));
            }
            let kinds: Vec<&str> = PART_KINDS.iter().copied().chain(["accordion", "widget"]).collect();
            let hit = part_at(&card, e, at, &kinds, "move_part")?;
            let inside = inside_at(&card, e, at)?;
            if let Some(i) = &inside {
                let within = object(vec![("components", Node::Array(vec![hit.cmp.clone()]))]);
                if i.path == hit.path || find_part(&within, i.cmp.get("id"))?.is_some() {
                    return Err(bad(&format!("{at}.inside"), "a part cannot go inside itself"));
                }
            }
            level_inside(&card, inside.as_ref(), height_of(&hit.cmp, 0), at)?;
            let target = target_of(inside.as_ref());
            let length = target.as_ref().map_or(0, |p| card.at(p).arr().len());
            let same_list = target.as_deref() == Some(&hit.path[..hit.path.len() - 1]);
            let room = length - usize::from(same_list);
            if !has(e, "index") {
                return Err(bad(&format!("{at}.index"), "is required: where the part goes, from 0"));
            }
            let index = index_at(e, at, room)?.unwrap_or(0.0);
            w.apply(
                op(vec![
                    ("type", text("placeComponent")),
                    ("cardId", card.get("id").clone()),
                    ("cmpId", hit.cmp.get("id").clone()),
                    ("parentCmpId", inside.as_ref().map_or_else(null, |i| nullish_or(i.cmp.get("id")))),
                    ("index", number(index)),
                ]),
                None,
            )?;
            Ok(result(name, vec![("card", Some(Value::String(id_of(&card)))), ("part", value(hit.cmp.get("id")))]))
        }
        "connect" => {
            let from = id_of(&card_at(board, e, at, "from")?);
            let to = id_of(&card_at(board, e, at, "to")?);
            let arrow = w.connect(&from, &to, at)?;
            let mut out = vec![("arrow", Some(Value::String(arrow.id)))];
            if arrow.existed {
                out.push(("existed", Some(Value::Bool(true))));
            }
            Ok(result(name, out))
        }
        "disconnect" => {
            let arrows = arrows_of(board);
            let gone: Vec<Node> = if has(e, "arrow") {
                if has(e, "from") || has(e, "to") {
                    return Err(bad(at, "give arrow, or from and to, not both"));
                }
                let arrow = e.get("arrow");
                if !arrows.iter().any(|a| arrow.str() == Some(a.id.as_str())) {
                    return Err(bad(
                        &format!("{at}.arrow"),
                        &format!("no arrow {} on this board. board_read lists them", shown(arrow)),
                    ));
                }
                vec![arrow.clone()]
            } else {
                if !has(e, "from") || !has(e, "to") {
                    return Err(bad(at, "give the arrow id, or from and to"));
                }
                let (from, to) = (e.get("from").str(), e.get("to").str());
                let gone: Vec<Node> = arrows
                    .iter()
                    .filter(|a| from == Some(a.from.as_str()) && to == Some(a.to.as_str()))
                    .map(|a| text(&a.id))
                    .collect();
                if gone.is_empty() {
                    return Err(bad(at, &format!("no arrow from {} to {}", shown(e.get("from")), shown(e.get("to")))));
                }
                gone
            };
            for id in &gone {
                w.apply(op(vec![("type", text("deleteArrow")), ("arrowId", id.clone())]), None)?;
            }
            Ok(result(name, vec![("arrows", Some(Value::Array(gone.iter().map(id_value).collect())))]))
        }
        "board" => {
            // The canvas toolbar's Wrapping and Overlap mode. Overlap off is the board's `push`: cards
            // push each other aside.
            let wrap = bool_at(e, "wrap", at)?;
            let overlap = bool_at(e, "overlap", at)?;
            if wrap.is_none() && overlap.is_none() {
                return Err(bad(at, "give wrap, overlap or both"));
            }
            let mut patch = Node::object();
            if let Some(wrap) = wrap {
                patch.set("wrap", boolean(wrap));
            }
            if let Some(overlap) = overlap {
                patch.set("push", boolean(!overlap));
            }
            let label = if wrap.is_some() && overlap.is_none() { "Wrapping" } else { "Overlap mode" };
            w.apply(op(vec![("type", text("setBoard")), ("patch", patch)]), Some(label))?;
            Ok(result(name, vec![]))
        }
        "frame" => {
            let id = rid("f");
            let frame =
                object(vec![("name", text(&frame_name_at(e, at)?)), ("members", frame_cards_at(board, e, at)?)]);
            w.apply(
                op(vec![("type", text("setFrame")), ("frameId", text(&id)), ("frame", frame)]),
                Some("Frame cards"),
            )?;
            Ok(result(name, vec![("frame", Some(Value::String(id)))]))
        }
        "edit_frame" => {
            let frame = frame_at(board, e, at)?;
            if !has(e, "name") && !has(e, "cards") {
                return Err(bad(at, "give name, cards or both"));
            }
            let mut next = frame.clone();
            if has(e, "name") {
                next.set("name", text(&frame_name_at(e, at)?));
            }
            if has(e, "cards") {
                next.set("members", frame_cards_at(board, e, at)?);
            }
            let label = if has(e, "cards") { "Change frame" } else { "Rename frame" };
            w.apply(
                op(vec![("type", text("setFrame")), ("frameId", frame.get("id").clone()), ("frame", next)]),
                Some(label),
            )?;
            Ok(result(name, vec![("frame", value(frame.get("id")))]))
        }
        "remove_frame" => {
            let frame = frame_at(board, e, at)?;
            w.apply(op(vec![("type", text("setFrame")), ("frameId", frame.get("id").clone())]), Some("Remove frame"))?;
            Ok(result(name, vec![("frame", value(frame.get("id")))]))
        }
        _ => unreachable!("an edit op checked above"),
    }
}

/// `x ?? null`.
fn nullish_or(x: &Node) -> Node {
    match x {
        Node::Undefined => null(),
        other => other.clone(),
    }
}

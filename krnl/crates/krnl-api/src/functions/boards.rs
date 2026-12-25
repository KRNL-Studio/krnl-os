//! Board snapshots, operations, history and media. TS: hub/convex/boards.ts.
use super::args::{args, id_arg, optional};
use super::board_ops::{
    assert_board_depth, parse_board_json, parse_board_snapshot, places_are_numbers, Node, BAD_PLACE_BOARD,
    BAD_PLACE_OP, BOARD_OP_TYPES, MAX_BOARD, MAX_OP,
};
use super::files_access::claims_of;
use super::js::{js_len, js_number, js_slice, js_trim, truthy};
use super::prosemirror::take_rows;
use super::{fields, now_ms, str_of, Functions, Run};
use crate::access::{
    access, assert_can_at, member_of, require_member, seen_member, unique, visible_folder, Feature, Level, Place,
};
use crate::rpc::{Ctx, Reply};
use crate::storage::{self, UploadGrant};
use krnl_core::access::{Viewer, Visible};
use krnl_core::id::is_id_of;
use krnl_core::{AppError, AppResult, Table};
use krnl_store::{Doc, Index, Order, Read, Write};
use rand::Rng;
use serde::Deserialize;
use serde_json::value::RawValue;
use serde_json::{json, Value};
use std::cell::RefCell;
use std::collections::HashMap;

pub const FUNCTIONS: Functions = &[
    ("boards:list", Run::Query(list)),
    ("boards:archived", Run::Query(archived)),
    ("boards:create", Run::Mutation(create)),
    ("boards:load", Run::Query(load)),
    ("boards:history", Run::Query(history)),
    ("boards:ops", Run::Query(ops)),
    ("boards:appendOps", Run::Mutation(append_ops)),
    ("boards:saveSnapshot", Run::Mutation(save_snapshot)),
    ("boards:update", Run::Mutation(update)),
    ("boards:uploadUrl", Run::Mutation(upload_url)),
    ("boards:addMedia", Run::Mutation(add_media)),
    ("boards:media", Run::Query(media)),
];
fn bad(s: &str) -> AppError {
    AppError::app("bad_request", s)
}
fn no_board() -> AppError {
    AppError::app("not_found", "No such canvas")
}
fn id(d: &Doc) -> &str {
    str_of(d, "_id")
}
fn number(d: &Doc, k: &str) -> f64 {
    d.get(k).and_then(Value::as_f64).unwrap_or(0.0)
}
fn shown(ctx: &Ctx, r: &Read, b: &Doc, v: Value) -> Reply {
    let (_, me) = seen_member(ctx, r, str_of(b, "workspaceId"))?.ok_or_else(no_board)?;
    Ok(me.map(|_| v))
}
// TS: hub/convex/boards.ts:12 (starter)
fn starter(name: &str) -> String {
    let n: u64 = rand::thread_rng().gen_range(0..36u64.pow(8));
    let mut n = n;
    let mut key = String::new();
    for _ in 0..8 {
        key.insert(0, char::from_digit((n % 36) as u32, 36).unwrap());
        n /= 36;
    }
    format!(
        "{{\"id\":\"b{key}\",\"name\":{},\"theme\":\"paper\",\"links\":[],\"arrows\":[],\"cards\":[]}}",
        json!(name)
    )
}
// TS: hub/convex/boards.ts:16 (readable)
pub(crate) fn readable(ctx: &Ctx, r: &Read, board_id: &str) -> AppResult<Option<(Doc, Doc, bool)>> {
    let Some(b) = r.get(Table::Boards, board_id)?.filter(|b| !truthy(b.get("archived"))) else { return Ok(None) };
    let Some(me) = member_of(ctx, r, str_of(&b, "workspaceId"))? else { return Ok(None) };
    let perms = access(ctx, r, &me).at(&Place::of(&b))?;
    Ok((perms.boards >= Level::View).then_some((b, me, perms.boards >= Level::Edit)))
}
// TS: hub/convex/boards.ts:26 (canPreview). An internalQuery there, so it is not registered: only the
// link preview action asks it.
pub(crate) fn can_preview(ctx: &Ctx, r: &Read, board_id: &str) -> AppResult<bool> {
    Ok(readable(ctx, r, board_id)?.is_some_and(|(_, _, edit)| edit))
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct BoardArgs {
    board_id: String,
}
fn board_arg(a: Value) -> AppResult<String> {
    let BoardArgs { board_id } = args(a)?;
    id_arg(&board_id, Table::Boards, "boardId")?;
    Ok(board_id)
}
// TS: hub/convex/boards.ts:32 (editable)
fn editable(ctx: &Ctx, r: &Read, board_id: &str) -> AppResult<(Doc, Doc)> {
    let b = r.get(Table::Boards, board_id)?.filter(|b| !truthy(b.get("archived"))).ok_or_else(no_board)?;
    let me = require_member(ctx, r, str_of(&b, "workspaceId"))?;
    assert_can_at(ctx, r, &me, &Place::of(&b), Feature::Boards, Level::Edit, "canvas")?;
    Ok((b, me))
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ListArgs {
    workspace_id: String,
    #[serde(default, deserialize_with = "optional")]
    project_id: Option<String>,
}
fn list_args(a: Value) -> AppResult<ListArgs> {
    let a: ListArgs = args(a)?;
    id_arg(&a.workspace_id, Table::Workspaces, "workspaceId")?;
    if let Some(p) = &a.project_id {
        id_arg(p, Table::Projects, "projectId")?;
    }
    Ok(a)
}
fn board_range(a: &ListArgs, archived: bool) -> AppResult<krnl_store::IndexRange> {
    Ok(Index::get(Table::Boards, "by_workspaceId_and_projectId_and_archived")?
        .eq("workspaceId", a.workspace_id.as_str())
        .eq("projectId", a.project_id.as_ref().map_or(Value::Null, |p| json!(p)))
        .eq("archived", archived))
}
fn copy(out: &mut Value, b: &Doc, keys: &[&str]) {
    for k in keys {
        if let Some(v) = b.get(*k) {
            out[*k] = v.clone();
        }
    }
}
// TS: hub/convex/boards.ts:52 (list)
fn list(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let a = list_args(a)?;
    let Some((viewer, me)) = seen_member(ctx, r, &a.workspace_id)? else { return Ok(Visible::empty()) };
    let ac = access(ctx, r, me.get());
    let perms = ac.perms(a.project_id.as_deref())?;
    if perms.boards < Level::View {
        return Ok(Visible::empty());
    }
    let failed = RefCell::new(None);
    let keep = |_: &Viewer, b: &Doc| {
        ac.open(b.get("folderId").and_then(Value::as_str)).unwrap_or_else(|e| {
            *failed.borrow_mut() = Some(e);
            true
        })
    };
    let (rows, _) = r.walk(&board_range(&a, false)?, Order::Asc, None)?.visible_page(&viewer, &keep, 500);
    if let Some(e) = failed.into_inner() {
        return Err(e);
    }
    let mut out = vec![];
    for row in rows {
        let b = row.get();
        let who = r.get(Table::Members, str_of(b, "updatedBy"))?;
        let mut o = json!({"_id":b["_id"],"key":"","cards":0,"preview":[],"updatedBy":who.as_ref().map(|m|str_of(m,"name")).unwrap_or("someone")});
        copy(&mut o, b, &["folderId", "name", "theme", "updatedAt"]);
        if let Ok((key, cards, preview)) = snapshot_summary(str_of(b, "board")) {
            o["key"] = json!(key);
            o["cards"] = json!(cards);
            o["preview"] = json!(preview);
        }
        out.push(o);
    }
    out.sort_by(|a, b| b["updatedAt"].as_f64().unwrap_or(0.0).total_cmp(&a["updatedAt"].as_f64().unwrap_or(0.0)));
    Ok(me.map(|_| json!({"boards":out,"canEdit":perms.boards>=Level::Edit})))
}
/// What the list of boards shows of one board: its key, how many cards it holds, and up to 24 of those
/// cards as boxes with a label. A snapshot is anyone's to write, so a value is read only when it has the
/// type the list shows. A card that is not an object, or has no numeric place, is left out; a size that
/// is not a number is the default; a label that is not text is empty. TS: boardSummary, hub/convex/lib/boardOps.ts.
pub fn board_summary(board: &Node) -> (String, usize, Vec<Value>) {
    let cards = board.get("cards").arr();
    (board.get("id").str().unwrap_or("").to_owned(), cards.len(), boxes(cards))
}

/// The cards a list draws of one board.
const BOXES: usize = 24;

fn boxes(cards: &[Node]) -> Vec<Value> {
    let number = |n: &Node| n.scalar().and_then(Value::as_f64).filter(|v| v.is_finite());
    let mut preview = vec![];
    for c in cards.iter().take(BOXES).filter(|c| c.obj()) {
        let (Some(x), Some(y)) = (number(c.get("x")), number(c.get("y"))) else { continue };
        let size = |key, default: f64| number(c.get(key).get("value")).unwrap_or(default);
        let label = c
            .get("components")
            .arr()
            .first()
            .and_then(|k| [k.get("text"), k.get("title")].into_iter().find_map(Node::str))
            .unwrap_or("");
        preview.push(json!({
            "x": js_number(x),
            "y": js_number(y),
            "w": js_number(size("width", 380.0).clamp(100.0, 760.0)),
            "h": js_number(size("height", 180.0).clamp(80.0, 500.0)),
            "label": js_slice(label, 36),
        }));
    }
    preview
}

/// `board_summary` of a stored snapshot. Only the cards it draws are read. The others are counted, and the rest of the
/// board is passed over.
pub(super) fn snapshot_summary(snapshot: &str) -> AppResult<(String, usize, Vec<Value>)> {
    let read = |json: &str| parse_board_snapshot(json, "Canvas is not valid JSON");
    let Ok(board) = serde_json::from_str::<HashMap<String, &RawValue>>(snapshot) else {
        return Ok(board_summary(&read(snapshot)?));
    };
    let cards: Vec<&RawValue> =
        board.get("cards").and_then(|cards| serde_json::from_str(cards.get()).ok()).unwrap_or_default();
    let drawn = cards.iter().take(BOXES).map(|card| read(card.get())).collect::<AppResult<Vec<_>>>()?;
    let key = board.get("id").map(|id| read(id.get())).transpose()?;
    Ok((key.as_ref().and_then(Node::str).unwrap_or("").to_owned(), cards.len(), boxes(&drawn)))
}
// TS: hub/convex/boards.ts:96 (archived)
fn archived(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let a = list_args(a)?;
    let Some((viewer, me)) = seen_member(ctx, r, &a.workspace_id)? else {
        return Ok(Visible::empty().map(|_: Value| json!([])));
    };
    let ac = access(ctx, r, me.get());
    let failed = RefCell::new(None);
    let keep = |_: &Viewer, b: &Doc| {
        ac.can(&Place::of(b), Feature::Boards, Level::View).unwrap_or_else(|e| {
            *failed.borrow_mut() = Some(e);
            true
        })
    };
    let (rows, _) = r.walk(&board_range(&a, true)?, Order::Asc, None)?.visible_page(&viewer, &keep, 200);
    if let Some(e) = failed.into_inner() {
        return Err(e);
    }
    let mut out = vec![];
    for b in rows {
        let b = b.get();
        out.push(json!({"_id":b["_id"],"name":b["name"],"updatedAt":b["updatedAt"],"createdBy":b["createdBy"],"canEdit":ac.can(&Place::of(b),Feature::Boards,Level::Edit)?}));
    }
    out.sort_by(|a, b| b["updatedAt"].as_f64().unwrap_or(0.0).total_cmp(&a["updatedAt"].as_f64().unwrap_or(0.0)));
    Ok(me.map(|_| json!(out)))
}
#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct CreateBoard {
    #[serde(default, deserialize_with = "optional")]
    pub project_id: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    pub folder_id: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    pub name: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    pub board: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    pub theme: Option<String>,
}
// TS: hub/convex/boards.ts:121 (createBoard)
pub(crate) fn create_board(ctx: &Ctx, w: &Write, me: &Doc, a: CreateBoard) -> AppResult<String> {
    if let Some(p) = &a.project_id {
        if !w.get(Table::Projects, p)?.is_some_and(|p| p.get("workspaceId") == me.get("workspaceId")) {
            return Err(AppError::app("not_found", "No such project"));
        }
    }
    if let Some(f) = &a.folder_id {
        if a.project_id.is_none() {
            return Err(bad("Only things in a project go in its folders"));
        }
        visible_folder(&access(ctx, w, me), f, a.project_id.as_deref())?;
    }
    let place = Place { project_id: a.project_id.clone(), folder_id: a.folder_id.clone(), ..Place::default() };
    assert_can_at(ctx, w, me, &place, Feature::Boards, Level::Edit, "folder")?;
    let raw_name = a.name.as_deref().unwrap_or("");
    let starter_name = js_slice(js_trim(raw_name), 120);
    let given = a.board.is_some();
    let board =
        a.board.unwrap_or_else(|| starter(if starter_name.is_empty() { "Untitled canvas" } else { starter_name }));
    if js_len(&board) > MAX_BOARD {
        return Err(bad("That canvas is too large"));
    }
    let theme = theme_of(&board, a.theme.as_ref().map(|s| json!(s)).unwrap_or(json!("paper")), a.theme.is_some())?;
    if given && !places_are_numbers(&parse_board_snapshot(&board, "Canvas is not valid JSON")?) {
        return Err(bad(BAD_PLACE_BOARD));
    }
    // The host rejects a sliced lone surrogate on insertion, after board size/JSON checks.
    let name = clean_name(raw_name)?;
    let mut row = fields(
        json!({"workspaceId":me["workspaceId"],"name":name,"theme":theme,"board":board,"snapshotAt":0,"createdBy":me["_id"],"updatedBy":me["_id"],"updatedAt":js_number(now_ms()),"archived":false}),
    );
    if let Some(p) = a.project_id {
        row.insert("projectId".into(), json!(p));
    }
    if let Some(f) = a.folder_id {
        row.insert("folderId".into(), json!(f));
    }
    Ok(w.insert(Table::Boards, row)?)
}
fn jsonb_slice(s: &str, units: usize) -> AppResult<String> {
    String::from_utf16(&s.encode_utf16().take(units).collect::<Vec<_>>()).map_err(|e| AppError::Internal(e.into()))
}
fn clean_name(s: &str) -> AppResult<String> {
    let s = jsonb_slice(js_trim(s), 120)?;
    if s.is_empty() {
        Ok("Untitled canvas".into())
    } else {
        Ok(s)
    }
}
fn theme_of(board: &str, fallback: Value, explicit: bool) -> AppResult<Value> {
    // An explicit theme short-circuits JSON.parse in createBoard.
    if explicit {
        assert_board_depth(board, None, "Canvas is not valid JSON")?;
        return Ok(fallback);
    }
    let parsed: Value = parse_board_json(board, "Canvas is not valid JSON")?;
    if parsed.is_null() {
        return Err(bad("Canvas is not valid JSON"));
    }
    Ok(parsed.get("theme").filter(|t| !t.is_null()).cloned().unwrap_or(fallback))
}
// TS: hub/convex/boards.ts:156 (create)
fn create(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct A {
        workspace_id: String,
        #[serde(default, deserialize_with = "optional")]
        project_id: Option<String>,
        #[serde(default, deserialize_with = "optional")]
        folder_id: Option<String>,
        #[serde(default, deserialize_with = "optional")]
        name: Option<String>,
        #[serde(default, deserialize_with = "optional")]
        board: Option<String>,
    }
    let a: A = args(a)?;
    id_arg(&a.workspace_id, Table::Workspaces, "workspaceId")?;
    if let Some(p) = &a.project_id {
        id_arg(p, Table::Projects, "projectId")?;
    }
    if let Some(f) = &a.folder_id {
        id_arg(f, Table::Folders, "folderId")?;
    }
    let me = require_member(ctx, w, &a.workspace_id)?;
    Ok(json!(create_board(
        ctx,
        w,
        &me,
        CreateBoard { project_id: a.project_id, folder_id: a.folder_id, name: a.name, board: a.board, theme: None }
    )?))
}
// TS: hub/convex/boards.ts:167 (load)
fn load(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let b = board_arg(a)?;
    let Some((b, me, edit)) = readable(ctx, r, &b)? else { return Ok(Visible::empty()) };
    let mut out = json!({"canEdit":edit,"me":me["_id"]});
    copy(&mut out, &b, &["_id", "name", "theme", "projectId", "board", "snapshotAt"]);
    shown(ctx, r, &b, out)
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct HistoryArgs {
    board_id: String,
    at: f64,
}
fn step_of(hid: &str) -> Option<&str> {
    hid.split_once('~').map(|(s, _)| s)
}
// TS: hub/convex/boards.ts:194 (history)
fn history(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let HistoryArgs { board_id, at } = args(a)?;
    id_arg(&board_id, Table::Boards, "boardId")?;
    let Some((b, _, _)) = readable(ctx, r, &board_id)? else { return Ok(Visible::empty().map(|_: Value| json!([]))) };
    let range = Index::get(Table::BoardOps, "by_boardId")?.eq("boardId", board_id.as_str()).lte("_creationTime", at);
    let mut rows = take_rows(r.walk(&range, Order::Desc, None)?, 301);
    if rows.len() > 300 {
        let cut = rows.pop().unwrap();
        if let Some(cut) = step_of(str_of(&cut, "hid")).filter(|s| !s.is_empty()) {
            while rows.last().is_some_and(|r| step_of(str_of(r, "hid")) == Some(cut)) {
                rows.pop();
            }
        }
    }
    let out: Vec<_> = rows
        .into_iter()
        .rev()
        .map(|b| {
            let mut o = json!({});
            copy(&mut o, &b, &["_creationTime", "hid", "by", "label", "op", "inv"]);
            o
        })
        .collect();
    shown(ctx, r, &b, json!(out))
}
// TS: hub/convex/boards.ts:214 (ops)
fn ops(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct A {
        board_id: String,
        after: f64,
    }
    let A { board_id, after } = args(a)?;
    id_arg(&board_id, Table::Boards, "boardId")?;
    let Some((b, _, _)) = readable(ctx, r, &board_id)? else { return Ok(Visible::empty().map(|_: Value| json!([]))) };
    let range = Index::get(Table::BoardOps, "by_boardId")?.eq("boardId", board_id.as_str()).gt("_creationTime", after);
    let rows = take_rows(r.walk(&range, Order::Asc, None)?, 1000);
    let out: Vec<_> = rows
        .into_iter()
        .map(|mut b| {
            b.remove("boardId");
            b
        })
        .collect();
    shown(ctx, r, &b, json!(out))
}
// TS: hub/convex/boards.ts:229 (checkOpJson)
fn check_op_json(s: &str) -> AppResult<()> {
    let p: Node = parse_board_json(s, "That change is not valid JSON")?;
    if !p.obj() || !p.get("type").str().is_some_and(|t| BOARD_OP_TYPES.contains(&t)) {
        return Err(bad("That change is not a canvas operation"));
    }
    if !places_are_numbers(&p) {
        return Err(bad(BAD_PLACE_OP));
    }
    Ok(())
}
/// Why a board or a board change in a workspace export may not come in, or None when it may. These are the
/// checks a board and a change pass when they are written here (create_board, save_snapshot, append_ops), so an
/// imported board opens and replays as one saved here does. The workspace import (workspace_import.rs, `import`)
/// leaves such a row out and reports it; the changes, pictures and comments of a board left out go with it.
pub(crate) fn imported_row_problem(table: &str, row: &Doc) -> Option<&'static str> {
    let text = |key: &'static str| row.get(key).and_then(Value::as_str);
    match table {
        "boards" => {
            // The importer checks that parents exist. Check which tables they belong to before it remaps them.
            if row.contains_key("projectId") && !is_id_of(str_of(row, "projectId"), Table::Projects) {
                return Some("Its project id is invalid.");
            }
            if row.contains_key("folderId") {
                if !row.contains_key("projectId") {
                    return Some("Its canvas has a folder but no project.");
                }
                if !is_id_of(str_of(row, "folderId"), Table::Folders) {
                    return Some("Its folder id is invalid.");
                }
            }
            if text("name").is_none() {
                return Some("Its canvas name is not text.");
            }
            if !row.get("snapshotAt").is_some_and(Value::is_number) {
                return Some("Its snapshot cursor is not a number.");
            }
            let Some(board) = text("board") else { return Some("Its canvas is not text.") };
            if js_len(board) > MAX_BOARD {
                return Some("Its canvas is too large.");
            }
            if assert_board_depth(board, None, "Canvas is not valid JSON").is_err() {
                return Some("Its canvas is not valid JSON.");
            }
            match parse_board_snapshot(board, "Canvas is not valid JSON") {
                Ok(parsed) if !matches!(parsed, Node::Scalar(Value::Null)) => {
                    (!places_are_numbers(&parsed)).then_some("Its canvas has a place or size that is not a number.")
                }
                _ => Some("Its canvas is not valid JSON."),
            }
        }
        "boardOps" => {
            if !is_id_of(str_of(row, "boardId"), Table::Boards) {
                return Some("Its change does not name a canvas.");
            }
            let (Some(op), Some(inv)) = (text("op"), text("inv")) else { return Some("Its change is not text.") };
            if text("hid").is_none() || text("label").is_none() {
                return Some("Its change is not text.");
            }
            if js_len(op) + js_len(inv) > MAX_OP {
                return Some("Its change is too large.");
            }
            (check_op_json(op).is_err() || check_op_json(inv).is_err())
                .then_some("Its change is not a canvas operation, or has a place that is not a number.")
        }
        _ => None,
    }
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Op {
    hid: String,
    label: String,
    op: String,
    inv: String,
}
// TS: hub/convex/boards.ts:236 (appendOps)
fn append_ops(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct A {
        board_id: String,
        ops: Vec<Op>,
    }
    let A { board_id, ops } = args(a)?;
    id_arg(&board_id, Table::Boards, "boardId")?;
    let (b, me) = editable(ctx, w, &board_id)?;
    if ops.len() > 200 {
        return Err(bad("Too many ops at once"));
    }
    for o in &ops {
        if js_len(&o.op) + js_len(&o.inv) > MAX_OP {
            return Err(bad("That change is too large"));
        }
        check_op_json(&o.op)?;
        check_op_json(&o.inv)?;
    }
    for o in ops {
        // TS slice can leave a lone surrogate, which its raw JSONB lookup refuses. Do not drop
        // that unit and accidentally deduplicate against a different, shorter operation ID.
        let hid = jsonb_slice(&o.hid, 80)?;
        let range =
            Index::get(Table::BoardOps, "by_boardId_and_hid")?.eq("boardId", board_id.as_str()).eq("hid", hid.as_str());
        if !take_rows(w.walk(&range, Order::Asc, None)?, 1).is_empty() {
            continue;
        }
        let label = jsonb_slice(&o.label, 80)?;
        w.insert(
            Table::BoardOps,
            fields(json!({"boardId":board_id,"hid":hid,"by":me["_id"],"label":label,"op":o.op,"inv":o.inv})),
        )?;
    }
    // The time is on the row that holds the canvas, so a write of it works through all of that again, and an edit comes
    // with every move of a card. Nobody is told of it within a minute (`quiet_board_write`, krnl-store track.rs), so
    // the first edit of an editor in a minute speaks for the others.
    let now = ctx.app.now_ms();
    let minute = |at: f64| (at / 60_000.0).floor();
    if minute(number(&b, "updatedAt")) != minute(now) || b.get("updatedBy") != me.get("_id") {
        w.patch(Table::Boards, &board_id, fields(json!({"updatedAt":js_number(now),"updatedBy":me["_id"]})))?;
    }
    Ok(Value::Null)
}
// TS: hub/convex/boards.ts:262 (saveSnapshot)
fn save_snapshot(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct A {
        board_id: String,
        board: String,
        at: f64,
    }
    let A { board_id, board, at } = args(a)?;
    id_arg(&board_id, Table::Boards, "boardId")?;
    let (b, _) = editable(ctx, w, &board_id)?;
    if at < number(&b, "snapshotAt") {
        return Ok(Value::Null);
    }
    if js_len(&board) > MAX_BOARD {
        return Err(bad("That canvas is too large"));
    }
    assert_board_depth(&board, Some(str_of(&b, "board")), "Canvas is not valid JSON")?;
    let parsed = parse_board_snapshot(&board, "Canvas is not valid JSON")?;
    if matches!(parsed, Node::Scalar(Value::Null)) {
        return Err(bad("Canvas is not valid JSON"));
    }
    let theme = parsed.get("theme").scalar().filter(|v| !v.is_null()).cloned().unwrap_or_else(|| b["theme"].clone());
    if !places_are_numbers(&parsed) {
        return Err(bad(BAD_PLACE_BOARD));
    }
    w.patch(Table::Boards, &board_id, fields(json!({"board":board,"snapshotAt":js_number(at),"theme":theme})))?;
    Ok(Value::Null)
}
// TS: hub/convex/boards.ts:277 (update)
fn update(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct A {
        board_id: String,
        #[serde(default, deserialize_with = "optional")]
        name: Option<String>,
        #[serde(default, deserialize_with = "optional")]
        archived: Option<bool>,
    }
    let A { board_id, name, archived } = args(a)?;
    id_arg(&board_id, Table::Boards, "boardId")?;
    let b = w.get(Table::Boards, &board_id)?.ok_or_else(no_board)?;
    let me = require_member(ctx, w, str_of(&b, "workspaceId"))?;
    update_board(ctx, w, &me, &b, name.as_deref(), archived)?;
    Ok(Value::Null)
}
// TS: hub/convex/boards.ts:289 (updateBoard)
pub(crate) fn update_board(
    ctx: &Ctx,
    w: &Write,
    me: &Doc,
    b: &Doc,
    name: Option<&str>,
    archived: Option<bool>,
) -> AppResult<()> {
    assert_can_at(ctx, w, me, &Place::of(b), Feature::Boards, Level::Edit, "canvas")?;
    let mut patch = fields(json!({"updatedAt":js_number(now_ms()),"updatedBy":me["_id"]}));
    if let Some(n) = name {
        patch.insert("name".into(), json!(clean_name(n)?));
    }
    if let Some(a) = archived {
        patch.insert("archived".into(), json!(a));
    }
    w.patch(Table::Boards, id(b), patch)?;
    Ok(())
}
// TS: hub/convex/boards.ts:305 (uploadUrl)
fn upload_url(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let b = board_arg(a)?;
    let (_, me) = editable(ctx, w, &b)?;
    Ok(json!(storage::mint_upload_url(
        ctx.app,
        &UploadGrant { target: b, owner: id(&me).into(), workspace: str_of(&me, "workspaceId").into() }
    )))
}
// TS: hub/convex/boards.ts:314 (addMedia)
fn add_media(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct A {
        board_id: String,
        name: String,
        storage_id: String,
    }
    let A { board_id, name, storage_id } = args(a)?;
    id_arg(&board_id, Table::Boards, "boardId")?;
    id_arg(&storage_id, Table::Storage, "storageId")?;
    let (_, me) = editable(ctx, w, &board_id)?;
    let claims = claims_of(w, &storage_id)?;
    let claim = claims.board_media.first();
    if claims.count != claims.board_media.len()
        || claim.is_some_and(|c| str_of(c, "boardId") != board_id || str_of(c, "name") != name)
    {
        return Err(AppError::app("forbidden", "This file belongs to another attachment"));
    }
    if !regex::Regex::new(r"^[a-f0-9]{16,64}\.(png|jpe?g|gif|webp)$").unwrap().is_match(&name) {
        return Err(bad("Only images, named by their hash"));
    }
    let meta = w.get(Table::Storage, &storage_id)?;
    if !meta
        .as_ref()
        .is_some_and(|m| matches!(str_of(m, "contentType"), "image/png" | "image/jpeg" | "image/gif" | "image/webp"))
    {
        storage::delete(w, &storage_id)?;
        return Err(bad("That is not an image"));
    }
    let meta = meta.unwrap();
    let grant = meta.get("grant");
    if !grant.is_some_and(|g| {
        g["target"] == json!(board_id) && g["owner"] == me["_id"] && g["workspace"] == me["workspaceId"]
    }) {
        return Err(AppError::app("forbidden", "This upload was not made for this canvas"));
    }
    let existing = unique(w, Table::BoardMedia, &[("boardId", json!(board_id)), ("name", json!(name))])?;
    if existing.as_ref().is_some_and(|e| str_of(e, "storageId") != storage_id) {
        storage::delete(w, &storage_id)?;
    } else if existing.is_none() && claim.is_none() {
        w.insert(Table::BoardMedia, fields(json!({"boardId":board_id,"name":name,"storageId":storage_id})))?;
    }
    let storage_id = existing.as_ref().map_or(storage_id.as_str(), |e| str_of(e, "storageId"));
    Ok(json!(storage::get_url(ctx.app, w, storage_id, Some(&storage::context_for(ctx.identity)))?))
}
// TS: hub/convex/boards.ts:337 (media)
fn media(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let b = board_arg(a)?;
    let Some((b, _, _)) = readable(ctx, r, &b)? else { return Ok(Visible::empty().map(|_: Value| json!({}))) };
    let range = Index::get(Table::BoardMedia, "by_boardId_and_name")?.eq("boardId", id(&b));
    let rows = take_rows(r.walk(&range, Order::Asc, None)?, 1000);
    let mut out = json!({});
    for row in rows {
        if let Some(url) =
            storage::get_url(ctx.app, r, str_of(&row, "storageId"), Some(&storage::context_for(ctx.identity)))?
        {
            out[str_of(&row, "name")] = json!(url);
        }
    }
    shown(ctx, r, &b, out)
}
#[cfg(test)]
mod tests;

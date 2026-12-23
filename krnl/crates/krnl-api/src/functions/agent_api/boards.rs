//! The agent API's boards: hub/convex/agentApi.ts:710-786 (the board as it stands, writing its ops,
//! looking up what parts name), :981 (boardFor), and the actions boards, board_create, board_add,
//! board_edit, board_upload_url, board_image, board_read (:2623-2760), the comment actions
//! board_comments, board_comment and board_comment_delete (:2763-2810), and board_update (:3037).
//! The cards, edits and reading are in functions/agent_boards.rs; comments in functions/board_comments.rs.

use base64::engine::{DecodePaddingMode, GeneralPurpose, GeneralPurposeConfig};
use base64::Engine;
use krnl_core::access::Visible;
use krnl_core::id::is_id_of;
use krnl_core::{AppError, AppResult, Table};
use krnl_store::{Doc, Index, Order, Read, Write};
use serde_json::{json, Map, Value};

use super::admin::new_text;
use super::args::{need, need_max, optional_ref, str, Args, TEXT_MAX};
use super::names::{folder_for, project_for};
use super::organise::in_project;
use super::reads::{list, Take};
use super::shapes::iso;
use super::writes::{bool, plain};
use super::{shown_to, Verified};
use crate::access::{access, assert_can_at, folder_path, unique, Feature, Level, Place};
use crate::functions::agent_boards::{
    apply_edit, arrows_from, card_from, cards_from, from_arg, object, read_board, rid, text, BoardWriter, CardNames,
    NewCard, PartLookups, Wanted,
};
use crate::functions::board_comments::{
    board_threads, comment_on_card, remove_board_comment, reply_in_thread, resolve_thread,
};
use crate::functions::board_ops::{parse_board_snapshot, replay_board, Node, MAX_BOARD};
use crate::functions::boards::{create_board, update_board, CreateBoard};
use crate::functions::files_access::claims_of;
use crate::functions::js::{js_len, js_number, js_slice, js_trim, truthy};
use crate::functions::{fields, now_ms, str_of};
use crate::rpc::Ctx;
use crate::storage::{self, UploadGrant};

fn bad(message: impl Into<String>) -> AppError {
    AppError::app("bad_request", message)
}

fn id(d: &Doc) -> &str {
    str_of(d, "_id")
}

fn project_of(d: &Doc) -> Option<&str> {
    d.get("projectId").and_then(Value::as_str)
}

const MAX_IMAGE: u64 = 4 * 1024 * 1024;
const UPLOAD_MAX_AGE: f64 = 60.0 * 60_000.0;
/// Ops a board may carry past its snapshot before an agent must stop and have it saved.
const MAX_PENDING_OPS: usize = 2000;
/// Past this many unsaved ops, or this many characters of them, an agent's write ends by folding
/// them into the snapshot (see write_board_ops). Both stay well under what live_board can replay.
const FOLD_PENDING_OPS: usize = 300;
const FOLD_PENDING_CHARS: usize = 1_000_000;

fn image_ext(content_type: &str) -> Option<&'static str> {
    match content_type {
        "image/png" => Some("png"),
        "image/jpeg" => Some("jpg"),
        "image/gif" => Some("gif"),
        "image/webp" => Some("webp"),
        _ => None,
    }
}

/// How much of a board waits past its snapshot.
struct Pending {
    ops: usize,
    chars: usize,
}

// TS: hub/convex/agentApi.ts:726 (liveBoard): the board as it stands, its snapshot plus every op
// since, replayed exactly as the canvas replays them.
fn live_board(r: &Read, b: &Doc) -> AppResult<(Node, Pending)> {
    let snapshot_at = b.get("snapshotAt").and_then(Value::as_f64).unwrap_or(0.0);
    let range = Index::get(Table::BoardOps, "by_boardId")?.eq("boardId", id(b)).gt("_creationTime", snapshot_at);
    let later = crate::access::take(r.walk(&range, Order::Asc, None)?, MAX_PENDING_OPS + 1, |_| true);
    if later.len() > MAX_PENDING_OPS {
        return Err(bad("This board has too many unsaved changes; open it in KRNL OS to save it"));
    }
    let operations: Vec<String> = later.iter().map(|o| str_of(o, "op").to_owned()).collect();
    let chars = operations.iter().map(|o| js_len(o)).sum();
    Ok((replay_board(str_of(b, "board"), &operations)?, Pending { ops: later.len(), chars }))
}

// TS: hub/convex/agentApi.ts:742 (writeBoardOps). Store what a writer did as the board's ops, in
// order, for every open canvas to apply. When the ops past the snapshot grow long, the board as it
// now stands becomes the snapshot, as an open canvas would save it, so a board only agents touch stays
// quick to read and search. Ops are kept: an open canvas still follows them.
//
// The ops of one call share a group in their hid (`g…~…`, as the canvas's own batches do), so the
// History tab shows the call as one step under one label, and it undoes as one.
fn write_board_ops(
    w: &Write,
    me: &Doc,
    b: &Doc,
    writer: &BoardWriter,
    pending: &Pending,
    label: Option<&str>,
) -> AppResult<()> {
    writer.check_size()?;
    let Some(first) = writer.ops.first() else { return Ok(()) };
    let single = writer.ops.iter().all(|o| o.label == first.label);
    let step = label.unwrap_or(if single { first.label.as_str() } else { "Edit board" });
    let group = rid("g");
    let mut last = None;
    for o in &writer.ops {
        last = Some(w.insert(
            Table::BoardOps,
            fields(json!({ "boardId": id(b), "hid": format!("{group}~agent-{}", rid("")), "by": me["_id"],
                "label": step, "op": o.op, "inv": o.inv })),
        )?);
    }
    let mut patch = fields(json!({ "updatedAt": js_number(now_ms()), "updatedBy": me["_id"] }));
    let chars = pending.chars + writer.ops.iter().map(|o| js_len(&o.op)).sum::<usize>();
    if pending.ops + writer.ops.len() >= FOLD_PENDING_OPS || chars >= FOLD_PENDING_CHARS {
        let snapshot = writer.board.json();
        let stored = match &last {
            Some(op) => w.get(Table::BoardOps, op)?,
            None => None,
        };
        if let Some(stored) = stored.filter(|_| js_len(&snapshot) <= MAX_BOARD) {
            patch.insert("board".into(), json!(snapshot));
            patch.insert("snapshotAt".into(), stored["_creationTime"].clone());
        }
    }
    w.patch(Table::Boards, id(b), patch)?;
    Ok(())
}

// TS: hub/convex/agentApi.ts:762 (fillLookups): images and board links the agent's parts name. The
// images must be this board's media, and a linked board one this agent can see. Gives each link's
// board key and name, in order, for `PartLookups::link`.
fn fill_lookups(
    ctx: &Ctx,
    r: &Read,
    me: &Doc,
    b: Option<&Doc>,
    project_id: Option<&str>,
    lookups: &PartLookups,
) -> AppResult<Vec<(String, String)>> {
    for m in &lookups.media {
        let Some(b) = b else {
            return Err(bad("A new board has no images yet: create it, then add pictures with board_image"));
        };
        if unique(r, Table::BoardMedia, &[("boardId", json!(id(b))), ("name", json!(m.name))])?.is_none() {
            return Err(bad(format!(
                "{}: no image \"{}\" on this board. Upload it with the board_image tool first.",
                m.at, m.name
            )));
        }
    }
    let mut found = vec![];
    for l in &lookups.boards {
        let mut a = Args::new();
        a.insert("id".into(), json!(l.reference));
        if let Some(p) = project_id {
            a.insert("project".into(), json!(p));
        }
        let target = board_for(ctx, r, me, &a, Level::View)?;
        // The canvas opens a linked board from its own project's library, so a link reaches only there.
        if project_of(&target) != project_id {
            return Err(bad(format!(
                "{}: \"{}\" is in another project; a board can link only to boards in its own project",
                l.at,
                str_of(&target, "name")
            )));
        }
        // A board mid-migration may not parse.
        let key = parse_board_snapshot(str_of(&target, "board"), "Invalid board snapshot")
            .ok()
            .and_then(|n| n.get("id").str().map(str::to_owned));
        let Some(key) = key.filter(|k| !k.is_empty()) else {
            return Err(bad(format!("{}: that board cannot be linked to yet; open it in KRNL OS once first", l.at)));
        };
        found.push((key, str_of(&target, "name").to_owned()));
    }
    Ok(found)
}

/// The arrows a call drew, as its reply lists them.
struct Drawn {
    names: CardNames,
    made: Vec<Value>,
}

// TS: hub/convex/agentApi.ts:781 (addCardsAndArrows): new cards and arrows into a writer, the cards in
// order, then each arrow, every end named through one CardNames.
fn add_cards_and_arrows(w: &mut BoardWriter, fresh: &[NewCard], arrows: &[Wanted]) -> AppResult<Drawn> {
    let names = CardNames::new(&w.board, fresh)?;
    for c in fresh {
        w.add_card(&c.card)?;
    }
    let mut made = vec![];
    for x in arrows {
        let from = names.resolve(&w.board, &x.from, &format!("{}.from", x.at))?;
        let to = names.resolve(&w.board, &x.to, &format!("{}.to", x.at))?;
        made.push(w.connect(&from, &to, &x.at)?.json());
    }
    Ok(Drawn { names, made })
}

// TS: hub/convex/agentApi.ts:981 (boardFor): the board a call names, by id or by name. A name must be
// one board: two boards of that name are refused, so an agent never writes to the wrong one. One it
// cannot see is answered exactly as one that does not exist.
pub(super) fn board_for(ctx: &Ctx, r: &Read, me: &Doc, a: &Args, need_level: Level) -> AppResult<Doc> {
    let reference = match str(a, "id", TEXT_MAX)? {
        Some(s) => s,
        None => str(a, "name", 120)?.ok_or_else(|| bad("Give a board id or name"))?,
    };
    // Read first, so a project that is not text is refused when the id finds the board too.
    let project_ref = optional_ref(a, "project", TEXT_MAX)?;
    let by_id = is_id_of(reference, Table::Boards);
    let ac = access(ctx, r, me);
    let sees = |x: &Doc| -> AppResult<bool> {
        Ok(x.get("workspaceId") == me.get("workspaceId")
            && !truthy(x.get("archived"))
            && ac.can(&Place::of(x), Feature::Boards, Level::View)?)
    };
    let mut b = if by_id { r.get(Table::Boards, reference)? } else { None };
    if b.is_none() {
        let project = project_for(ctx, r, me, project_ref)?;
        let lower = js_trim(reference).to_lowercase();
        let range = Index::get(Table::Boards, "by_workspaceId_and_projectId_and_archived")?
            .eq("workspaceId", me["workspaceId"].clone())
            .eq("projectId", project.as_ref().map_or(Value::Null, |p| json!(id(p))))
            .eq("archived", false);
        let (viewer, _) = shown_to(me)?;
        let mut take = Take::new(&viewer, 2, 5000);
        take.feed(r.walk(&range, Order::Asc, None)?, &|x| {
            Ok(js_trim(str_of(x, "name")).to_lowercase() == lower && sees(x)?)
        })?;
        let (rows, truncated) = take.finish();
        let rows: Vec<Doc> = rows.into_iter().map(Visible::into_inner).collect();
        if rows.len() > 1 {
            let ids: Vec<&str> = rows.iter().map(id).collect();
            return Err(bad(format!(
                "More than one board is called \"{reference}\" ({}). Give the board's id; the boards tool lists them.",
                ids.join(", ")
            )));
        }
        // Too many boards to read through: a second board of that name may be further on.
        if truncated {
            return Err(bad(format!(
                "There are too many boards here to find \"{reference}\" by name. Give the board's id; the boards tool lists them."
            )));
        }
        b = rows.into_iter().next();
    }
    let b = match b {
        Some(b) if sees(&b)? => b,
        _ => return Err(AppError::app("not_found", format!("No board \"{reference}\". The boards tool lists them."))),
    };
    if by_id {
        in_project(ctx, r, me, project_ref, &b, "board")?;
    }
    if need_level == Level::Edit && !ac.can(&Place::of(&b), Feature::Boards, Level::Edit)? {
        return Err(AppError::app("forbidden", "This agent cannot edit that board"));
    }
    Ok(b)
}

// TS: hub/convex/agentApi.ts:2623 (boards)
pub(super) fn boards(ctx: &Ctx, r: &Read, me: &Doc, a: &Args) -> AppResult<Visible<Value>> {
    let project = project_for(ctx, r, me, str(a, "project", TEXT_MAX)?)?;
    let ac = access(ctx, r, me);
    if ac.perms(project.as_ref().map(id))?.boards < Level::View {
        return Err(AppError::app("forbidden", "This agent cannot see boards here"));
    }
    let want = folder_for(&ac, project.as_ref(), str(a, "folder", 200)?)?;
    let range = Index::get(Table::Boards, "by_workspaceId_and_projectId_and_archived")?
        .eq("workspaceId", me["workspaceId"].clone())
        .eq("projectId", project.as_ref().map_or(Value::Null, |p| json!(id(p))))
        .eq("archived", false);
    let (viewer, _) = shown_to(me)?;
    let mut take = Take::new(&viewer, 500, usize::MAX);
    take.feed(r.walk(&range, Order::Asc, None)?, &|b| {
        let folder = b.get("folderId").and_then(Value::as_str);
        Ok(want.as_ref().is_none_or(|f| folder == Some(id(f))) && ac.open(folder)?)
    })?;
    let folders = ac.folders()?;
    let mut out = vec![];
    for row in take.finish().0 {
        let b = row.get();
        let mut o = Map::new();
        o.insert("id".into(), b["_id"].clone());
        o.insert("name".into(), b.get("name").cloned().unwrap_or(Value::Null));
        if let Some(theme) = b.get("theme") {
            o.insert("theme".into(), theme.clone());
        }
        if let Some(folder) = b.get("folderId").and_then(Value::as_str).filter(|f| !f.is_empty()) {
            if let Some(path) = folder_path(&folders, Some(folder)) {
                o.insert("folder".into(), json!(path));
            }
        }
        o.insert("updated".into(), json!(iso(b.get("updatedAt").and_then(Value::as_f64).unwrap_or(f64::NAN))?));
        out.push(row.map(|_| Value::Object(o)));
    }
    Ok(list(out))
}

// TS: hub/convex/agentApi.ts:2638 (board_create): a new board from cards and arrows; the canvas lays
// out cards with no x and y when it opens.
pub(super) fn board_create(ctx: &Ctx, w: &Write, me: &Doc, a: &Args, _: &Verified) -> AppResult<Visible<Value>> {
    let project = project_for(ctx, w, me, str(a, "project", TEXT_MAX)?)?;
    let folder = folder_for(&access(ctx, w, me), project.as_ref(), str(a, "folder", 200)?)?;
    let place = Place {
        project_id: project.as_ref().map(|p| id(p).to_owned()),
        folder_id: folder.as_ref().map(|f| id(f).to_owned()),
        ..Place::default()
    };
    assert_can_at(ctx, w, me, &place, Feature::Boards, Level::Edit, "folder")?;
    let name = need_max(a, "name", 120)?;
    let mut lookups = PartLookups::default();
    let mut fresh = cards_from(&from_arg(a.get("cards")), &mut lookups, true)?;
    let arrows = arrows_from(&from_arg(a.get("arrows")), "arrows", 400)?;
    let found = fill_lookups(ctx, w, me, None, project.as_ref().map(id), &lookups)?;
    for c in &mut fresh {
        lookups.link(&mut c.card, &found);
    }
    // `theme` is still accepted from older prompts. Boards have no themes now; it is kept as a record only.
    let theme = str(a, "theme", 20)?.unwrap_or("paper");
    let start = object(vec![
        ("id", text(&rid("b"))),
        ("name", text(name)),
        ("theme", text(theme)),
        ("links", Node::Array(vec![])),
        ("arrows", Node::Array(vec![])),
        ("cards", Node::Array(vec![])),
    ]);
    let mut writer = BoardWriter::new(start);
    let drawn = add_cards_and_arrows(&mut writer, &fresh, &arrows)?;
    writer.check_size()?;
    let board = create_board(
        ctx,
        w,
        me,
        CreateBoard {
            project_id: project.as_ref().map(|p| id(p).to_owned()),
            folder_id: folder.as_ref().map(|f| id(f).to_owned()),
            name: Some(name.to_owned()),
            board: Some(writer.board.json()),
            theme: Some(theme.to_owned()),
        },
    )?;
    let mut out = json!({ "id": board, "name": name, "cards": fresh.iter().map(NewCard::id).collect::<Vec<_>>(),
        "keys": drawn.names.key_map(), "arrows": drawn.made });
    if let Some(p) = &project {
        out["project"] = p["name"].clone();
    }
    if let Some(f) = &folder {
        let folders = access(ctx, w, me).folders()?;
        if let Some(path) = folder_path(&folders, Some(id(f))) {
            out["folder"] = json!(path);
        }
    }
    Ok(plain(out))
}

// TS: hub/convex/agentApi.ts:2661 (board_add): cards and arrows onto an existing board. Anyone with it
// open sees them arrive.
pub(super) fn board_add(ctx: &Ctx, w: &Write, me: &Doc, a: &Args, _: &Verified) -> AppResult<Visible<Value>> {
    let b = board_for(ctx, w, me, a, Level::Edit)?;
    let mut lookups = PartLookups::default();
    let mut fresh = cards_from(&from_arg(a.get("cards")), &mut lookups, false)?;
    // `link` is the older name for arrows that join cards already on the board; both read the same way.
    let mut arrows = arrows_from(&from_arg(a.get("arrows")), "arrows", 400)?;
    arrows.extend(arrows_from(&from_arg(a.get("link")), "link", 400)?);
    if arrows.len() > 400 {
        return Err(bad(format!("arrows and link have {} items together; the limit is 400", arrows.len())));
    }
    if fresh.is_empty() && arrows.is_empty() {
        return Err(bad("Give cards, arrows or both"));
    }
    let found = fill_lookups(ctx, w, me, Some(&b), project_of(&b), &lookups)?;
    for c in &mut fresh {
        lookups.link(&mut c.card, &found);
    }
    let (board, pending) = live_board(w, &b)?;
    let mut writer = BoardWriter::new(board);
    let drawn = add_cards_and_arrows(&mut writer, &fresh, &arrows)?;
    let label = match (fresh.len(), drawn.made.len()) {
        (1, _) => "Add a card".to_owned(),
        (0, 1) => "Add arrow".to_owned(),
        (0, _) => "Add arrows".to_owned(),
        (n, _) => format!("Add {n} cards"),
    };
    write_board_ops(w, me, &b, &writer, &pending, Some(&label))?;
    Ok(plain(json!({ "id": id(&b), "added": fresh.iter().map(NewCard::id).collect::<Vec<_>>(),
        "keys": drawn.names.key_map(), "arrows": drawn.made })))
}

// TS: hub/convex/agentApi.ts:2680 (board_edit): words, ticks, colours, sizes, places, parts and
// arrows, and deleting cards. Every edit is checked before any is written, so a call changes all or
// nothing.
pub(super) fn board_edit(ctx: &Ctx, w: &Write, me: &Doc, a: &Args, _: &Verified) -> AppResult<Visible<Value>> {
    let b = board_for(ctx, w, me, a, Level::Edit)?;
    let edits = match a.get("edits") {
        Some(Value::Array(edits)) if !edits.is_empty() => edits,
        _ => return Err(bad("edits is required: a list like [{op: \"text\", card, text}]")),
    };
    if edits.len() > 200 {
        return Err(bad(format!("edits has {} items; the limit is 200", edits.len())));
    }
    let (board, pending) = live_board(w, &b)?;
    let mut writer = BoardWriter::new(board);
    let mut results = vec![];
    // In order, each on the board as the edits before it left it.
    let mut fill = |lookups: &PartLookups| fill_lookups(ctx, w, me, Some(&b), project_of(&b), lookups);
    for (i, e) in edits.iter().enumerate() {
        results.push(apply_edit(&mut writer, &from_arg(Some(e)), &format!("edits[{i}]"), &mut fill)?);
    }
    write_board_ops(w, me, &b, &writer, &pending, None)?;
    Ok(plain(json!({ "id": id(&b), "changes": writer.ops.len(), "edits": results })))
}

// TS: hub/convex/agentApi.ts:2694 (board_upload_url): a signed link to upload one image (4 MB at most)
// for a board this agent can edit.
pub(super) fn board_upload_url(ctx: &Ctx, w: &Write, me: &Doc, a: &Args, _: &Verified) -> AppResult<Visible<Value>> {
    let b = board_for(ctx, w, me, a, Level::Edit)?;
    let grant =
        UploadGrant { target: id(&b).into(), owner: id(me).into(), workspace: str_of(me, "workspaceId").into() };
    Ok(plain(json!({ "id": id(&b), "url": storage::mint_upload_url(ctx.app, &grant) })))
}

/// `atob(sha256)` as hex: the stored digest is base64, which atob reads forgivingly.
fn digest_hex(sha256: &str) -> AppResult<String> {
    let forgiving = GeneralPurpose::new(
        &base64::alphabet::STANDARD,
        GeneralPurposeConfig::new()
            .with_decode_padding_mode(DecodePaddingMode::Indifferent)
            .with_decode_allow_trailing_bits(true),
    );
    let clean: String = sha256.chars().filter(|c| !matches!(c, ' ' | '\t' | '\n' | '\x0c' | '\r')).collect();
    let bytes = forgiving.decode(clean).map_err(|_| {
        AppError::Internal(anyhow::anyhow!("InvalidCharacterError: The string to be decoded is not correctly encoded."))
    })?;
    Ok(hex::encode(bytes))
}

// TS: hub/convex/agentApi.ts:2701 (board_image): an uploaded image on a board as a new card, with an
// optional caption. `after` draws an arrow from an existing card to it; `link` joins any cards on the
// board, as in board_add.
pub(super) fn board_image(ctx: &Ctx, w: &Write, me: &Doc, a: &Args, _: &Verified) -> AppResult<Visible<Value>> {
    let b = board_for(ctx, w, me, a, Level::Edit)?;
    // The caption is checked before the upload is claimed, so a bad field leaves nothing behind.
    let mut caption = Node::object();
    for f in ["title", "headline", "text", "bullets", "fill", "width", "x", "y"] {
        if let Some(v) = a.get(f) {
            caption.set(f, from_arg(Some(v)));
        }
    }
    let with_image = |image: &str, key: Option<&str>| {
        let mut spec = caption.clone();
        if let Some(key) = key {
            spec.set("key", text(key));
        }
        spec.set("image", text(image));
        spec
    };
    card_from(&with_image(&format!("{}.png", "a".repeat(40)), None), "board_image", &mut PartLookups::default())?;
    let mut wanted = vec![];
    if let Some(after) = a.get("after").and_then(Value::as_str).filter(|s| !s.is_empty()) {
        wanted.push(Wanted { from: text(after), to: text("new"), at: "after".into() });
    }
    wanted.extend(arrows_from(&from_arg(a.get("link")), "link", 50)?);
    let storage_id = need_max(a, "storageId", 100)?;
    let claims = claims_of(w, storage_id)?;
    if claims.count != claims.board_media.len() {
        return Err(AppError::app("forbidden", "That upload belongs to a document or an issue"));
    }
    // Ownership first: an upload already on a board is never deleted or re-pointed by another board,
    // whichever branch below would have removed it.
    let claimed = claims.board_media.first();
    if claimed.is_some_and(|c| str_of(c, "boardId") != id(&b)) {
        return Err(bad("That upload already belongs to another board"));
    }
    let meta = if is_id_of(storage_id, Table::Storage) { w.get(Table::Storage, storage_id)? } else { None };
    let Some(meta) = meta else {
        return Err(AppError::app(
            "not_found",
            "No such upload. Get a link with board_upload_url and upload the image first.",
        ));
    };
    // Only an unclaimed upload may be deleted here.
    let discard = || -> AppResult<()> {
        if claimed.is_none() {
            storage::delete(w, storage_id)?;
        }
        Ok(())
    };
    let Some(ext) = image_ext(meta.get("contentType").and_then(Value::as_str).unwrap_or("")) else {
        discard()?;
        return Err(bad("That is not a PNG, JPEG, GIF or WebP image"));
    };
    if meta.get("size").and_then(Value::as_f64).unwrap_or(0.0) > MAX_IMAGE as f64 {
        discard()?;
        return Err(bad("Images are limited to 4 MB"));
    }
    // Only a fresh upload can be claimed, so an old storage id cannot be pulled onto another board.
    if now_ms() - meta.get("_creationTime").and_then(Value::as_f64).unwrap_or(0.0) > UPLOAD_MAX_AGE {
        return Err(bad("That upload is too old; upload the image again"));
    }
    let grant = meta.get("grant").filter(|g| g.is_object());
    if !grant.is_some_and(|g| g.get("target") == Some(&json!(id(&b))) && g.get("owner") == me.get("_id")) {
        return Err(AppError::app("forbidden", "That upload was not made for this board"));
    }
    let hex = digest_hex(str_of(&meta, "sha256"))?;
    let name = format!("{}.{ext}", crate::functions::js::js_slice(&hex, 40));
    let existing = unique(w, Table::BoardMedia, &[("boardId", json!(id(&b))), ("name", json!(name))])?;
    match existing {
        // This board already has the picture under this name; the new copy is a duplicate.
        Some(existing) => {
            if str_of(&existing, "storageId") != storage_id {
                discard()?;
            }
        }
        None => {
            if claimed.is_some() {
                return Err(bad("That upload already belongs to another board"));
            }
            w.insert(Table::BoardMedia, fields(json!({ "boardId": id(&b), "name": name, "storageId": storage_id })))?;
        }
    }
    let fresh = card_from(&with_image(&name, Some("new")), "board_image", &mut PartLookups::default())?;
    let (board, pending) = live_board(w, &b)?;
    let mut writer = BoardWriter::new(board);
    let card = fresh.id();
    let drawn = add_cards_and_arrows(&mut writer, std::slice::from_ref(&fresh), &wanted)?;
    write_board_ops(w, me, &b, &writer, &pending, Some("Add image"))?;
    Ok(plain(json!({ "id": id(&b), "card": card, "media": name, "arrows": drawn.made.len() })))
}

// TS: hub/convex/agentApi.ts:2757 (board_read): a board as an agent needs it to read and to edit:
// each card's words, and its parts with their ids, kinds and content, its colour, size and place;
// nested cards name their parent; every arrow has its id. Includes edits since the last save.
pub(super) fn board_read(ctx: &Ctx, r: &Read, me: &Doc, a: &Args) -> AppResult<Visible<Value>> {
    let b = board_for(ctx, r, me, a, Level::View)?;
    let mut out = Map::new();
    out.insert("id".into(), b["_id"].clone());
    out.insert("name".into(), b.get("name").cloned().unwrap_or(Value::Null));
    out.extend(read_board(&live_board(r, &b)?.0));
    Ok(plain(Value::Object(out)))
}

/// What a board's cards, their parts, its arrows and its frames are called, by their ids, for a person who
/// is asked about a change to them.
pub(crate) fn board_names(ctx: &Ctx, r: &Read, me: &Doc, a: &Args) -> AppResult<Vec<(String, String)>> {
    let board = read_board(&live_board(r, &board_for(ctx, r, me, a, Level::View)?)?.0);
    let list = |key: &str| board.get(key).and_then(Value::as_array).into_iter().flatten();
    let text = |v: &Value, key: &str| v[key].as_str().map_or("", js_trim).to_owned();
    let quoted = |words: String, none: &str| match words.lines().next() {
        Some(line) => format!("\u{201c}{}\u{201d}", js_trim(js_slice(line, 80))),
        None => none.to_owned(),
    };
    fn parts_of<'a>(card: &'a Value, out: &mut Vec<&'a Value>) {
        for part in card["parts"].as_array().into_iter().flatten() {
            out.push(part);
            parts_of(part, out);
        }
    }
    let mut out: Vec<(String, String)> = Vec::new();
    for card in list("cards") {
        out.push((text(card, "id"), quoted(text(card, "text"), "a card with no words")));
        let mut parts = Vec::new();
        parts_of(card, &mut parts);
        let part = |p: &Value| (text(p, "id"), quoted(text(p, "text"), &format!("its {}", text(p, "kind"))));
        out.extend(parts.into_iter().map(part));
    }
    let end = |card: String| out.iter().find(|(id, _)| *id == card).map_or("a card", |(_, name)| name).to_owned();
    let arrow = |a: &Value| (text(a, "id"), format!("from {} to {}", end(text(a, "from")), end(text(a, "to"))));
    let arrows: Vec<_> = list("arrows").map(arrow).collect();
    out.extend(arrows);
    out.extend(list("frames").map(|f| (text(f, "id"), quoted(text(f, "name"), "a frame"))));
    Ok(out)
}

/// A field of a stored comment as TS puts it in an answer. One an imported row lacks is undefined there,
/// which JSON leaves out; board_threads gives it as null.
fn put_given(out: &mut Map<String, Value>, key: &str, v: &Value) {
    if !v.is_null() {
        out.insert(key.into(), v.clone());
    }
}

// TS: hub/convex/agentApi.ts:2763 (board_comments): the comment threads on a board's cards, or on one
// card, as the app shows them.
pub(super) fn board_comments(ctx: &Ctx, r: &Read, me: &Doc, a: &Args) -> AppResult<Visible<Value>> {
    let b = board_for(ctx, r, me, a, Level::View)?;
    let card = str(a, "card", 64)?;
    let found = board_threads(ctx, r, me, &b)?;
    let threads: Vec<Value> = found["threads"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|t| card.is_none_or(|c| t["cardId"].as_str() == Some(c)))
        .map(|t| {
            let mut o = Map::new();
            o.insert("id".into(), t["_id"].clone());
            put_given(&mut o, "card", &t["cardId"]);
            o.insert("resolved".into(), t["resolved"].clone());
            if truthy(t.get("resolvedBy")) {
                o.insert("resolvedBy".into(), t["resolvedBy"].clone());
            }
            let comments: Vec<Value> = t["comments"]
                .as_array()
                .into_iter()
                .flatten()
                .map(|c| {
                    let mut x = Map::new();
                    x.insert("id".into(), c["_id"].clone());
                    x.insert("author".into(), c["author"].clone());
                    put_given(&mut x, "text", &c["body"]);
                    x.insert("at".into(), c["at"].clone());
                    x.insert("canRemove".into(), c["canRemove"].clone());
                    Value::Object(x)
                })
                .collect();
            o.insert("comments".into(), Value::Array(comments));
            Value::Object(o)
        })
        .collect();
    let mut out = Map::new();
    out.insert("id".into(), b["_id"].clone());
    out.insert("threads".into(), Value::Array(threads));
    if found["truncated"] == json!(true) {
        out.insert("truncated".into(), json!(true));
    }
    Ok(plain(Value::Object(out)))
}

// TS: hub/convex/agentApi.ts:2784 (board_comment): comment on a card, which starts a thread; or reply in
// a thread, resolve it or open it again.
pub(super) fn board_comment(ctx: &Ctx, w: &Write, me: &Doc, a: &Args, _: &Verified) -> AppResult<Visible<Value>> {
    let resolved = bool(a, "resolved")?;
    if let Some(thread_ref) = str(a, "thread", TEXT_MAX)? {
        if !is_id_of(thread_ref, Table::BoardComments) {
            return Err(AppError::app("not_found", "No such comment thread"));
        }
        let text = str(a, "text", 10_000)?;
        if text.is_none() && resolved.is_none() {
            return Err(bad("Give text to reply, or resolved: true or false"));
        }
        let reply = match text {
            Some(text) => Some(reply_in_thread(ctx, w, me, thread_ref, text)?),
            None => None,
        };
        if let Some(resolved) = resolved {
            resolve_thread(ctx, w, me, thread_ref, resolved)?;
        }
        let mut out = Map::new();
        out.insert("thread".into(), json!(thread_ref));
        if let Some(reply) = reply {
            out.insert("id".into(), json!(reply));
        }
        if let Some(resolved) = resolved {
            out.insert("resolved".into(), json!(resolved));
        }
        return Ok(plain(Value::Object(out)));
    }
    if resolved.is_some() {
        return Err(bad("resolved needs the thread it is for"));
    }
    let b = board_for(ctx, w, me, a, Level::View)?;
    let card = need_max(a, "card", 64)?;
    // An agent names a card from board_read; one that is not on the board is a mistake worth saying.
    let read = read_board(&live_board(w, &b)?.0);
    let cards = read.get("cards").and_then(Value::as_array);
    if !cards.is_some_and(|cards| cards.iter().any(|c| c.get("id").and_then(Value::as_str) == Some(card))) {
        return Err(AppError::app(
            "not_found",
            format!("No card \"{card}\" on that board. board_read lists the cards with their ids."),
        ));
    }
    // TS reads the text as commentOnCard's argument, so it is refused before anything commentOnCard checks.
    let text = need_max(a, "text", 10_000)?;
    let made = comment_on_card(ctx, w, me, &b, card, text)?;
    Ok(plain(json!({ "id": made, "thread": made })))
}

// TS: hub/convex/agentApi.ts:2806 (board_comment_delete)
pub(super) fn board_comment_delete(
    ctx: &Ctx,
    w: &Write,
    me: &Doc,
    a: &Args,
    _: &Verified,
) -> AppResult<Visible<Value>> {
    let comment = need(a, "comment")?;
    if !is_id_of(comment, Table::BoardComments) {
        return Err(AppError::app("not_found", "No such comment"));
    }
    remove_board_comment(ctx, w, me, comment)?;
    Ok(plain(json!({ "ok": true })))
}

// TS: hub/convex/agentApi.ts:3039 (board_update)
pub(super) fn board_update(ctx: &Ctx, w: &Write, me: &Doc, a: &Args, _: &Verified) -> AppResult<Visible<Value>> {
    let archived = bool(a, "archived")?;
    // Read here too, as board_for reads it: a restore by id never reaches board_for.
    let project_ref = optional_ref(a, "project", TEXT_MAX)?;
    // An archived board is found by its id alone, to restore it, and only where this agent could see it.
    let reference = need(a, "id")?;
    let shelved = if is_id_of(reference, Table::Boards) && archived == Some(false) {
        w.get(Table::Boards, reference)?
    } else {
        None
    };
    let restoring = match &shelved {
        Some(s) => {
            truthy(s.get("archived"))
                && s.get("workspaceId") == me.get("workspaceId")
                && access(ctx, w, me).can(&Place::of(s), Feature::Boards, Level::View)?
        }
        None => false,
    };
    let board = match shelved {
        Some(s) if restoring => {
            in_project(ctx, w, me, project_ref, &s, "board")?;
            s
        }
        _ => board_for(ctx, w, me, a, Level::Edit)?,
    };
    // An empty name is passed on, and becomes the default name as it does in the app.
    let name = new_text(a, "name", 120, js_trim)?;
    update_board(ctx, w, me, &board, name, archived)?;
    let after = w.get(Table::Boards, id(&board))?.expect("the board just updated");
    Ok(plain(json!({ "id": after["_id"], "name": after["name"], "archived": after["archived"] })))
}

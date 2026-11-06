//! Who is online: a workspace's presence room, and a board's (hub/convex/presence.ts). Nothing is
//! written here. A member gets the room's topic and a pass for their own id there, signed by this
//! core (`crate::presence`), so a "here" counts only with a pass the core signed for that member.

use krnl_core::{unported, AppError, Table};
use krnl_store::Read;
use serde::Deserialize;
use serde_json::{json, Value};

use super::args::args;
use super::{str_of, Functions, Run};
use crate::access::seen_member;
use crate::rpc::{Ctx, Reply};

pub const FUNCTIONS: Functions = &[("presence:room", Run::Query(room)), ("presence:boardRoom", Run::Query(board_room))];

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RoomArgs {
    room_id: String,
}

/// A workspace's room: its topic, the caller's member id and their pass. TS: presence.ts:14
pub fn room(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let RoomArgs { room_id } = args(a)?;
    if !krnl_core::id::is_id_of(&room_id, Table::Workspaces) {
        return Err(AppError::app("bad_request", "Unknown room"));
    }
    let Some((_, me)) = seen_member(ctx, r, &room_id)? else {
        return Err(AppError::app("forbidden", "You are not in this workspace"));
    };
    let topic = ctx.app.topics.topic(&format!("presence:{room_id}"), &format!("p{room_id}"));
    let pass = ctx.app.presence.pass(&topic, str_of(me.get(), "_id"));
    let key = ctx.app.presence.public_jwk();
    Ok(me.map(|m| json!({ "key": key, "memberId": m["_id"], "pass": pass, "topic": topic })))
}

/// Who is on a board, and where (KOB-109). Boards have no table here until their port (T7), so
/// there is no board to check the caller against. TS: presence.ts:40
pub fn board_room(_ctx: &Ctx, _r: &Read, _a: Value) -> Reply {
    unported!("presence:boardRoom");
}

//! Who is online: a workspace's presence room, and a board's (hub/convex/presence.ts). Nothing is
//! written here. A member gets the room's topic and a pass for their own id there, signed by this
//! core (`crate::presence`), so a "here" counts only with a pass the core signed for that member.

use krnl_core::{AppError, Table};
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
    if crate::access::cloud_guest(r, me.get())? {
        return Ok(krnl_core::access::Visible::empty());
    }
    let topic = ctx.app.topics.topic(&format!("presence:{room_id}"), &format!("p{room_id}"));
    let pass = ctx.app.presence.pass(&topic, str_of(me.get(), "_id"));
    let key = ctx.app.presence.public_jwk();
    Ok(me.map(|m| json!({ "key": key, "memberId": m["_id"], "pass": pass, "topic": topic })))
}

// TS: hub/convex/presence.ts:40 (boardRoom)
pub fn board_room(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct A {
        board_id: String,
    }
    let A { board_id } = args(a)?;
    super::args::id_arg(&board_id, Table::Boards, "boardId")?;
    let Some(board) = r.get(Table::Boards, &board_id)?.filter(|b| !super::js::truthy(b.get("archived"))) else {
        return Ok(krnl_core::access::Visible::empty());
    };
    let Some((_, me)) = seen_member(ctx, r, str_of(&board, "workspaceId"))? else {
        return Ok(krnl_core::access::Visible::empty());
    };
    if crate::access::cloud_guest(r, me.get())?
        || !crate::access::access(ctx, r, me.get()).can(
            &crate::access::Place::of(&board),
            crate::access::Feature::Boards,
            crate::access::Level::View,
        )?
    {
        return Ok(krnl_core::access::Visible::empty());
    }
    let topic =
        ctx.app.topics.topic(&format!("board-presence:{board_id}"), &format!("p{}", str_of(&board, "workspaceId")));
    let claim = json!([me.get()["_id"], me.get()["name"]]).to_string();
    let pass = ctx.app.presence.pass(&topic, &claim);
    let key = ctx.app.presence.public_jwk();
    Ok(me.map(|m| json!({ "topic": topic, "memberId": m["_id"], "name": m["name"], "pass": pass, "key": key })))
}

#[cfg(test)]
mod tests {
    use base64::engine::general_purpose::URL_SAFE_NO_PAD;
    use base64::Engine;
    use p256::ecdsa::signature::Verifier;
    use p256::ecdsa::{Signature, VerifyingKey};
    use serde_json::{json, Value};

    use crate::functions::world::World;

    /// hub/shared/presence.ts `verifyPresence`: whether `pass` is the core's word that `user` is on `topic`.
    fn verify(key: &Value, topic: &str, user: &str, pass: Option<&str>) -> bool {
        let Some(pass) = pass else { return false };
        let mut point = vec![4u8];
        point.extend(URL_SAFE_NO_PAD.decode(key["x"].as_str().unwrap()).unwrap());
        point.extend(URL_SAFE_NO_PAD.decode(key["y"].as_str().unwrap()).unwrap());
        let key = VerifyingKey::from_sec1_bytes(&point).unwrap();
        let Ok(sig) = URL_SAFE_NO_PAD.decode(pass).map_err(drop).and_then(|b| Signature::from_slice(&b).map_err(drop))
        else {
            return false;
        };
        key.verify(format!("atlas-presence:{topic}:{user}").as_bytes(), &sig).is_ok()
    }

    /// collab.test.ts 10: a presence pass names its member, so nobody can speak as someone else.
    #[test]
    fn a_presence_pass_names_its_member_so_nobody_can_speak_as_someone_else() {
        let w = World::new("presence");
        let (priya, priya_id) = w.join("priya");
        let mine = w.ok(&priya, "presence:room", json!({ "roomId": w.ws }));
        assert_eq!(mine["memberId"], json!(priya_id));
        let (key, topic, pass) = (&mine["key"], mine["topic"].as_str().unwrap(), mine["pass"].as_str());
        assert!(verify(key, topic, &priya_id, pass));
        // Priya's pass does not let her say Rohan is here, or work in another room.
        assert!(!verify(key, topic, &w.me, pass));
        assert!(!verify(key, "atlas-p-other", &priya_id, pass));
        assert!(!verify(key, topic, &w.me, None));
    }
    // TS: hub/convex/collab.test.ts:225
    #[test]
    fn a_board_presence_pass_names_its_member_and_their_name() {
        let w = World::new("board-presence");
        let (priya, pid) = w.join("priya");
        let p = w.ok(&w.owner, "projects:create", json!({"workspaceId":w.ws,"name":"Vale"}));
        let board = |name: &str| w.ok(&w.owner, "boards:create", json!({"workspaceId":w.ws,"projectId":p,"name":name}));
        let b = board("Plan");
        let mine = w.ok(&priya, "presence:boardRoom", json!({"boardId":b}));
        assert_eq!(json!([mine["memberId"], mine["name"]]), json!([pid, "Priya"]));
        let topic = mine["topic"].as_str().unwrap();
        for (id, name, want) in [(&pid, "Priya", true), (&pid, "Rohan", false), (&w.me, "Priya", false)] {
            assert_eq!(verify(&mine["key"], topic, &json!([id, name]).to_string(), mine["pass"].as_str()), want);
        }
        assert_ne!(w.ok(&priya, "presence:room", json!({"roomId":w.ws}))["topic"], mine["topic"]);
        let other = board("Other");
        assert_ne!(w.ok(&priya, "presence:boardRoom", json!({"boardId":other}))["topic"], mine["topic"]);
        assert!(w
            .ok(&crate::functions::world::person("stranger"), "presence:boardRoom", json!({"boardId":b}))
            .is_null());
        w.ok(&w.owner, "boards:update", json!({"boardId":b,"archived":true}));
        assert!(w.ok(&priya, "presence:boardRoom", json!({"boardId":b})).is_null());
    }
}

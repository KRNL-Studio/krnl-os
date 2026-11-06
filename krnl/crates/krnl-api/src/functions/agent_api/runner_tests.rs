//! The long-thread case from agentRuns.test.ts. The other cases need the unported mention hooks,
//! pairing, agent API summon and post, key revocation, or folders.ts channelWithin.

use krnl_core::Table;
use serde_json::json;

use super::super::tests::World;
use crate::functions::fields;

// TS: hub/convex/agentRuns.test.ts:175
#[test]
fn thread_returns_the_newest_replies_of_a_long_thread() {
    let w = World::new("runner-thread");
    let s = w.studio("KRNL");
    let project = w.project(&s, "ResumeGuru");
    let (_, key) = w.key(&s, "MacBook");
    w.ok(
        &key,
        "claude-code@mac",
        "runner_poll",
        json!({ "device": "mac", "agents": ["claude-code@mac", "cursor@mac", "codex@mac"], "sealed": true, "levels": true }),
    );
    let general = w.channel(&s, Some(&project));
    let root = w.ui("messages:send", json!({ "channelId": general, "body": "Long one" }));
    w.app
        .store
        .write(|write| {
            for i in 0..230 {
                write.insert(
                    Table::Messages,
                    fields(json!({
                        "workspaceId": s.ws, "channelId": general, "parentId": root, "authorId": s.owner,
                        "body": format!("reply {i}"), "kind": "note", "mentions": [],
                    })),
                )?;
            }
            Ok(())
        })
        .unwrap();
    let thread = w.ok(&key, "cursor@mac", "thread", json!({ "id": root }));
    let texts: Vec<&str> = thread.as_array().unwrap().iter().map(|m| m["text"].as_str().unwrap()).collect();
    assert_eq!(texts[0], "Long one");
    assert_eq!(texts.last(), Some(&"reply 229"));
    assert_eq!(texts[1], "reply 30");
}

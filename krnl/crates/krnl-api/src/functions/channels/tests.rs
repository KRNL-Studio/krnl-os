//! The channel parts of hub/convex/collab.test.ts (8: #general) and deleteForever.test.ts (archive,
//! restore and delete for good), ported, and channels.test.ts's one test, which deletes a channel in
//! batches.

use serde_json::{json, Value};

use super::clean;
use crate::functions::world::World;

fn ids(v: &Value, field: &str) -> Vec<String> {
    v[field].as_array().unwrap().iter().map(|c| c["_id"].as_str().unwrap().to_owned()).collect()
}

#[test]
fn a_name_is_cleaned_as_today() {
    // What today's `clean` makes of each (worked out with node from channels.ts:10).
    for (name, kept) in [
        ("# spaced out ", "-spaced-out"),
        ("Ünïcode café!", "ncode-caf"),
        ("!!!", ""),
        ("Launch Room", "launch-room"),
        ("  #General  ", "general"),
        ("a  b\tc", "a-bc"),
        ("é é", "-"),
        ("##two", "two"),
        ("İstanbul", "istanbul"),
        ("\u{212a}-elvin", "k-elvin"),
        ("-_-", "-_-"),
        // JavaScript's `trim` takes off U+FEFF and leaves U+0085, as Rust's does not.
        ("\u{feff} foo", "foo"),
        ("\u{85} foo", "-foo"),
        ("\u{a0}bar ", "bar"),
        ("\u{2028}baz\u{2029}", "baz"),
        (" \u{3000}qux", "qux"),
        ("\u{200b}zw ", "zw"),
    ] {
        assert_eq!(clean(name), kept, "{name:?}");
    }
    assert_eq!(clean(&"x".repeat(50)), "x".repeat(40));
}

#[test]
fn general_cannot_be_renamed_and_no_other_channel_can_take_its_name() {
    let w = World::new("general");
    let me = w.owner.clone();
    assert!(w.refused(&me, "channels:update", json!({ "channelId": w.general, "name": "lobby" })).contains("general"));
    let project = w.ok(&me, "projects:create", json!({ "workspaceId": w.ws, "name": "Vale" }));
    let project = project.get("id").unwrap_or(&project).as_str().unwrap().to_owned();
    let got = w.ok(&me, "workspaces:get", json!({ "workspaceId": w.ws }));
    let vale_chat = got["channels"].as_array().unwrap().iter().find(|c| c["projectId"] == json!(project)).unwrap()
        ["_id"]
        .as_str()
        .unwrap()
        .to_owned();
    assert!(w
        .refused(&me, "channels:update", json!({ "channelId": vale_chat, "name": "renamed" }))
        .contains("general"));
    let other = w.ok(&me, "channels:create", json!({ "workspaceId": w.ws, "name": "random" }));
    assert!(w
        .refused(&me, "channels:update", json!({ "channelId": other, "name": "General" }))
        .contains("already exists"));
    // Its topic can still change.
    w.ok(&me, "channels:update", json!({ "channelId": w.general, "topic": "Hello" }));
}

#[test]
fn owners_and_admins_archive_and_restore_channels_and_an_archived_one_is_out_of_every_list_and_takes_no_posts() {
    let w = World::new("archive");
    let owner = w.owner.clone();
    let (priya, _) = w.join("priya");
    let vale = w.ok(&owner, "projects:create", json!({ "workspaceId": w.ws, "name": "Vale" }));
    let vale = vale.get("id").unwrap_or(&vale).as_str().unwrap().to_owned();
    let chan = w.ok(&owner, "channels:create", json!({ "workspaceId": w.ws, "projectId": vale, "name": "venues" }));
    w.ok(&owner, "messages:send", json!({ "channelId": chan, "body": "Shortlist is in" }));
    let refusal = w.refused(&priya, "channels:setArchived", json!({ "channelId": chan, "archived": true }));
    assert!(refusal.contains("owner or admin"), "{refusal}");
    let refusal = w.refused(&owner, "channels:setArchived", json!({ "channelId": w.general, "archived": true }));
    assert!(refusal.contains("general"), "{refusal}");

    w.ok(&owner, "channels:setArchived", json!({ "channelId": chan, "archived": true }));
    let listed = || ids(&w.ok(&priya, "workspaces:get", json!({ "workspaceId": w.ws })), "channels");
    assert!(!listed().contains(&chan.as_str().unwrap().to_owned()));
    let refusal = w.refused(&priya, "messages:send", json!({ "channelId": chan, "body": "Still here?" }));
    assert!(refusal.contains("#venues is archived"), "{refusal}");
    let archived = w.ok(&owner, "channels:archived", json!({ "workspaceId": w.ws }));
    assert_eq!(archived.as_array().unwrap().iter().map(|c| c["_id"].clone()).collect::<Vec<_>>(), vec![chan.clone()]);
    assert_eq!(w.ok(&priya, "channels:archived", json!({ "workspaceId": w.ws })), json!([]));

    // Its name is free meanwhile; restoring it while another has the name asks for a rename first.
    let again = w.ok(&owner, "channels:create", json!({ "workspaceId": w.ws, "projectId": vale, "name": "venues" }));
    let refusal = w.refused(&owner, "channels:setArchived", json!({ "channelId": chan, "archived": false }));
    assert!(refusal.contains("Rename one of them first"), "{refusal}");
    // A name being typed is changed where it is typed.
    let refusal =
        w.refused(&owner, "channels:create", json!({ "workspaceId": w.ws, "projectId": vale, "name": "Venues" }));
    assert!(refusal.contains("#venues already exists here. Choose another name."), "{refusal}");
    w.ok(&owner, "channels:update", json!({ "channelId": again, "name": "venues-2" }));
    let halls = w.ok(&owner, "channels:create", json!({ "workspaceId": w.ws, "projectId": vale, "name": "halls" }));
    let refusal = w.refused(&owner, "channels:update", json!({ "channelId": halls, "name": "venues-2" }));
    assert!(refusal.contains("#venues-2 already exists here. Choose another name."), "{refusal}");
    w.ok(&owner, "channels:setArchived", json!({ "channelId": chan, "archived": false }));
    assert!(listed().contains(&chan.as_str().unwrap().to_owned()));
    w.ok(&owner, "channels:update", json!({ "channelId": chan, "name": "places" }));

    // Delete forever: owners and admins only, never general, and the name is typed with its #.
    let general = json!({ "channelId": w.general, "confirm": "#general" });
    assert!(w.refused(&owner, "channels:remove", general).contains("general"));
    let refusal = w.refused(&owner, "channels:remove", json!({ "channelId": chan, "confirm": "places" }));
    assert!(refusal.contains("Type #places"), "{refusal}");
    let refusal = w.refused(&priya, "channels:remove", json!({ "channelId": chan, "confirm": "#places" }));
    assert!(refusal.contains("Only an owner or admin can delete a channel"), "{refusal}");
    assert_eq!(w.ok(&owner, "channels:remove", json!({ "channelId": chan, "confirm": " #places " })), Value::Null);
    settle(&w);
    let gone = w.app.store.read(|r| r.get(krnl_core::Table::Channels, chan.as_str().unwrap())).unwrap();
    assert_eq!(gone, None);
    let refusal = w.refused(&owner, "channels:remove", json!({ "channelId": chan, "confirm": "#places" }));
    assert!(refusal.contains("No such channel"), "{refusal}");
}

/// Every job due, and the ones they schedule, as `t.finishAllScheduledFunctions` runs them.
fn settle(w: &World) {
    for _ in 0..50 {
        for action in crate::scheduler::run_due(&w.app, crate::functions::now_ms() + 1.0).unwrap().actions {
            action.join().unwrap();
        }
    }
}

// TS: hub/convex/deleteForever.test.ts:73, its folder part: in a folder Sam is not let into, a channel is
// simply not there for him.
#[test]
fn a_channel_in_a_folder_someone_is_not_let_into_is_not_there_for_them() {
    let w = World::new("remove-hidden");
    let owner = w.owner.clone();
    let (sam, _) = w.join("sam");
    let vale = w.ok(&owner, "projects:create", json!({ "workspaceId": w.ws, "name": "Vale" }));
    let vale = vale.get("id").unwrap_or(&vale).as_str().unwrap().to_owned();
    let hr = w.ok(&owner, "folders:create", json!({ "projectId": vale, "name": "HR" }));
    w.ok(&owner, "folders:setAccess", json!({ "folderId": hr, "members": [w.me] }));
    let chan = w.ok(
        &owner,
        "channels:create",
        json!({ "workspaceId": w.ws, "projectId": vale, "folderId": hr, "name": "pay" }),
    );
    let refusal = w.refused(&sam, "channels:remove", json!({ "channelId": chan, "confirm": "#pay" }));
    assert!(refusal.contains("No such channel"), "{refusal}");
    w.ok(&owner, "channels:remove", json!({ "channelId": chan, "confirm": "#pay" }));
}

// TS: hub/convex/channels.test.ts:5
#[test]
fn a_channel_with_more_than_500_messages_is_deleted_in_batches_and_the_first_call_does_not_fail() {
    let w = World::new("remove-batches");
    let owner = w.owner.clone();
    let channel = w.ok(&owner, "channels:create", json!({ "workspaceId": w.ws, "name": "Busy" }));
    let channel = channel.as_str().unwrap().to_owned();
    let (ws, me) = (w.ws.clone(), w.me.clone());
    w.app
        .store
        .write(|tx| {
            for i in 0..1200 {
                let m = json!({ "workspaceId": ws, "channelId": channel, "authorId": me, "body": format!("Message {i}"),
                                "kind": "note", "mentions": [] });
                tx.insert(krnl_core::Table::Messages, crate::functions::fields(m))?;
            }
            Ok(())
        })
        .unwrap();
    assert_eq!(w.ok(&owner, "channels:remove", json!({ "channelId": channel, "confirm": "#busy" })), Value::Null);
    let there = |table, field: &str| w.app.store.read(|r| r.count(table, &[(field, json!(channel))])).unwrap();
    // The rest is scheduled after each batch; the channel goes once it is empty.
    assert!(there(krnl_core::Table::Messages, "channelId") > 0);
    settle(&w);
    assert_eq!(there(krnl_core::Table::Messages, "channelId"), 0);
    assert_eq!(w.app.store.read(|r| r.get(krnl_core::Table::Channels, &channel)).unwrap(), None);
}

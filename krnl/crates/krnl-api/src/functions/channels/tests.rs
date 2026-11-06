//! The channel parts of hub/convex/collab.test.ts (8: #general) and deleteForever.test.ts (archive and
//! restore), ported, without the steps that delete for good, which come with deleteForever's port.
//! channels.test.ts's one test deletes a channel in batches, so it waits for the purge.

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
    w.ok(&owner, "channels:update", json!({ "channelId": again, "name": "venues-2" }));
    w.ok(&owner, "channels:setArchived", json!({ "channelId": chan, "archived": false }));
    assert!(listed().contains(&chan.as_str().unwrap().to_owned()));
    w.ok(&owner, "channels:update", json!({ "channelId": chan, "name": "places" }));
}

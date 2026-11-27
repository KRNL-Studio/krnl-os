use krnl_core::id::new_id;

use super::*;
use crate::functions::{fields, now_ms, world::World};

#[test]
fn import_skips_whole_rows_and_leaves_existing_notices_alone() {
    let w = World::new("import-inbox");
    let owner = w.ok(&w.owner, "users:me", json!({}))["_id"].as_str().unwrap().to_owned();
    w.patch(Table::Users, &owner, json!({ "email": "owner@example.test" }));

    let other_workspace = new_id(Table::Workspaces);
    let other_channel = w.put(Table::Channels, json!({ "workspaceId": other_workspace }));
    let broken_actor = new_id(Table::Members);
    let broken_recipient = w.put(
        Table::Members,
        json!({
            "workspaceId": w.ws, "kind": "human", "userId": new_id(Table::Users),
        }),
    );
    let existing_doc = json!({
        "workspaceId": w.ws, "recipientId": w.me, "kind": "mention", "title": "After the move",
    });
    let existing = w.put(Table::Notifications, existing_doc);
    let imported = new_id(Table::Notifications);
    let snoozed = new_id(Table::Notifications);
    let created = 12.25;
    let until = 1000.0;

    let archive = || {
        let row = |id: String, recipient: &str, options: Value| {
            let mut doc = fields(json!({
                "workspaceId": w.ws, "recipientId": recipient, "title": "Legacy", "kind": "mention",
            }));
            doc.extend(fields(options));
            Notice { id, creation_time: created, doc }
        };
        Archive {
            format: "krnl-os-inbox".into(),
            version: 1,
            workspace_id: w.ws.clone(),
            members: vec![
                Member {
                    id: w.me.clone(),
                    kind: "human".into(),
                    user_id: Some(owner.clone()),
                    email: Some(" OWNER@example.test ".into()),
                },
                // A member who claims the same email cannot take the owner's private rows.
                Member {
                    id: broken_recipient.clone(),
                    kind: "human".into(),
                    user_id: Some(owner.clone()),
                    email: Some("owner@example.test".into()),
                },
            ],
            notices: vec![
                row(existing.clone(), &w.me, json!({})),
                row(imported.clone(), &w.me, json!({ "channelId": w.general, "readAt": 20.5 })),
                row(snoozed.clone(), &w.me, json!({ "snoozedUntil": until })),
                row(new_id(Table::Notifications), &w.me, json!({ "channelId": other_channel })),
                row(new_id(Table::Notifications), &w.me, json!({ "issueIds": [new_id(Table::Issues)] })),
                row(new_id(Table::Notifications), &w.me, json!({ "actorId": broken_actor })),
                row(new_id(Table::Notifications), &broken_recipient, json!({})),
            ],
        }
    };
    let store = &w.app.store;
    let first = import(store, archive()).unwrap();
    assert_eq!((first.exported, first.imported, first.already_present), (7, 2, 1));
    assert_eq!((first.missing_recipient, first.missing_actor, first.missing_target), (1, 1, 2));
    let second = import(store, archive()).unwrap();
    assert_eq!((second.imported, second.already_present), (0, 3));

    crate::scheduler::run_due(&w.app, now_ms()).unwrap();
    store
        .read(|r| {
            let get = |id| r.get(Table::Notifications, id).map(|n| n.unwrap());
            assert_eq!(get(&existing)?["title"], "After the move");
            assert_eq!(get(&imported)?["_creationTime"], created);
            assert_eq!(get(&imported)?["readAt"], 20.5);
            let since_wake = get(&snoozed)?;
            assert_eq!(since_wake["returnedAt"], until);
            assert!(!since_wake.contains_key("snoozedUntil"));
            Ok(())
        })
        .unwrap();

    store.write(|w| w.delete(Table::Notifications, &imported)).unwrap();
    assert_eq!(import(store, archive()).unwrap().imported, 0);
}

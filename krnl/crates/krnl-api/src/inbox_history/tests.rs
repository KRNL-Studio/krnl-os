use krnl_core::id::new_id;
use krnl_store::Order;

use super::*;
use crate::functions::{fields, world::World};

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
    let pushed = new_id(Table::Notifications);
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
                row(snoozed.clone(), &w.me, json!({ "snoozedUntil": until, "readAt": 20.5, "returnedAt": 12.5 })),
                row(new_id(Table::Notifications), &w.me, json!({ "channelId": other_channel })),
                row(new_id(Table::Notifications), &w.me, json!({ "issueIds": [new_id(Table::Issues)] })),
                row(new_id(Table::Notifications), &w.me, json!({ "actorId": broken_actor })),
                // Everyone the runs behind an item answer to are kept, and must be members of this workspace.
                row(pushed.clone(), &w.me, json!({ "actorRunPeople": [w.me] })),
                row(new_id(Table::Notifications), &w.me, json!({ "actorRunPeople": [w.me, new_id(Table::Members)] })),
                row(new_id(Table::Notifications), &broken_recipient, json!({})),
            ],
        }
    };
    let store = &w.app.store;
    let first = import(store, archive(), now_ms()).unwrap();
    assert_eq!((first.exported, first.imported, first.already_present), (9, 3, 1));
    assert_eq!((first.missing_recipient, first.missing_actor, first.missing_target), (1, 1, 3));
    let second = import(store, archive(), now_ms()).unwrap();
    assert_eq!((second.imported, second.already_present), (0, 4));

    store
        .read(|r| {
            let get = |id| r.get(Table::Notifications, id).map(|n| n.unwrap());
            assert_eq!(get(&existing)?["title"], "After the move");
            assert_eq!(get(&imported)?["_creationTime"], created);
            assert_eq!(get(&imported)?["readAt"], 20.5);
            assert_eq!(get(&pushed)?["actorRunPeople"], json!([w.me]));
            let since_wake = get(&snoozed)?;
            assert_eq!(since_wake["returnedAt"], until);
            assert_eq!(since_wake["readAt"], 20.5);
            assert!(!since_wake.contains_key("snoozedUntil"));
            Ok(())
        })
        .unwrap();

    store.write(|w| w.delete(Table::Notifications, &imported)).unwrap();
    assert_eq!(import(store, archive(), now_ms()).unwrap().imported, 0);
}

#[test]
fn import_returns_expired_snoozes_and_batches_future_wakes() {
    let w = World::new("import-inbox-snoozes");
    let owner = w.ok(&w.owner, "users:me", json!({}))["_id"].as_str().unwrap().to_owned();
    let email = "owner@example.test";
    w.patch(Table::Users, &owner, json!({ "email": email }));
    let expired = new_id(Table::Notifications);
    let future: Vec<_> = (0..=BULK_LIMIT).map(|_| new_id(Table::Notifications)).collect();
    let later = new_id(Table::Notifications);
    let deadline = now_ms() + 86_400_000.0;
    let later_deadline = deadline + 0.5;
    let archive = || {
        let notice = |id: &String, until| Notice {
            id: id.clone(),
            creation_time: 12.25,
            doc: fields(json!({
                "workspaceId": w.ws, "recipientId": w.me, "title": "Legacy", "kind": "mention",
                "snoozedUntil": until,
            })),
        };
        let mut notices = vec![notice(&expired, 1000.0), notice(&later, later_deadline)];
        notices.extend(future.iter().map(|id| notice(id, deadline)));
        Archive {
            format: "krnl-os-inbox".into(),
            version: 1,
            workspace_id: w.ws.clone(),
            members: vec![Member {
                id: w.me.clone(),
                kind: "human".into(),
                user_id: Some(owner.clone()),
                email: Some(email.into()),
            }],
            notices,
        }
    };

    let store = &w.app.store;
    let badge = || w.ok(&w.owner, "inbox:unreadCount", json!({ "workspaceId": w.ws }));
    let check_jobs = || {
        store
            .read(|r| {
                let jobs = r.scan(Table::ScheduledFunctions, &[("name", json!("inbox:wake"))], Order::Asc, None)?;
                let jobs = crate::access::take(jobs, usize::MAX, |_| true);
                assert_eq!(jobs.len(), 3);
                assert!(jobs.iter().all(|job| job["state"]["kind"] == "pending"));
                let has_job =
                    |until, ids| jobs.iter().any(|job| job["scheduledTime"] == until && job["args"][0]["ids"] == ids);
                assert!(has_job(deadline, json!(&future[..BULK_LIMIT])));
                assert!(has_job(deadline, json!(&future[BULK_LIMIT..])));
                assert!(has_job(later_deadline, json!([&later])));
                assert_eq!(r.get(Table::Notifications, &future[0])?.unwrap()["snoozedUntil"], deadline);
                Ok(())
            })
            .unwrap();
    };
    assert_eq!(badge(), 0);
    assert_eq!(import(store, archive(), now_ms()).unwrap().imported, future.len() + 2);
    assert_eq!(badge(), 1);
    check_jobs();
    assert_eq!(import(store, archive(), now_ms()).unwrap().imported, 0);
    check_jobs();
    assert_eq!(badge(), 1);
}

#[test]
fn import_keeps_the_run_an_item_was_written_in_when_the_run_moved_too() {
    let w = World::new("import-inbox-run");
    let owner = w.ok(&w.owner, "users:me", json!({}))["_id"].as_str().unwrap().to_owned();
    w.patch(Table::Users, &owner, json!({ "email": "owner@example.test" }));
    let run = w.put(Table::Runs, json!({ "workspaceId": w.ws, "status": "done", "requestedBy": w.me }));
    let elsewhere = w.put(Table::Runs, json!({ "workspaceId": new_id(Table::Workspaces), "status": "done" }));
    let kept = new_id(Table::Notifications);
    let row = |id: String, run: &str| Notice {
        id,
        creation_time: 1.0,
        doc: fields(json!({
            "workspaceId": w.ws, "recipientId": w.me, "title": "Legacy", "kind": "mention", "actorRunId": run,
        })),
    };
    let archive = Archive {
        format: "krnl-os-inbox".into(),
        version: 1,
        workspace_id: w.ws.clone(),
        members: vec![Member {
            id: w.me.clone(),
            kind: "human".into(),
            user_id: Some(owner),
            email: Some("owner@example.test".into()),
        }],
        notices: vec![row(kept.clone(), &run), row(new_id(Table::Notifications), &elsewhere)],
    };
    let report = import(&w.app.store, archive, now_ms()).unwrap();
    assert_eq!((report.imported, report.missing_target), (1, 1));
    let stored = w.app.store.read(|r| r.get(Table::Notifications, &kept)).unwrap().unwrap();
    assert_eq!(stored["actorRunId"], json!(run));
}

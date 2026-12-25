//! Deleting for good on a real store: purge.test.ts and the map checks of tests/purge-map.test.ts that
//! the core's tables can be asked. A small workspace is built with every kind of content the core
//! stores, every row tagged with what it belongs to as it is made. Then each kind of root is purged,
//! and the test checks, from the tags and not from the map under test:
//!   - exactly the rows that belong to the root are gone, and nothing else;
//!   - every other row is exactly as it was;
//!   - no row left behind names a row that went, bar the pointers each test says it expects to remain;
//!   - the files of what went are gone, and the files of what stayed are not;
//!   - one log row says what kind of thing, which, who asked and how much, and nothing else.
//!
//! Left out with their tables: boards, issue media, sites and pins, database forms (TS: purge.test.ts:540-760,
//! the rows of tables the core does not have yet).

use std::collections::{BTreeMap, HashMap, HashSet};

use krnl_core::{AppResult, Table};
use serde_json::{json, Value};

use super::*;
use crate::functions::world::World;
use crate::functions::{find, job, now_ms, Job};

type Rows = BTreeMap<String, (Table, Value)>;

#[test]
fn a_pruned_tombstone_still_overrides_an_imported_media_claim() {
    let mut w = World::new("purge-pruned-media-claim");
    let document = w.put(Table::Docs, json!({"workspaceId":w.ws, "title":"document"}));
    let claim = crate::functions::fields(json!({"workspaceId":w.ws, "docId":document}));
    let media = w.put(Table::DocMedia, Value::Object(claim.clone()));
    let verify = |world: &World, id: &str| {
        world
            .app
            .store
            .read(|r| verified_kept_claim(r, Table::DocMedia, id, &world.ws, &claim).map_err(Into::into))
            .unwrap()
    };
    assert!(verify(&w, &krnl_core::new_id(Table::DocMedia)));
    w.app.store.write(|tx| tx.delete(Table::DocMedia, &media)).unwrap();
    crate::functions::world::prune_legacy_history(&mut w.app);
    assert!(!verify(&w, &media));
}

// TS: hub/convex/lib/purge.ts children. Project issues follow status and rank before creation.
#[test]
fn a_partial_project_purge_takes_issues_in_the_hosted_index_order() {
    let w = World::new("purge-index-order");
    let project = w.put(Table::Projects, json!({ "workspaceId": w.ws, "name": "Project" }));
    let issue = |rank: i64| {
        w.put(
            Table::Issues,
            json!({
                "workspaceId": w.ws, "projectId": project, "status": "todo", "rank": rank, "title": "Issue",
            }),
        )
    };
    let earlier = issue(2);
    let later = issue(1);
    w.app
        .store
        .write(|tx| {
            let mut counts = Counts::default();
            assert!(!pass(tx, &root(RootKind::Project, &project), &mut counts, 1, None, None)?);
            assert!(tx.get(Table::Issues, &earlier)?.is_some());
            assert!(tx.get(Table::Issues, &later)?.is_none());
            Ok(())
        })
        .unwrap();
}

#[test]
fn purging_a_shared_database_deletes_local_edges_and_tracks_the_invalidation() {
    use crate::functions::doc_content::tests::activate_shared_baseline;
    use krnl_core::sync_types::TypedRowId;

    let w = World::new("purge-sync-edges");
    let database = w.put(Table::Databases, json!({"workspaceId":w.ws,"name":"Relations","properties":[]}));
    let row = w.put(Table::DatabaseRows, json!({"workspaceId":w.ws,"databaseId":database,"values":{}}));
    let edge = w.put(
        Table::DatabaseRelationEdges,
        json!({
            "workspaceId":w.ws, "sourceId":row, "propertyId":"relation", "targetId":row
        }),
    );
    let edge_row = TypedRowId::new(Table::DatabaseRelationEdges, edge.clone()).unwrap();
    w.app.store.write(|tx| activate_shared_baseline(tx, &w.ws, None, [], [5; 32])).unwrap();

    let (_, writes) = w
        .app
        .store
        .write_tracked(|tx| {
            assert!(pass(tx, &root(RootKind::Database, &database), &mut Counts::default(), 100, None, None)?);
            assert!(tx.get(Table::DatabaseRelationEdges, &edge)?.is_none());
            assert!(tx.get(Table::Databases, &database)?.is_none());
            assert!(tx.accepted_operations_v2(&edge_row)?.is_empty());
            Ok(())
        })
        .unwrap();
    assert!(writes.0[&format!("ws:{}", w.ws)].contains(Table::DatabaseRelationEdges.name()));
    assert!(!w
        .app
        .store
        .ops_since(0, 1000)
        .unwrap()
        .0
        .iter()
        .any(|op| op.table == Table::DatabaseRelationEdges.number()));
}

// P1-4: a dedupe key `post` wrote before the workspace joined v2 sync is the device's own (`Table::is_local`):
// it has no sync history, so purging the workspace afterwards takes it like any other row.
#[test]
fn a_dedupe_key_from_before_v2_sync_goes_with_its_workspace() {
    use crate::functions::doc_content::tests::activate_shared_baseline;

    let w = World::new("purge-alert-keys-v2");
    let channel = w.put(Table::Channels, json!({ "workspaceId": w.ws, "name": "burn-alerts" }));
    let message = w.put(Table::Messages, json!({ "workspaceId": w.ws, "channelId": channel, "body": "Over the cap" }));
    let key = w.put(
        Table::AlertKeys,
        json!({ "workspaceId": w.ws, "memberId": w.me, "channelId": channel, "key": "cap:aws:2026-11",
                "messageId": message, "createdAt": now_ms() }),
    );
    // Nothing of the key's is logged for sync, before or after the workspace joins it.
    let logged = |w: &World| {
        w.app.store.ops_since(0, 1000).unwrap().0.iter().filter(|op| op.table == Table::AlertKeys.number()).count()
    };
    assert_eq!(logged(&w), 0);
    w.app.store.write(|tx| activate_shared_baseline(tx, &w.ws, None, [], [5; 32])).unwrap();
    w.app
        .store
        .write(|tx| {
            let mut counts = Counts::default();
            while !pass(tx, &root(RootKind::Workspace, &w.ws), &mut counts, 500, None, None)? {}
            assert!(tx.get(Table::AlertKeys, &key)?.is_none());
            Ok(())
        })
        .unwrap();
    assert_eq!(logged(&w), 0);
}

/// Every row, without the scheduler's own.
fn snapshot(w: &World) -> Rows {
    w.app
        .store
        .read(|r| {
            let mut out = Rows::new();
            for table in Table::ALL.into_iter().filter(|t| *t != Table::ScheduledFunctions) {
                let mut stmt = r.conn().prepare(&format!("select id, doc from {}", table.name()))?;
                let rows = stmt.query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))?;
                for row in rows {
                    let (id, doc) = row?;
                    out.insert(id, (table, serde_json::from_str(&doc)?));
                }
            }
            Ok(out)
        })
        .unwrap()
}

fn logs(w: &World) -> Vec<(String, Value)> {
    let mut out: Vec<(String, Value)> =
        snapshot(w).into_iter().filter(|(_, (t, _))| *t == Table::Deletions).map(|(id, (_, d))| (id, d)).collect();
    out.sort_by(|a, b| a.1["startedAt"].as_f64().partial_cmp(&b.1["startedAt"].as_f64()).unwrap());
    out
}

/// The string values of a row, with the field each sits under at the top.
fn strings(value: &Value, field: &str, out: &mut Vec<(String, String)>) {
    match value {
        Value::String(s) => out.push((field.to_owned(), s.clone())),
        Value::Array(a) => a.iter().for_each(|v| strings(v, field, out)),
        Value::Object(o) => o.values().for_each(|v| strings(v, field, out)),
        _ => {}
    }
}

/// A job, run as the scheduler runs it.
fn run_job(w: &World, path: &str, a: Value) -> AppResult<Value> {
    let Some(Job::Mutation(f)) = job(path) else { panic!("{path} is not a job") };
    w.app.store.write(|tx| f(&w.app, tx, a).map_err(anyhow::Error::from)).map_err(|e| match e.downcast() {
        Ok(app) => app,
        Err(e) => krnl_core::AppError::Internal(e),
    })
}

/// As `t.finishAllScheduledFunctions`: every job due, and the ones they schedule, until none is left.
fn settle(w: &World) {
    for _ in 0..100 {
        let pending: i64 = w
            .app
            .store
            .read(|r| {
                Ok(r.conn().query_row(
                    "select count(*) from _scheduled_functions where doc ->> '$.state.kind' = 'pending'",
                    [],
                    |row| row.get(0),
                )?)
            })
            .unwrap();
        if pending == 0 {
            return;
        }
        for action in crate::scheduler::run_due(&w.app, now_ms() + 60_000.0).unwrap().actions {
            action.join().unwrap();
        }
    }
    panic!("the jobs never settled");
}

fn jobs_named(w: &World, prefix: &str) -> Vec<(String, String)> {
    w.app
        .store
        .read(|r| {
            let mut stmt = r.conn().prepare(
                "select doc ->> '$.name', doc ->> '$.state.kind' from _scheduled_functions where doc ->> '$.name' like ?1",
            )?;
            let rows = stmt.query_map([format!("{prefix}%")], |row| Ok((row.get(0)?, row.get(1)?)))?;
            Ok(rows.collect::<Result<Vec<(String, String)>, _>>()?)
        })
        .unwrap()
}

fn chunks_of(w: &World, key: &str) -> i64 {
    w.app
        .store
        .read(|r| Ok(r.conn().query_row("select count(*) from fileChunks where id = ?1", [key], |row| row.get(0))?))
        .unwrap()
}

/// One workspace-level or project-level set of content.
#[derive(Default)]
struct Set {
    shared: String,
    d: String,
    c: String,
    k: String,
    channel: String,
    root: String,
    replies: Vec<String>,
    other: String,
    issue: String,
    database: String,
}

/// Everything the tests need to find again. TS: purge.test.ts:46 world
struct Atlas {
    w: World,
    owned: HashMap<String, HashSet<String>>,
    /// Each stored file's key, for its bytes.
    files: HashMap<String, String>,
    side: String,
    rohan_user: String,
    priya_user: String,
    priya: String,
    agent: String,
    p1: String,
    p2: String,
    sets: HashMap<&'static str, Set>,
}

impl Atlas {
    fn tag(&mut self, id: &str, tags: &[String]) {
        for t in tags {
            self.owned.entry(t.clone()).or_default().insert(id.to_owned());
        }
    }

    fn insert(&mut self, table: Table, v: Value, tags: &[String]) -> String {
        let id = self.w.put(table, v);
        self.tag(&id, tags);
        id
    }

    /// A stored file with real bytes.
    fn file(&mut self, tags: &[String], bytes: &str) -> String {
        let key = format!("file-{}", self.files.len());
        let ws = self.w.ws.clone();
        let me = self.w.me.clone();
        let id = self.w.app.store.write(|tx| {
            storage::put_bytes(tx, &key, bytes.as_bytes())?;
            tx.insert(
                Table::Storage,
                fields(json!({ "key": key, "workspaceId": ws, "owner": me, "size": bytes.len(),
                               "sha256": "x", "contentType": "image/png" })),
            )
        });
        let id = id.unwrap();
        self.files.insert(id.clone(), key);
        self.tag(&id, tags);
        id
    }
}

fn tagged(v: &[&str]) -> Vec<String> {
    v.iter().map(|t| (*t).to_owned()).collect()
}

fn atlas(name: &str) -> Atlas {
    let w = World::new(name);
    let me = w.me.clone();
    let ws = w.ws.clone();
    let side = w.ok(&w.owner, "workspaces:create", json!({ "name": "Side" })).as_str().unwrap().to_owned();
    let (_, priya) = w.join("priya");
    let agent = w.add_agent("claude@rog");
    let mut x = Atlas {
        w,
        owned: HashMap::new(),
        files: HashMap::new(),
        side: side.clone(),
        rohan_user: String::new(),
        priya_user: String::new(),
        priya: priya.clone(),
        agent: agent.clone(),
        p1: String::new(),
        p2: String::new(),
        sets: HashMap::new(),
    };
    // What making the workspaces and letting Priya in made.
    for (id, (table, doc)) in snapshot(&x.w) {
        let owner = if table == Table::Workspaces { Some(id.as_str()) } else { doc["workspaceId"].as_str() };
        match owner {
            Some(o) if o == ws => x.tag(&id, &tagged(&["ws:W"])),
            Some(o) if o == side => x.tag(&id, &tagged(&["ws:Side"])),
            _ => {}
        }
        if table == Table::Users {
            let who = if doc["tokenIdentifier"] == x.w.owner.token_identifier { "rohan" } else { "priya" };
            x.tag(&id, &[format!("user:{who}")]);
            if who == "rohan" {
                x.rohan_user = id.clone()
            } else {
                x.priya_user = id.clone()
            }
        }
    }
    // Who each device sign-in binds goes with their account.
    for (id, (table, doc)) in snapshot(&x.w) {
        if table == Table::DeviceSignIns {
            let who = if doc["userId"] == json!(x.rohan_user) { "rohan" } else { "priya" };
            x.tag(&id, &[format!("user:{who}")]);
        }
    }
    // Rohan's last workspace is this one, so purging it leaves that pointer to be noticed.
    let rohan_user = x.rohan_user.clone();
    x.w.patch(Table::Users, &rohan_user, json!({ "lastWorkspaceId": ws }));

    let now = now_ms();
    let perms = json!({ "chat": "edit", "issues": "edit", "docs": "edit", "boards": "edit", "agents": "view" });
    let w_ = tagged(&["ws:W"]);
    let key1 = x.insert(
        Table::ApiKeys,
        json!({ "workspaceId": ws, "label": "rog", "tokenHash": "th1", "hint": "abcd", "perms": perms, "createdBy": me, "revoked": false }),
        &w_,
    );
    x.insert(
        Table::RunRefusals,
        json!({ "workspaceId": ws, "deviceKeyId": key1, "starterId": me, "notifiedAt": now }),
        &w_,
    );
    x.insert(
        Table::Pairings,
        json!({ "workspaceId": ws, "label": "laptop", "perms": perms, "codeHash": "ch1", "expiresAt": now + 1000.0, "createdBy": me }),
        &w_,
    );
    x.insert(
        Table::AgentStatus,
        json!({ "memberId": agent, "workspaceId": ws, "doing": "reading", "runner": false, "lastSeen": now }),
        &w_,
    );
    x.insert(
        Table::AgentSessions,
        json!({ "workspaceId": ws, "agentId": agent, "deviceKeyId": key1, "ownerId": me, "conversation": "thread:x",
                "audience": "a", "sessionId": "s1", "cwd": "/", "lastRunAt": now, "turns": 1 }),
        &w_,
    );
    x.insert(
        Table::LiveSessions,
        json!({ "workspaceId": ws, "agentId": agent, "ownerId": me, "cliSessionId": "cli-1", "handle": "h", "lastSeenAt": now }),
        &w_,
    );
    x.insert(
        Table::ClientErrors,
        json!({ "workspaceId": ws, "fingerprint": "f", "message": "m", "lastSeen": now }),
        &w_,
    );
    // An error and a digest that name no workspace stay whatever goes.
    x.w.put(Table::ClientErrors, json!({ "fingerprint": "g", "message": "m", "lastSeen": now }));
    x.w.put(Table::ErrorDigests, json!({ "day": "2026-11-08", "told": [] }));
    // TS: purge.test.ts:210. A delivery GitHub sent names no workspace either.
    x.w.put(Table::GithubDeliveries, json!({ "deliveryId": "delivery-1", "at": now }));
    // TS: purge.test.ts:192-196
    x.insert(
        Table::GithubInstallations,
        json!({ "workspaceId": ws, "installationId": 77, "account": "krnl", "accountType": "Organization", "addedBy": me }),
        &w_,
    );
    // A log row from an earlier purge inside this workspace goes with it.
    x.insert(
        Table::Deletions,
        json!({ "kind": "doc", "rootId": "older", "workspaceId": ws, "startedAt": now, "finishedAt": now, "rows": 3, "files": 0, "bytes": 0 }),
        &w_,
    );
    // TS: hub/convex/lib/purge.ts:400-407
    let bulk_job = x.insert(
        Table::IssueBulkJobs,
        json!({ "workspaceId": ws, "by": me, "kind": "update", "total": 0, "pieces": 1,
                "phase": "done", "next": 0, "processed": 0, "updated": 0, "kept": 0, "skipped": 0, "updatedAt": now }),
        &w_,
    );
    x.insert(Table::IssueBulkPieces, json!({ "jobId": bulk_job, "index": 0, "issueIds": [] }), &w_);
    // Connections: Rohan's in two workspaces, Priya's in one.
    let side_member =
        x.w.app.store.read(|r| Ok(r.first(Table::Members, &[("workspaceId", json!(side))])?.unwrap())).unwrap();
    let grants = [
        ("W-rohan", me.clone(), x.rohan_user.clone(), ws.clone(), tagged(&["ws:W", "user:rohan"])),
        (
            "Side-rohan",
            str_of(&side_member, "_id").to_owned(),
            x.rohan_user.clone(),
            side.clone(),
            tagged(&["ws:Side", "user:rohan"]),
        ),
        ("W-priya", priya.clone(), x.priya_user.clone(), ws.clone(), tagged(&["ws:W", "user:priya"])),
    ];
    for (name, member, user, workspace, tags) in grants {
        let grant = x.insert(
            Table::McpGrants,
            json!({ "clientId": "client-1", "userId": user, "memberId": member, "workspaceId": workspace, "scope": "read", "resource": "r", "createdAt": now }),
            &tags,
        );
        x.insert(
            Table::McpTokens,
            json!({ "tokenHash": format!("token-{name}"), "grantId": grant, "kind": "access", "expiresAt": now + 1000.0, "family": name }),
            &tags,
        );
    }
    // History is a person's own, in no workspace.
    for (user, name) in [(x.rohan_user.clone(), "rohan"), (x.priya_user.clone(), "priya")] {
        let tags = vec![format!("user:{name}")];
        for n in [1.0, 2.0] {
            let session = x.insert(
                Table::HistorySessions,
                json!({ "userId": user, "source": "claude", "sourceId": format!("{name}-{n}"), "title": "private",
                        "project": "p", "startedAt": now, "endedAt": now + n, "messageCount": 2 }),
                &tags,
            );
            x.insert(
                Table::HistoryNodes,
                json!({ "userId": user, "sessionId": session, "title": "private", "project": "p", "source": "claude", "endedAt": now + n, "messages": 2 }),
                &tags,
            );
            for seq in [0, 1] {
                x.insert(
                    Table::HistoryMessages,
                    json!({ "userId": user, "sessionId": session, "seq": seq, "role": "user", "at": now, "text": "private words", "project": "p", "source": "claude" }),
                    &tags,
                );
            }
            x.insert(
                Table::HistoryItems,
                json!({ "userId": user, "sessionId": session, "type": "decision", "seq": 0, "text": "private decision", "project": "p", "at": now }),
                &tags,
            );
        }
    }
    // Bytes nothing claims: uploaded to the workspace and never attached.
    x.file(&w_, "unattached");

    let project = |x: &mut Atlas, label: &str, name: &str, key: &str| {
        let order = if label == "p1" { 1 } else { 2 };
        x.insert(
            Table::Projects,
            json!({ "workspaceId": x.w.ws, "name": name, "key": key, "color": "#000", "status": "active", "nextIssueNumber": 2, "order": order }),
            &[String::from("ws:W"), format!("project:{label}")],
        )
    };
    x.p1 = project(&mut x, "p1", "Alpha", "ALP");
    x.p2 = project(&mut x, "p2", "Beta", "BET");
    let (p1, p2) = (x.p1.clone(), x.p2.clone());
    let one = set(&mut x, "p1", Some(p1.as_str()));
    let two = set(&mut x, "p2", Some(p2.as_str()));
    let three = set(&mut x, "ws", None);
    x.sets.insert("p1", one);
    x.sets.insert("p2", two);
    x.sets.insert("ws", three);

    // Every row that names the workspace has been tagged as in it, so the tags are complete.
    let untagged: Vec<String> = snapshot(&x.w)
        .into_iter()
        .filter(|(id, (_, d))| d["workspaceId"] == json!(ws) && !x.owned["ws:W"].contains(id))
        .map(|(id, (t, _))| format!("{}/{id}", t.name()))
        .collect();
    assert_eq!(untagged, Vec::<String>::new(), "rows in the workspace that the test did not tag");
    x
}

/// TS: purge.test.ts:297 set
fn set(x: &mut Atlas, label: &str, project: Option<&str>) -> Set {
    let ws = x.w.ws.clone();
    let me = x.w.me.clone();
    let (priya, agent) = (x.priya.clone(), x.agent.clone());
    let now = now_ms();
    let mut base = tagged(&["ws:W"]);
    if project.is_some() {
        base.push(format!("project:{label}"));
    }
    let family = |name: &str| format!("{name}:{label}");
    let with = |more: &[String]| base.iter().chain(more).cloned().collect::<Vec<_>>();
    // Files first; the rows below claim them.
    let mut out = Set { shared: x.file(&with(&[family("shared")]), "shared bytes"), ..Set::default() };
    let f_doc = x.file(&with(&[family("doc")]), "doc bytes");
    let f_child = x.file(&with(&[family("doc")]), "child bytes");
    let f_row_page = x.file(&with(&[family("database")]), "row page bytes");

    // Docs go through the API: the page row, its editor text, and its first revision.
    let mut made = json!({ "workspaceId": ws, "title": format!("Plan {label}") });
    if let Some(p) = project {
        made["projectId"] = json!(p);
    }
    out.d = x.w.ok(&x.w.owner, "docs:create", made.clone()).as_str().unwrap().to_owned();
    made["parentId"] = json!(out.d);
    made["title"] = json!(format!("Child {label}"));
    out.c = x.w.ok(&x.w.owner, "docs:create", made).as_str().unwrap().to_owned();
    settle(&x.w);
    for id in [out.d.clone(), out.c.clone()] {
        x.tag(&id, &with(&[family("doc")]));
        for (row, (table, doc)) in snapshot(&x.w) {
            if matches!(table, Table::DocRevisions | Table::DocUpdates) && doc["docId"] == json!(id) {
                x.tag(&row, &with(&[family("doc")]));
            }
        }
    }

    let mut place = json!({ "workspaceId": ws });
    if let Some(p) = project {
        place["projectId"] = json!(p);
    }
    let at = |extra: Value| {
        let mut v = place.clone();
        for (k, val) in extra.as_object().unwrap() {
            v[k] = val.clone();
        }
        v
    };
    let folder = project.map(|_| x.insert(Table::Folders, at(json!({ "name": "Specs", "order": 1 })), &base));

    // Chat: a thread with two replies, another root, an inbox item for each, and runs.
    let mut channel = at(json!({ "name": format!("build-{label}") }));
    if let Some(f) = &folder {
        channel["folderId"] = json!(f);
    }
    out.channel = x.insert(Table::Channels, channel, &with(&[family("channel")]));
    let line = |author: &str, body: &str| json!({ "workspaceId": ws, "channelId": out.channel, "authorId": author, "body": body, "kind": "note", "mentions": [] });
    let mut root = line(&me, "Thread root");
    root["replyCount"] = json!(2);
    out.root = x.insert(Table::Messages, root, &with(&[family("channel"), family("message")]));
    // Each reply is another person's own, so each has its own tag: purging the root takes none of them.
    for (n, body) in ["First reply", "Second reply"].iter().enumerate() {
        let mut reply = line(&priya, body);
        reply["parentId"] = json!(out.root);
        let id = x.insert(Table::Messages, reply, &with(&[family("channel"), family(&format!("reply{}", n + 1))]));
        out.replies.push(id);
    }
    x.insert(
        Table::Notifications,
        json!({ "workspaceId": ws, "recipientId": me, "kind": "reply", "title": "First reply", "messageId": out.replies[0], "channelId": out.channel }),
        &with(&[family("channel"), family("reply1")]),
    );
    out.other = x.insert(Table::Messages, line(&me, "A separate line"), &with(&[family("channel")]));
    let run = |extra: Value| {
        let mut v = at(
            json!({ "agentId": agent, "requestedBy": me, "prompt": "private prompt", "status": "done", "expiresAt": now }),
        );
        for (k, val) in extra.as_object().unwrap() {
            v[k] = val.clone();
        }
        v
    };
    let thread_run = x.insert(
        Table::Runs,
        run(json!({ "channelId": out.channel, "threadId": out.root })),
        &with(&[family("channel"), family("message")]),
    );
    x.insert(Table::Runs, run(json!({ "channelId": out.channel })), &with(&[family("channel")]));
    x.insert(
        Table::Notifications,
        json!({ "workspaceId": ws, "recipientId": priya, "kind": "mention", "title": "Thread root", "messageId": out.root, "channelId": out.channel }),
        &with(&[family("channel"), family("message")]),
    );
    x.insert(
        Table::Notifications,
        json!({ "workspaceId": ws, "recipientId": me, "kind": "reply", "title": "Reply", "channelId": out.channel }),
        &with(&[family("channel")]),
    );
    x.insert(
        Table::Notifications,
        json!({ "workspaceId": ws, "recipientId": me, "kind": "mention", "title": "Separate", "messageId": out.other }),
        &with(&[family("channel")]),
    );
    x.insert(
        Table::Notifications,
        json!({ "workspaceId": ws, "recipientId": me, "kind": "run", "title": "Done", "runId": thread_run, "channelId": out.channel }),
        &with(&[family("channel"), family("message")]),
    );

    // Access to a project, and a way into it.
    let perms = json!({ "chat": "edit", "issues": "edit", "docs": "edit", "boards": "edit", "agents": "view" });
    let code = format!("CODE{}", label.to_uppercase());
    x.insert(
        Table::RoomCodes,
        at(json!({ "code": code, "display": code, "role": "guest", "perms": perms, "createdBy": me, "uses": 0, "revoked": false })),
        &base,
    );
    x.insert(Table::Grants, at(json!({ "memberId": priya, "perms": perms })), &base);

    // Issues belong to a project: descriptions, activity, a run that was given it, and an inbox item.
    if let Some(p) = project {
        let mut issue = json!({ "workspaceId": ws, "projectId": p, "number": 1, "title": format!("Fix login {label}"),
                                "description": "private text", "status": "todo", "priority": 3, "creatorId": me,
                                "labels": [], "rank": 1 });
        if let Some(f) = &folder {
            issue["folderId"] = json!(f);
        }
        out.issue = x.insert(Table::Issues, issue, &with(&[family("issue")]));
        let i = out.issue.clone();
        x.insert(
            Table::IssueDescriptions,
            json!({ "issueId": i, "revision": 1, "description": "older private text", "authorId": me }),
            &with(&[family("issue")]),
        );
        x.insert(
            Table::IssueActivity,
            json!({ "issueId": i, "authorId": me, "kind": "comment", "body": "a private comment" }),
            &with(&[family("issue")]),
        );
        let issue_run =
            x.insert(Table::Runs, run(json!({ "issueId": i, "prompt": "issue prompt" })), &with(&[family("issue")]));
        x.insert(
            Table::RunIssues,
            json!({ "workspaceId": ws, "runId": issue_run, "issueId": i, "agentId": agent, "runOrder": 0 }),
            &with(&[family("issue")]),
        );
        x.insert(
            Table::Notifications,
            json!({ "workspaceId": ws, "recipientId": priya, "kind": "assigned", "title": "Fix login", "issueId": i }),
            &with(&[family("issue")]),
        );
        // A chat line about the issue, in the channel: it stays when the issue goes.
        let mut about = line(&me, "See the issue");
        about["kind"] = json!("system");
        about["issueId"] = json!(i);
        x.insert(Table::Messages, about, &with(&[family("channel")]));
        // The repository, a pull request on the issue, and the release that finished it. TS: purge.test.ts:579-627
        let repo_id = 500 + label.len();
        x.insert(
            Table::GithubRepos,
            json!({ "workspaceId": ws, "projectId": p, "installationId": 77, "repoId": repo_id, "fullName": "krnl/app",
                    "defaultBranch": "main", "private": false, "automation": false, "addedBy": me }),
            &base,
        );
        x.insert(
            Table::GithubLinks,
            json!({ "workspaceId": ws, "projectId": p, "issueId": i, "repoId": repo_id, "repo": "krnl/app", "kind": "pull",
                    "number": 1, "title": "Fix", "url": "https://github.com/krnl/app/pull/1", "at": now }),
            &with(&[family("issue")]),
        );
        x.insert(
            Table::ChangelogEntries,
            json!({ "workspaceId": ws, "projectId": p, "repoId": repo_id, "repo": "krnl/app", "releaseId": 900 + label.len(),
                    "tag": "v1", "name": "One", "notes": "notes", "url": "https://github.com/krnl/app/releases/1",
                    "prerelease": false, "publishedAt": now, "issueIds": [i] }),
            &base,
        );
    }

    // The docs the API made get their revisions and edits, links, files and an inbox item. K is another
    // page that points at the plan and is replaced by it, and shares one of its files.
    let authored = |extra: Value| {
        let mut v =
            at(json!({ "markdown": "", "createdBy": me, "updatedBy": me, "updatedAt": now, "archived": false }));
        for (k, val) in extra.as_object().unwrap() {
            v[k] = val.clone();
        }
        v
    };
    out.k = x.insert(Table::Docs, authored(json!({ "title": "Related", "supersededBy": out.d })), &base);
    let (d, c, k) = (out.d.clone(), out.c.clone(), out.k.clone());
    for revision in [2, 3] {
        x.insert(
            Table::DocRevisions,
            json!({ "workspaceId": ws, "docId": d, "revision": revision, "markdown": format!("r{revision}"), "createdBy": me, "createdAt": now }),
            &with(&[family("doc")]),
        );
    }
    x.insert(
        Table::DocEdits,
        json!({ "workspaceId": ws, "docId": d, "memberId": me, "fromVersion": 1 }),
        &with(&[family("doc")]),
    );
    x.insert(Table::DocLinks, json!({ "workspaceId": ws, "fromId": d, "toId": c }), &with(&[family("doc")]));
    x.insert(Table::DocLinks, json!({ "workspaceId": ws, "fromId": k, "toId": d }), &with(&[family("doc")]));
    let media = |doc: &str, file: &str, name: &str| json!({ "workspaceId": ws, "docId": doc, "storageId": file, "createdBy": me, "name": name, "contentType": "image/png", "size": 9 });
    x.insert(Table::DocMedia, media(&d, &f_doc, "a.png"), &with(&[family("doc")]));
    let mut removed = media(&c, &f_child, "b.png");
    removed["removedAt"] = json!(now);
    x.insert(Table::DocMedia, removed, &with(&[family("doc")]));
    let shared = out.shared.clone();
    x.insert(Table::DocMedia, media(&d, &shared, "shared.png"), &with(&[family("doc"), family("shared")]));
    x.insert(Table::DocMedia, media(&k, &shared, "shared.png"), &with(&[family("shared")]));
    x.insert(
        Table::Notifications,
        json!({ "workspaceId": ws, "recipientId": priya, "kind": "comment", "title": "Plan", "docId": d }),
        &with(&[family("doc")]),
    );

    // A database: rows (one with a page of its own), a relation, a comment, a view, a form, a pending change,
    // and the history of its edits.
    let property = json!({ "id": "p1", "name": "Name", "type": "title" });
    let mut database = at(json!({ "name": format!("Tasks {label}"), "description": "", "properties": [property],
                                  "rowCount": 2, "nextSequence": 3, "createdBy": me, "archived": false }));
    if let Some(f) = &folder {
        database["folderId"] = json!(f);
    }
    out.database = x.insert(Table::Databases, database, &with(&[family("database")]));
    let db = out.database.clone();
    let row_fields = |database: &str, n: i64| {
        json!({ "workspaceId": ws, "databaseId": database, "values": { "p1": format!("Row {n}") }, "order": n,
                "createdBy": me, "editedBy": me, "editedAt": now, "archived": false, "sequence": n, "searchText": format!("Row {n}") })
    };
    let row1 = x.insert(Table::DatabaseRows, row_fields(&db, 1), &with(&[family("database")]));
    let row2 = x.insert(Table::DatabaseRows, row_fields(&db, 2), &with(&[family("database")]));
    let row_page = x.insert(
        Table::Docs,
        authored(json!({ "databaseRowId": row1, "title": "Row 1", "markdown": "page" })),
        &with(&[family("database")]),
    );
    x.w.patch(Table::DatabaseRows, &row1, json!({ "pageId": row_page }));
    x.insert(
        Table::DocRevisions,
        json!({ "workspaceId": ws, "docId": row_page, "revision": 1, "markdown": "page", "createdBy": me, "createdAt": now }),
        &with(&[family("database")]),
    );
    x.insert(Table::DocMedia, media(&row_page, &f_row_page, "c.png"), &with(&[family("database")]));
    x.insert(
        Table::Notifications,
        json!({ "workspaceId": ws, "recipientId": me, "kind": "comment", "title": "New response", "docId": row_page }),
        &with(&[family("database")]),
    );
    x.insert(
        Table::DatabaseComments,
        json!({ "workspaceId": ws, "databaseId": db, "rowId": row2, "body": "a private note", "by": me }),
        &with(&[family("database")]),
    );
    x.insert(
        Table::DatabaseRelationEdges,
        json!({ "sourceId": row1, "propertyId": "p2", "targetId": row2, "databaseId": db }),
        &with(&[family("database")]),
    );
    x.insert(
        Table::DatabaseViews,
        json!({ "workspaceId": ws, "databaseId": db, "name": "All", "type": "table", "config": {}, "order": 0 }),
        &with(&[family("database")]),
    );
    // TS: hub/convex/purge.test.ts:826
    x.insert(
        Table::DatabaseForms,
        json!({ "workspaceId": ws, "databaseId": db, "name": "Report", "fields": [], "defaults": {}, "thankYou": "Thanks",
                "enabled": true, "actorId": me }),
        &with(&[family("database")]),
    );
    x.insert(
        Table::DatabaseConfirmations,
        json!({ "workspaceId": ws, "databaseId": db, "by": me, "signature": "sig", "targets": [], "totalMatched": 0,
                "cursor": null, "batchId": "b1", "expiresAt": now + 1000.0 }),
        &with(&[family("database")]),
    );
    x.insert(
        Table::DatabaseChanges,
        json!({ "workspaceId": ws, "databaseId": db, "rowId": row1, "propertyId": "p1", "before": "a", "after": "b",
                "by": me, "at": now, "batchId": "batch-1" }),
        &with(&[family("database")]),
    );
    // Another database in the same place, with a row that relates to one of this one's, and a change that
    // was made in this one. Its rows and history are its own; the relation to a row that goes is not.
    let database2 = x.insert(
        Table::Databases,
        at(json!({ "name": format!("Other {label}"), "description": "", "properties": [property], "rowCount": 1,
                   "nextSequence": 2, "createdBy": me, "archived": false })),
        &base,
    );
    let other_row = x.insert(Table::DatabaseRows, row_fields(&database2, 1), &base);
    x.insert(
        Table::DatabaseRelationEdges,
        json!({ "sourceId": other_row, "propertyId": "p2", "targetId": row1, "databaseId": database2 }),
        &with(&[family("database")]),
    );
    x.insert(
        Table::DatabaseChanges,
        json!({ "workspaceId": ws, "databaseId": database2, "rowId": other_row, "propertyId": "p1", "before": "a",
                "after": "b", "by": me, "at": now, "batchId": "batch-2", "undoDatabaseId": db }),
        &base,
    );
    out
}

/// Rows by table and id, sorted, for a failure to read.
fn named<'a>(before: &Rows, ids: impl Iterator<Item = &'a String>) -> Vec<String> {
    let mut v: Vec<String> = ids.map(|id| format!("{}/{id}", before.get(id).map_or("?", |r| r.0.name()))).collect();
    v.sort();
    v
}

/// Purge a root to the end, and check the tags against what went. `changes` are rows outside the root
/// the purge is meant to change, such as a reply's thread root or an ambiguous file. TS: purge.test.ts:1000
fn purge_and_check(
    x: &Atlas,
    root: Root,
    tag: &str,
    expected_left: &[&str],
    by: &str,
    changes: &[&str],
) -> (Rows, Rows, Value) {
    let before = snapshot(&x.w);
    let expected = &x.owned[tag];
    assert!(!expected.is_empty(), "nothing is tagged {tag}");
    let first =
        run_job(&x.w, "deletions:start", json!({ "root": { "kind": root.kind, "id": root.id }, "by": by })).unwrap();
    settle(&x.w);
    let after = snapshot(&x.w);

    // Exactly what belongs to the root went.
    let gone: Vec<String> = before.keys().filter(|id| !after.contains_key(*id)).cloned().collect();
    assert_eq!(named(&before, gone.iter()), named(&before, expected.iter()), "{tag}");

    // Everything else is exactly as it was. The only new row is the log of this purge.
    let added: Vec<Table> = after.iter().filter(|(id, _)| !before.contains_key(*id)).map(|(_, r)| r.0).collect();
    assert_eq!(added, [Table::Deletions]);
    for (id, (table, doc)) in &after {
        if let Some((_, was)) = before.get(id) {
            if !changes.contains(&id.as_str()) {
                assert_eq!(doc, was, "{}/{id} changed", table.name());
            }
        }
    }

    // What a page said is kept beside it for the search. It went with the page, and with nothing else.
    let words: Vec<String> =
        x.w.app
            .store
            .read(|r| {
                let mut find = r.conn().prepare("select id from page_text order by id")?;
                let ids = find.query_map([], |row| row.get(0))?.collect::<Result<_, _>>()?;
                Ok(ids)
            })
            .unwrap();
    let mut pages: Vec<String> =
        after.iter().filter(|(_, (table, _))| *table == Table::Docs).map(|(id, _)| id.clone()).collect();
    pages.sort();
    assert_eq!(words, pages, "{tag}");

    // No row left names one that went, except the pointers this root is expected to leave.
    let gone_ids: HashSet<&String> = gone.iter().collect();
    let mut left = HashSet::new();
    for (id, (table, doc)) in &after {
        if !before.contains_key(id) {
            continue;
        }
        for (field, value) in doc.as_object().unwrap() {
            let mut found = Vec::new();
            strings(value, field, &mut found);
            for (top, text) in found {
                if gone_ids.contains(&text) {
                    left.insert(format!("{}.{top}", table.name()));
                }
            }
        }
    }
    let mut left: Vec<String> = left.into_iter().collect();
    left.sort();
    let mut want: Vec<String> = expected_left.iter().map(|s| (*s).to_owned()).collect();
    want.sort();
    assert_eq!(left, want, "{tag}: pointers left");

    // Files: the bytes of what went are gone; the bytes of what stayed are there.
    let (mut rows, mut files, mut bytes) = (0, 0, 0.0);
    for id in &gone {
        let (table, doc) = &before[id];
        match table {
            Table::Storage => {
                files += 1;
                bytes += doc["size"].as_f64().unwrap();
            }
            // The editor text goes with its page, uncounted, as the component's does.
            Table::DocUpdates => {}
            _ => rows += 1,
        }
    }
    for (id, key) in &x.files {
        assert_eq!(chunks_of(&x.w, key) > 0, !gone_ids.contains(id), "bytes of {id}");
    }

    // One log row says what was deleted, and nothing about it.
    let logged: Vec<(String, Value)> = logs(&x.w).into_iter().filter(|(_, l)| l["rootId"] == json!(root.id)).collect();
    assert_eq!(logged.len(), 1);
    let (log_id, log) = &logged[0];
    let mut keys: Vec<&str> = log.as_object().unwrap().keys().map(String::as_str).collect();
    keys.sort();
    let mut allowed: Vec<&str> =
        ["bytes", "by", "files", "finishedAt", "kind", "rootId", "rows", "startedAt", "workspaceId"]
            .into_iter()
            .filter(|k| log.get(*k).is_some())
            .collect();
    allowed.sort();
    assert_eq!(keys, allowed);
    assert_eq!(
        (&log["kind"], &log["rootId"], &log["rows"], &log["files"], &log["bytes"]),
        (&json!(root.kind), &json!(root.id), &json!(rows), &json!(files), &js_number(bytes))
    );
    assert!(log["finishedAt"].as_f64().unwrap() >= log["startedAt"].as_f64().unwrap());
    assert_eq!(log["by"], json!(by));
    assert_eq!(&first["deletionId"], &json!(log_id));
    (before, after, log.clone())
}

/// A purge that is refused: it fails, and nothing at all changes, not even a log row. TS: purge.test.ts:1080
fn refused(x: &Atlas, root: Root, why: &str) {
    let before = snapshot(&x.w);
    let logs_before = logs(&x.w).len();
    let e = run_job(&x.w, "deletions:start", json!({ "root": { "kind": root.kind, "id": root.id } })).unwrap_err();
    assert!(e.to_string().contains(why), "{e}");
    settle(&x.w);
    assert_eq!(snapshot(&x.w), before);
    assert_eq!(logs(&x.w).len(), logs_before);
}

fn root(kind: RootKind, id: &str) -> Root {
    Root { kind, id: id.to_owned() }
}

// TS: purge.test.ts:1093
#[test]
fn a_doc_takes_its_child_pages_revisions_edits_links_files_and_inbox_items_and_its_editor_text() {
    let x = atlas("purge-doc");
    let s = &x.sets["p1"];
    let (before, after, log) =
        purge_and_check(&x, root(RootKind::Doc, &s.d), "doc:p1", &["docs.supersededBy"], &x.w.me, &[&s.shared]);
    assert_eq!(log["workspaceId"], json!(x.w.ws));
    // The editor text was really there to go: two pages' worth.
    let editor =
        x.owned["doc:p1"].iter().filter(|id| before.get(*id).is_some_and(|r| r.0 == Table::DocUpdates)).count();
    assert!(editor >= 2, "{editor}");
    // The file two pages claimed stays while one still does.
    let mut expected = before[&s.shared].1.clone();
    expected["ambiguousClaims"] = json!(true);
    assert_eq!(after[&s.shared].1, expected);
}

// TS: purge.test.ts:1112
#[test]
fn a_database_takes_its_rows_row_pages_comments_relations_views_forms_confirmations_and_changes() {
    let x = atlas("purge-database");
    let s = &x.sets["p1"];
    purge_and_check(
        &x,
        root(RootKind::Database, &s.database),
        "database:p1",
        &["databaseChanges.undoDatabaseId"],
        &x.w.me,
        &[],
    );
}

// TS: purge.test.ts:1129
#[test]
fn a_channel_takes_every_message_thread_run_and_inbox_item_in_it() {
    let x = atlas("purge-channel");
    purge_and_check(&x, root(RootKind::Channel, &x.sets["p1"].channel), "channel:p1", &[], &x.w.me, &[]);
}

// TS: purge.test.ts:1134
#[test]
fn a_reply_on_its_own_can_be_purged_and_the_root_and_the_other_reply_stay_the_root_counting_one_fewer() {
    let x = atlas("purge-reply");
    let s = &x.sets["p1"];
    let was = snapshot(&x.w)[&s.root].1.clone();
    let (_, after, _) =
        purge_and_check(&x, root(RootKind::Message, &s.replies[0]), "reply1:p1", &[], &x.w.me, &[s.root.as_str()]);
    assert!(after.contains_key(&s.root) && after.contains_key(&s.replies[1]));
    let mut want = was.clone();
    want["replyCount"] = json!(1);
    assert_eq!(after[&s.root].1, want);
}

// TS: purge.test.ts:1145
#[test]
fn a_message_with_replies_is_refused_and_nothing_changes() {
    let x = atlas("purge-refused");
    refused(&x, root(RootKind::Message, &x.sets["p1"].root), "This message has replies");
}

// TS: purge.test.ts:1150
#[test]
fn a_message_takes_its_inbox_items_and_the_runs_of_its_thread_once_its_last_reply_has_gone() {
    let x = atlas("purge-message");
    let s = &x.sets["p1"];
    purge_and_check(&x, root(RootKind::Message, &s.replies[0]), "reply1:p1", &[], &x.w.me, &[s.root.as_str()]);
    // One reply is still there.
    refused(&x, root(RootKind::Message, &s.root), "This message has replies");
    purge_and_check(&x, root(RootKind::Message, &s.replies[1]), "reply2:p1", &[], &x.w.me, &[s.root.as_str()]);
    // A hand-off reporting elsewhere retains its original quota.
    let forwarded =
        x.w.app.store.read(|r| r.first(Table::Runs, &[("threadId", json!(x.sets["p2"].root))])).unwrap().unwrap();
    x.w.patch(Table::Runs, str_of(&forwarded, "_id"), json!({"threadQuotaId": s.root}));
    let (_, after, _) =
        purge_and_check(&x, root(RootKind::Message, &s.root), "message:p1", &["runs.threadQuotaId"], &x.w.me, &[]);
    // The rest of the channel is as it was.
    assert!(after.contains_key(&s.channel) && after.contains_key(&s.other));
}

// TS: purge.test.ts:1162. The repository and the release that finished the issue stay.
#[test]
fn an_issue_takes_its_descriptions_activity_pull_request_link_runs_and_inbox_items() {
    let x = atlas("purge-issue");
    // The family activity is owned by the issue it was written on.
    let activity =
        x.w.app
            .store
            .read(|r| r.first(Table::IssueActivity, &[("issueId", json!(x.sets["p2"].issue))]))
            .unwrap()
            .unwrap();
    x.w.patch(
        Table::IssueActivity,
        str_of(&activity, "_id"),
        json!({"kind": "change", "body": "removed sub-issue KRNL-1", "relatedIssueId": x.sets["p1"].issue}),
    );
    let pointers = ["messages.issueId", "changelogEntries.issueIds", "issueActivity.relatedIssueId"];
    purge_and_check(&x, root(RootKind::Issue, &x.sets["p1"].issue), "issue:p1", &pointers, &x.w.me, &[]);
}

// TS: purge.test.ts:1174
#[test]
fn a_project_takes_everything_filed_in_it_and_a_second_project_in_the_same_workspace_is_untouched() {
    let x = atlas("purge-project");
    let (_, after, _) = purge_and_check(&x, root(RootKind::Project, &x.p1), "project:p1", &[], &x.w.me, &[]);
    // The other project, and the workspace-level content, are all still there.
    for label in ["p2", "ws"] {
        let s = &x.sets[label];
        for id in [&s.channel, &s.root, &s.d, &s.c, &s.database] {
            assert!(after.contains_key(id), "{label} {id}");
        }
    }
    assert!(after.contains_key(&x.p2) && after.contains_key(&x.sets["p2"].issue));
}

// TS: purge.test.ts:1187
#[test]
fn a_workspace_takes_every_row_that_names_it_and_every_child_of_one_and_no_other_workspace_is_touched() {
    let x = atlas("purge-workspace");
    let (_, after, log) =
        purge_and_check(&x, root(RootKind::Workspace, &x.w.ws), "ws:W", &["users.lastWorkspaceId"], &x.rohan_user, &[]);
    assert!(after.values().all(|(_, d)| d["workspaceId"] != json!(x.w.ws)));
    // Its own log goes with it; the row for the purge itself names no workspace, and stays.
    assert_eq!(log.get("workspaceId"), None);
    assert_eq!(logs(&x.w).into_iter().map(|(_, l)| l["rootId"].clone()).collect::<Vec<_>>(), [json!(x.w.ws)]);
    // The other workspace, the people, their History and the global tables are all there.
    assert!(after.contains_key(&x.side) && after.contains_key(&x.rohan_user) && after.contains_key(&x.priya_user));
    assert!(after.values().any(|(t, _)| *t == Table::ErrorDigests));
}

// TS: purge.test.ts:1205
#[test]
fn an_account_takes_its_history_and_its_connections_and_keeps_what_it_wrote_in_shared_workspaces() {
    let x = atlas("purge-account");
    let (_, after, _) = purge_and_check(
        &x,
        root(RootKind::User, &x.rohan_user),
        "user:rohan",
        &["members.userId", "workspaces.createdBy"],
        &x.rohan_user,
        &[],
    );
    // Priya's History and connection are there, and Rohan's member rows are kept for the account step to anonymise.
    assert!(after.contains_key(&x.w.me));
    let priyas = after.values().filter(|(t, d)| *t == Table::HistorySessions && d["userId"] == json!(x.priya_user));
    assert_eq!(priyas.count(), 2);
}

/// A run put in a state, filed under only the one thing it names, so it is found through the map.
fn live_run(x: &mut Atlas, status: &str, under: Value, tags: &[&str]) -> String {
    let mut run = json!({ "workspaceId": x.w.ws, "agentId": x.agent, "requestedBy": x.w.me, "prompt": "live",
                          "status": status, "expiresAt": now_ms() + 1000.0 });
    for (k, v) in under.as_object().unwrap() {
        run[k] = v.clone();
    }
    x.insert(Table::Runs, run, &tagged(tags))
}

// TS: purge.test.ts:1244
#[test]
fn a_purge_is_refused_while_a_run_is_live_beneath_the_root_and_goes_ahead_once_it_has_ended() {
    let mut x = atlas("purge-live");
    let (other, issue, channel, issue2) = {
        let (p1, p2) = (&x.sets["p1"], &x.sets["p2"]);
        (p1.other.clone(), p1.issue.clone(), p1.channel.clone(), p2.issue.clone())
    };
    let queued = live_run(&mut x, "queued", json!({ "threadId": other }), &["ws:W", "project:p1"]);
    let running = live_run(&mut x, "running", json!({ "issueId": issue }), &["ws:W", "project:p1"]);
    // A run in the other project does not count against this one.
    live_run(&mut x, "running", json!({ "issueId": issue2 }), &["ws:W", "project:p2"]);

    let one = "Stop the runs on this first (1 running or queued)";
    refused(&x, root(RootKind::Issue, &issue), one);
    refused(&x, root(RootKind::Message, &other), one);
    refused(&x, root(RootKind::Channel, &channel), one);
    refused(&x, root(RootKind::Project, &x.p1), "Stop the runs on this first (2 running or queued)");
    refused(&x, root(RootKind::Workspace, &x.w.ws), "Stop the runs on this first (3 running or queued)");

    // No run is beneath a doc, a database or an account, so a live run elsewhere does not stop them.
    let p1 = &x.sets["p1"];
    for r in [root(RootKind::Doc, &p1.d), root(RootKind::Database, &p1.database), root(RootKind::User, &x.rohan_user)] {
        let why = x.w.app.store.read(|tx| Ok(refusal_for(tx, &r)?)).unwrap();
        assert_eq!(why, None, "{:?}", r.kind);
    }

    // Once they have ended, the project goes, and the other project's live run stays.
    for id in [&queued, &running] {
        x.w.patch(Table::Runs, id, json!({ "status": "done" }));
    }
    let (_, after, _) = purge_and_check(&x, root(RootKind::Project, &x.p1), "project:p1", &[], &x.w.me, &[]);
    assert_eq!(after.values().filter(|(t, d)| *t == Table::Runs && d["status"] == "running").count(), 1);
}

// TS: purge.test.ts:1336. A doc with a lot beneath it: revisions, and media with files that cost two to remove.
#[test]
fn a_call_removes_at_most_500_rows_and_files_then_schedules_the_next_until_nothing_is_left() {
    let w = World::new("purge-batches");
    let doc =
        w.ok(&w.owner, "docs:create", json!({ "workspaceId": w.ws, "title": "Big" })).as_str().unwrap().to_owned();
    settle(&w);
    let me = w.me.clone();
    let ws = w.ws.clone();
    w.app
        .store
        .write(|tx| {
            for revision in 10..1110 {
                tx.insert(
                    Table::DocRevisions,
                    fields(json!({ "workspaceId": ws, "docId": doc, "revision": revision, "markdown": format!("r{revision}"),
                                   "createdBy": me, "createdAt": now_ms() })),
                )?;
            }
            for n in 0..150 {
                let key = format!("heavy-{n}");
                storage::put_bytes(tx, &key, b"x")?;
                let file = tx.insert(
                    Table::Storage,
                    fields(json!({ "key": key, "workspaceId": ws, "owner": me, "size": 1, "sha256": "x", "contentType": "image/png" })),
                )?;
                tx.insert(
                    Table::DocMedia,
                    fields(json!({ "workspaceId": ws, "docId": doc, "storageId": file, "createdBy": me, "name": format!("m{n}"),
                                   "contentType": "image/png", "size": 1 })),
                )?;
            }
            Ok(())
        })
        .unwrap();

    let first = run_job(&w, "deletions:start", json!({ "root": { "kind": "doc", "id": doc } })).unwrap();
    assert_eq!(first["done"], false);
    let took = first["removed"]["rows"].as_i64().unwrap() + first["removed"]["files"].as_i64().unwrap();
    assert!(took <= PURGE_BATCH && took > 400, "{took}");
    settle(&w);

    let (_, log) = logs(&w).remove(0);
    // The doc, 1101 revisions (the first came with the page), 150 media rows and their 150 files.
    assert_eq!(
        (&log["kind"], &log["rootId"], &log["workspaceId"], &log["rows"], &log["files"], &log["bytes"]),
        (&json!("doc"), &json!(doc), &json!(ws), &json!(1 + 1101 + 150), &json!(150), &json!(150))
    );
    assert!(log.get("finishedAt").is_some() && log.get("next").is_none());
    let steps = jobs_named(&w, "deletions:");
    assert!(steps.iter().all(|(_, state)| state == "success"), "{steps:?}");
    // Every call is full but the last: 1402 units is three calls, so two were scheduled by the first and the second.
    let want = ((1 + 1101 + 150 + 150) as f64 / PURGE_BATCH as f64).ceil() as usize - 1;
    assert_eq!(steps.iter().filter(|(name, _)| name == "deletions:step").count(), want);
    let rows = snapshot(&w);
    assert!(rows
        .values()
        .all(|(t, d)| !matches!(t, Table::DocRevisions | Table::DocMedia | Table::DocUpdates)
            || d["docId"] != json!(doc)));
    assert!(!rows.contains_key(&doc));
    assert!(rows.values().all(|(t, _)| *t != Table::Storage));
    let chunks: i64 =
        w.app.store.read(|r| Ok(r.conn().query_row("select count(*) from fileChunks", [], |row| row.get(0))?)).unwrap();
    assert_eq!(chunks, 0);
}

// TS: purge.test.ts:1371
#[test]
fn a_purge_that_starts_again_after_its_root_went_still_removes_what_was_left_beneath_it() {
    let mut x = atlas("purge-again");
    let issue = x.sets["p1"].issue.clone();
    // The row went and its children did not, as after a purge cut short.
    x.w.app.store.write(|tx| tx.delete(Table::Issues, &issue)).unwrap();
    x.owned.get_mut("issue:p1").unwrap().remove(&issue);
    purge_and_check(&x, root(RootKind::Issue, &issue), "issue:p1", &[], &x.w.me, &[]);
}

// TS: purge.test.ts:1380
#[test]
fn nothing_public_reaches_it() {
    for name in ["deletions:start", "deletions:step", "deletions:sweep"] {
        assert!(job(name).is_some(), "{name}");
        assert!(["query", "mutation", "action"].iter().all(|k| find(name, k).is_none()), "{name}");
    }
}

// TS: deletions.ts:44. A finished deletion, or one whose log went with its workspace, has nothing left.
#[test]
fn a_step_for_a_finished_or_gone_deletion_does_nothing() {
    let w = World::new("purge-step");
    let gone = krnl_core::new_id(Table::Deletions);
    let none = json!({ "deletionId": gone, "done": true, "removed": { "rows": 0, "files": 0, "bytes": 0 } });
    assert_eq!(run_job(&w, "deletions:step", json!({ "deletionId": gone })).unwrap(), none);
    let finished = w.put(
        Table::Deletions,
        json!({ "kind": "doc", "rootId": w.general, "workspaceId": w.ws, "startedAt": 1, "finishedAt": 2, "rows": 1, "files": 0, "bytes": 0 }),
    );
    let mut none = none;
    none["deletionId"] = json!(finished);
    assert_eq!(run_job(&w, "deletions:step", json!({ "deletionId": finished })).unwrap(), none);
}

/* ------------------------------------------------------------------ the map: tests/purge-map.test.ts */

fn links() -> Vec<(Table, &'static Link)> {
    CASCADE.iter().flat_map(|e| e.parents.iter().map(move |l| (e.table, l))).collect()
}

// TS: tests/purge-map.test.ts:42 and :47
#[test]
fn every_table_is_in_the_map_or_said_to_be_the_engines_and_never_both() {
    for table in Table::ALL {
        let mapped = CASCADE.iter().filter(|e| e.table == table).count();
        let engine = ENGINE_TABLES.iter().filter(|(t, _)| *t == table).count();
        assert_eq!(mapped + engine, 1, "{}", table.name());
    }
}

// TS: tests/purge-map.test.ts:54
#[test]
fn every_table_is_reached_from_a_root_unless_it_says_why_it_belongs_to_none() {
    let reached: HashSet<Table> = RootKind::ALL.iter().flat_map(|k| reachable_from(k.table())).collect();
    let lost: Vec<&str> =
        CASCADE.iter().filter(|e| !reached.contains(&e.table) && e.unowned.is_none()).map(|e| e.table.name()).collect();
    assert_eq!(lost, Vec::<&str>::new());
    let owned: Vec<&str> =
        CASCADE.iter().filter(|e| e.unowned.is_some() && reached.contains(&e.table)).map(|e| e.table.name()).collect();
    assert_eq!(owned, Vec::<&str>::new());
}

// TS: tests/purge-map.test.ts:62
#[test]
fn the_roots_are_the_roots() {
    for kind in RootKind::ALL {
        let declared: Vec<Table> = CASCADE.iter().filter(|e| e.root == Some(kind)).map(|e| e.table).collect();
        assert_eq!(declared, [kind.table()], "{kind:?}");
    }
    assert_eq!(CASCADE.iter().filter(|e| e.root.is_some()).count(), RootKind::ALL.len());
}

// TS: tests/purge-map.test.ts:71. The core finds a link's rows by its fields; the index it names must
// still start with them, as today's does, and so must the core's own index of that name, where there is one.
#[test]
fn every_link_names_an_index_led_by_the_fields_it_fixes() {
    for (child, link) in links() {
        let Link::Under { parent, index, eq, .. } = link else { continue };
        let where_ = format!("{} from {} through {index}", child.name(), parent.name());
        let named: Vec<&str> = index.strip_prefix("by_").expect(&where_).split("_and_").collect();
        let fixed: Vec<&str> = eq.iter().map(|(f, _)| *f).collect();
        assert_eq!(&named[..fixed.len().min(named.len())], &fixed[..], "{where_}");
        if let Ok(declared) = Index::get(child, index) {
            assert_eq!(&declared.fields()[..fixed.len()], &fixed[..], "{where_}");
        }
        assert!(eq.iter().any(|(_, from)| *from == "_id"), "{where_}: no field holds the parent");
    }
}

// TS: tests/purge-map.test.ts:101 and :141
#[test]
fn a_link_that_keeps_rows_and_a_reference_say_why() {
    for (child, link) in links() {
        if let Link::Under { keep: Some(why), .. } = link {
            assert!(why.len() > 10, "{}", child.name());
        }
    }
    for e in CASCADE {
        for (field, why) in e.references {
            assert!(why.len() > 10, "{}.{field}", e.table.name());
        }
    }
}

// TS: tests/purge-map.test.ts:105. The media tables are the ones that hold files. Both lists are sorted, as today's
// test sorts both: the map is in today's order, where issueMedia comes before docMedia.
#[test]
fn the_files_a_row_holds_are_in_the_media_tables() {
    let mut holding: Vec<&str> = CASCADE.iter().filter(|e| !e.files.is_empty()).map(|e| e.table.name()).collect();
    // With the core's own claim of a chat message's files, which today's backend does not have.
    let mut media: Vec<&str> = crate::functions::files_access::CLAIM_TABLES
        .into_iter()
        .filter(|m| Table::ALL.iter().any(|t| t.name() == *m))
        .collect();
    holding.sort_unstable();
    media.sort_unstable();
    assert_eq!(holding, media);
    assert_eq!(entry(Table::DocMedia).unwrap().files, ["storageId"]);
}

// TS: tests/purge-map.test.ts:159-185, for the GitHub and release tables in its list (releaseFeedQueue and
// releaseFeeds at :176-177): a project reaches each of them.
#[test]
fn a_project_reaches_every_github_and_release_table_that_carries_a_project_id() {
    let reached = reachable_from(Table::Projects);
    for t in [
        Table::ChangelogEntries,
        Table::GithubLinks,
        Table::GithubProposals,
        Table::GithubRepos,
        Table::GithubStrays,
        Table::ReleaseFeedQueue,
        Table::ReleaseFeeds,
        Table::ReleaseSends,
    ] {
        assert!(reached.contains(&t), "{}", t.name());
    }
}

// TS: tests/purge-map.test.ts:191 and :196
#[test]
fn a_workspace_reaches_every_table_that_names_one_and_an_account_its_history_and_connections() {
    let reached = reachable_from(Table::Workspaces);
    for e in CASCADE.iter().filter(|e| e.parents.iter().any(|l| l.parent() == Table::Workspaces)) {
        assert!(reached.contains(&e.table), "{}", e.table.name());
    }
    let reached = reachable_from(Table::Users);
    for t in [
        Table::HistorySessions,
        Table::Handoffs,
        Table::AboutPages,
        Table::AboutChanges,
        Table::HistoryNodes,
        Table::HistoryMessages,
        Table::HistoryItems,
        Table::McpGrants,
        Table::McpCodes,
        Table::McpTokens,
        Table::DeviceSignIns,
    ] {
        assert!(reached.contains(&t), "{}", t.name());
    }
    assert!(!reached.contains(&Table::Members));
}

// TS: tests/purge-map.test.ts:216 and :230
#[test]
fn every_other_root_reaches_what_the_design_lists() {
    let takes: [(Table, &[Table]); 5] = [
        (
            Table::Issues,
            &[Table::IssueDescriptions, Table::IssueActivity, Table::Notifications, Table::Runs, Table::RunIssues],
        ),
        (
            Table::Docs,
            &[
                Table::Docs,
                Table::DocRevisions,
                Table::DocEdits,
                Table::DocLinks,
                Table::DocMedia,
                Table::Notifications,
            ],
        ),
        (
            Table::Databases,
            &[
                Table::DatabaseRows,
                Table::DatabaseViews,
                Table::DatabaseTemplates,
                Table::DatabaseForms,
                Table::DatabaseComments,
                Table::DatabaseChanges,
                Table::DatabaseConfirmations,
                Table::DatabaseRelationEdges,
                Table::Docs,
            ],
        ),
        (Table::Boards, &[Table::BoardOps, Table::BoardMedia, Table::BoardComments]),
        (Table::Channels, &[Table::Messages, Table::Notifications, Table::Runs]),
    ];
    for (root, list) in takes {
        let reached = reachable_from(root);
        for t in list {
            assert!(reached.contains(t), "{} -> {}", root.name(), t.name());
        }
    }
    let reached = reachable_from(Table::Messages);
    for t in [Table::Messages, Table::Notifications, Table::Runs] {
        assert!(reached.contains(&t), "messages -> {}", t.name());
    }
}

// TS: tests/purge-map.test.ts:252 and :261
#[test]
fn a_message_does_not_take_its_replies_and_every_root_has_something_beneath_it() {
    let below = |t: Table| edges_of(t).into_iter().map(|(c, _)| c).collect::<Vec<_>>();
    assert!(!below(Table::Messages).contains(&Table::Messages));
    assert!(below(Table::Channels).contains(&Table::Messages));
    assert!(below(Table::Workspaces).contains(&Table::Messages));
    assert!(entry(Table::Messages).unwrap().references.iter().any(|(f, _)| *f == "parentId"));
    for kind in RootKind::ALL {
        assert!(!edges_of(kind.table()).is_empty(), "{kind:?}");
    }
}

// TS: lib/purge.ts:343,394: a project's database takes its templates and their held pages.
#[test]
fn purging_a_databases_project_takes_its_templates() {
    let w = World::new("purge-templates");
    let project = w.ok(&w.owner, "projects:create", json!({"workspaceId":w.ws,"name":"Templates"}));
    let database = w.ok(&w.owner, "databases:create", json!({"workspaceId":w.ws,"projectId":project,"name":"Leads"}));
    let template =
        w.ok(&w.owner, "databaseTemplates:save", json!({"databaseId":database,"name":"Inbound","values":{}}));
    let page = w.ok(&w.owner, "databaseTemplates:list", json!({"databaseId":database}))[0]["pageId"].clone();
    w.app
        .store
        .write(|tx| {
            purge(tx, &root(RootKind::Project, project.as_str().unwrap()), Options::default())
                .map_err(anyhow::Error::from)
        })
        .unwrap();
    w.app
        .store
        .read(|r| {
            assert!(r.get(Table::DatabaseTemplates, template.as_str().unwrap())?.is_none());
            assert!(r.get(Table::Docs, page.as_str().unwrap())?.is_none());
            Ok(())
        })
        .unwrap();
}

// TS: hub/convex/lib/purge.ts:108 `cascade`, its keys in order (copied from :108 to :527). ORDER is the whole list,
// as a census meets the tables, kept ones among them; the map is the list without the tables the core does not have,
// with deviceSignIns, the core's own, after users, uiPages and uiWidgets after databaseConfirmations, and alertKeys after messages, and agentWakes after agentStatus. So at the census's limit the same rows are met first, and equal
// counts come out in the same order.
#[test]
fn the_map_is_in_todays_order() {
    let todays = [
        "apiKeys",
        "runRefusals",
        "mcpGrants",
        "mcpCodes",
        "mcpTokens",
        "pairings",
        "roomCodes",
        "grants",
        "members",
        "agentStatus",
        "agentSessions",
        "liveSessions",
        "notifications",
        "projects",
        "folders",
        "channels",
        "messages",
        "issues",
        "issueDescriptions",
        "issueActivity",
        "issueMedia",
        "reviews",
        "issueMoves",
        "retiredKeys",
        "issueViews",
        "sites",
        "siteConnections",
        "pins",
        "githubInstallations",
        "githubRepos",
        "workingRules",
        "releaseFeeds",
        "releaseFeedQueue",
        "releaseSends",
        "githubLinks",
        "githubStrays",
        "githubProposals",
        "changelogEntries",
        "whatsTrueLinks",
        "whatsTrueEvents",
        "githubDeliveries",
        "docs",
        "docEdits",
        "docRevisions",
        "docLinks",
        "docMedia",
        "databases",
        "databaseRows",
        "databaseComments",
        "databaseRelationEdges",
        "databaseViews",
        "databaseForms",
        "databaseTemplates",
        "databaseConfirmations",
        "issueBulkJobs",
        "issueBulkPieces",
        "databaseImports",
        "databaseImportChunks",
        "databaseChanges",
        "boards",
        "boardOps",
        "boardComments",
        "boardMedia",
        "runs",
        "runIssues",
        "historySessions",
        "historyNodes",
        "historyMessages",
        "historyItems",
        "clientErrors",
        "staleDigests",
        "errorDigests",
        "deletions",
        "workspaces",
        "users",
        "mcpClients",
        "signIns",
        "ssoCodes",
        "ssoSessions",
    ];
    assert_eq!(ORDER, todays);
    let mut core: Vec<&str> =
        todays.iter().copied().filter(|name| Table::ALL.iter().any(|t| t.name() == *name)).collect();
    let users = core.iter().position(|t| *t == "users").unwrap();
    core.splice(
        users + 1..users + 1,
        [
            "workspaceAppearance",
            "workspaceThemes",
            "themePictures",
            "appearancePreferences",
            "savedThemes",
            "deviceSignIns",
        ],
    );
    let confirmations = core.iter().position(|t| *t == "databaseConfirmations").unwrap();
    core.splice(confirmations + 1..confirmations + 1, ["uiPages", "uiWidgets"]);
    let messages = core.iter().position(|t| *t == "messages").unwrap();
    core.insert(messages + 1, "alertKeys");
    let status = core.iter().position(|t| *t == "agentStatus").unwrap();
    core.insert(status + 1, "agentWakes");
    core.insert(status + 2, "handoffs");
    core.splice(status + 3..status + 3, ["aboutPages", "aboutChanges"]);
    core.insert(status + 1, "supportAccess");
    // The files a message carries, the core's own: they go with their message.
    let messages = core.iter().position(|t| *t == "messages").unwrap();
    core.insert(messages + 1, "messageMedia");
    let runs = core.iter().position(|t| *t == "runs").unwrap();
    core.insert(runs, "runRequests");
    let ours: Vec<&str> = CASCADE.iter().map(|e| e.table.name()).collect();
    assert_eq!(ours, core);
    // Every table krnl-import keeps rows of under a parent is in the order, so a census meets them where today's does.
    for (table, _) in krnl_core::parents::PARENTS {
        assert!(EDITOR_TABLES.contains(table) || ORDER.contains(table), "{table}");
    }
}

// The sweep of what krnl-import kept aside finds kept rows by their parent, and asks whether a kept file is still
// claimed, each through one range of a kept field's index (krnl-store's import/002-kept-fields), not by reading every
// kept row of the workspace. A field with no index, which only the core's own tables have, reads that table's kept
// rows in the workspace.
#[test]
fn kept_rows_are_found_through_their_fields_indexes() {
    let w = World::new("purge-kept-plans");
    let plans = w
        .app
        .store
        .read(|r| {
            let explain = |sql: String, values: &[&dyn krnl_store::rusqlite::ToSql]| -> AppResult<String> {
                let mut stmt = r.conn().prepare(&format!("explain query plan {sql}")).map_err(anyhow::Error::from)?;
                let rows = stmt.query_map(values, |row| row.get::<_, String>(3)).map_err(anyhow::Error::from)?;
                Ok(rows.collect::<Result<Vec<_>, _>>().map_err(anyhow::Error::from)?.join("; "))
            };
            Ok([
                explain(kept_rows_sql("docId"), params!["docMedia", "w", "d", 10, 0])?,
                explain(kept_claim_sql(), params!["docMedia", "boardMedia", "issueMedia", "f"])?,
                explain(kept_editor_text_sql(), params![EDITOR_TABLES[0], EDITOR_TABLES[1], "w", "d"])?,
            ])
        })
        .unwrap();
    println!("{plans:#?}");
    assert!(plans[0].contains("USING INDEX importedRows_by_docId"), "{}", plans[0]);
    assert!(plans[1].contains("USING INDEX importedRows_by_storageId"), "{}", plans[1]);
    assert!(plans[2].contains("USING INDEX importedRows_by_id"), "{}", plans[2]);
}

// Only JSON text fields claim files or hold pages, including when checking other kept claims on a file.
// A non-media row's storageId is ignored in its cost as well as in the sweep and census.
#[test]
fn kept_claims_and_holds_require_text_and_only_media_claim_files() {
    let w = World::new("purge-kept-text");
    w.app
        .store
        .write(|tx| {
            for value in [json!([]), json!({}), json!(42), json!(true), Value::Null] {
                tx.conn().execute(
                    "insert into importedRows (id, tbl, created, doc, workspaceId) values (?1, 'docMedia', 1, ?2, ?3)",
                    params![
                        krnl_core::new_id(Table::DocMedia),
                        json!({ "docId": "page", "storageId": value, "pageId": value }).to_string(),
                        w.ws
                    ],
                )?;
            }
            tx.conn().execute(
                "insert into importedRows (id, tbl, created, doc, workspaceId)
                 values ('invalid', 'docMedia', 1, '{', ?1)",
                [&w.ws],
            )?;
            tx.conn().execute(
                "insert into importedRows (id, tbl, created, doc, workspaceId)
                 values ('repo', 'githubRepos', 1, ?1, ?2)",
                params![json!({ "projectId": "project", "storageId": "file" }).to_string(), w.ws],
            )?;
            Ok(())
        })
        .unwrap();
    w.app
        .store
        .read(|r| {
            let rows = kept_rows(r, ("docMedia", "docId"), &w.ws, "page", 0, 10)?;
            assert_eq!(rows.len(), 5);
            for row in rows {
                assert!(row.file.is_none() && row.page.is_none());
                assert_eq!(row.cost(), 1);
            }
            let rows = kept_rows(r, ("githubRepos", "projectId"), &w.ws, "project", 0, 10)?;
            assert_eq!(rows.len(), 1);
            assert!(rows[0].file.is_none());
            assert_eq!(rows[0].cost(), 1);
            for file in ["[]", "{}", "42", "true", "file"] {
                assert!(!kept_claim(r, file)?);
            }
            Ok(())
        })
        .unwrap();
    w.app
        .store
        .write(|tx| {
            tx.conn().execute(
                "insert into importedRows (id, tbl, created, doc, workspaceId) values ('text', 'docMedia', 1, ?1, ?2)",
                params![json!({ "docId": "page", "storageId": "[]", "pageId": "held" }).to_string(), w.ws],
            )?;
            Ok(())
        })
        .unwrap();
    w.app
        .store
        .read(|r| {
            assert!(kept_claim(r, "[]")?);
            let rows = kept_rows(r, ("docMedia", "docId"), &w.ws, "page", 0, 10)?;
            let text = rows.iter().find(|row| row.id == "text").unwrap();
            assert_eq!(text.file.as_deref(), Some("[]"));
            assert_eq!(text.page.as_deref(), Some("held"));
            assert_eq!(text.cost(), 2);
            Ok(())
        })
        .unwrap();
}

// A kept table with no number is never a parent of kept rows, so taking its rows unchecked takes no one else's.
#[test]
fn nothing_kept_hangs_under_a_table_with_no_number() {
    for (table, _) in krnl_core::parents::PARENTS {
        if krnl_core::parents::number_of(table).is_none() {
            assert!(kept_under(table).is_empty(), "{table}");
        }
    }
}

// The sweep walks down from a kept row of a table the core has only by a link this map walks for live rows. The links
// of krnl-core's `parents` it leaves are exactly the references (a reply's root, a sub-issue's parent, a sub-item's
// row, a board reply's thread), the pages a row or template holds, and a form's actor and publisher: none of these
// owns the row, so deleting a member never takes the forms that name it, nor a thread another board's replies.
#[test]
fn the_sweep_leaves_only_references_holds_and_a_forms_members() {
    let left: Vec<String> = krnl_core::parents::PARENTS
        .iter()
        .flat_map(|(table, links)| links.iter().map(move |(field, parent)| (*table, *field, *parent)))
        .filter(|&(table, field, parent)| !followed(table, field, parent))
        .map(|(table, field, _)| format!("{table}.{field}"))
        .collect();
    let want = [
        "issues.parentId",
        "messages.parentId",
        "databaseRows.pageId",
        "databaseTemplates.pageId",
        "databaseForms.actorId",
        "databaseForms.publishedBy",
        "boardComments.threadId",
    ];
    let mut left_sorted = left.clone();
    left_sorted.sort();
    let mut want_sorted: Vec<String> = want.iter().map(|s| (*s).to_owned()).collect();
    want_sorted.sort();
    assert_eq!(left_sorted, want_sorted);
}

// The sweep reads the page a kept row holds from one field, so the map's every `held` link must be that field.
#[test]
fn every_held_link_holds_its_page_in_the_one_field_the_sweep_reads() {
    for e in CASCADE {
        for link in e.parents {
            if let Link::Held { held, .. } = link {
                assert_eq!(*held, HELD, "{}", e.table.name());
            }
        }
    }
}

// Every field by which the sweep finds kept rows under a parent has its index (krnl-store's KEPT_FIELDS, migration
// import/002-kept-fields), for every table of krnl-core's `parents`, whatever krnl-import keeps today: an older import
// kept rows of tables it now stores, which databases:moveIn has not moved in yet. A link added to the map fails here
// until its field is indexed. The editor's copy of a page is found by `id` and the claims on a file by `storageId`.
#[test]
fn every_field_the_sweep_finds_kept_rows_by_has_an_index() {
    let mut parents: Vec<&str> =
        krnl_core::parents::PARENTS.iter().flat_map(|(_, links)| links.iter().map(|l| l.1)).collect();
    parents.sort_unstable();
    parents.dedup();
    let mut unindexed: Vec<String> = parents
        .iter()
        .flat_map(|parent| kept_under(parent))
        .filter(|(_, field)| !krnl_store::KEPT_FIELDS.contains(field))
        .map(|(table, field)| format!("{table}.{field}"))
        .collect();
    unindexed.dedup();
    assert!(unindexed.is_empty(), "kept rows found by an unindexed field: {unindexed:?}");
    assert!(krnl_store::KEPT_FIELDS.contains(&"id") && krnl_store::KEPT_FIELDS.contains(&"storageId"));
}

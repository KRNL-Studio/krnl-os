//! Backend export assertions. Client ZIP/staging/download pacing stays in TypeScript.
use super::*;
use crate::access::require_user;
use crate::functions::{
    fields,
    world::{person, World},
};
use crate::Identity;
use krnl_core::access::Visible;
use krnl_core::id::new_id_numbered;
use krnl_store::rusqlite::params;
use std::collections::{BTreeMap, BTreeSet, HashMap};

fn page(w: &World, who: &Identity, table: &str, cursor: Option<&str>) -> Value {
    w.ok(who, "exports:page", json!({"workspaceId":w.ws,"table":table,"cursor":cursor}))
}
fn personal(w: &World, who: &Identity, table: &str, cursor: Option<&str>) -> Value {
    w.ok(who, "exports:personalPage", json!({"table":table,"cursor":cursor}))
}
fn drain(mut ask: impl FnMut(Option<&str>) -> Value) -> Value {
    let mut cursor = None;
    let mut rows = Vec::new();
    let mut files = BTreeMap::<String, String>::new();
    let mut attachments = Vec::new();
    let mut warnings = Vec::new();
    let mut pages = 0;
    loop {
        let p = ask(cursor.as_deref());
        pages += 1;
        assert!(pages < 200);
        assert!(p["rows"].as_array().unwrap().len() <= export_walk::PAGE_ROWS);
        rows.extend(p["rows"].as_array().unwrap().clone());
        for f in p["files"].as_array().unwrap() {
            files.entry(f["path"].as_str().unwrap().into()).or_default().push_str(f["text"].as_str().unwrap());
        }
        attachments.extend(p["attachments"].as_array().unwrap().clone());
        warnings.extend(p["warnings"].as_array().unwrap().clone());
        cursor = p["cursor"].as_str().map(str::to_owned);
        if cursor.is_none() {
            break;
        }
    }
    json!({"rows":rows,"files":files,"attachments":attachments,"warnings":warnings,"pages":pages})
}
fn ids(d: &Value) -> BTreeSet<String> {
    d["rows"].as_array().unwrap().iter().map(|r| r["_id"].as_str().unwrap().into()).collect()
}
fn refuse(w: &World, who: &Identity, path: &str, a: Value, code: &str, message: &str) {
    match w.call(who, path, a) {
        Err(AppError::App { code: c, message: m, .. }) => {
            assert_eq!(c, code);
            assert_eq!(m, message);
        }
        other => panic!("{path}: expected {code} {message}, got {other:?}"),
    }
}
fn add_messages(w: &World, n: usize, author: &str) -> Vec<String> {
    w.app.store.write(|t|(0..n).map(|i|t.insert(Table::Messages,fields(json!({"workspaceId":w.ws,"channelId":w.general,"authorId":author,"body":format!("Message {i} ZX9EXPORTA"),"kind":"note","mentions":[]})))).collect()).unwrap()
}
// TS: hub/convex/exports.test.ts:1004, KOB-405.
#[test]
fn a_reply_whose_root_was_purged_exports_as_a_standalone_message() {
    let w = World::new("export-purged-thread");
    let roots = add_messages(&w, 2, &w.me);
    let reply = |root: &str| {
        w.put(
            Table::Messages,
            json!({
                "workspaceId": w.ws, "channelId": w.general, "authorId": w.me,
                "body": "A reply", "kind": "note", "parentId": root,
            }),
        )
    };
    let standalone = reply(&roots[0]);
    let linked = reply(&roots[1]);
    w.app.store.write(|tx| tx.delete(Table::Messages, &roots[0])).unwrap();
    let export = page(&w, &w.owner, "messages", None);
    let row = |id: &str| export["rows"].as_array().unwrap().iter().find(|row| row["_id"] == id).unwrap();
    assert!(row(&standalone).get("parentId").is_none());
    assert_eq!(row(&linked)["parentId"], roots[1]);
}

struct Fixture {
    w: World,
    seeded: HashMap<String, String>,
    dave: Identity,
    mia: Identity,
    mia_m: String,
    files: Vec<String>,
    other_ws: String,
    other_doc: String,
    own_other_ws: String,
    hidden: Vec<String>,
}
fn kept(w: &World, table: &str, number: u32, row: Value) -> String {
    let id = new_id_numbered(number);
    let mut row = fields(row);
    row.insert("_id".into(), json!(id));
    row.insert("_creationTime".into(), json!(1));
    w.app
        .store
        .write(|t| {
            Ok(t.conn().execute(
                "insert into importedRows(id,tbl,created,doc,workspaceId) values(?1,?2,1,?3,?4)",
                params![id, table, Value::Object(row).to_string(), w.ws],
            )?)
        })
        .unwrap();
    id
}
fn stored(w: &World, owner: &str, ws: &str) -> String {
    use crate::storage::{self, UploadRecord};
    let path = format!("export-{}", krnl_core::id::new_id(Table::Storage));
    w.app
        .store
        .write(|t| {
            storage::put_bytes(t, &path, b"FILE-BYTES")?;
            storage::record_upload(
                t,
                &UploadRecord {
                    path: path.clone(),
                    store: "postgres".into(),
                    key: path,
                    workspace_id: ws.into(),
                    owner: owner.into(),
                    size: 10,
                    sha256: String::new(),
                    content_type: Some("image/png".into()),
                    grant: None,
                },
            )
        })
        .unwrap()
}
fn fixture(name: &str) -> Fixture {
    let w = World::new(name);
    let (dave, dave_m) = w.join("dave");
    w.patch(Table::Members, &dave_m, json!({"role":"admin"}));
    let (mia, mia_m) = w.join("mia");
    let mut seeded = HashMap::from([
        ("workspaces".into(), w.ws.clone()),
        ("members".into(), w.me.clone()),
        ("channels".into(), w.general.clone()),
    ]);
    // Every exportable workspace table gets a row. A table the core does not have yet uses its kept storage.
    for table in tables_for(false) {
        if seeded.contains_key(table) {
            continue;
        }
        let hops = export_map::hops_from("workspaces", table).unwrap().unwrap();
        let hop = hops.last().unwrap();
        let parent = if hops.len() == 1 {
            w.app.store.read(|r| r.get(Table::Workspaces, &w.ws)).unwrap().unwrap()
        } else {
            let p = hops[hops.len() - 2].table;
            let id = seeded.get(p).unwrap_or_else(|| panic!("{table}: parent {p}"));
            if let Some(t) = export_map::native(p) {
                w.app.store.read(|r| r.get(t, id)).unwrap().unwrap()
            } else {
                w.app
                    .store
                    .read(|r| {
                        let text: String =
                            r.conn().query_row("select doc from importedRows where id=?1", [id], |row| row.get(0))?;
                        Ok(serde_json::from_str::<Doc>(&text)?)
                    })
                    .unwrap()
            }
        };
        let mut row = fields(
            json!({"workspaceId":w.ws,"name":format!("{table} ZX9EXPORTA"),"kind":"note","body":"Body ZX9EXPORTA","key":"ALPHA","title":"Plan: the \"first\" ZX9EXPORTA","markdown":"# Plan: the \"first\" ZX9EXPORTA\n\nThe plan text ZX9EXPORTA.\n\n- one\n- two","updatedAt":1791027720000i64,"updatedBy":w.me,"creatorId":w.me,"createdBy":w.me,"by":w.me,"authorId":w.me,"priority":0,"number":1,"labels":[],"status":"todo","order":0,"archived":false,"storageId":krnl_core::id::new_id(Table::Storage),"issueIds":[],"revision":1}),
        );
        for (field, source) in &hop.eq {
            if let Some(v) = parent.get(*source) {
                row.insert((*field).into(), v.clone());
            }
        }
        for field in ["projectId", "channelId", "issueId", "rowId", "databaseId", "boardId", "docId"] {
            let target = match field {
                "projectId" => "projects",
                "channelId" => "channels",
                "issueId" => "issues",
                "rowId" => "databaseRows",
                "databaseId" => "databases",
                "boardId" => "boards",
                _ => "docs",
            };
            if let Some(id) = seeded.get(target) {
                row.entry(field.to_owned()).or_insert(json!(id));
            }
        }
        if table == "issueActivity" {
            row.insert("kind".into(), json!("comment"));
        }
        if table == "docLinks" {
            row.insert("fromId".into(), json!(seeded["docs"]));
            row.insert("toId".into(), json!(seeded["docs"]));
        }
        if table == "databaseRelationEdges" {
            row.insert("targetId".into(), json!(seeded["databaseRows"]));
        }
        if table == "changelogEntries" {
            row.insert("issueIds".into(), json!([seeded["issues"]]));
        }
        let id = if let Some(t) = export_map::native(table) {
            w.put(t, Value::Object(row))
        } else {
            kept(&w, table, krnl_core::parents::number_of(table).unwrap(), Value::Object(row))
        };
        seeded.insert(table.into(), id);
    }
    w.patch(Table::Channels, &w.general, json!({"projectId":seeded["projects"]}));
    let beta = w.put(Table::Projects, json!({"workspaceId":w.ws,"name":"Beta ZX9EXPORTA","key":"BETA","order":1}));
    let beta_channel = w.put(Table::Channels, json!({"workspaceId":w.ws,"projectId":beta,"name":"beta-zx9exporta"}));
    w.put(Table::Messages,json!({"workspaceId":w.ws,"channelId":beta_channel,"authorId":w.me,"body":"Alice in beta ZX9EXPORTA","kind":"note"}));
    w.put(Table::Messages,json!({"workspaceId":w.ws,"channelId":beta_channel,"authorId":mia_m,"body":"Mia in beta ZX9EXPORTA","kind":"note"}));
    let beta_issue=w.put(Table::Issues,json!({"workspaceId":w.ws,"projectId":beta,"number":1,"title":"Second issue ZX9EXPORTA","description":"Beta ZX9EXPORTA","priority":0,"labels":[],"status":"todo","creatorId":w.me}));
    w.put(
        Table::IssueActivity,
        json!({"issueId":beta_issue,"authorId":mia_m,"kind":"comment","body":"Mia commented in beta ZX9EXPORTA"}),
    );
    w.put(Table::Docs,json!({"workspaceId":w.ws,"projectId":beta,"title":"Beta page ZX9EXPORTA","markdown":"Beta text ZX9EXPORTA","updatedBy":w.me,"updatedAt":1791027720000i64}));
    let workspace_doc=w.put(Table::Docs,json!({"workspaceId":w.ws,"title":"Workspace page ZX9EXPORTA","markdown":"Workspace text ZX9EXPORTA","updatedBy":w.me,"updatedAt":1791027720000i64}));
    w.put(Table::DocLinks, json!({"workspaceId":w.ws,"fromId":seeded["docs"],"toId":workspace_doc}));
    let files = vec![stored(&w, &w.me, &w.ws), stored(&w, &w.me, &w.ws), stored(&w, &w.me, &w.ws)];
    for (table, file) in ["docMedia", "issueMedia", "boardMedia"].into_iter().zip(&files) {
        w.patch(
            export_map::native(table).unwrap(),
            &seeded[table],
            json!({"storageId":file,"name":"Attachment ZX9EXPORTA.png"}),
        );
    }
    w.patch(Table::Issues, &seeded["issues"], json!({"assigneeId":dave_m}));
    let root=w.put(Table::Messages,json!({"workspaceId":w.ws,"channelId":w.general,"authorId":mia_m,"kind":"note","body":"Mia in alpha ZX9EXPORTA"}));
    w.put(Table::Messages,json!({"workspaceId":w.ws,"channelId":w.general,"authorId":w.me,"kind":"note","body":"Alice replies ZX9EXPORTA","parentId":root}));
    w.put(Table::IssueActivity,json!({"issueId":seeded["issues"],"authorId":mia_m,"kind":"comment","body":"Mia commented in alpha ZX9EXPORTA"}));
    w.put(
        Table::DatabaseComments,
        json!({"workspaceId":w.ws,"rowId":seeded["databaseRows"],"by":mia_m,"body":"Mia on the row ZX9EXPORTA"}),
    );
    w.put(
        Table::BoardComments,
        json!({"workspaceId":w.ws,"boardId":seeded["boards"],"by":mia_m,"body":"Mia on the card ZX9EXPORTA"}),
    );
    let archived_board = w.put(Table::Boards, json!({"workspaceId":w.ws,"name":"Archived","archived":true}));
    let archived_row =
        w.put(Table::DatabaseRows, json!({"workspaceId":w.ws,"databaseId":seeded["databases"],"archived":true}));
    let private_view = w.put(
        Table::DatabaseViews,
        json!({"workspaceId":w.ws,"databaseId":seeded["databases"],"visibility":"personal","createdBy":dave_m}),
    );
    let hidden_change = w
        .put(Table::DatabaseChanges, json!({"workspaceId":w.ws,"databaseId":seeded["databases"],"rowId":archived_row}));
    let hidden_edge =
        w.put(Table::DatabaseRelationEdges, json!({"sourceId":seeded["databaseRows"],"targetId":archived_row}));
    let bob = person("bob");
    w.ok(&bob, "users:ensure", json!({}));
    let other_ws = w.ok(&bob, "workspaces:create", json!({"name":"ZX9EXPORTB"})).as_str().unwrap().to_owned();
    let other_doc =
        w.put(Table::Docs, json!({"workspaceId":other_ws,"title":"ZX9EXPORTB","markdown":"ZX9EXPORTB","updatedAt":1}));
    for (who, word) in [(&w.owner, "ZX9EXPORTA-HISTORY"), (&bob, "ZX9EXPORTB-HISTORY")] {
        let u = w.app.store.read(|r| require_user(&Ctx::new(&w.app, who), r).map_err(anyhow::Error::from)).unwrap();
        let session =
            w.put(Table::HistorySessions, json!({"userId":u["_id"],"endedAt":2,"title":format!("Session {word}")}));
        w.put(
            Table::HistoryMessages,
            json!({"userId":u["_id"],"sessionId":session,"seq":0,"text":format!("Hello {word}")}),
        );
        w.put(
            Table::HistoryItems,
            json!({"userId":u["_id"],"sessionId":session,"seq":0,"text":format!("Decision {word}")}),
        );
    }
    // As in the TS world, Mia wrote in both projects and then lost Beta.
    w.app
        .store
        .write(|t| {
            t.conn().execute("delete from grants where json_extract(doc,'$.memberId')=?1", [&mia_m])?;
            Ok(())
        })
        .unwrap();
    w.put(Table::Grants,json!({"workspaceId":w.ws,"projectId":seeded["projects"],"memberId":mia_m,"perms":{"chat":"edit","issues":"edit","docs":"edit","boards":"edit","agents":"edit"}}));
    let own_other_ws =
        w.ok(&w.owner, "workspaces:create", json!({"name":"Other ZX9EXPORTC"})).as_str().unwrap().to_owned();
    Fixture {
        w,
        seeded,
        dave,
        mia,
        mia_m,
        files,
        other_ws,
        other_doc,
        own_other_ws,
        hidden: vec![archived_board, archived_row, private_view, hidden_change, hidden_edge],
    }
}
fn export_workspace(f: &Fixture, who: &Identity) -> Value {
    let mut out = serde_json::Map::new();
    for table in tables_for(false) {
        out.insert(table.into(), drain(|c| page(&f.w, who, table, c)));
    }
    Value::Object(out)
}
fn export_person(w: &World, who: &Identity) -> Value {
    let mut out = serde_json::Map::new();
    for table in tables_for(true) {
        out.insert(table.into(), drain(|c| personal(w, who, table, c)));
    }
    Value::Object(out)
}

// TS: hub/convex/exports.test.ts:671. Every table, hidden rows, Markdown, three attachment kinds.
#[test]
fn carries_every_visible_row_and_layout() {
    let f = fixture("exports-every");
    let plan = f.w.ok(&f.w.owner, "exports:plan", json!({"workspaceId":f.w.ws}));
    let workspace_tables: Vec<_> = export_map::MAP
        .iter()
        .filter(|e| matches!(e.rule, Rule::Open { workspace: true, .. }))
        .map(|e| e.table)
        .collect();
    assert_eq!(plan["tables"], json!(workspace_tables));
    let workspace = f.w.app.store.read(|r| r.get(Table::Workspaces, &f.w.ws)).unwrap().unwrap();
    assert!(workspace.get("name").is_some());
    assert_eq!((plan.get("name"), plan.get("by")), (workspace.get("name"), Some(&json!("Rohan"))));
    let e = export_workspace(&f, &f.w.owner);
    for table in tables_for(false) {
        assert!(!e[table]["rows"].as_array().unwrap().is_empty(), "{table}");
        assert!(ids(&e[table]).contains(&f.seeded[table]), "{table}");
        let expected: BTreeSet<String> =
            f.w.app
                .store
                .read(|r| {
                    let rows = if let Some(t) = export_map::native(table) {
                        let sql = format!("select id,doc from {}", t.name());
                        r.conn()
                            .prepare(&sql)?
                            .query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))?
                            .collect::<Result<Vec<_>, _>>()?
                    } else {
                        r.conn()
                            .prepare("select id,doc from importedRows where tbl=?1 and workspaceId=?2")?
                            .query_map(params![table, f.w.ws], |row| {
                                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
                            })?
                            .collect::<Result<Vec<_>, _>>()?
                    };
                    Ok(rows
                        .into_iter()
                        .filter_map(|(id, body)| {
                            let row: Value = serde_json::from_str(&body).unwrap();
                            let own = if table == "workspaces" {
                                id == f.w.ws
                            } else {
                                row.get("workspaceId").is_none_or(|ws| ws == &json!(f.w.ws))
                            };
                            (own && !f.hidden.contains(&id)).then_some(id)
                        })
                        .collect())
                })
                .unwrap();
        assert_eq!(ids(&e[table]), expected, "{table}: every visible row");
        for id in &f.hidden {
            assert!(!ids(&e[table]).contains(id), "{table}: hidden {id}");
        }
    }
    let docs = e["docs"]["files"].as_object().unwrap();
    let (path, text) = docs.iter().find(|(_, t)| t.as_str().unwrap().contains("The plan text")).unwrap();
    assert!(path.starts_with("docs/ALPHA/plan-the-first-zx9exporta-"));
    assert!(text.as_str().unwrap().starts_with("---\n"));
    assert!(text.as_str().unwrap().contains("title: \"Plan: the \\\"first\\\" ZX9EXPORTA\""));
    assert!(text.as_str().unwrap().contains("updatedBy: \"Rohan\""));
    assert!(text.as_str().unwrap().contains("- one\n- two"));
    assert_eq!(e["issues"]["files"].as_object().unwrap().len(), 2);
    assert!(docs.len() >= 3);
    assert!(docs.keys().any(|p| p.starts_with("docs/workspace/")));
    let issue = e["issues"]["files"]
        .as_object()
        .unwrap()
        .values()
        .filter_map(Value::as_str)
        .find(|t| t.contains("Plan: the \"first\" ZX9EXPORTA"))
        .unwrap();
    assert!(issue.contains("assignee: \"Dave\""));
    assert!(issue.contains("**Rohan** commented on"));
    assert!(issue.contains("Mia commented in alpha"));
    let (path, month) = e["messages"]["files"]
        .as_object()
        .unwrap()
        .iter()
        .find(|(_, t)| t.as_str().unwrap().contains("Mia in alpha ZX9EXPORTA"))
        .unwrap();
    assert!(regex::Regex::new(r"^channels/ALPHA/general/\d{4}-\d{2}\.md$").unwrap().is_match(path), "{path}");
    assert!(month.as_str().unwrap().contains("**Rohan** ·"));
    assert!(month.as_str().unwrap().contains("replying to Mia"));
    let attached: BTreeSet<_> = e
        .as_object()
        .unwrap()
        .values()
        .flat_map(|d| d["attachments"].as_array().unwrap())
        .map(|a| a["storageId"].as_str().unwrap().to_owned())
        .collect();
    assert_eq!(attached, f.files.into_iter().collect());
    assert!(e["members"]["rows"].as_array().unwrap().iter().all(|m| m.get("name").is_some()));
}

// TS: hub/convex/exports.test.ts:744. Sentinels for every removed field and all skipped tables.
#[test]
fn carries_no_secret_and_reports_every_removed_field_and_skipped_table() {
    let f = fixture("exports-secrets");
    let mut sentinels = Vec::new();
    for e in export_map::MAP {
        if let Rule::Open { never, .. } = e.rule {
            for &field in never {
                let sentinel = format!("SECRET_{}_{}_12345678", e.table, field);
                sentinels.push(sentinel.clone());
                if let Some(id) = f.seeded.get(e.table) {
                    if let Some(t) = export_map::native(e.table) {
                        f.w.patch(t, id, json!({field:sentinel}));
                    } else {
                        f.w.app
                            .store
                            .write(|w| {
                                Ok(w.conn().execute(
                                    "update importedRows set doc=json_set(doc, ?1, ?2) where id=?3",
                                    params![format!("$.{field}"), sentinel, id],
                                )?)
                            })
                            .unwrap();
                    }
                } else if e.table == "users" {
                    let user =
                        f.w.app
                            .store
                            .read(|r| require_user(&Ctx::new(&f.w.app, &f.w.owner), r).map_err(anyhow::Error::from))
                            .unwrap();
                    if field != "tokenIdentifier" {
                        f.w.patch(Table::Users, str_of(&user, "_id"), json!({field:sentinel}));
                    } else {
                        sentinels.pop();
                        sentinels.push(f.w.owner.token_identifier.clone());
                    }
                }
            }
        } else {
            let sentinel = format!("SECRET_{}_skipped_12345678", e.table);
            sentinels.push(sentinel.clone());
            if let Some(t) = export_map::native(e.table) {
                f.w.put(t, json!({"workspaceId":f.w.ws,"tokenHash":sentinel}));
            } else {
                kept(&f.w, e.table, 19999, json!({"workspaceId":f.w.ws,"secret":sentinel}));
            }
        }
    }
    // TS :772: the one-time secrets a key, a pairing and a room code are made with.
    let key = f.w.ok(&f.w.owner, "keys:create", json!({"workspaceId":f.w.ws,"label":"Device ZX9EXPORTA"}));
    let pairing = f.w.ok(&f.w.owner, "keys:startPairing", json!({"workspaceId":f.w.ws,"label":"Pairing ZX9EXPORTA"}));
    let room = f.w.ok(&f.w.owner, "rooms:createCode", json!({"workspaceId":f.w.ws,"projectId":f.seeded["projects"]}));
    for value in [&key["key"], &pairing["code"], &room["display"]] {
        sentinels.push(value.as_str().unwrap().to_owned());
    }
    let workspace = export_workspace(&f, &f.w.owner);
    let personal = export_person(&f.w, &f.w.owner);
    let text = format!("{workspace}{personal}");
    assert!(sentinels.len() > 40);
    for s in sentinels {
        assert!(!text.contains(&s), "secret leaked: {s}");
    }
    for (table, d) in workspace.as_object().unwrap() {
        for row in d["rows"].as_array().unwrap() {
            for field in export_map::never(table) {
                assert!(row.get(field).is_none(), "{table}.{field}");
            }
        }
    }
    let plan = f.w.ok(&f.w.owner, "exports:plan", json!({"workspaceId":f.w.ws}));
    assert_eq!(plan["removed"][0], json!({"table":"apiKeys","fields":["tokenHash","hint"]}));
    for e in export_map::MAP {
        if matches!(e.rule, Rule::Skip(_)) {
            assert!(workspace.get(e.table).is_none());
            assert!(plan["skipped"].as_array().unwrap().iter().any(|s| s["table"] == e.table));
        }
    }
}

// TS: hub/convex/exports.test.ts:787.
#[test]
fn workspace_has_no_foreign_workspace_or_personal_history() {
    let f = fixture("exports-isolation");
    let e = export_workspace(&f, &f.w.owner);
    let text = e.to_string();
    for word in ["ZX9EXPORTB", "ZX9EXPORTC", "ZX9EXPORTA-HISTORY", "ZX9EXPORTB-HISTORY"] {
        assert!(!text.contains(word));
    }
    assert_eq!(ids(&e["workspaces"]), BTreeSet::from([f.w.ws.clone()]));
    for t in history::HISTORY_EXPORT {
        assert!(e.get(t.name()).is_none());
    }
}

// TS: hub/convex/exports.test.ts:798. Native missing-user identity is the signed-out context.
#[test]
fn every_workspace_call_requires_a_human_owner_or_admin() {
    let f = fixture("exports-roles");
    assert_eq!(export_workspace(&f, &f.dave)["messages"]["rows"].as_array().unwrap().len(), 5);
    for (who, name) in [(&f.mia, "a member"), (&person("outside"), "someone outside"), (&person("signedout"), "nobody")]
    {
        for (path, a) in [
            ("exports:plan", json!({"workspaceId":f.w.ws})),
            ("exports:page", json!({"workspaceId":f.w.ws,"table":"messages","cursor":null})),
            ("exports:fileLinks", json!({"workspaceId":f.w.ws,"storageIds":f.files})),
        ] {
            match f.w.call(who, path, a) {
                Err(AppError::App { code, .. }) => {
                    assert!(["forbidden", "unauthenticated", "unauthorized"].contains(&code), "{name} {path}: {code}")
                }
                other => panic!("{name} {path}: {other:?}"),
            }
        }
    }
    refuse(
        &f.w,
        &f.mia,
        "exports:plan",
        json!({"workspaceId":f.w.ws}),
        "forbidden",
        "Only an owner or admin can export the workspace",
    );
    let agent = f.w.add_agent("Agent");
    let user =
        f.w.app.store.read(|r| require_user(&Ctx::new(&f.w.app, &f.w.owner), r).map_err(anyhow::Error::from)).unwrap();
    f.w.patch(Table::Members, &f.w.me, json!({"removed":true}));
    f.w.patch(Table::Members, &agent, json!({"userId":user["_id"],"role":"owner"}));
    // Removing the old row avoids a duplicate unique membership, as a valid membership would have.
    f.w.app.store.write(|w| w.delete(Table::Members, &f.w.me)).unwrap();
    refuse(
        &f.w,
        &f.w.owner,
        "exports:plan",
        json!({"workspaceId":f.w.ws}),
        "forbidden",
        "Only a person can export a workspace",
    );
}

// TS: hub/convex/exports.test.ts:821.
#[test]
fn next_page_rechecks_demotion_and_removal() {
    let w = World::new("exports-demotion");
    let (dave, m) = w.join("dave");
    w.patch(Table::Members, &m, json!({"role":"admin"}));
    add_messages(&w, 450, &w.me);
    let p = page(&w, &dave, "messages", None);
    let cursor = p["cursor"].as_str().unwrap();
    w.patch(Table::Members, &m, json!({"role":"member"}));
    refuse(
        &w,
        &dave,
        "exports:page",
        json!({"workspaceId":w.ws,"table":"messages","cursor":cursor}),
        "forbidden",
        "Only an owner or admin can export the workspace",
    );
    w.patch(Table::Members, &m, json!({"role":"admin"}));
    assert!(!page(&w, &dave, "messages", Some(cursor))["rows"].as_array().unwrap().is_empty());
    w.patch(Table::Members, &m, json!({"removed":true}));
    refuse(
        &w,
        &dave,
        "exports:page",
        json!({"workspaceId":w.ws,"table":"messages","cursor":cursor}),
        "forbidden",
        "You are not in this workspace",
    );
}

// TS: hub/convex/exports.test.ts:842.
#[test]
fn cursor_scope_and_table_refusals_preserve_order() {
    let w = World::new("exports-cursor");
    add_messages(&w, 210, &w.me);
    let p = page(&w, &w.owner, "messages", None);
    let cursor = p["cursor"].as_str().unwrap();
    let other = w.ok(&w.owner, "workspaces:create", json!({"name":"Other"}));
    let (dave, m) = w.join("dave");
    w.patch(Table::Members, &m, json!({"role":"admin"}));
    for (who, ws, table, c) in [
        (&w.owner, json!(w.ws), "issues", cursor.to_owned()),
        (&w.owner, other, "messages", cursor.to_owned()),
        (&dave, json!(w.ws), "messages", cursor.to_owned()),
        (&w.owner, json!(w.ws), "messages", "not a cursor".into()),
    ] {
        refuse(
            &w,
            who,
            "exports:page",
            json!({"workspaceId":ws,"table":table,"cursor":c}),
            "bad_request",
            "That export cursor is not valid here",
        );
    }
    let mut forged: Value = serde_json::from_str(cursor).unwrap();
    forged["pos"][0][0] = json!({"$gt":""});
    refuse(
        &w,
        &w.owner,
        "exports:page",
        json!({"workspaceId":w.ws,"table":"messages","cursor":forged.to_string()}),
        "bad_request",
        "That export cursor is not valid here",
    );
    for t in ["mcpTokens", "users", "historySessions", "historyMessages", "historyItems"] {
        refuse(
            &w,
            &w.owner,
            "exports:page",
            json!({"workspaceId":w.ws,"table":t,"cursor":"bad"}),
            "bad_request",
            &format!("{t} is not in a workspace export"),
        );
    }
    assert_eq!(page(&w, &w.owner, "workspaces", Some("ignored"))["cursor"], Value::Null);
}

// TS: hub/convex/exports.test.ts:903, with missing files and current-caller download checks below.
#[test]
fn file_links_are_per_file_and_limited_after_admin_check() {
    let f = fixture("exports-links");
    let foreign = stored(&f.w, &f.w.me, &f.other_ws);
    f.w.put(
        Table::DocMedia,
        json!({"workspaceId":f.other_ws,"docId":f.other_doc,"storageId":foreign,"name":"Foreign"}),
    );
    let absent = krnl_core::id::new_id(Table::Storage);
    let mut files = f.files.clone();
    files.extend([foreign.clone(), absent]);
    let links = f.w.ok(&f.w.owner, "exports:fileLinks", json!({"workspaceId":f.w.ws,"storageIds":files}));
    for (link, id) in links.as_array().unwrap().iter().take(3).zip(&f.files) {
        assert_eq!(link["storageId"], *id);
        assert!(link["url"].as_str().unwrap().starts_with("http"));
        assert_eq!(link["name"], "Attachment ZX9EXPORTA.png");
        assert_eq!(link["size"], 10);
        assert_eq!(link["contentType"], "image/png");
    }
    for link in links.as_array().unwrap().iter().skip(3) {
        assert_eq!(link.as_object().unwrap().len(), 2);
        assert_eq!(link["url"], Value::Null);
    }
    let other = f.w.ok(&f.w.owner, "workspaces:create", json!({"name":"Owner's other"}));
    assert_eq!(
        f.w.ok(&f.w.owner, "exports:fileLinks", json!({"workspaceId":other,"storageIds":[f.files[0]]}))[0]["url"],
        Value::Null
    );
    let many = vec![f.files[0].clone(); 26];
    refuse(
        &f.w,
        &f.w.owner,
        "exports:fileLinks",
        json!({"workspaceId":f.w.ws,"storageIds":many}),
        "bad_request",
        "Ask for at most 25 files at a time",
    );
    refuse(
        &f.w,
        &f.mia,
        "exports:fileLinks",
        json!({"workspaceId":f.w.ws,"storageIds":many}),
        "forbidden",
        "Only an owner or admin can export the workspace",
    );
    assert_eq!(f.w.ok(&f.w.owner, "exports:fileLinks", json!({"workspaceId":f.w.ws,"storageIds":[]})), json!([]));
}

// TS: hub/convex/exports.test.ts:976.
#[test]
fn pages_resume_after_a_deleted_boundary_and_include_late_rows_once() {
    let w = World::new("exports-delete-boundary");
    let made = add_messages(&w, 450, &w.me);
    let first = page(&w, &w.owner, "messages", None);
    assert_eq!(first["rows"].as_array().unwrap().len(), 200);
    let cursor = first["cursor"].as_str().unwrap();
    let boundary = first["rows"][199]["_id"].as_str().unwrap();
    w.app.store.write(|t| t.delete(Table::Messages, boundary)).unwrap();
    let late = add_messages(&w, 1, &w.me).pop().unwrap();
    let rest = drain(|c| page(&w, &w.owner, "messages", c.or(Some(cursor))));
    assert_eq!(rest["rows"][0]["_id"], made[200]);
    let mut all = first["rows"].as_array().unwrap().clone();
    all.extend(rest["rows"].as_array().unwrap().clone());
    let unique: BTreeSet<_> = all.iter().map(|r| r["_id"].as_str().unwrap().to_owned()).collect();
    assert_eq!(unique.len(), all.len());
    let expected: BTreeSet<_> = made.into_iter().chain([late]).collect();
    assert_eq!(unique, expected);
}

// TS: hub/convex/exports.test.ts:1002.
#[test]
fn nested_parent_walk_resumes_mid_parent() {
    let w = World::new("exports-parents");
    let p = w.put(Table::Projects, json!({"workspaceId":w.ws,"name":"Project","key":"P","order":0}));
    let mut activity = BTreeSet::new();
    for i in 0..4 {
        let issue=w.put(Table::Issues,json!({"workspaceId":w.ws,"projectId":p,"number":i+1,"title":"Issue","status":"todo","priority":0,"labels":[],"creatorId":w.me,"rank":i}));
        w.app
            .store
            .write(|t| {
                for j in 0..130 {
                    activity.insert(t.insert(
                        Table::IssueActivity,
                        fields(
                            json!({"issueId":issue,"authorId":w.me,"kind":"comment","body":format!("Comment {i}.{j}")}),
                        ),
                    )?);
                }
                Ok(())
            })
            .unwrap();
    }
    let first = page(&w, &w.owner, "issueActivity", None);
    let cursor = first["cursor"].as_str().unwrap();
    let second = page(&w, &w.owner, "issueActivity", Some(cursor));
    let again = page(&w, &w.owner, "issueActivity", Some(cursor));
    assert_eq!(second, again);
    let all = drain(|c| page(&w, &w.owner, "issueActivity", c));
    assert!(all["pages"].as_u64().unwrap() > 2);
    assert_eq!(ids(&all), activity);
    assert_eq!(all["rows"].as_array().unwrap().len(), activity.len());
}

// TS: hub/convex/exports.test.ts:1051. JSON lengths use UTF-16 units.
#[test]
fn pages_stop_at_byte_limit_and_warn_once_for_oversize_rows() {
    let w = World::new("exports-bytes");
    let mut expected = BTreeSet::new();
    for _ in 0..3 {
        expected.insert(w.put(Table::Messages,json!({"workspaceId":w.ws,"channelId":w.general,"authorId":w.me,"body":"x".repeat(export_walk::PAGE_BYTES/2-1000),"kind":"note"})));
    }
    let huge = w.put(
        Table::Messages,
        json!({"workspaceId":w.ws,"channelId":w.general,"authorId":w.me,"body":"x".repeat(1_600_000),"kind":"note"}),
    );
    assert_eq!(page(&w, &w.owner, "messages", None)["rows"].as_array().unwrap().len(), 2);
    let all = drain(|c| page(&w, &w.owner, "messages", c));
    assert!(all["pages"].as_u64().unwrap() > 1);
    assert_eq!(ids(&all), expected);
    assert_eq!(all["warnings"].as_array().unwrap().len(), 1);
    let warning = all["warnings"][0].as_str().unwrap();
    assert!(warning.contains(&huge));
    assert!(warning.contains("too large"));
    assert!(!all["rows"].to_string().contains(&huge));
    assert_eq!(export_walk::chars(&json!({"n":1.0,"text":"😀"})).unwrap(), 19);
}

// TS: hub/convex/exports.test.ts:1093.
#[test]
fn personal_profile_memberships_history_and_own_writing_only() {
    let f = fixture("exports-personal");
    let e = export_person(&f.w, &f.w.owner);
    assert_eq!(
        e.as_object().unwrap().keys().map(String::as_str).collect::<BTreeSet<_>>(),
        BTreeSet::from([
            "users",
            "workspaces",
            "members",
            "messages",
            "issueActivity",
            "databaseComments",
            "boardComments",
            "historySessions",
            "historyMessages",
            "historyItems",
            "aboutPages",
            "aboutChanges"
        ])
    );
    let text = e.to_string();
    for word in ["Session ZX9EXPORTA-HISTORY", "Hello ZX9EXPORTA-HISTORY", "Decision ZX9EXPORTA-HISTORY"] {
        assert!(text.contains(word));
    }
    for word in ["ZX9EXPORTB", "Mia in", "Mia commented", "Mia on the row", "Mia on the card", "test|rohan"] {
        assert!(!text.contains(word), "{word}");
    }
    assert_eq!(e["users"]["rows"].as_array().unwrap().len(), 1);
    assert_eq!(e["users"]["rows"][0]["name"], "Rohan");
    assert!(e["users"]["rows"][0].get("tokenIdentifier").is_none());
    for (t, field, n) in [
        ("messages", "authorId", 3),
        ("issueActivity", "authorId", 1),
        ("databaseComments", "by", 1),
        ("boardComments", "by", 1),
    ] {
        let rows = e[t]["rows"].as_array().unwrap();
        assert_eq!(rows.len(), n, "{t}");
        assert!(rows.iter().all(|r| r[field] == f.w.me));
    }
    assert!(e["issueActivity"]["rows"].as_array().unwrap().iter().all(|a| a["kind"] == "comment"));
    let bodies: Vec<_> = e["boardComments"]["rows"].as_array().unwrap().iter().map(|c| c["body"].clone()).collect();
    assert_eq!(bodies, [json!("Body ZX9EXPORTA")]);
    assert_eq!(ids(&e["workspaces"]), BTreeSet::from([f.w.ws.clone(), f.own_other_ws.clone()]));
    let user = e["users"]["rows"][0]["_id"].clone();
    assert!(e["members"]["rows"].as_array().unwrap().iter().all(|r| r["userId"] == user));
    assert!(e["historySessions"]["rows"].as_array().unwrap().iter().all(|r| r["userId"] == user));
    for d in e.as_object().unwrap().values() {
        assert_eq!(d["files"], json!({}));
        assert_eq!(d["attachments"], json!([]));
    }
}

#[test]
fn a_personal_export_carries_the_about_me_page_and_its_history_to_nobody_else() {
    let f = fixture("exports-about");
    for text in ["Likes tea", "Works from Delhi"] {
        f.w.ok(&f.w.owner, "aboutMe:change", json!({ "change": "add", "text": text }));
    }
    f.w.ok(&f.w.owner, "aboutMe:share", json!({ "workspaceId": f.w.ws, "shared": true }));
    let e = export_person(&f.w, &f.w.owner);
    let lines: Vec<_> = e["aboutPages"]["rows"][0]["lines"].as_array().unwrap().iter().map(|l| &l["text"]).collect();
    assert_eq!(lines, ["Likes tea", "Works from Delhi"]);
    assert_eq!(e["aboutChanges"]["rows"].as_array().unwrap().len(), 2);
    // Sharing lets the team read the page. It does not put it in the team's export, or in a teammate's own.
    let (mia, _) = f.w.join("mia-about");
    for other in [export_workspace(&f, &f.w.owner), export_person(&f.w, &mia)] {
        assert!(!other.to_string().contains("Likes tea"));
    }
}

// TS: hub/convex/exports.test.ts:1141. Combined exhaustive sentinels are also in the :744 test.
#[test]
fn personal_exports_have_no_signin_handles_or_workspace_secrets() {
    let f = fixture("exports-personal-secret");
    f.w.patch(Table::Projects, &f.seeded["projects"], json!({"whatChanged":{"credential":"PRIVATE_SEALED_123456"}}));
    let text = format!("{}{}", export_person(&f.w, &f.w.owner), export_person(&f.w, &person("bob")));
    for secret in ["PRIVATE_SEALED_123456", "test|rohan", "test|bob"] {
        assert!(!text.contains(secret));
    }
}

// TS: hub/convex/exports.test.ts:1149.
#[test]
fn personal_writing_requires_current_project_and_workspace_access() {
    let f = fixture("exports-lost-access");
    let e = export_person(&f.w, &f.mia);
    let text = e.to_string();
    // Mia wrote in both projects and lost Beta (the fixture): only Alpha is in her export.
    assert!(text.contains("Mia in alpha ZX9EXPORTA"));
    assert!(!text.contains("Mia in beta ZX9EXPORTA"));
    assert!(text.contains("Mia commented in alpha ZX9EXPORTA"));
    assert!(!text.contains("Mia commented in beta ZX9EXPORTA"));
    assert!(text.contains("Mia on the row ZX9EXPORTA"));
    assert!(!text.contains("Alice replies"));
    assert!(!text.contains("Alice in beta"));
    assert_eq!(e["historySessions"]["rows"], json!([]));
    f.w.ok(&f.w.owner, "members:remove", json!({"memberId":f.mia_m}));
    let after = export_person(&f.w, &f.mia);
    for t in ["messages", "members", "workspaces"] {
        assert_eq!(after[t]["rows"], json!([]));
    }
}

// TS: hub/convex/exports.test.ts:1174.
#[test]
fn personal_calls_require_signin_and_cursors_belong_to_one_user_and_table() {
    let w = World::new("exports-person-cursor");
    let nobody = person("nobody");
    refuse(&w, &nobody, "exports:personalPlan", json!({}), "unauthenticated", "Sign in first");
    refuse(
        &w,
        &nobody,
        "exports:personalPage",
        json!({"table":"messages","cursor":null}),
        "unauthenticated",
        "Sign in first",
    );
    for table in ["apiKeys", "docs", "runs", "mcpTokens", "nothing"] {
        refuse(
            &w,
            &w.owner,
            "exports:personalPage",
            json!({"table":table,"cursor":null}),
            "bad_request",
            &format!("{table} is not in a personal export"),
        );
    }
    add_messages(&w, 210, &w.me);
    let (dave, _) = w.join("dave");
    let p = personal(&w, &w.owner, "messages", None);
    let cursor = p["cursor"].as_str().unwrap();
    for (who, t) in [(&dave, "messages"), (&w.owner, "issueActivity")] {
        refuse(
            &w,
            who,
            "exports:personalPage",
            json!({"table":t,"cursor":cursor}),
            "bad_request",
            "That export cursor is not valid here",
        );
    }
    assert!(!personal(&w, &w.owner, "messages", Some(cursor))["rows"].as_array().unwrap().is_empty());
}

// Direct native gaps: the original suite does not exhaust the 1500-read budget or removed shaping.
#[test]
fn read_budget_bounds_denied_rows_and_preserves_following_visible_rows() {
    let w = World::new("exports-budget");
    let (who, member) = w.join("reader");
    let hidden = w.put(
        Table::Channels,
        json!({"workspaceId":w.ws,"name":"missing project","projectId":krnl_core::id::new_id(Table::Projects)}),
    );
    let (made,boundary)=w.app.store.write(|t| {
        let mut boundary=String::new();
        for i in 0..1510 {
            let id=t.insert(Table::Messages,fields(json!({"workspaceId":w.ws,"channelId":hidden,"authorId":member,"body":format!("Hidden {i}"),"kind":"note"})))?;
            if i==1498 {boundary=id;}
        }
        let visible=t.insert(Table::Messages,fields(json!({"workspaceId":w.ws,"channelId":w.general,"authorId":member,"body":"Visible","kind":"note"})))?;
        Ok((visible,boundary))
    }).unwrap();
    let p = personal(&w, &who, "messages", None);
    assert_eq!(p["rows"], json!([]));
    assert!(p["cursor"].is_string());
    let encoded: Value = serde_json::from_str(p["cursor"].as_str().unwrap()).unwrap();
    assert_eq!(encoded["pos"][1][2], boundary);
    let d = drain(|c| personal(&w, &who, "messages", c.or(p["cursor"].as_str())));
    assert_eq!(ids(&d), BTreeSet::from([made]));
}
#[test]
fn removed_members_are_reduced_and_membership_lists_take_one_hundred_visible_rows() {
    let w = World::new("exports-member-cap");
    let (who, m) = w.join("left");
    w.patch(
        Table::Members,
        &m,
        json!({"removed":true,"email":"PRIVATE_REMOVED_EMAIL","agent":{"secret":"PRIVATE_REMOVED_AGENT"}}),
    );
    let p = page(&w, &w.owner, "members", None);
    let row = p["rows"].as_array().unwrap().iter().find(|r| r["_id"] == m).unwrap();
    assert_eq!(
        row.as_object().unwrap().keys().map(String::as_str).collect::<BTreeSet<_>>(),
        BTreeSet::from(["_id", "_creationTime", "workspaceId", "kind", "name", "role", "removed"])
    );
    assert!(!p.to_string().contains("PRIVATE_REMOVED"));
    assert_eq!(personal(&w, &who, "members", None)["rows"], json!([]));
    let u = w.app.store.read(|r| require_user(&Ctx::new(&w.app, &w.owner), r).map_err(anyhow::Error::from)).unwrap();
    w.app.store.write(|t| {for i in 0..105 {let ws=t.insert(Table::Workspaces,fields(json!({"name":format!("Workspace {i}")})))?;t.insert(Table::Members,fields(json!({"workspaceId":ws,"userId":u["_id"],"kind":"human","name":"Rohan","role":"member","removed":i<3})))?;}Ok(())}).unwrap();
    for table in ["members", "workspaces"] {
        assert_eq!(personal(&w, &w.owner, table, Some("ignored"))["rows"].as_array().unwrap().len(), 100);
    }
}
#[test]
fn history_checks_leaf_ownership_and_cross_user_cursor() {
    let w = World::new("exports-history");
    let (other, _) = w.join("other");
    let u = w.app.store.read(|r| require_user(&Ctx::new(&w.app, &w.owner), r).map_err(anyhow::Error::from)).unwrap();
    let other_u =
        w.app.store.read(|r| require_user(&Ctx::new(&w.app, &other), r).map_err(anyhow::Error::from)).unwrap();
    let session = w.put(Table::HistorySessions, json!({"userId":u["_id"],"endedAt":1.0}));
    let mut expected = BTreeSet::new();
    w.app
        .store
        .write(|t| {
            for i in 0..215 {
                expected.insert(t.insert(
                    Table::HistoryMessages,
                    fields(json!({"userId":u["_id"],"sessionId":session,"seq":i,"text":"Own"})),
                )?);
            }
            t.insert(
                Table::HistoryMessages,
                fields(json!({"userId":other_u["_id"],"sessionId":session,"seq":216,"text":"PRIVATE_OTHER"})),
            )?;
            Ok(())
        })
        .unwrap();
    let p = personal(&w, &w.owner, "historyMessages", None);
    assert!(p["cursor"].is_string());
    refuse(
        &w,
        &other,
        "exports:personalPage",
        json!({"table":"historyMessages","cursor":p["cursor"]}),
        "bad_request",
        "That export cursor is not valid here",
    );
    let all = drain(|c| personal(&w, &w.owner, "historyMessages", c));
    assert_eq!(ids(&all), expected);
    assert!(!all.to_string().contains("PRIVATE_OTHER"));
}

// Read the outer keys and keep each entry's own scope checks. Braces in comments,
// strings and nested objects such as references do not start another table.
fn cascade_entries(source: &str) -> Vec<(&str, &str)> {
    let token = regex::Regex::new(r#"(?s)//[^\n]*|/\*.*?\*/|'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|[\w$]+|\S"#).unwrap();
    let mut tokens = token.find_iter(source).filter(|m| !m.as_str().starts_with('/'));
    assert_eq!(tokens.next().unwrap().as_str(), "{");
    let mut entries = Vec::new();
    while let Some(key) = tokens.next() {
        match key.as_str() {
            "}" => return entries,
            "," => continue,
            _ => {}
        }
        assert_eq!(tokens.next().unwrap().as_str(), ":");
        let open = tokens.next().unwrap();
        assert_eq!(open.as_str(), "{");
        let mut depth = 1;
        for token in tokens.by_ref() {
            match token.as_str() {
                "{" => depth += 1,
                "}" => depth -= 1,
                _ => continue,
            }
            if depth == 0 {
                entries.push((key.as_str().trim_matches(['\'', '"']), &source[open.end()..token.start()]));
                break;
            }
        }
    }
    panic!("Missing end of cascade");
}

#[test]
fn cascade_names_include_quoted_and_compact_entries() {
    let source = r#"{
  'quoted': { export: ownRows() },
  compact:{ parents: [] }, // ignored: {
  "spaced" : { references: { nested: '}' } },
}"#;
    let names: Vec<_> = cascade_entries(source).into_iter().map(|(name, _)| name).collect();
    assert_eq!(names, ["quoted", "compact", "spaced"]);
}

// TS: hub/tests/purge-map.test.ts:284-379 (export-specific assertions). Deletion-only map tests
// remain in purge::tests; no deletion logic or engine schema is ported by this unit.
#[test]
fn export_map_covers_every_table_and_exact_scope_and_reachability() {
    let entries = cascade_entries(include_str!("../../../../krnl-import/src/fixtures/export-rules.txt"));
    let hosted: Vec<_> = entries.iter().map(|&(name, _)| name).collect();
    let exported: Vec<_> = export_map::MAP.iter().map(|e| e.table).collect();
    assert_eq!(exported, hosted);
    assert_eq!(exported, super::super::purge::ORDER);
    let quoted = regex::Regex::new(r"'([^']*)'").unwrap();
    for (e, (_, block)) in export_map::MAP.iter().zip(entries) {
        match e.rule {
            Rule::Skip(why) => {
                assert!(why.len() > 10);
                assert!(block.contains(why), "{} skip reason", e.table);
            }
            Rule::Open { workspace, personal, never } => {
                assert!(workspace || personal);
                let call = if workspace && personal {
                    "sharedRows("
                } else if workspace {
                    "workspaceRows("
                } else {
                    "ownRows("
                };
                assert!(block.contains(call), "{} scope", e.table);
                let fields = &block[block.find(call).unwrap() + call.len()..];
                let fields = &fields[..fields.find(')').unwrap()];
                let found: Vec<_> = quoted.captures_iter(fields).map(|m| m[1].to_owned()).collect();
                assert_eq!(found, never, "{} removed", e.table);
                if workspace && e.table != "workspaces" {
                    assert!(export_map::hops_from("workspaces", e.table).unwrap().is_some(), "{} unreachable", e.table);
                }
            }
        }
    }
    assert_eq!(
        tables_for(true).into_iter().collect::<BTreeSet<_>>(),
        BTreeSet::from([
            "users",
            "workspaces",
            "members",
            "messages",
            "issueActivity",
            "databaseComments",
            "boardComments",
            "historySessions",
            "historyMessages",
            "historyItems",
            "aboutPages",
            "aboutChanges"
        ])
    );
    for t in history::HISTORY_EXPORT {
        assert!(export_map::hops_from("users", t.name()).unwrap().is_some());
    }
    for t in ["messages", "issueActivity", "databaseComments", "boardComments"] {
        assert!(export_map::hops_from("workspaces", t).unwrap().is_some());
    }
    assert!(attachment("docMedia", &Doc::new()).is_some());
    assert!(attachment("boardMedia", &Doc::new()).is_some());
    assert!(attachment("issueMedia", &Doc::new()).is_some());
    assert!(attachment("docs", &Doc::new()).is_none());
}

// Direct gaps in the native walk: order of a free index field, cursor-key deletion, and the raw rows an earlier
// import kept of a table the core now has, read with its live rows until github:moveIn moves them in.
#[test]
fn kept_rows_use_index_field_creation_time_and_id_order_across_pages() {
    let f = fixture("exports-kept-order");
    let mut expected = Vec::new();
    for i in (0..205).rev() {
        let id = kept(
            &f.w,
            "releaseFeeds",
            10260,
            json!({"workspaceId":f.w.ws,"projectId":f.seeded["projects"],"productId":format!("p{i:03}"),"name":"kept"}),
        );
        expected.push((format!("p{i:03}"), id));
    }
    let first = page(&f.w, &f.w.owner, "releaseFeeds", None);
    assert_eq!(first["rows"].as_array().unwrap().len(), 200);
    let cursor = first["cursor"].as_str().unwrap();
    let boundary = first["rows"][199]["_id"].as_str().unwrap();
    f.w.app.store.write(|w| Ok(w.conn().execute("delete from importedRows where id=?1", [boundary])?)).unwrap();
    let second = page(&f.w, &f.w.owner, "releaseFeeds", Some(cursor));
    assert_eq!(second["cursor"], Value::Null);
    let all: Vec<_> = first["rows"]
        .as_array()
        .unwrap()
        .iter()
        .chain(second["rows"].as_array().unwrap())
        .filter_map(|r| r.get("productId").and_then(Value::as_str))
        .collect();
    expected.sort();
    assert_eq!(all, expected.iter().map(|(p, _)| p.as_str()).collect::<Vec<_>>());
}

#[tokio::test]
async fn authorised_export_links_download_as_app_and_credential_and_recheck_access() {
    use crate::storage::{self, StorageCredential};
    use axum::{
        body::Body,
        extract::{Request, State},
        http::StatusCode,
    };
    use sha2::{Digest, Sha256};
    let f = fixture("exports-download");
    let links = f.w.ok(&f.w.owner, "exports:fileLinks", json!({"workspaceId":f.w.ws,"storageIds":[f.files[0]]}));
    let app_link = links[0]["url"].as_str().unwrap().to_owned();
    let request =
        |url: &str| Request::builder().uri(url.find("/api/").map_or(url, |i| &url[i..])).body(Body::empty()).unwrap();
    let response = storage::serve_file(State(f.w.app.clone()), request(&app_link)).await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(axum::body::to_bytes(response.into_body(), 1024).await.unwrap().as_ref(), b"FILE-BYTES");
    let key = "export-device-key";
    let hash = hex::encode(Sha256::digest(key.as_bytes()));
    let api = f.w.put(
        Table::ApiKeys,
        json!({"workspaceId":f.w.ws,"createdBy":f.w.me,"tokenHash":hash,"label":"Export device","revoked":false,
            "perms":{"chat":"edit","issues":"edit","docs":"edit","boards":"edit","agents":"edit"}}),
    );
    f.w.put(Table::Members,json!({"workspaceId":f.w.ws,"kind":"agent","name":"ExportAgent","role":"admin","agent":{"keyId":api,"createdBy":f.w.me,"runtime":"local"}}));
    let credential = StorageCredential { token_hash: hash, agent: "ExportAgent".into(), mcp: false, grant: None };
    let credential_link =
        f.w.app
            .store
            .read(|r| {
                let ctx = Ctx::new(&f.w.app, &f.w.owner).with_credential(credential.clone());
                file_links(&ctx, r, json!({"workspaceId":f.w.ws,"storageIds":[f.files[0]]}))
                    .map(Visible::into_inner)
                    .map_err(anyhow::Error::from)
            })
            .unwrap()[0]["url"]
            .as_str()
            .unwrap()
            .to_owned();
    let response = storage::serve_file(State(f.w.app.clone()), request(&credential_link)).await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(axum::body::to_bytes(response.into_body(), 1024).await.unwrap().as_ref(), b"FILE-BYTES");
    f.w.patch(Table::ApiKeys, &api, json!({"revoked":true}));
    assert_eq!(
        storage::serve_file(State(f.w.app.clone()), request(&credential_link)).await.status(),
        StatusCode::FORBIDDEN
    );
    f.w.patch(Table::Members, &f.w.me, json!({"removed":true}));
    assert_eq!(storage::serve_file(State(f.w.app.clone()), request(&app_link)).await.status(), StatusCode::FORBIDDEN);
}

// Direct refusal gaps: table refusal precedes root lookup, and only fileLinks catches read errors.
#[test]
fn staged_messages_can_link_to_a_root_deleted_between_pages_without_exposing_its_id() {
    let w = World::new("export-staged-thread");
    let channel = w.put(Table::Channels, json!({ "workspaceId": w.ws, "name": "Thread" }));
    let body = |text| {
        json!({ "workspaceId": w.ws, "channelId": channel, "authorId": w.me,
        "kind": "note", "body": text, "mentions": [] })
    };
    let root = w.put(Table::Messages, body("Root".to_string()));
    w.app
        .store
        .write(|tx| {
            for n in 0..super::super::export_walk::PAGE_ROWS {
                tx.insert(Table::Messages, fields(body(format!("Message {n}"))))?;
            }
            Ok(())
        })
        .unwrap();
    let mut reply_body = body("Reply".to_string());
    reply_body["parentId"] = json!(root);
    let reply = w.put(Table::Messages, reply_body);
    let staged = |cursor: Value| {
        w.ok(
            &w.owner,
            "exports:page",
            json!({
                "workspaceId": w.ws, "table": "messages", "cursor": cursor, "stageMessages": true,
            }),
        )
    };
    let first = staged(Value::Null);
    let root_idx = first["rows"].as_array().unwrap().iter().position(|row| row["_id"] == root).unwrap();
    w.app.store.write(|tx| tx.delete(Table::Messages, &root)).unwrap();
    let later = staged(first["cursor"].clone());
    let reply_idx = later["rows"].as_array().unwrap().iter().position(|row| row["_id"] == reply).unwrap();
    assert!(later["rows"][reply_idx].get("parentId").is_none());
    assert_eq!(later["messageStaging"][reply_idx]["parent"], first["messageStaging"][root_idx]["key"]);
    assert_eq!(later["files"], json!([]));
}

#[test]
fn orphan_membership_refusals_and_required_argument_shape() {
    let w = World::new("exports-refusal-order");
    let user = w.app.store.read(|r| require_user(&Ctx::new(&w.app, &w.owner), r).map_err(anyhow::Error::from)).unwrap();
    let ghost = krnl_core::id::new_id(Table::Workspaces);
    w.put(
        Table::Members,
        json!({"workspaceId":ghost,"userId":user["_id"],"kind":"human","name":"Rohan","role":"admin"}),
    );
    refuse(&w, &w.owner, "exports:plan", json!({"workspaceId":ghost}), "not_found", "No such workspace");
    refuse(
        &w,
        &w.owner,
        "exports:page",
        json!({"workspaceId":ghost,"table":"users","cursor":"bad"}),
        "bad_request",
        "users is not in a workspace export",
    );
    refuse(
        &w,
        &w.owner,
        "exports:page",
        json!({"workspaceId":ghost,"table":"messages","cursor":"bad"}),
        "not_found",
        "No such workspace",
    );
    for (path, a) in [
        ("exports:page", json!({"workspaceId":w.ws,"table":"messages"})),
        ("exports:personalPage", json!({"table":"messages"})),
        ("exports:personalPlan", json!({"extra":true})),
        ("exports:fileLinks", json!({"workspaceId":w.ws,"storageIds":["invalid-id"]})),
    ] {
        assert!(matches!(w.call(&w.owner, path, a), Err(AppError::BadArgs(_))));
    }
    assert!(matches!(
        w.call(&w.owner, "exports:page", json!({"workspaceId":w.ws,"table":"messages","cursor":"null"})),
        Err(AppError::Internal(_))
    ));
    assert!(export_walk::decode(Some(r#"{"v":1.0,"scope":"a","pos":[[null,1,"id"]]}"#), "a").is_ok());
}

#[test]
fn server_markdown_normalisation_dates_and_activity_cap() {
    use crate::functions::export_format;
    assert_eq!(export_format::slug(" Crème ﬃ İ ① / test "), "creme-ffi-i-1-test");
    assert_eq!(export_format::slug("中文"), "untitled");
    assert_eq!(export_format::slug(&"a-".repeat(80)).len(), 59);
    assert_eq!(export_format::stamp(-1.0).unwrap(), "1969-12-31 23:59 UTC");
    assert_eq!(export_format::stamp(0.0).unwrap(), "1970-01-01 00:00 UTC");
    let f = fixture("exports-activity-cap");
    f.w.app.store.write(|w| {for i in 0..501 {w.insert(Table::IssueActivity,fields(json!({"issueId":f.seeded["issues"],"authorId":f.w.me,"kind":"comment","body":format!("CAPPED_ACTIVITY_{i:03}")})))?;}Ok(())}).unwrap();
    let issues = page(&f.w, &f.w.owner, "issues", None);
    let text = issues["files"][0]["text"].as_str().unwrap();
    assert!(text.contains("There is more activity than fits here. It is all in tables/issueActivity.json."));
    assert!(!text.contains("CAPPED_ACTIVITY_500"));
    assert_eq!(text.matches("commented on").count(), 500);
    let all = drain(|c| page(&f.w, &f.w.owner, "issueActivity", c));
    assert_eq!(all["rows"].as_array().unwrap().len(), 504);
}

// Existing out-of-scope dependency: KOB-181's file move-in. Export discovers kept media and
// names its attachment, but filesAccess::read_file_for currently authorises only live media/storage.
#[test]
fn kept_media_is_exported_but_kept_file_bytes_get_no_unauthorised_link() {
    let f = fixture("exports-kept-file");
    let file = krnl_core::id::new_id(Table::Storage);
    let claim = kept(
        &f.w,
        "docMedia",
        Table::DocMedia.number(),
        json!({"workspaceId":f.w.ws,"docId":f.seeded["docs"],"storageId":file,"name":"Kept.png"}),
    );
    f.w.app.store.write(|w| {
        w.conn().execute("insert into importedFiles(id,workspaceId,contentType,size,sha256,content) values(?1,?2,'image/png',3,'test',?3)",params![file,f.w.ws,b"PNG".as_slice()])?;
        Ok(())
    }).unwrap();
    let p = page(&f.w, &f.w.owner, "docMedia", None);
    assert!(ids(&p).contains(&claim));
    assert!(p["attachments"].as_array().unwrap().contains(&json!({"storageId":file,"name":"Kept.png"})));
    assert_eq!(
        f.w.ok(&f.w.owner, "exports:fileLinks", json!({"workspaceId":f.w.ws,"storageIds":[file]})),
        json!([{"storageId":file,"url":null}])
    );
    assert_eq!(
        f.w.app
            .store
            .read(|r| Ok(r
                .conn()
                .query_row("select content from importedFiles where id=?1", [&file], |row| row.get::<_, Vec<u8>>(0))?))
            .unwrap(),
        b"PNG"
    );
}

#[test]
fn kept_only_docs_and_databases_are_visible_with_their_owned_children() {
    let w = World::new("export-kept-parents");
    let doc = kept(
        &w,
        "docs",
        Table::Docs.number(),
        json!({
            "workspaceId": w.ws, "title": "Kept page", "markdown": "The page", "updatedAt": 1,
        }),
    );
    let media_data = |doc_id: &str| {
        json!({
            "workspaceId": w.ws, "docId": doc_id, "storageId": krnl_core::new_id(Table::Storage), "name": "Kept.png",
        })
    };
    let media = kept(&w, "docMedia", Table::DocMedia.number(), media_data(&doc));
    let foreign = kept(
        &w,
        "docs",
        Table::Docs.number(),
        json!({
            "workspaceId": krnl_core::new_id(Table::Workspaces), "title": "Foreign page", "markdown": "private", "updatedAt": 1,
        }),
    );
    let foreign_media = kept(&w, "docMedia", Table::DocMedia.number(), media_data(&foreign));
    let database = kept(
        &w,
        "databases",
        Table::Databases.number(),
        json!({
            "workspaceId": w.ws, "name": "Kept database", "archived": false,
        }),
    );
    let row =
        kept(&w, "databaseRows", Table::DatabaseRows.number(), json!({ "workspaceId": w.ws, "databaseId": database }));

    let docs = ids(&page(&w, &w.owner, "docs", None));
    assert!(docs.contains(&doc));
    assert!(!docs.contains(&foreign));
    let claims = ids(&page(&w, &w.owner, "docMedia", None));
    assert!(claims.contains(&media));
    assert!(!claims.contains(&foreign_media));
    assert!(ids(&page(&w, &w.owner, "databases", None)).contains(&database));
    assert!(ids(&page(&w, &w.owner, "databaseRows", None)).contains(&row));
}

#[test]
fn a_tombstone_suppresses_a_kept_database_and_its_exported_children() {
    let mut w = World::new("exports-kept-tombstone");
    let body = json!({ "workspaceId": w.ws, "name": "Old database", "archived": false });
    let database = w.put(Table::Databases, body.clone());
    let row = kept(
        &w,
        "databaseRows",
        Table::DatabaseRows.number(),
        json!({ "workspaceId": w.ws, "databaseId": database, "archived": false }),
    );
    w.app
        .store
        .write(|tx| {
            tx.conn().execute(
                "insert into importedRows (id, tbl, created, doc, workspaceId) values (?1, 'databases', 2, ?2, ?3)",
                params![database, body.to_string(), w.ws],
            )?;
            tx.delete(Table::Databases, &database)?;
            Ok(())
        })
        .unwrap();
    crate::functions::world::prune_legacy_history(&mut w.app);
    assert!(!ids(&page(&w, &w.owner, "databases", None)).contains(&database));
    assert!(!ids(&page(&w, &w.owner, "databaseRows", None)).contains(&row));
    w.app
        .store
        .read(|r| {
            let ctx = Ctx::new(&w.app, &w.owner);
            let me = crate::access::require_member(&ctx, r, &w.ws)?;
            let exporter = super::super::export_rows::Exporter::new(&ctx, r, me)?;
            assert!(!exporter.sees("databases", &fields(json!({ "_id": database })))?);
            Ok(())
        })
        .unwrap();
}

#[test]
fn issue_markdown_includes_kept_activity_once_and_in_creation_order() {
    let f = fixture("export-kept-activity");
    let issue = &f.seeded["issues"];
    let w = &f.w;
    let live = w.put(
        Table::IssueActivity,
        json!({
            "issueId": issue, "authorId": w.me, "kind": "comment", "body": "LIVE_NEWER_COMMENT",
        }),
    );
    kept(
        w,
        "issueActivity",
        Table::IssueActivity.number(),
        json!({
            "issueId": issue, "authorId": w.me, "kind": "comment", "body": "KEPT_OLDER_COMMENT",
        }),
    );
    w.app
        .store
        .write(|tx| {
            tx.conn().execute(
            "insert into importedRows (id, tbl, created, doc, workspaceId) values (?1, 'issueActivity', 2.0, ?2, ?3)",
            params![live, json!({ "issueId": issue, "body": "STALE_KEPT_COPY" }).to_string(), w.ws],
        )?;
            Ok(())
        })
        .unwrap();
    let files = page(w, &w.owner, "issues", None)["files"].to_string();
    let older = files.find("KEPT_OLDER_COMMENT").expect("kept comment in Markdown");
    assert!(older < files.find("LIVE_NEWER_COMMENT").unwrap());
    assert_eq!(files.matches("LIVE_NEWER_COMMENT").count(), 1);
    assert!(!files.contains("STALE_KEPT_COPY"));
}

// Direct native integration gap: a mixed live/kept index must merge in the store's SQL order.
// Choosing UTF-16 order here could put the last row ahead of an unreturned kept row and skip it.
#[test]
fn mixed_live_and_kept_unicode_file_names_preserve_index_order_at_page_boundary() {
    let w = World::new("exports-mixed-unicode");
    let board = w.put(Table::Boards, json!({"workspaceId":w.ws,"name":"Board"}));
    w.app.store.write(|t| {
        for i in 0..199 {t.insert(Table::BoardMedia,fields(json!({"boardId":board,"name":format!("A{i:03}"),"storageId":krnl_core::id::new_id(Table::Storage)})))?;}
        Ok(())
    }).unwrap();
    let live = w.put(
        Table::BoardMedia,
        json!({"boardId":board,"name":"\u{10000}","storageId":krnl_core::id::new_id(Table::Storage)}),
    );
    let held = kept(
        &w,
        "boardMedia",
        Table::BoardMedia.number(),
        json!({"boardId":board,"name":"\u{e000}","storageId":krnl_core::id::new_id(Table::Storage)}),
    );
    let first = page(&w, &w.owner, "boardMedia", None);
    assert_eq!(first["rows"].as_array().unwrap().len(), 200);
    assert_eq!(first["rows"][199]["_id"], held);
    let rest = page(&w, &w.owner, "boardMedia", first["cursor"].as_str());
    assert_eq!(rest["rows"][0]["_id"], live);
    assert_eq!(rest["cursor"], Value::Null);
    let all = drain(|c| page(&w, &w.owner, "boardMedia", c));
    assert_eq!(all["rows"].as_array().unwrap().len(), 201);
    assert_eq!(ids(&all).len(), 201);
}

// Direct native integration gap: JSON cursors round-trip integral floating-point index keys as
// integers. JavaScript compares them as the same number, so their parent must still be resumed.
#[test]
fn numeric_parent_keys_resume_after_json_cursor_round_trip() {
    let w = World::new("exports-numeric-parent");
    let project = w.put(Table::Projects, json!({"workspaceId":w.ws,"name":"Project","key":"P","order":0.0}));
    let expected:BTreeSet<String>=w.app.store.write(|t|(0..250).map(|i|t.insert(Table::Folders,fields(json!({"workspaceId":w.ws,"projectId":project,"name":format!("Folder {i}"),"order":i as f64})))).collect()).unwrap();
    let first = page(&w, &w.owner, "folders", None);
    assert_eq!(first["rows"].as_array().unwrap().len(), 200);
    assert!(first["cursor"].is_string());
    let second = page(&w, &w.owner, "folders", first["cursor"].as_str());
    assert_eq!(second["rows"].as_array().unwrap().len(), 50);
    assert_eq!(second["cursor"], Value::Null);
    let all = drain(|c| page(&w, &w.owner, "folders", c));
    assert_eq!(ids(&all), expected);
    assert_eq!(all["rows"].as_array().unwrap().len(), 250);
}

// u02 F2: an explicit null in a free index field sorts after an absent one, live or kept, and a page that stops on
// such a row resumes past it. TS exportWalk.ts:105 `same` reads null and absent alike, and :122-125 skips the rows
// at or before the position by creation time and id.
#[test]
fn explicit_null_in_a_free_index_field_is_read_once_across_pages() {
    let w = World::new("exports-null-field");
    let board = w.put(Table::Boards, json!({"workspaceId":w.ws,"name":"Board"}));
    let hops = export_map::hops_from("workspaces", "boardMedia").unwrap().unwrap();
    assert_eq!(hops.last().map(|h| (h.index, h.extra)), Some(("by_boardId_and_name", Some("name"))));
    let insert = |n: usize, name: Option<&str>| -> Vec<String> {
        w.app
            .store
            .write(|t| {
                (0..n)
                    .map(|_| {
                        let mut row =
                            fields(json!({"boardId":board,"storageId":krnl_core::id::new_id(Table::Storage)}));
                        if let Some(name) = name {
                            row.insert("name".into(), serde_json::from_str(name)?);
                        }
                        t.insert(Table::BoardMedia, row)
                    })
                    .collect()
            })
            .unwrap()
    };
    let held = kept(
        &w,
        "boardMedia",
        Table::BoardMedia.number(),
        json!({"boardId":board,"name":null,"storageId":krnl_core::id::new_id(Table::Storage)}),
    );
    let mut expected = insert(3, None);
    expected.push(held);
    expected.extend(insert(200, Some("null")));
    for name in [r#""a""#, r#""b""#, r#""c""#] {
        expected.extend(insert(1, Some(name)));
    }
    let first = page(&w, &w.owner, "boardMedia", None);
    assert_eq!(first["rows"].as_array().unwrap().len(), 200);
    let cursor: Value = serde_json::from_str(first["cursor"].as_str().unwrap()).unwrap();
    assert_eq!(cursor["pos"][1][0], Value::Null);
    assert_eq!(cursor["pos"][1][2], json!(expected[199]));
    let second = page(&w, &w.owner, "boardMedia", first["cursor"].as_str());
    assert_eq!(second["cursor"], Value::Null);
    let got: Vec<_> = first["rows"]
        .as_array()
        .unwrap()
        .iter()
        .chain(second["rows"].as_array().unwrap())
        .map(|r| r["_id"].as_str().unwrap().to_owned())
        .collect();
    assert_eq!(got, expected);
}

// u02 F1: one scan per parent reads the live index and the kept rows a batch at a time and merges them. 150 live and
// 300 kept rows of one table, interleaved by creation time, come out once each and in creation order, across
// batches and pages.
#[test]
fn kept_and_live_rows_interleaved_by_creation_time_keep_their_order_across_batches_and_pages() {
    let w = World::new("exports-kept-interleaved");
    let doc = w.put(
        Table::Docs,
        json!({"workspaceId":w.ws,"title":"Page","markdown":"Text","updatedBy":w.me,"updatedAt":1791027720000i64}),
    );
    let hops = export_map::hops_from("workspaces", "docMedia").unwrap().unwrap();
    assert_eq!(hops.iter().map(|h| (h.index, h.extra)).collect::<Vec<_>>(), [("by_workspaceId", None)]);
    let expected: Vec<String> = w
        .app
        .store
        .write(|t| {
            let mut ids = Vec::new();
            for i in 0..450u32 {
                let id = krnl_core::id::new_id(Table::DocMedia);
                let created = 1000.0 + f64::from(i);
                let row = json!({"workspaceId":w.ws,"docId":doc,"storageId":krnl_core::id::new_id(Table::Storage),"name":format!("File {i}")});
                if i % 3 == 0 {
                    t.insert_moved(Table::DocMedia, &id, created, fields(row))?;
                } else {
                    t.conn().execute(
                        "insert into importedRows(id,tbl,created,doc,workspaceId) values(?1,'docMedia',?2,?3,?4)",
                        params![id, created, row.to_string(), w.ws],
                    )?;
                }
                ids.push(id);
            }
            Ok(ids)
        })
        .unwrap();
    let mut got = Vec::new();
    let mut cursor: Option<String> = None;
    for size in [200, 200, 50] {
        let p = page(&w, &w.owner, "docMedia", cursor.as_deref());
        assert_eq!(p["rows"].as_array().unwrap().len(), size);
        got.extend(p["rows"].as_array().unwrap().iter().map(|r| r["_id"].as_str().unwrap().to_owned()));
        cursor = p["cursor"].as_str().map(str::to_owned);
    }
    assert_eq!(cursor, None);
    assert_eq!(got, expected);
}

// u02 T1: the way down to every table, as TS hopsFrom finds it (exportWalk.ts:69): the u02 review recomputed both
// searches from the two maps and the two index lists. A reordered purge link must not change the route, and so the
// `sees` checks on the way.
#[test]
fn every_table_is_reached_by_the_typescript_route() {
    type Route = (&'static str, &'static str, &'static [(&'static str, &'static str, Option<&'static str>)]);
    let routes: &[Route] = &[
        ("workspaces", "apiKeys", &[("apiKeys", "by_workspaceId", None)]),
        ("workspaces", "roomCodes", &[("roomCodes", "by_workspaceId", None)]),
        ("workspaces", "grants", &[("grants", "by_workspaceId_and_projectId", Some("projectId"))]),
        ("workspaces", "members", &[("members", "by_workspaceId_and_kind", Some("kind"))]),
        ("workspaces", "projects", &[("projects", "by_workspaceId_and_order", Some("order"))]),
        (
            "workspaces",
            "folders",
            &[
                ("projects", "by_workspaceId_and_order", Some("order")),
                ("folders", "by_workspaceId_and_projectId_and_order", Some("order")),
            ],
        ),
        ("workspaces", "channels", &[("channels", "by_workspaceId_and_projectId", Some("projectId"))]),
        ("workspaces", "messages", &[("messages", "by_workspaceId", None)]),
        ("workspaces", "issues", &[("issues", "by_workspaceId", None)]),
        (
            "workspaces",
            "issueDescriptions",
            &[("issues", "by_workspaceId", None), ("issueDescriptions", "by_issueId_and_revision", Some("revision"))],
        ),
        ("workspaces", "issueActivity", &[("issues", "by_workspaceId", None), ("issueActivity", "by_issueId", None)]),
        ("workspaces", "issueMedia", &[("issues", "by_workspaceId", None), ("issueMedia", "by_issueId", None)]),
        (
            "workspaces",
            "reviews",
            &[("issues", "by_workspaceId", None), ("reviews", "by_issueId_and_round", Some("round"))],
        ),
        ("workspaces", "issueMoves", &[("issues", "by_workspaceId", None), ("issueMoves", "by_issueId", None)]),
        (
            "workspaces",
            "retiredKeys",
            &[
                ("projects", "by_workspaceId_and_order", Some("order")),
                ("retiredKeys", "by_projectId_and_key", Some("key")),
            ],
        ),
        (
            "workspaces",
            "sites",
            &[("projects", "by_workspaceId_and_order", Some("order")), ("sites", "by_projectId", None)],
        ),
        ("workspaces", "pins", &[("issues", "by_workspaceId", None), ("pins", "by_issueId", None)]),
        ("workspaces", "githubInstallations", &[("githubInstallations", "by_workspaceId", None)]),
        (
            "workspaces",
            "githubRepos",
            &[("projects", "by_workspaceId_and_order", Some("order")), ("githubRepos", "by_projectId", None)],
        ),
        ("workspaces", "workingRules", &[("workingRules", "by_workspaceId_and_projectId", Some("projectId"))]),
        (
            "workspaces",
            "releaseFeeds",
            &[
                ("projects", "by_workspaceId_and_order", Some("order")),
                ("releaseFeeds", "by_projectId_and_productId", Some("productId")),
            ],
        ),
        ("workspaces", "githubLinks", &[("issues", "by_workspaceId", None), ("githubLinks", "by_issueId", None)]),
        (
            "workspaces",
            "changelogEntries",
            &[
                ("projects", "by_workspaceId_and_order", Some("order")),
                ("changelogEntries", "by_projectId_and_publishedAt", Some("publishedAt")),
            ],
        ),
        (
            "workspaces",
            "whatsTrueLinks",
            &[("projects", "by_workspaceId_and_order", Some("order")), ("whatsTrueLinks", "by_projectId", None)],
        ),
        ("workspaces", "docs", &[("docs", "by_workspaceId", None)]),
        (
            "workspaces",
            "docRevisions",
            &[("docs", "by_workspaceId", None), ("docRevisions", "by_docId_and_revision", Some("revision"))],
        ),
        ("workspaces", "docLinks", &[("docs", "by_workspaceId", None), ("docLinks", "by_fromId", None)]),
        ("workspaces", "docMedia", &[("docMedia", "by_workspaceId", None)]),
        ("workspaces", "databases", &[("databases", "by_workspaceId", None)]),
        (
            "workspaces",
            "databaseRows",
            &[("databases", "by_workspaceId", None), ("databaseRows", "by_databaseId", None)],
        ),
        (
            "workspaces",
            "databaseComments",
            &[
                ("databases", "by_workspaceId", None),
                ("databaseRows", "by_databaseId", None),
                ("databaseComments", "by_rowId", None),
            ],
        ),
        (
            "workspaces",
            "databaseRelationEdges",
            &[
                ("databases", "by_workspaceId", None),
                ("databaseRows", "by_databaseId", None),
                ("databaseRelationEdges", "by_sourceId_and_propertyId", Some("propertyId")),
            ],
        ),
        (
            "workspaces",
            "databaseViews",
            &[("databases", "by_workspaceId", None), ("databaseViews", "by_databaseId", None)],
        ),
        (
            "workspaces",
            "databaseForms",
            &[("databases", "by_workspaceId", None), ("databaseForms", "by_databaseId", None)],
        ),
        (
            "workspaces",
            "databaseTemplates",
            &[("databases", "by_workspaceId", None), ("databaseTemplates", "by_databaseId", None)],
        ),
        (
            "workspaces",
            "databaseChanges",
            &[("databases", "by_workspaceId", None), ("databaseChanges", "by_databaseId_and_batchId", Some("batchId"))],
        ),
        ("workspaces", "boards", &[("boards", "by_workspaceId", None)]),
        ("workspaces", "boardOps", &[("boards", "by_workspaceId", None), ("boardOps", "by_boardId", None)]),
        ("workspaces", "boardComments", &[("boards", "by_workspaceId", None), ("boardComments", "by_boardId", None)]),
        (
            "workspaces",
            "boardMedia",
            &[("boards", "by_workspaceId", None), ("boardMedia", "by_boardId_and_name", Some("name"))],
        ),
        ("workspaces", "runs", &[("runs", "by_workspaceId_and_status", Some("status"))]),
        ("users", "historySessions", &[("historySessions", "by_userId_and_endedAt", Some("endedAt"))]),
        (
            "users",
            "historyMessages",
            &[
                ("historySessions", "by_userId_and_endedAt", Some("endedAt")),
                ("historyMessages", "by_sessionId_and_seq", Some("seq")),
            ],
        ),
        (
            "users",
            "historyItems",
            &[("historySessions", "by_userId_and_endedAt", Some("endedAt")), ("historyItems", "by_sessionId", None)],
        ),
    ];
    for &(root, table, route) in routes {
        let hops = export_map::hops_from(root, table).unwrap().unwrap();
        assert_eq!(hops.iter().map(|h| (h.table, h.index, h.extra)).collect::<Vec<_>>(), route, "{root} to {table}");
    }
    let workspace: BTreeSet<_> = routes.iter().filter(|r| r.0 == "workspaces").map(|r| r.1).collect();
    assert_eq!(workspace, tables_for(false).into_iter().filter(|t| *t != "workspaces").collect());
}

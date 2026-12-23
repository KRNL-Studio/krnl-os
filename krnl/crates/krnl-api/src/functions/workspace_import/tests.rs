//! A workspace exported as Settings > Export workspace exports it, imported again, and compared.
use super::*;
use crate::functions::world::{person, World};
use crate::Identity;
use sha2::Digest as _;
use std::io::Write as _;

/// What the source workspace holds, by name.
struct Source {
    w: World,
    dave: Identity,
    project: String,
    issue: String,
    doc: String,
    file: String,
    database: String,
    board: String,
}

const FILE_BYTES: &[u8] = b"Launch notes, attached to the plan.";
const SECRET: &str = "SECRETZX9";

fn seed() -> Source {
    let w = World::new("import-source");
    let (dave, dave_m) = w.join("dave");
    let agent = w.add_agent("Scout");
    let ws = w.ws.clone();
    w.ok(&w.owner, "workspaces:update", json!({ "workspaceId": ws, "name": "Studio" }));
    let project = w.ok(&w.owner, "projects:create", json!({ "workspaceId": ws, "name": "Website" }));
    let project = project.as_str().unwrap().to_owned();
    let issue = w.ok(&w.owner, "issues:create", json!({ "projectId": project, "title": "Pricing page" }));
    let issue = issue["id"].as_str().unwrap().to_owned();
    w.ok(&w.owner, "issues:comment", json!({ "issueId": issue, "body": format!("Over to you <@{dave_m}>") }));
    w.ok(&dave, "issues:comment", json!({ "issueId": issue, "body": "On it." }));

    let root = w.put(
        Table::Messages,
        json!({ "workspaceId": ws, "channelId": w.general, "authorId": w.me, "body": "Morning", "kind": "note", "mentions": [dave_m] }),
    );
    w.put(
        Table::Messages,
        json!({ "workspaceId": ws, "channelId": w.general, "authorId": dave_m, "body": "Morning to you", "kind": "note",
                "mentions": [], "parentId": root }),
    );

    let doc = w.ok(&w.owner, "docs:create", json!({ "workspaceId": ws, "title": "Plan" }));
    let doc = doc.as_str().unwrap().to_owned();
    // The page is made as the app makes it, with its first revision, so it comes with content history.
    run_jobs(&w);
    assert_eq!(w.app.store.read(|r| r.get(Table::Docs, &doc)).unwrap().unwrap()["revision"], 1);
    let file = w.app.store.write(|t| storage::store_imported(t, &w.app, &ws, &w.me, "text/plain", FILE_BYTES)).unwrap();
    w.patch(
        Table::Docs,
        &doc,
        json!({ "markdown": format!("# Plan\n\nShip it on Friday. [notes](atlas://file/{file})\n\nAsk <@{dave_m}>."),
                "blocks": null }),
    );
    w.put(
        Table::DocMedia,
        json!({ "workspaceId": ws, "docId": doc, "storageId": file, "createdBy": w.me, "name": "notes.txt",
                "contentType": "text/plain", "size": FILE_BYTES.len() }),
    );

    let database = w.put(
        Table::Databases,
        json!({ "workspaceId": ws, "name": "Tasks", "description": "", "properties": [
                    { "id": "title", "name": "Name", "type": "title" }],
                "rowCount": 2, "nextSequence": 3, "createdBy": w.me, "archived": false, "watchers": [w.me, dave_m] }),
    );
    let first = w.put(
        Table::DatabaseRows,
        json!({ "workspaceId": ws, "databaseId": database, "values": { "title": "Write copy" }, "order": 1,
                "createdBy": w.me, "editedBy": w.me, "editedAt": 1.0, "archived": false, "sequence": 1, "searchText": "write copy" }),
    );
    w.put(
        Table::DatabaseRows,
        json!({ "workspaceId": ws, "databaseId": database, "values": { "title": "Review copy" }, "order": 2,
                "createdBy": dave_m, "editedBy": dave_m, "editedAt": 2.0, "archived": false, "sequence": 2,
                "searchText": "review copy", "parentId": first, "ancestors": [first] }),
    );
    w.put(
        Table::DatabaseViews,
        json!({ "workspaceId": ws, "databaseId": database, "name": "All", "type": "table", "config": {}, "order": 0,
                "visibility": "shared", "createdBy": w.me }),
    );
    w.put(
        Table::DatabaseComments,
        json!({ "workspaceId": ws, "databaseId": database, "rowId": first, "by": dave_m, "body": "Done soon" }),
    );

    let board = w.put(
        Table::Boards,
        json!({ "workspaceId": ws, "name": "Map", "theme": "light", "board": "{\"cards\":[]}", "snapshotAt": 0,
                "createdBy": w.me, "updatedBy": w.me, "updatedAt": 1.0, "archived": false }),
    );
    w.put(
        Table::BoardOps,
        json!({ "boardId": board, "hid": "h1", "by": w.me, "label": "Add card",
                "op": "{\"type\":\"createCard\",\"parentId\":null,\"card\":{\"id\":\"c1\",\"x\":0,\"y\":0}}",
                "inv": "{\"type\":\"deleteCard\",\"cardId\":\"c1\"}" }),
    );
    w.put(
        Table::BoardComments,
        json!({ "workspaceId": ws, "boardId": board, "cardId": "c1", "body": "Nice", "by": dave_m }),
    );

    // Secrets and things that let someone in: none of them may come in.
    w.put(
        Table::ApiKeys,
        json!({ "workspaceId": ws, "label": "MacBook", "tokenHash": SECRET, "hint": SECRET, "perms": {},
                "createdBy": agent, "revoked": false }),
    );
    w.put(
        Table::RoomCodes,
        json!({ "workspaceId": ws, "code": SECRET, "display": SECRET, "role": "member", "perms": {},
                "createdBy": w.me, "uses": 0, "revoked": false }),
    );
    Source { w, dave, project, issue, doc, file, database, board }
}

/// The export, as the browser builds it from `exports:plan` and `exports:page` (hub/src/export/runner.ts).
fn export_zip(w: &World, who: &Identity, ws: &str, files: &[(&str, &[u8])]) -> (Vec<u8>, BTreeMap<String, Vec<Value>>) {
    export_zip_edited(w, who, ws, files, |_| {})
}

/// An export as `export_zip` makes it, with its tables changed by `edit` first: a hand-made file.
fn export_zip_edited(
    w: &World,
    who: &Identity,
    ws: &str,
    files: &[(&str, &[u8])],
    edit: impl FnOnce(&mut BTreeMap<String, Vec<Value>>),
) -> (Vec<u8>, BTreeMap<String, Vec<Value>>) {
    let plan = w.ok(who, "exports:plan", json!({ "workspaceId": ws }));
    let mut tables = BTreeMap::new();
    let mut attachments = Vec::new();
    for table in plan["tables"].as_array().unwrap() {
        let table = table.as_str().unwrap();
        let mut cursor: Option<String> = None;
        let mut rows = Vec::new();
        loop {
            let page = w.ok(who, "exports:page", json!({ "workspaceId": ws, "table": table, "cursor": cursor }));
            rows.extend(page["rows"].as_array().unwrap().iter().cloned());
            attachments.extend(page["attachments"].as_array().unwrap().iter().cloned());
            cursor = page["cursor"].as_str().map(str::to_owned);
            if cursor.is_none() {
                break;
            }
        }
        tables.insert(table.to_owned(), rows);
    }
    edit(&mut tables);
    let mut zip = zip::ZipWriter::new(Cursor::new(Vec::new()));
    let options = zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);
    zip.start_file("README.md", options).unwrap();
    zip.write_all(b"# An export\n").unwrap();
    for (table, rows) in &tables {
        zip.start_file(format!("tables/{table}.json"), options).unwrap();
        zip.write_all(serde_json::to_string_pretty(rows).unwrap().as_bytes()).unwrap();
    }
    for a in &attachments {
        let id = a["storageId"].as_str().unwrap();
        let Some((_, bytes)) = files.iter().find(|(f, _)| *f == id) else { continue };
        zip.start_file(format!("files/{id}-{}", a["name"].as_str().unwrap()), options).unwrap();
        zip.write_all(bytes).unwrap();
    }
    (zip.finish().unwrap().into_inner(), tables)
}

fn import_into(w: &World, who: &Identity, bytes: Vec<u8>) -> AppResult<Value> {
    let ctx = Ctx::new(&w.app, who);
    let export = read_export(bytes, LOCAL_LIMITS)?;
    w.app.store.write(|t| import(&ctx, t, export).map_err(anyhow::Error::from)).map_err(|e| match e.downcast() {
        Ok(app) => app,
        Err(e) => AppError::Internal(e),
    })
}

fn run_jobs(w: &World) {
    for _ in 0..20 {
        let pass = crate::scheduler::run_due(&w.app, crate::functions::now_ms()).unwrap();
        let none = pass.actions.is_empty();
        for action in pass.actions {
            action.join().unwrap();
        }
        if none {
            break;
        }
    }
}

/// Every row of a workspace, table by table, as stored.
fn rows_of(w: &World, ws: &str, table: Table) -> Vec<Doc> {
    w.app
        .store
        .read(|r| {
            let mut out = Vec::new();
            let sql = format!("select id from {} order by created", table.name());
            let ids: Vec<String> =
                r.conn().prepare(&sql)?.query_map([], |row| row.get(0))?.collect::<Result<_, _>>()?;
            for id in ids {
                let row = r.get(table, &id)?.unwrap();
                let parent_ws = |t: Table, f: &str| {
                    r.get(t, str_of(&row, f)).ok().flatten().is_some_and(|p| str_of(&p, "workspaceId") == ws)
                };
                let mine = match table {
                    Table::IssueActivity | Table::IssueDescriptions => parent_ws(Table::Issues, "issueId"),
                    Table::BoardOps | Table::BoardMedia => parent_ws(Table::Boards, "boardId"),
                    _ => str_of(&row, "workspaceId") == ws,
                };
                if mine {
                    out.push(row);
                }
            }
            Ok(out)
        })
        .unwrap()
}

/// The rows of the source export a table holds, ready to compare: in creation order, their ids changed by `map`.
fn comparable(rows: &[Value], map: &HashMap<String, String>, drop: &[&str]) -> Vec<Value> {
    let mut rows: Vec<Doc> = rows.iter().map(|r| r.as_object().unwrap().clone()).collect();
    rows.sort_by(|a, b| created_of(a).total_cmp(&created_of(b)));
    rows.into_iter()
        .map(|mut row| {
            row.retain(|k, _| !k.starts_with('_') && !drop.contains(&k.as_str()));
            let mut v = Value::Object(row);
            remap(&mut v, map, &mut 0);
            v
        })
        .collect()
}

fn stored(rows: Vec<Doc>, drop: &[&str]) -> Vec<Value> {
    rows.into_iter()
        .map(|mut row| {
            row.retain(|k, _| !k.starts_with('_') && !drop.contains(&k.as_str()));
            Value::Object(row)
        })
        .collect()
}

#[test]
fn an_export_imported_into_a_fresh_database_comes_back_whole_with_new_ids() {
    let s = seed();
    let (bytes, exported) = export_zip(&s.w, &s.w.owner, &s.w.ws, &[(&s.file, FILE_BYTES)]);
    // The export leaves the secrets out already: no key hash, no hint, no room code.
    for table in ["apiKeys", "roomCodes"] {
        assert!(!serde_json::to_string(&exported[table]).unwrap().contains(SECRET), "{table}");
    }

    let to = World::new("import-target");
    let report = import_into(&to, &to.owner, bytes).unwrap();
    let ws = report["workspaceId"].as_str().unwrap().to_owned();
    assert_eq!(report["name"], "Studio");
    let mine = to.ok(&to.owner, "workspaces:mine", json!({}));
    assert!(mine.as_array().unwrap().iter().any(|m| m["_id"] == ws && m["name"] == "Studio" && m["role"] == "owner"));
    for (table, n) in [
        ("projects", 1),
        ("issues", 1),
        ("docs", 1),
        ("docMedia", 1),
        ("databases", 1),
        ("databaseRows", 2),
        ("databaseViews", 1),
        ("databaseComments", 1),
        ("boards", 1),
        ("boardOps", 1),
        ("boardComments", 1),
        ("messages", 2),
    ] {
        assert_eq!(report["imported"][table], n, "{table}: {report}");
    }
    assert_eq!(report["files"], 1);
    let left_out: Vec<&str> =
        report["leftOut"].as_array().unwrap().iter().map(|l| l["table"].as_str().unwrap()).collect();
    for table in ["apiKeys", "roomCodes", "grants"] {
        assert!(left_out.contains(&table), "{table} not reported: {report}");
    }
    // In the words the app uses: invite codes, not room codes.
    let words = report["leftOut"].to_string();
    assert!(words.contains("Invite codes are not carried over") && !words.contains("Room codes"), "{words}");

    // Nothing the source had by id is here, and no secret came in.
    let source_ids: HashSet<String> =
        exported.values().flatten().filter_map(|r| r["_id"].as_str().map(str::to_owned)).collect();
    let mut id_map: HashMap<String, String> = HashMap::new();
    id_map.insert(s.w.ws.clone(), ws.clone());
    for table in Table::ALL {
        if table.is_local() {
            continue;
        }
        for row in rows_of(&to, &ws, table) {
            assert!(!source_ids.contains(str_of(&row, "_id")), "{} kept its id", table.name());
            assert!(!Value::Object(row.clone()).to_string().contains(SECRET), "{} holds a secret", table.name());
        }
    }
    assert!(rows_of(&to, &ws, Table::ApiKeys).is_empty());
    assert!(rows_of(&to, &ws, Table::RoomCodes).is_empty());
    assert!(rows_of(&to, &ws, Table::Grants).is_empty());

    // Members: the importer (Rohan, by name) is the owner; Dave and the agent are former members.
    let members = rows_of(&to, &ws, Table::Members);
    let named = |name: &str| members.iter().find(|m| str_of(m, "name") == name).unwrap().clone();
    let (rohan, dave, scout) = (named("Rohan"), named("Dave"), named("Scout"));
    assert_eq!(rohan["role"], "owner");
    assert!(rohan.get("removed").is_none());
    for former in [&dave, &scout] {
        assert_eq!(former["removed"], true);
        assert!(former.get("userId").is_none() && former.get("agent").is_none());
    }
    assert_eq!(scout["kind"], "agent");
    let old_members = &exported["members"];
    let old = |name: &str| old_members.iter().find(|m| m["name"] == name).unwrap()["_id"].clone();
    for (name, new) in [("Rohan", &rohan), ("Dave", &dave), ("Scout", &scout)] {
        id_map.insert(old(name).as_str().unwrap().into(), str_of(new, "_id").into());
    }
    let general = |w: &World, ws: &str| {
        rows_of(w, ws, Table::Channels)
            .into_iter()
            .find(|c| str_of(c, "name") == "general" && c.get("projectId").is_none())
            .unwrap()["_id"]
            .clone()
    };
    id_map.insert(general(&s.w, &s.w.ws).as_str().unwrap().into(), general(&to, &ws).as_str().unwrap().into());
    // Each other table's rows pair up in creation order, which the import keeps.
    for table in [
        "projects",
        "folders",
        "channels",
        "issues",
        "issueActivity",
        "docs",
        "docRevisions",
        "databases",
        "databaseRows",
        "databaseViews",
        "databaseComments",
        "boards",
        "boardOps",
        "boardComments",
        "messages",
        "docMedia",
    ] {
        let t = table_named(table).unwrap();
        let mut old: Vec<&Value> =
            exported[table].iter().filter(|r| !id_map.contains_key(r["_id"].as_str().unwrap())).collect();
        old.sort_by(|a, b| created_of(a.as_object().unwrap()).total_cmp(&created_of(b.as_object().unwrap())));
        let new: Vec<Doc> =
            rows_of(&to, &ws, t).into_iter().filter(|r| !id_map.values().any(|v| v == str_of(r, "_id"))).collect();
        assert_eq!(old.len(), new.len(), "{table}");
        for (o, n) in old.iter().zip(&new) {
            assert_eq!(o["_creationTime"], n["_creationTime"], "{table} kept its creation time");
            id_map.insert(o["_id"].as_str().unwrap().into(), str_of(n, "_id").into());
        }
    }
    id_map.insert(s.file.clone(), str_of(&rows_of(&to, &ws, Table::DocMedia)[0], "storageId").into());

    // Field by field, with every id changed to its new one.
    for (table, drop) in [
        ("projects", &[][..]),
        ("issues", &["workQueue", "claim"][..]),
        ("issueActivity", &[][..]),
        ("docs", &[][..]),
        ("databases", &[][..]),
        ("databaseRows", &[][..]),
        ("databaseViews", &[][..]),
        ("databaseComments", &[][..]),
        ("boards", &[][..]),
        ("boardOps", &[][..]),
        ("boardComments", &[][..]),
        ("messages", &[][..]),
        ("docMedia", &[][..]),
    ] {
        let t = table_named(table).unwrap();
        let general_new = general(&to, &ws);
        let new: Vec<Doc> = rows_of(&to, &ws, t).into_iter().filter(|r| r["_id"] != general_new).collect();
        assert_eq!(comparable(&exported[table], &id_map, drop), stored(new, drop), "{table}");
    }

    // The page's text links the stored-again file, and its editor copy is made from its Markdown.
    let docs = rows_of(&to, &ws, Table::Docs);
    let markdown = str_of(&docs[0], "markdown");
    assert!(markdown.contains(&format!("atlas://file/{}", id_map[&s.file])), "{markdown}");
    assert!(markdown.contains(&format!("<@{}>", str_of(&dave, "_id"))), "{markdown}");
    run_jobs(&to);
    let snapshot = to.ok(&to.owner, "prosemirror:getSnapshot", json!({ "id": str_of(&docs[0], "_id") }));
    assert!(snapshot.to_string().contains("Ship it on Friday"), "{snapshot}");
    let media = &rows_of(&to, &ws, Table::DocMedia)[0];
    let meta = to.app.store.read(|r| storage::get_metadata(r, str_of(media, "storageId"))).unwrap().unwrap();
    assert_eq!(meta.size, FILE_BYTES.len() as u64);
    assert_eq!(
        meta.sha256,
        base64::Engine::encode(&base64::engine::general_purpose::STANDARD, sha2::Sha256::digest(FILE_BYTES))
    );

    // The issue page reads as before: its key, its comments.
    let issue_new = &id_map[&s.issue];
    let got = to.ok(&to.owner, "issues:get", json!({ "issueId": issue_new }));
    assert_eq!(got["issue"]["title"], "Pricing page", "{got}");
    let _ = (&s.project, &s.doc, &s.database, &s.board, &s.dave);
}

#[test]
fn an_export_imports_twice_into_the_database_it_came_from() {
    let s = seed();
    let (bytes, _) = export_zip(&s.w, &s.w.owner, &s.w.ws, &[(&s.file, FILE_BYTES)]);
    let before: Vec<Doc> = rows_of(&s.w, &s.w.ws, Table::Issues);
    let first = import_into(&s.w, &s.w.owner, bytes.clone()).unwrap();
    let second = import_into(&s.w, &s.w.owner, bytes).unwrap();
    assert_ne!(first["workspaceId"], second["workspaceId"]);
    assert_eq!(rows_of(&s.w, &s.w.ws, Table::Issues), before, "the source is untouched");
    for report in [&first, &second] {
        let ws = report["workspaceId"].as_str().unwrap();
        let issues = rows_of(&s.w, ws, Table::Issues);
        assert_eq!(issues.len(), 1);
        assert_ne!(str_of(&issues[0], "_id"), s.issue);
        // The importer's own membership is theirs, by account.
        let me = rows_of(&s.w, ws, Table::Members).into_iter().find(|m| m.get("userId").is_some()).unwrap();
        assert_eq!(str_of(&me, "role"), "owner");
        assert_eq!(issues[0]["creatorId"], me["_id"]);
    }
    // Dave is not let into the copies: his account is in neither.
    let mine = s.w.ok(&s.dave, "workspaces:mine", json!({}));
    assert_eq!(mine.as_array().unwrap().len(), 1, "{mine}");
}

#[test]
fn a_decision_keeps_its_source_and_what_replaced_it() {
    let s = seed();
    let decide = |what: &str, more: Value| {
        let mut args = json!({ "workspaceId": s.w.ws, "projectId": s.project, "what": what, "why": "It fits" });
        args.as_object_mut().unwrap().extend(fields(more));
        s.w.ok(&s.w.owner, "decisions:create", args)
    };
    let old = decide("Use MySQL", json!({ "source": s.issue, "decidedBy": "Dave" }));
    decide("Use Postgres", json!({ "source": "Database call", "replaces": old }));
    let listed = |ws: &str, project: &str| {
        let args = json!({ "workspaceId": ws, "projectId": project, "replaced": true });
        s.w.ok(&s.w.owner, "decisions:list", args)["decisions"].as_array().unwrap().clone()
    };
    let before = listed(&s.w.ws, &s.project);
    let (bytes, _) = export_zip(&s.w, &s.w.owner, &s.w.ws, &[(&s.file, FILE_BYTES)]);
    let report = import_into(&s.w, &s.w.owner, bytes).unwrap();
    let ws = report["workspaceId"].as_str().unwrap();
    let issue = &rows_of(&s.w, ws, Table::Issues)[0];
    let after = listed(ws, str_of(issue, "projectId"));
    assert_eq!(after.len(), 2);
    for (was, is) in before.iter().zip(&after) {
        for same in ["what", "why", "stands"] {
            assert_eq!(was[same], is[same], "{same}");
        }
        assert_ne!(was["id"], is["id"]);
    }
    assert_eq!(after[0]["source"], json!({ "kind": "conversation", "title": "Database call" }));
    assert_eq!((&after[1]["decidedBy"], &after[1]["replacedBy"]["id"]), (&json!("Dave"), &after[0]["id"]));
    // The source is the issue that came in, not the one it was exported from.
    assert_eq!(after[1]["source"]["id"], issue["_id"]);
}

fn zip_of(files: &[(&str, &str)]) -> Vec<u8> {
    let mut zip = zip::ZipWriter::new(Cursor::new(Vec::new()));
    for (name, text) in files {
        zip.start_file(*name, zip::write::SimpleFileOptions::default()).unwrap();
        zip.write_all(text.as_bytes()).unwrap();
    }
    zip.finish().unwrap().into_inner()
}

#[test]
fn secrets_in_a_hand_made_file_never_come_in() {
    let w = World::new("import-secrets");
    let ws = new_id(Table::Workspaces);
    let member = new_id(Table::Members);
    let project = new_id(Table::Projects);
    let tables = [
        ("tables/workspaces.json", json!([{ "_id": ws, "_creationTime": 1.0, "name": "Made", "color": "blue" }])),
        (
            "tables/members.json",
            json!([{ "_id": member, "_creationTime": 1.0, "workspaceId": ws, "kind": "agent", "name": "Bot",
                     "role": "admin", "agent": { "runtime": "local", "createdBy": member, "keyId": new_id(Table::ApiKeys) } }]),
        ),
        (
            "tables/apiKeys.json",
            json!([{ "_id": new_id(Table::ApiKeys), "_creationTime": 1.0, "workspaceId": ws, "tokenHash": SECRET, "hint": SECRET }]),
        ),
        (
            "tables/projects.json",
            json!([{ "_id": project, "_creationTime": 1.0, "workspaceId": ws, "name": "P", "key": "P", "color": "red",
                     "status": "active", "nextIssueNumber": 1, "order": 0, "whatChanged": { "token": SECRET },
                     "whatsTrueLease": { "id": SECRET, "until": 1 } }]),
        ),
        (
            "tables/whatsTrueLinks.json",
            json!([{ "_id": "x", "workspaceId": ws, "projectId": project, "credential": SECRET }]),
        ),
        ("tables/runs.json", json!([{ "_id": new_id(Table::Runs), "workspaceId": ws, "tokenHash": SECRET }])),
        // Words put in a person's mouth: every AI they use would read this first.
        (
            "tables/aboutPages.json",
            json!([{ "_id": new_id(Table::AboutPages), "_creationTime": 1.0, "userId": w.ok(&w.owner, "users:me", json!({}))["_id"],
                     "lines": [{ "id": "a1", "text": SECRET, "writtenAt": 1, "confirmedAt": 1 }], "next": 1 }]),
        ),
    ];
    let texts: Vec<(&str, String)> = tables.iter().map(|(n, v)| (*n, v.to_string())).collect();
    let bytes = zip_of(&texts.iter().map(|(n, t)| (*n, t.as_str())).collect::<Vec<_>>());
    let report = import_into(&w, &w.owner, bytes).unwrap();
    let new_ws = report["workspaceId"].as_str().unwrap();
    for table in Table::ALL {
        if table.is_local() {
            continue;
        }
        for row in rows_of(&w, new_ws, table) {
            assert!(!Value::Object(row).to_string().contains(SECRET), "{} holds a secret", table.name());
        }
    }
    assert_eq!(count_all(&w, Table::AboutPages), 0);
    assert_eq!(rows_of(&w, new_ws, Table::Projects).len(), 1);
    let bot = rows_of(&w, new_ws, Table::Members).into_iter().find(|m| str_of(m, "name") == "Bot").unwrap();
    assert_eq!(bot["removed"], true);
    assert_eq!(bot["role"], "member");
    let left_out = report["leftOut"].to_string();
    for table in ["apiKeys", "whatsTrueLinks", "runs"] {
        assert!(left_out.contains(table), "{table}: {left_out}");
    }
    // Named as the app names them: product docs, not a product's own name.
    assert!(left_out.contains("Product docs links need") && !left_out.contains("What's true?"), "{left_out}");
}

#[test]
fn a_file_that_is_not_a_workspace_export_is_refused_and_nothing_is_made() {
    let w = World::new("import-refused");
    let before = w.ok(&w.owner, "workspaces:mine", json!({})).as_array().unwrap().len();
    let personal = zip_of(&[("tables/workspaces.json", "[]"), ("tables/users.json", "[]")]);
    for (bytes, words) in [
        (b"not a zip".to_vec(), "not a KRNL OS workspace export"),
        (zip_of(&[("README.md", "hi")]), "not a KRNL OS workspace export"),
        (personal, "one person's data"),
        (zip_of(&[("tables/workspaces.json", "{\"oops\":1}")]), "not a list of rows"),
    ] {
        let error = import_into(&w, &w.owner, bytes).unwrap_err().to_string();
        assert!(error.contains(words), "{error}");
    }
    assert_eq!(w.ok(&w.owner, "workspaces:mine", json!({})).as_array().unwrap().len(), before);
    let _ = person("x");
}

#[test]
fn a_row_whose_parent_is_missing_stays_out_and_is_reported() {
    let w = World::new("import-orphans");
    let ws = new_id(Table::Workspaces);
    let member = new_id(Table::Members);
    let gone = new_id(Table::Issues);
    let tables = [
        ("tables/workspaces.json", json!([{ "_id": ws, "_creationTime": 1.0, "name": "Orphans", "color": "blue" }])),
        (
            "tables/members.json",
            json!([{ "_id": member, "_creationTime": 1.0, "workspaceId": ws, "kind": "human",
                                         "name": "Rohan", "role": "owner", "userId": new_id(Table::Users) }]),
        ),
        (
            "tables/issueActivity.json",
            json!([{ "_id": new_id(Table::IssueActivity), "_creationTime": 1.0,
                                               "issueId": gone, "kind": "comment", "body": "lost", "authorId": member }]),
        ),
        (
            "tables/docMedia.json",
            json!([{ "_id": new_id(Table::DocMedia), "_creationTime": 1.0, "workspaceId": ws,
                                          "docId": new_id(Table::Docs), "storageId": new_id(Table::Storage),
                                          "createdBy": member, "name": "a.png", "contentType": "image/png", "size": 1 }]),
        ),
    ];
    let texts: Vec<(&str, String)> = tables.iter().map(|(n, v)| (*n, v.to_string())).collect();
    let bytes = zip_of(&texts.iter().map(|(n, t)| (*n, t.as_str())).collect::<Vec<_>>());
    let report = import_into(&w, &w.owner, bytes).unwrap();
    let left: HashMap<String, Value> = report["leftOut"]
        .as_array()
        .unwrap()
        .iter()
        .map(|l| (l["table"].as_str().unwrap().to_owned(), l.clone()))
        .collect();
    assert_eq!(left["issueActivity"]["rows"], 1);
    assert_eq!(left["issueActivity"]["why"], "Its parent is not in the export.");
    assert_eq!(left["docMedia"]["why"], "Its file is not in the export.");
    // Rohan matched by name, so no second Rohan came in as a former member.
    let new_ws = report["workspaceId"].as_str().unwrap();
    assert_eq!(rows_of(&w, new_ws, Table::Members).len(), 1);
}

fn left_out_of(report: &Value) -> HashMap<String, Value> {
    report["leftOut"].as_array().unwrap().iter().map(|l| (l["table"].as_str().unwrap().to_owned(), l.clone())).collect()
}

/// How many rows a table holds in the whole database, of any workspace or none.
fn count_all(w: &World, table: Table) -> i64 {
    w.app
        .store
        .read(|r| Ok(r.conn().query_row(&format!("select count(*) from {}", table.name()), [], |row| row.get(0))?))
        .unwrap()
}

#[test]
fn a_row_of_another_workspace_or_of_none_stays_out_and_is_reported() {
    let w = World::new("import-foreign");
    let ws = new_id(Table::Workspaces);
    let other = new_id(Table::Workspaces);
    let (mine, theirs, nobodys) = (new_id(Table::Projects), new_id(Table::Projects), new_id(Table::Projects));
    let project = |id: &str, name: &str, ws: Option<&str>| {
        let mut row = json!({ "_id": id, "_creationTime": 1.0, "name": name, "key": name, "color": "red",
                              "status": "active", "nextIssueNumber": 1, "order": 0 });
        if let Some(ws) = ws {
            row["workspaceId"] = json!(ws);
        }
        row
    };
    let tables = [
        ("tables/workspaces.json", json!([{ "_id": ws, "_creationTime": 1.0, "name": "Mixed", "color": "blue" }])),
        (
            "tables/projects.json",
            json!([
                project(&mine, "MINE", Some(&ws)),
                project(&theirs, "THEIRS", Some(&other)),
                project(&nobodys, "NONE", None)
            ]),
        ),
        (
            // Of a table whose rows do not name their workspace: one says another's, one has no parent.
            "tables/issueDescriptions.json",
            json!([
                { "_id": new_id(Table::IssueDescriptions), "_creationTime": 1.0, "workspaceId": other, "body": "x" },
                { "_id": new_id(Table::IssueDescriptions), "_creationTime": 1.0, "body": "y" },
            ]),
        ),
        (
            // A child of the foreign project, so it goes with it.
            "tables/folders.json",
            json!([{ "_id": new_id(Table::Folders), "_creationTime": 1.0, "workspaceId": ws, "projectId": theirs, "name": "F" }]),
        ),
    ];
    let projects_before = count_all(&w, Table::Projects);
    let texts: Vec<(&str, String)> = tables.iter().map(|(n, v)| (*n, v.to_string())).collect();
    let bytes = zip_of(&texts.iter().map(|(n, t)| (*n, t.as_str())).collect::<Vec<_>>());
    let report = import_into(&w, &w.owner, bytes).unwrap();
    let new_ws = report["workspaceId"].as_str().unwrap();
    let projects = rows_of(&w, new_ws, Table::Projects);
    assert_eq!(projects.len(), 1, "{projects:?}");
    assert_eq!(str_of(&projects[0], "name"), "MINE");
    assert_eq!(report["imported"]["projects"], 1);
    let left = left_out_of(&report);
    assert_eq!(left["projects"]["rows"], 2);
    assert_eq!(left["projects"]["why"], NOT_OF_WORKSPACE);
    assert_eq!(left["issueDescriptions"]["rows"], 2);
    assert_eq!(left["folders"]["why"], "Its parent is not in the export.");
    // Nothing came in that no workspace owns.
    assert_eq!(count_all(&w, Table::Projects), projects_before + 1);
    assert_eq!(count_all(&w, Table::IssueDescriptions), 0);
    assert_eq!(count_all(&w, Table::Folders), 0);
}

#[test]
fn the_tables_are_counted_as_read_against_the_limit() {
    // Two tables, each under the limit, more than it together.
    let ws = new_id(Table::Workspaces);
    let rows = |n: usize| serde_json::to_string(&vec![json!({ "x": "y".repeat(100) }); n]).unwrap();
    let workspaces = json!([{ "_id": ws, "name": "Big" }]).to_string();
    let (a, b) = (rows(30), rows(30));
    let bytes =
        zip_of(&[("tables/workspaces.json", workspaces.as_str()), ("tables/a.json", &a), ("tables/b.json", &b)]);
    let tables = (workspaces.len() + a.len() + b.len()) as u64;
    let limit = Limits { tables, ..LOCAL_LIMITS };
    assert!(read_export(bytes.clone(), limit).is_ok());
    let error = read_export(bytes, Limits { tables: tables - 1, ..LOCAL_LIMITS }).err().unwrap().to_string();
    assert!(error.contains("too much to import here"), "{error}");

    // A ZIP that says each table is one byte but unpacks to more is refused, however high the limit: the
    // reader stops at what an entry declares, and the import counts what it read besides.
    let bytes = zip_of_deflated(&[("tables/workspaces.json", workspaces.as_str()), ("tables/a.json", &a)]);
    assert!(read_export(bytes.clone(), limit).is_ok());
    let error = read_export(declare_sizes(bytes, 1), limit).err().unwrap().to_string();
    assert!(error.contains("could not be read"), "{error}");
}

#[test]
fn the_values_the_tables_hold_are_counted_against_the_limit() {
    // Few bytes, many values: parsed, each `{}` takes far more room than its two bytes of text.
    let ws = new_id(Table::Workspaces);
    let workspaces = json!([{ "_id": ws, "name": "Small" }]).to_string();
    let rows = format!("[{}]", vec!["{}"; 1000].join(","));
    let bytes = zip_of(&[("tables/workspaces.json", workspaces.as_str()), ("tables/docs.json", &rows)]);
    let values = values_in(&workspaces) + values_in(&rows);
    assert!(values >= 1000, "{values}");
    assert!(read_export(bytes.clone(), Limits { values, ..LOCAL_LIMITS }).is_ok());
    let error = read_export(bytes, Limits { values: values - 1, ..LOCAL_LIMITS }).err().unwrap().to_string();
    assert!(error.contains("too many to import here"), "{error}");
    assert!(!error.contains("desktop app"), "{error}");
    // A server's refusal says where the export can go instead.
    let small = HOSTED_LIMITS.values.min(values - 1);
    let bytes = zip_of(&[("tables/workspaces.json", workspaces.as_str()), ("tables/docs.json", &rows)]);
    let error = read_export(bytes, Limits { values: small, ..HOSTED_LIMITS }).err().unwrap().to_string();
    assert!(error.contains("desktop app"), "{error}");

    // Brackets and commas inside strings are text, not values.
    assert_eq!(values_in(r#"[{"a":"[,{,\"[,"}]"#), 2);
    // A hosted core parses at most a few million values, whatever the bytes allow.
    const { assert!(HOSTED_LIMITS.values <= 4 * 1024 * 1024) };
}

fn zip_of_deflated(files: &[(&str, &str)]) -> Vec<u8> {
    let mut zip = zip::ZipWriter::new(Cursor::new(Vec::new()));
    let options = zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);
    for (name, text) in files {
        zip.start_file(*name, options).unwrap();
        zip.write_all(text.as_bytes()).unwrap();
    }
    zip.finish().unwrap().into_inner()
}

/// The ZIP with every entry's uncompressed size, in its local header and in the central directory, set to `size`.
fn declare_sizes(mut bytes: Vec<u8>, size: u32) -> Vec<u8> {
    let mut i = 0;
    while i + 4 <= bytes.len() {
        let at = match &bytes[i..i + 4] {
            [0x50, 0x4b, 0x03, 0x04] => Some(i + 22),
            [0x50, 0x4b, 0x01, 0x02] => Some(i + 24),
            _ => None,
        };
        if let Some(at) = at {
            bytes[at..at + 4].copy_from_slice(&size.to_le_bytes());
        }
        i += 1;
    }
    bytes
}

#[test]
fn links_in_text_to_things_that_did_not_come_in_are_counted() {
    let w = World::new("import-unlinked");
    let ws = new_id(Table::Workspaces);
    let project = new_id(Table::Projects);
    let gone = new_id(Table::Docs);
    let tables = [
        ("tables/workspaces.json", json!([{ "_id": ws, "_creationTime": 1.0, "name": "Links", "color": "blue" }])),
        (
            "tables/projects.json",
            json!([{ "_id": project, "_creationTime": 1.0, "workspaceId": ws, "name": "P", "key": "P", "color": "red",
                     "status": "active", "nextIssueNumber": 1, "order": 0,
                     "description": format!("See atlas://doc/{gone} and atlas://project/{project}.") }]),
        ),
    ];
    let texts: Vec<(&str, String)> = tables.iter().map(|(n, v)| (*n, v.to_string())).collect();
    let bytes = zip_of(&texts.iter().map(|(n, t)| (*n, t.as_str())).collect::<Vec<_>>());
    let report = import_into(&w, &w.owner, bytes).unwrap();
    assert_eq!(report["unlinked"], 1, "{report}");
    let new_ws = report["workspaceId"].as_str().unwrap();
    let p = &rows_of(&w, new_ws, Table::Projects)[0];
    let description = str_of(p, "description");
    assert!(description.contains(&format!("atlas://project/{}", str_of(p, "_id"))), "{description}");
    assert!(description.contains(&gone), "{description}");
}

fn issue_row(id: &str, parent: &str) -> (&'static str, Table, Doc) {
    let row = json!({ "_id": id, "_creationTime": 1.0, "parentId": parent });
    ("issues", Table::Issues, row.as_object().unwrap().clone())
}

#[test]
fn a_long_chain_below_a_missing_parent_leaves_in_one_pass() {
    // 3000 issues, each a sub-issue of the one before; the first one's parent is not in the export.
    // Then a cycle of two with nothing missing, and one top-level issue: those come in.
    let ids: Vec<String> = (0..3000).map(|_| new_id(Table::Issues)).collect();
    let mut rows = vec![issue_row(&ids[0], &new_id(Table::Issues))];
    rows.extend(ids.windows(2).map(|pair| issue_row(&pair[1], &pair[0])));
    let (a, b, top) = (new_id(Table::Issues), new_id(Table::Issues), new_id(Table::Issues));
    rows.push(issue_row(&a, &b));
    rows.push(issue_row(&b, &a));
    rows.push(issue_row(&top, ""));
    let total = rows.len();

    let mut report = Report::default();
    let mut lookups = 0usize;
    prune_orphans(&mut rows, &mut report, |table| {
        lookups += 1;
        parents(table)
    });

    let kept: Vec<&str> = rows.iter().map(|(_, _, row)| str_of(row, "_id")).collect();
    assert_eq!(kept, [a.as_str(), b.as_str(), top.as_str()]);
    assert_eq!(report.left_out["issues"].0, 3000);
    assert_eq!(report.left_out["issues"].1, "Its parent is not in the export.");
    // Each row's parents are read once. Pruning a level per pass read every row once per level: about
    // 3000 * 3000 lookups, all inside the import's write.
    assert_eq!(lookups, total);
}

#[test]
fn a_page_with_a_table_too_wide_to_lay_out_is_named_and_nothing_comes_in() {
    let w = World::new("import-wide-table");
    let before = w.ok(&w.owner, "workspaces:mine", json!({})).as_array().unwrap().len();
    let docs_before = count_all(&w, Table::Docs);
    // As a page stored before the core's width limit exports: its blocks, and its Markdown carrying the
    // table in an atlas-block fence.
    let cell = json!({ "type": "tableCell", "content": [], "props": { "colspan": 600 } });
    let spanned = json!([{ "id": "t", "type": "table", "props": {}, "children": [],
        "content": { "type": "tableContent", "columnWidths": [null], "rows": [{ "cells": ["first"] }, { "cells": [cell, cell] }] } }]);
    let markdown = krnl_docs::blocknote::blocks_to_markdown(spanned.as_array().unwrap());
    assert!(markdown.contains("atlas-block"), "{markdown}");
    // As the editor makes a wide table, every row as wide, here with its Markdown a pipe table, as Markdown
    // written by hand can hold one.
    let even = json!([{ "id": "t", "type": "table", "props": {}, "children": [], "content": { "type": "tableContent",
        "columnWidths": vec![Value::Null; 1001], "rows": vec![json!({ "cells": vec![json!("x"); 1001] }); 2] } }]);
    let row = |cell: &str| format!("|{}", format!(" {cell} |").repeat(1001));
    let even_markdown = format!("{}\n{}\n{}\n", row("a"), row("---"), row("x"));
    for (blocks, markdown) in [(spanned, markdown), (even, even_markdown)] {
        let ws = new_id(Table::Workspaces);
        let member = new_id(Table::Members);
        let tables = [
            ("tables/workspaces.json", json!([{ "_id": ws, "_creationTime": 1.0, "name": "Wide", "color": "blue" }])),
            (
                "tables/members.json",
                json!([{ "_id": member, "_creationTime": 1.0, "workspaceId": ws, "kind": "human",
                         "name": "Rohan", "role": "owner", "userId": new_id(Table::Users) }]),
            ),
            (
                "tables/docs.json",
                json!([{ "_id": new_id(Table::Docs), "_creationTime": 1.0, "workspaceId": ws, "title": "Wide sheet",
                         "markdown": markdown, "blocks": blocks, "createdBy": member, "updatedBy": member,
                         "updatedAt": 0, "archived": false }]),
            ),
        ];
        let texts: Vec<(&str, String)> = tables.iter().map(|(n, v)| (*n, v.to_string())).collect();
        let bytes = zip_of(&texts.iter().map(|(n, t)| (*n, t.as_str())).collect::<Vec<_>>());
        let error = import_into(&w, &w.owner, bytes).unwrap_err();
        let Some(AppError::App { code: "bad_request", message }) = Some(&error) else { panic!("{error}") };
        assert_eq!(
            message,
            "\"Wide sheet\" has a table with more than 1,000 columns, 1,000 rows or 10,000 cells, so nothing was \
             imported. Split the table into smaller ones, export again and import the new file"
        );
        assert_eq!(w.ok(&w.owner, "workspaces:mine", json!({})).as_array().unwrap().len(), before);
        assert_eq!(count_all(&w, Table::Docs), docs_before);
    }
}

/// Uploads `bytes` through `/api/attachments` for a channel or an issue (`key`), as the composer does, and
/// returns the stored id.
async fn attach(app: &Arc<crate::App>, key: &str, id: &str, name: &str, bytes: &[u8]) -> String {
    use axum::body::{to_bytes, Body};
    use tower::ServiceExt;
    let send = |method: &str, path: String, upload_key: Option<String>, body: Vec<u8>| {
        let mut req = axum::http::Request::builder()
            .method(method)
            .uri(path)
            .header("host", "127.0.0.1:0")
            .header("authorization", format!("Bearer {}", app.token));
        if let Some(k) = upload_key {
            req = req.header("x-atlas-upload-key", k);
        }
        let router = crate::router(app.clone());
        async move {
            let res = router.oneshot(req.body(Body::from(body)).unwrap()).await.unwrap();
            let status = res.status().as_u16();
            let body = to_bytes(res.into_body(), 1024 * 1024).await.unwrap();
            (status, serde_json::from_slice::<Value>(&body).unwrap_or(Value::Null))
        }
    };
    let start = json!({ key: id, "name": name, "contentType": "application/octet-stream", "size": bytes.len(),
                        "sha256": hex::encode(sha2::Sha256::digest(bytes)) });
    let (status, session) = send("POST", "/api/attachments/start".into(), None, start.to_string().into_bytes()).await;
    assert_eq!(status, 200, "{session}");
    let (upload, upload_key) =
        (session["uploadId"].as_str().unwrap().to_owned(), session["uploadKey"].as_str().unwrap().to_owned());
    let (status, _) =
        send("PUT", format!("/api/attachments/{upload}/chunk/0"), Some(upload_key.clone()), bytes.to_vec()).await;
    assert_eq!(status, 200);
    let (status, done) = send("POST", format!("/api/attachments/{upload}/finish"), Some(upload_key), vec![]).await;
    assert_eq!(status, 200, "{done}");
    done["storageId"].as_str().unwrap().to_owned()
}

fn readable(w: &World, who: &Identity, id: &str) -> bool {
    !w.ok(who, "filesAccess:read", json!({ "storageId": id })).is_null()
}

fn content_type(w: &World, id: &str) -> String {
    w.app.store.read(|r| Ok(str_of(&r.get(Table::Storage, id)?.unwrap(), "contentType").to_owned())).unwrap()
}

/// The files of every kind of row that holds one (F01): a chat message, an issue's description and comment, a Dev
/// mode screenshot, a page, a database row's Files cell, and a board image. Exported, imported into an empty core,
/// and exported again: every file comes back, readable through what holds it, and one the export lacks is named.
#[tokio::test]
async fn every_kind_of_file_comes_back_through_an_export_and_an_import_and_a_missing_one_is_reported() {
    let s = World::new("import-files-source");
    let ws = s.ws.clone();
    let bytes = |name: &str| format!("the bytes of {name}").into_bytes();
    // #general's topic and last message time come over too, since the new workspace has its own #general.
    s.patch(Table::Channels, &s.general, json!({ "topic": format!("Daily notes, see /w/{ws}/inbox") }));

    // Chat: one message with two files, and one whose file the export will not hold.
    let notes = attach(&s.app, "channelId", &s.general, "notes.txt", &bytes("notes.txt")).await;
    let sketch = attach(&s.app, "channelId", &s.general, "sketch.png", &bytes("sketch.png")).await;
    s.ok(
        &s.owner,
        "messages:deliver",
        json!({ "channelId": s.general, "body": "see attached", "files": [
            { "storageId": notes, "name": "notes.txt" }, { "storageId": sketch, "name": "sketch.png" }] }),
    );
    let lost = attach(&s.app, "channelId", &s.general, "lost.pdf", &bytes("lost.pdf")).await;
    s.ok(
        &s.owner,
        "messages:deliver",
        json!({ "channelId": s.general, "body": "this one", "files": [{ "storageId": lost, "name": "lost.pdf" }] }),
    );

    // Issues: a description file, a comment's file and a Dev mode pin's screenshot.
    let project = s.ok(&s.owner, "projects:create", json!({ "workspaceId": ws, "name": "Website" }));
    let issue = s.ok(&s.owner, "issues:create", json!({ "projectId": project, "title": "Broken header" }));
    let issue = issue["id"].as_str().unwrap().to_owned();
    let spec = attach(&s.app, "issueId", &issue, "spec.txt", &bytes("spec.txt")).await;
    s.ok(
        &s.owner,
        "attachments:attachToIssue",
        json!({ "issueId": issue, "files": [{ "storageId": spec, "name": "spec.txt" }] }),
    );
    let log = attach(&s.app, "issueId", &issue, "log.txt", &bytes("log.txt")).await;
    s.ok(
        &s.owner,
        "issues:comment",
        json!({ "issueId": issue, "body": "", "files": [{ "storageId": log, "name": "log.txt" }] }),
    );
    let shot =
        s.app.store.write(|t| storage::store_imported(t, &s.app, &ws, &s.me, "image/png", &bytes("shot.png"))).unwrap();
    s.put(
        Table::IssueMedia,
        json!({ "workspaceId": ws, "issueId": issue, "storageId": shot, "createdBy": s.me, "name": "web-1-page.png",
                "contentType": "image/png", "size": bytes("shot.png").len(), "role": "page" }),
    );

    // A page's file, and a database row whose Files cell holds its page's file.
    let page = s.ok(&s.owner, "docs:create", json!({ "workspaceId": ws, "title": "Plan" }));
    let page = page.as_str().unwrap().to_owned();
    let deck = s
        .app
        .store
        .write(|t| storage::store_imported(t, &s.app, &ws, &s.me, "application/pdf", &bytes("deck.pdf")))
        .unwrap();
    s.put(
        Table::DocMedia,
        json!({ "workspaceId": ws, "docId": page, "storageId": deck, "createdBy": s.me, "name": "deck.pdf",
                "contentType": "application/pdf", "size": bytes("deck.pdf").len() }),
    );
    let database = s.put(
        Table::Databases,
        json!({ "workspaceId": ws, "name": "Assets", "description": "", "properties": [
                    { "id": "title", "name": "Name", "type": "title" }, { "id": "f", "name": "Files", "type": "files" }],
                "rowCount": 1, "nextSequence": 2, "createdBy": s.me, "archived": false }),
    );
    let row = s.put(
        Table::DatabaseRows,
        json!({ "workspaceId": ws, "databaseId": database, "values": { "title": "Logo" }, "order": 1,
                "createdBy": s.me, "editedBy": s.me, "editedAt": 1.0, "archived": false, "sequence": 1, "searchText": "logo" }),
    );
    let row_page = s.put(
        Table::Docs,
        json!({ "workspaceId": ws, "title": "Logo", "markdown": "", "databaseRowId": row, "createdBy": s.me,
                "updatedBy": s.me, "updatedAt": 1.0, "archived": false }),
    );
    let logo =
        s.app.store.write(|t| storage::store_imported(t, &s.app, &ws, &s.me, "image/png", &bytes("logo.png"))).unwrap();
    s.put(
        Table::DocMedia,
        json!({ "workspaceId": ws, "docId": row_page, "storageId": logo, "createdBy": s.me, "name": "logo.png",
                "contentType": "image/png", "size": bytes("logo.png").len() }),
    );
    s.patch(Table::DatabaseRows, &row, json!({ "pageId": row_page, "values": { "title": "Logo", "f": [logo] } }));

    // A board's image: named by its hash, as `boards:attach` names one, with no type of its own on the row.
    let board = s.put(
        Table::Boards,
        json!({ "workspaceId": ws, "name": "Map", "theme": "light", "board": "{\"cards\":[]}", "snapshotAt": 0,
                "createdBy": s.me, "updatedBy": s.me, "updatedAt": 1.0, "archived": false }),
    );
    let image = s
        .app
        .store
        .write(|t| storage::store_imported(t, &s.app, &ws, &s.me, "image/png", &bytes("board.png")))
        .unwrap();
    s.put(Table::BoardMedia, json!({ "boardId": board, "name": "0123456789abcdef.png", "storageId": image }));

    let general_before = s.app.store.read(|r| r.get(Table::Channels, &s.general)).unwrap().unwrap();
    let named: Vec<(&str, Vec<u8>)> = [
        (&notes, "notes.txt"),
        (&sketch, "sketch.png"),
        (&spec, "spec.txt"),
        (&log, "log.txt"),
        (&shot, "shot.png"),
        (&deck, "deck.pdf"),
        (&logo, "logo.png"),
        (&image, "board.png"),
    ]
    .into_iter()
    .map(|(id, name)| (id.as_str(), bytes(name)))
    .collect();
    let files: Vec<(&str, &[u8])> = named.iter().map(|(id, b)| (*id, b.as_slice())).collect();

    // The export lists every file, `lost.pdf` included, though the archive will not hold that one.
    let (zip, exported) = export_zip(&s, &s.owner, &ws, &files);
    let listed: HashSet<String> = exported["messages"]
        .iter()
        .flat_map(|m| m["files"].as_array().cloned().unwrap_or_default())
        .map(|f| f["storageId"].as_str().unwrap().to_owned())
        .collect();
    assert_eq!(listed, HashSet::from([notes.clone(), sketch.clone(), lost.clone()]));

    let to = World::new("import-files-target");
    let report = import_into(&to, &to.owner, zip).unwrap();
    let new_ws = report["workspaceId"].as_str().unwrap().to_owned();
    // Eight files came in, and the summary says one did not.
    assert_eq!(report["files"], 8, "{report}");
    let left = left_out_of(&report);
    assert_eq!(left["messageFiles"]["rows"], 1, "{report}");
    assert!(left["messageFiles"]["why"].as_str().unwrap().contains("not in the export"), "{report}");
    // The key is not a table's: a table's key counts that table's rows, and no claim row was left out.
    assert!(!left.contains_key("messageMedia"), "{report}");

    // Each file is readable in the new workspace through what holds it, with its bytes and its type.
    let read_back = |id: &str, want: &[u8]| {
        assert!(readable(&to, &to.owner, id), "{id} is not readable");
        let meta = to.app.store.read(|r| storage::get_metadata(r, id)).unwrap().unwrap();
        assert_eq!(
            meta.sha256,
            base64::Engine::encode(&base64::engine::general_purpose::STANDARD, sha2::Sha256::digest(want))
        );
    };
    let messages = rows_of(&to, &new_ws, Table::Messages);
    let with_files = messages.iter().find(|m| str_of(m, "body") == "see attached").unwrap();
    let carried = with_files["files"].as_array().unwrap();
    assert_eq!(
        carried.iter().map(|f| f["name"].clone()).collect::<Vec<_>>(),
        vec![json!("notes.txt"), json!("sketch.png")]
    );
    for (f, name) in carried.iter().zip(["notes.txt", "sketch.png"]) {
        read_back(f["storageId"].as_str().unwrap(), &bytes(name));
    }
    let claims = rows_of(&to, &new_ws, Table::MessageMedia);
    assert_eq!(claims.len(), 2);
    for c in &claims {
        assert_eq!(str_of(c, "messageId"), str_of(with_files, "_id"));
        assert_eq!(str_of(c, "channelId"), str_of(with_files, "channelId"));
    }
    // The message whose file stayed behind came in without it, rather than with a name that opens nothing.
    let without = messages.iter().find(|m| str_of(m, "body") == "this one").unwrap();
    assert!(without.get("files").is_none(), "{without:?}");

    let media = |t: Table, name: &str| {
        rows_of(&to, &new_ws, t).into_iter().find(|m| str_of(m, "name") == name).unwrap_or_else(|| panic!("{name}"))
    };
    for (name, want) in [("spec.txt", "spec.txt"), ("log.txt", "log.txt"), ("web-1-page.png", "shot.png")] {
        read_back(str_of(&media(Table::IssueMedia, name), "storageId"), &bytes(want));
    }
    let new_deck = str_of(&media(Table::DocMedia, "deck.pdf"), "storageId").to_owned();
    read_back(&new_deck, &bytes("deck.pdf"));
    let new_logo = str_of(&media(Table::DocMedia, "logo.png"), "storageId").to_owned();
    read_back(&new_logo, &bytes("logo.png"));
    let row = rows_of(&to, &new_ws, Table::DatabaseRows).into_iter().next().unwrap();
    assert_eq!(row["values"]["f"], json!([new_logo]), "the Files cell names the file again");
    let board_image = str_of(&media(Table::BoardMedia, "0123456789abcdef.png"), "storageId").to_owned();
    read_back(&board_image, &bytes("board.png"));
    assert_eq!(content_type(&to, &board_image), "image/png", "a board shows only an image stored as one");

    // #general kept its topic and when its last message was sent.
    let general = rows_of(&to, &new_ws, Table::Channels)
        .into_iter()
        .find(|c| str_of(c, "name") == "general" && c.get("projectId").is_none())
        .unwrap();
    assert_eq!(
        general["topic"],
        format!("Daily notes, see /w/{new_ws}/inbox"),
        "the link in it leads to the new workspace"
    );
    assert_eq!(general["lastMessageAt"], general_before["lastMessageAt"]);
    assert!(general_before["lastMessageAt"].is_number());

    // Exported again from the new core, the same eight files are listed: nothing was lost on the way.
    let (_, again) = export_zip(&to, &to.owner, &new_ws, &[]);
    let mut listed_again = 0;
    for table in ["messages", "issueMedia", "docMedia", "boardMedia"] {
        for row in &again[table] {
            listed_again += if table == "messages" { row["files"].as_array().map_or(0, Vec::len) } else { 1 };
        }
    }
    assert_eq!(listed_again, 8);
}

/// A hand-made export can say anything of a message's files. What the message and its claims show of each (its
/// name, size and type) is made again from the file as it was stored, as sending one makes it: never a size that is
/// wrong or not a number, a type the file was not stored with, or a key of the file's own.
#[tokio::test]
async fn what_a_message_says_of_its_files_is_made_again_from_the_stored_file() {
    let s = World::new("import-message-files-source");
    let bytes = b"the bytes of notes.txt".to_vec();
    let notes = attach(&s.app, "channelId", &s.general, "notes.txt", &bytes).await;
    let sketch = attach(&s.app, "channelId", &s.general, "sketch.png", &bytes).await;
    s.ok(
        &s.owner,
        "messages:deliver",
        json!({ "channelId": s.general, "body": "see attached", "files": [
            { "storageId": notes, "name": "notes.txt" }, { "storageId": sketch, "name": "sketch.png" }] }),
    );
    let page = s.ok(&s.owner, "docs:create", json!({ "workspaceId": s.ws, "title": "Plan" }));
    let deck =
        s.app.store.write(|t| storage::store_imported(t, &s.app, &s.ws, &s.me, "application/pdf", &bytes)).unwrap();
    s.put(
        Table::DocMedia,
        json!({ "workspaceId": s.ws, "docId": page, "storageId": deck, "createdBy": s.me, "name": "deck.pdf",
                "contentType": "application/pdf", "size": bytes.len() }),
    );
    let general = s.general.clone();
    let (zip, _) =
        export_zip_edited(&s, &s.owner, &s.ws, &[(&notes, &bytes), (&sketch, &bytes), (&deck, &bytes)], |tables| {
            for m in tables.get_mut("messages").unwrap() {
                let Some(files) = m.get_mut("files").and_then(Value::as_array_mut) else { continue };
                for f in files.iter_mut() {
                    let o = f.as_object_mut().unwrap();
                    if o["name"] == "notes.txt" {
                        o.insert("size".into(), json!(999_999_999));
                        o.insert("contentType".into(), json!("text/html; evil=1"));
                        o.insert("name".into(), json!("../notes\u{7}.txt"));
                    } else {
                        o.insert("size".into(), json!("big"));
                        o.insert("contentType".into(), json!(12));
                    }
                    o.insert("href".into(), json!("https://example.com/x"));
                }
                // A file named twice, one that names another row of the export (its channel), and one not an object.
                let twice = files[1].clone();
                files.push(twice);
                files.push(json!({ "storageId": &general, "name": "channel.bin" }));
                files.push(json!(7));
                // A second claim would also make the file on the page unreadable.
                files.push(json!({ "storageId": deck, "name": "deck.pdf" }));
            }
        });

    let to = World::new("import-message-files-target");
    let report = import_into(&to, &to.owner, zip).unwrap();
    let new_ws = report["workspaceId"].as_str().unwrap().to_owned();
    let message =
        rows_of(&to, &new_ws, Table::Messages).into_iter().find(|m| str_of(m, "body") == "see attached").unwrap();
    let carried = message["files"].as_array().unwrap().clone();
    assert_eq!(carried.len(), 2);
    let claims = rows_of(&to, &new_ws, Table::MessageMedia);
    for f in &carried {
        let id = f["storageId"].as_str().unwrap();
        let stored = to.app.store.read(|r| r.get(Table::Storage, id)).unwrap().unwrap();
        // Only the four fields sending writes, each as the stored file says.
        let mut keys: Vec<&str> = f.as_object().unwrap().keys().map(String::as_str).collect();
        keys.sort_unstable();
        assert_eq!(keys, ["contentType", "name", "size", "storageId"], "{f}");
        assert_eq!(f["size"], json!(bytes.len()), "{f}");
        assert_eq!(f["contentType"], stored["contentType"], "{f}");
        assert!(!f["name"].as_str().unwrap().contains(['/', '\\', '\u{7}']), "{f}");
        // Its claim says the same, and nothing more of the file.
        let claim = claims.iter().find(|c| str_of(c, "storageId") == id).unwrap();
        for key in ["name", "size", "contentType"] {
            assert_eq!(claim[key], f[key], "{key}: {claim:?}");
        }
        assert!(claim.get("href").is_none(), "{claim:?}");
    }
    let names: Vec<&str> = carried.iter().map(|f| f["name"].as_str().unwrap()).collect();
    assert_eq!(names, [".._notes_.txt", "sketch.png"]);
    // The type each was stored with: the export's when it is a valid one, as an upload's is, else by its name.
    let types: Vec<&str> = carried.iter().map(|f| f["contentType"].as_str().unwrap()).collect();
    assert_eq!(types, ["text/html; evil=1", "image/png"]);
    // One claim for each file, so each opens; the four others are left out and said to be.
    let mine: Vec<_> = claims.iter().filter(|c| c["messageId"] == message["_id"]).collect();
    assert_eq!(mine.len(), 2, "{mine:?}");
    assert_eq!(left_out_of(&report)["messageFiles"]["rows"], 4);
}

/// A board and its changes come in only as a board and changes written here would: within the size, of a depth
/// the canvas reads, of known change types, and with every place and size a number. The rest stay out and are
/// reported, and the changes of a board that stays out go with it.
#[test]
fn a_board_or_change_a_write_would_refuse_stays_out_and_is_reported() {
    let w = World::new("import-boards");
    let ws = w.ws.clone();
    let good = w.ok(&w.owner, "boards:create", json!({ "workspaceId": ws, "name": "Good" }));
    let bad = w.ok(&w.owner, "boards:create", json!({ "workspaceId": ws, "name": "Bad" }));
    let op = |hid: &str, op: &str| json!({ "hid": hid, "label": hid, "op": op, "inv": "{\"type\":\"noop\"}" });
    for board in [&good, &bad] {
        let ops = json!([op("h1", r#"{"type":"moveCard","cardId":"c","x":1,"y":2}"#)]);
        w.ok(&w.owner, "boards:appendOps", json!({ "boardId": board, "ops": ops }));
    }
    let (bytes, _) = export_zip_edited(&w, &w.owner, &ws, &[], |tables| {
        for row in tables.get_mut("boards").unwrap() {
            if row["_id"] == bad {
                row["board"] = json!(r#"{"cards":[{"id":"c","x":"0;position:fixed;inset:0","y":0}]}"#);
            }
        }
        let ops = tables.get_mut("boardOps").unwrap();
        let template = ops.iter().find(|o| o["boardId"] == good).unwrap().clone();
        for (hid, change) in [
            ("h2", r#"{"type":"constructor"}"#),
            ("h3", r#"{"type":"moveCard","cardId":"c","x":"1px","y":2}"#),
            ("h4", "not json"),
        ] {
            let mut row = template.clone();
            row["_id"] = json!(new_id(Table::BoardOps));
            row["hid"] = json!(hid);
            row["op"] = json!(change);
            ops.push(row);
        }
    });
    let report = import_into(&w, &w.owner, bytes).unwrap();
    let left = left_out_of(&report);
    assert_eq!(left["boards"]["rows"], 1, "{report}");
    assert_eq!(left["boards"]["why"], "Its canvas has a place or size that is not a number.");
    // Three bad changes on the good board, and the bad board's own change as an orphan.
    assert_eq!(left["boardOps"]["rows"], 4, "{report}");
    let new_ws = report["workspaceId"].as_str().unwrap();
    let boards = rows_of(&w, new_ws, Table::Boards);
    let names: Vec<&str> = boards.iter().map(|b| str_of(b, "name")).collect();
    assert!(names.contains(&"Good") && !names.contains(&"Bad"), "{names:?}");
    let good = boards.iter().find(|b| str_of(b, "name") == "Good").unwrap();
    let kept: Vec<String> = rows_of(&w, new_ws, Table::BoardOps)
        .iter()
        .filter(|o| str_of(o, "boardId") == str_of(good, "_id"))
        .map(|o| str_of(o, "hid").to_owned())
        .collect();
    assert_eq!(kept, ["h1"]);
}

#[test]
fn imported_boards_and_changes_need_the_same_parents_and_field_types_as_writes() {
    let w = World::new("import-boards");
    let project = w.ok(&w.owner, "projects:create", json!({ "workspaceId": w.ws, "name": "Design" }));
    let folder = w.ok(&w.owner, "folders:create", json!({ "projectId": project, "name": "Plans" }));
    let board = w.ok(
        &w.owner,
        "boards:create",
        json!({ "workspaceId": w.ws, "projectId": project, "folderId": folder, "name": "Roadmap", "board": r#"{"cards":[]}"# }),
    );
    let change = json!({
        "hid": "step1", "label": "Create card",
        "op": r#"{"type":"createCard","card":{"id":"c1","x":5,"y":6}}"#,
        "inv": r#"{"type":"deleteCard","cardId":"c1"}"#
    });
    w.ok(&w.owner, "boards:appendOps", json!({ "boardId": board, "ops": [change] }));

    for (case, boards, changes) in [
        ("unchanged", 1, 1),
        ("folder without a project", 0, 0),
        ("change on a project", 1, 0),
        ("numeric name", 0, 0),
        ("text cursor", 0, 0),
    ] {
        let (bytes, _) = export_zip_edited(&w, &w.owner, &w.ws, &[], |tables| {
            let row = &mut tables.get_mut("boards").unwrap()[0];
            match case {
                "unchanged" => {}
                "folder without a project" => {
                    row.as_object_mut().unwrap().remove("projectId");
                }
                "change on a project" => tables.get_mut("boardOps").unwrap()[0]["boardId"] = project.clone(),
                "numeric name" => row["name"] = json!(7),
                "text cursor" => row["snapshotAt"] = json!("0"),
                _ => unreachable!(),
            }
        });
        let to = World::new("imported-boards");
        let report = import_into(&to, &to.owner, bytes).unwrap();
        assert_eq!(count_all(&to, Table::Boards), boards, "{case}: {report}");
        // A change pointing at a project would be invisible in a query by board.
        assert_eq!(count_all(&to, Table::BoardOps), changes, "{case}: {report}");
        let left = left_out_of(&report);
        if boards == 0 {
            assert_eq!(left["boards"]["rows"], 1, "{case}: {report}");
        }
        if changes == 0 {
            assert_eq!(left["boardOps"]["rows"], 1, "{case}: {report}");
        }
    }
}

#[test]
fn the_board_checks_name_what_is_wrong() {
    use super::super::boards::imported_row_problem;
    let row = |v: Value| v.as_object().unwrap().clone();
    let deep = format!("{{\"cards\":[],\"x\":{}0{}}}", "[".repeat(20_001), "]".repeat(20_001));
    for (board, want) in [
        (json!(r#"{"id":"b","cards":[{"id":"c","x":1,"y":2}]}"#), None),
        (json!(7), Some("Its canvas is not text.")),
        (json!("{"), Some("Its canvas is not valid JSON.")),
        (json!("null"), Some("Its canvas is not valid JSON.")),
        (json!(deep), Some("Its canvas is not valid JSON.")),
        (json!("x".repeat(super::super::board_ops::MAX_BOARD + 1)), Some("Its canvas is too large.")),
        (
            json!(r#"{"cards":[{"id":"c","width":{"mode":"fixed","value":"9"}}]}"#),
            Some("Its canvas has a place or size that is not a number."),
        ),
    ] {
        let board_row = row(json!({ "board": board, "name": "Map", "snapshotAt": 0 }));
        assert_eq!(imported_row_problem("boards", &board_row), want, "{board}");
    }
    let board_id = new_id(Table::Boards);
    let change = |op: Value| {
        row(json!({ "boardId": board_id, "hid": "h", "label": "l", "op": op, "inv": r#"{"type":"noop"}"# }))
    };
    assert_eq!(imported_row_problem("boardOps", &change(json!(r#"{"type":"noop"}"#))), None);
    assert!(imported_row_problem("boardOps", &change(json!(r#"{"type":"toString"}"#))).is_some());
    assert!(imported_row_problem("boardOps", &change(json!({ "type": "noop" }))).is_some());
    let mut bad_hid = change(json!(r#"{"type":"noop"}"#));
    bad_hid.insert("hid".into(), json!(1));
    assert!(imported_row_problem("boardOps", &bad_hid).is_some());
    assert_eq!(imported_row_problem("issues", &row(json!({ "board": 7 }))), None);
}

#[test]
fn a_provisioned_core_refuses_a_second_workspace_for_every_role() {
    let mut w = World::new("cloud-single-workspace");
    let (member, _) = w.join("member");
    let (guest, id) = w.join("guest");
    w.patch(Table::Members, &id, json!({"role":"guest"}));
    let (bytes, _) = export_zip(&w, &w.owner, &w.ws, &[]);
    let app = Arc::get_mut(&mut w.app).unwrap();
    app.set_provisioned_workspace(Some(uuid::Uuid::from_u128(42)));
    for who in [&w.owner, &member, &guest] {
        for result in [
            w.call(who, "workspaces:create", json!({"name":"Second"})),
            import_into(&w, who, bytes.clone()),
            w.call(who, "workspaceDeletion:schedule", json!({"workspaceId":w.ws,"confirm":"KRNL"})),
            w.call(who, "accountDeletion:schedule", json!({"confirm":"KRNL"})),
        ] {
            assert_eq!(result.unwrap_err().to_result()["errorData"]["code"], "forbidden");
        }
    }
    assert_eq!(w.ok(&w.owner, "workspaces:mine", json!({})).as_array().unwrap().len(), 1);
    let local = World::new("standalone-workspaces");
    local.ok(&local.owner, "workspaces:create", json!({"name":"Second"}));
    assert!(import_into(&local, &local.owner, bytes).is_ok());
}

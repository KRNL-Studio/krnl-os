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

    // Members: the importer (Rohit, by name) is the owner; Dave and the agent are former members.
    let members = rows_of(&to, &ws, Table::Members);
    let named = |name: &str| members.iter().find(|m| str_of(m, "name") == name).unwrap().clone();
    let (rohit, dave, scout) = (named("Rohit"), named("Dave"), named("Scout"));
    assert_eq!(rohit["role"], "owner");
    assert!(rohit.get("removed").is_none());
    for former in [&dave, &scout] {
        assert_eq!(former["removed"], true);
        assert!(former.get("userId").is_none() && former.get("agent").is_none());
    }
    assert_eq!(scout["kind"], "agent");
    let old_members = &exported["members"];
    let old = |name: &str| old_members.iter().find(|m| m["name"] == name).unwrap()["_id"].clone();
    for (name, new) in [("Rohit", &rohit), ("Dave", &dave), ("Scout", &scout)] {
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
                                         "name": "Rohit", "role": "owner", "userId": new_id(Table::Users) }]),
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
    // Rohit matched by name, so no second Rohit came in as a former member.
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
    let (_, mut tables) = export_zip(&w, &w.owner, &ws, &[]);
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
    let mut zip = zip::ZipWriter::new(Cursor::new(Vec::new()));
    for (table, rows) in &tables {
        zip.start_file(format!("tables/{table}.json"), zip::write::SimpleFileOptions::default()).unwrap();
        zip.write_all(serde_json::to_string(rows).unwrap().as_bytes()).unwrap();
    }
    let report = import_into(&w, &w.owner, zip.finish().unwrap().into_inner()).unwrap();
    let left = left_out_of(&report);
    assert_eq!(left["boards"]["rows"], 1, "{report}");
    assert_eq!(left["boards"]["why"], "Its board has a place or size that is not a number.");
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
fn the_board_checks_name_what_is_wrong() {
    use super::super::boards::imported_row_problem;
    let row = |v: Value| v.as_object().unwrap().clone();
    let deep = format!("{{\"cards\":[],\"x\":{}0{}}}", "[".repeat(20_001), "]".repeat(20_001));
    for (board, want) in [
        (json!(r#"{"id":"b","cards":[{"id":"c","x":1,"y":2}]}"#), None),
        (json!(7), Some("Its board is not text.")),
        (json!("{"), Some("Its board is not valid JSON.")),
        (json!("null"), Some("Its board is not valid JSON.")),
        (json!(deep), Some("Its board is not valid JSON.")),
        (json!("x".repeat(super::super::board_ops::MAX_BOARD + 1)), Some("Its board is too large.")),
        (
            json!(r#"{"cards":[{"id":"c","width":{"mode":"fixed","value":"9"}}]}"#),
            Some("Its board has a place or size that is not a number."),
        ),
    ] {
        assert_eq!(imported_row_problem("boards", &row(json!({ "board": board }))), want, "{board}");
    }
    let change = |op: Value| row(json!({ "hid": "h", "label": "l", "op": op, "inv": "{\"type\":\"noop\"}" }));
    assert_eq!(imported_row_problem("boardOps", &change(json!(r#"{"type":"noop"}"#))), None);
    assert!(imported_row_problem("boardOps", &change(json!(r#"{"type":"toString"}"#))).is_some());
    assert!(imported_row_problem("boardOps", &change(json!({ "type": "noop" }))).is_some());
    assert!(imported_row_problem(
        "boardOps",
        &row(json!({ "hid": 1, "label": "l", "op": "{\"type\":\"noop\"}", "inv": "{\"type\":\"noop\"}" }))
    )
    .is_some());
    assert_eq!(imported_row_problem("issues", &row(json!({ "board": 7 }))), None);
}

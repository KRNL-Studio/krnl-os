use super::*;
use crate::functions::prosemirror::{commit_prepared_document, live_document};
use crate::functions::world::World;
use crate::storage::{self, UploadRecord};
use krnl_docs::document::blocks_node;
#[test]
fn duplicate_mutation_copies_parent_page_and_files_and_skips_archived_rows() {
    let w = World::new("row-copy");
    let db=w.ok(&w.owner,"databases:create",json!({"workspaceId":w.ws,"name":"Copies","properties":[{"id":"title","name":"Name","type":"title"},{"id":"files","name":"Files","type":"files"}]}));
    let added = w.ok(
        &w.owner,
        "databases:rowsAdd",
        json!({"databaseId":db,"rows":[{"title":"Parent"},{"title":"Child"},{"title":"Archived"}]}),
    );
    let parent = &added["ids"][0];
    let child = &added["ids"][1];
    let archived = &added["ids"][2];
    let page = w.ok(&w.owner, "databases:ensurePage", json!({"databaseId":db,"rowId":child}));
    let storage_id=w.app.store.write(|tx| {
        let ctx=Ctx::new(&w.app,&w.owner);
let me=tx.get(Table::Members,&w.me)?.unwrap();
        set_parent_for(&ctx,tx,&me,db.as_str().unwrap(),child.as_str().unwrap(),parent.as_str(),"setup")?;
        storage::put_bytes(tx,"row-file",b"notes")?;
        let storage_id=storage::record_upload(tx,&UploadRecord{path:"row-file".into(),store:"postgres".into(),key:"row-file".into(),workspace_id:w.ws.clone(),owner:w.me.clone(),size:5,sha256:"test".into(),content_type:Some("text/plain".into()),grant:None})?;
        tx.insert(Table::DocMedia,fields(json!({"workspaceId":w.ws,"docId":page,"storageId":storage_id,"name":"note.txt","size":5,"contentType":"text/plain","createdBy":w.me})))?;
        tx.patch(Table::DatabaseRows,child.as_str().unwrap(),fields(json!({"values":{"title":"Child","files":[storage_id]}})))?;
        tx.patch(Table::DatabaseRows,archived.as_str().unwrap(),fields(json!({"archived":true})))?;
        let live=live_document(tx,page.as_str().unwrap())?;
let doc=tx.get(Table::Docs,page.as_str().unwrap())?.unwrap();
        commit_prepared_document(&ctx,tx,&me,json!({"docId":page,"content":blocks_node(&json!([{"type":"paragraph","content":"Copied page"}]))?.to_json_string(),"baseVersion":live.version,"expectedRevision":doc["revision"]}))?;
        Ok(storage_id)
    }).unwrap();
    let copies =
        w.ok(&w.owner, "databaseRowCopies:duplicate", json!({"databaseId":db,"rowIds":[child,child,archived]}));
    assert_eq!(copies["done"], 1);
    assert_eq!(copies["skipped"], json!([{"id":archived,"reason":"it has gone, or it is archived"}]));
    assert_eq!(copies["ids"].as_array().unwrap().len(), 1);
    let copy =
        w.app.store.read(|r| Ok(r.get(Table::DatabaseRows, copies["ids"][0].as_str().unwrap())?.unwrap())).unwrap();
    assert_eq!(copy["parentId"], *parent);
    assert_eq!(copy["values"]["title"], "Child");
    assert_ne!(copy["pageId"], page);
    assert_ne!(copy["values"]["files"][0], storage_id);
    let new_file = copy["values"]["files"][0].as_str().unwrap();
    let media = w
        .app
        .store
        .read(|r| crate::access::unique(r, Table::DocMedia, &[("docId", copy["pageId"].clone())]).map_err(Into::into))
        .unwrap()
        .unwrap();
    assert_eq!(media["storageId"], new_file);
    let body = w
        .app
        .store
        .read(|r| Ok(krnl_docs::document::document_markdown(&live_document(r, copy["pageId"].as_str().unwrap())?.doc)?))
        .unwrap();
    assert!(body.contains("Copied page"));
    let over = w.refused(
        &w.owner,
        "databaseRowCopies:duplicate",
        json!({"databaseId":db,"rowIds":vec![child;
101]}),
    );
    assert_eq!(over, "ids: change at most 100 rows at once, not 101");
}

fn legacy_copy_fixture(name: &str) -> (World, Value, Vec<Value>) {
    let w = World::new(name);
    let db = w.ok(
        &w.owner,
        "databases:create",
        json!({"workspaceId":w.ws,"name":"Legacy copies","properties":[
        {"id":"title","name":"Name","type":"title"},{"id":"notes","name":"Notes","type":"text"},
        {"id":"files","name":"Files","type":"files"},{"id":"made","name":"Made","type":"created_time"}]}),
    );
    let rows = w.ok(
        &w.owner,
        "databases:rowsAdd",
        json!({"databaseId":db,"rows":[
        {"title":"Good","notes":"clean"},{"title":"Legacy","notes":"old"},{"title":"A"}]}),
    );
    (w, db, rows["ids"].as_array().unwrap().clone())
}

fn raw_copy_cell(w: &World, id: &Value, key: &str, value: Value) {
    w.app
        .store
        .write(|tx| {
            let mut row = tx.get(Table::DatabaseRows, id.as_str().unwrap())?.unwrap();
            row.get_mut("values").unwrap().as_object_mut().unwrap().insert(key.into(), value);
            row.remove("_id");
            row.remove("_creationTime");
            Ok(tx.conn().execute(
                "update databaseRows set doc=?2 where id=?1",
                [id.as_str().unwrap(), &json!(row).to_string()],
            )?)
        })
        .unwrap();
}

/// All materialised documents, raw operations and local/kept file bytes, including
/// tables that duplication should leave alone. The table names are fixed schema names.
fn copy_snapshot(w: &World) -> Vec<(String, Vec<String>)> {
    w.app
        .store
        .read(|r| {
            let mut out = Vec::new();
            let tables: Vec<_> = Table::ALL
                .iter()
                .map(|t| t.name())
                .chain(["ops", "fileChunks", "importedRows", "importedFiles"])
                .collect();
            for table in tables {
                let order = if table == "ops" {
                    "seq"
                } else if table == "fileChunks" {
                    "id,n"
                } else {
                    "id"
                };
                let mut s = r.conn().prepare(&format!("select * from {table} order by {order}"))?;
                let columns = s.column_count();
                let rows = s.query_map([], |row| {
                    (0..columns)
                        .map(|i| Ok(format!("{:?}", row.get_ref(i)?)))
                        .collect::<Result<Vec<_>, krnl_store::rusqlite::Error>>()
                })?;
                out.push((
                    table.into(),
                    rows.collect::<Result<Vec<_>, _>>()?.into_iter().map(|row| row.join(" | ")).collect(),
                ));
            }
            Ok(out)
        })
        .unwrap()
}

#[test]
fn legacy_copy_title_refuses_a_clean_title_collision_without_changing_the_source() {
    let (w, db, rows) = legacy_copy_fixture("legacy-copy-title");
    raw_copy_cell(&w, &rows[1], "title", json!("A\0"));
    let refs = w.ok(&w.owner,"databases:create",json!({"workspaceId":w.ws,"name":"References","properties":[
        {"id":"title","name":"Name","type":"title"},{"id":"rel","name":"Link","type":"relation","settings":{"relation":{"databaseId":db,"twoWay":false}}}]}));
    let before = copy_snapshot(&w);
    let result = w.call(&w.owner, "databaseRowCopies:duplicate", json!({"databaseId":db,"rowIds":[rows[1]]}));
    if result.is_ok() {
        let ambiguous = w.refused(&w.owner, "databases:rowsAdd", json!({"databaseId":refs,"rows":[{"rel":["A"]}]}));
        assert_eq!(ambiguous, "Relation title is ambiguous; use a row id");
    }
    let error = result.expect_err("copying an old title must not create a second clean A");
    assert!(error.to_string().contains("U+0000"), "{error}");
    assert_eq!(copy_snapshot(&w), before);
    assert_eq!(
        w.app.store.read(|r| r.get(Table::DatabaseRows, rows[1].as_str().unwrap())).unwrap().unwrap()["values"]
            ["title"],
        "A\0"
    );
    let linked = w.ok(&w.owner, "databases:rowsAdd", json!({"databaseId":refs,"rows":[{"rel":["A"]}]}));
    assert_eq!(
        w.app.store.read(|r| r.get(Table::DatabaseRows, linked["ids"][0].as_str().unwrap())).unwrap().unwrap()
            ["values"]["rel"],
        json!([rows[2]])
    );
}

#[test]
fn legacy_copy_text_refusal_rolls_back_an_earlier_page_file_and_row_copy() {
    let (w, db, rows) = legacy_copy_fixture("legacy-copy-rollback");
    let page = w.ok(&w.owner, "databases:ensurePage", json!({"databaseId":db,"rowId":rows[0]}));
    w.app.store.write(|tx| {
        storage::put_bytes(tx,"copy-rollback-file",b"copied bytes")?;
        let id=storage::record_upload(tx,&UploadRecord{path:"copy-rollback-file".into(),store:"postgres".into(),key:"copy-rollback-file".into(),workspace_id:w.ws.clone(),owner:w.me.clone(),size:12,sha256:"test".into(),content_type:Some("text/plain".into()),grant:None})?;
        tx.insert(Table::DocMedia,fields(json!({"workspaceId":w.ws,"docId":page,"storageId":id,"name":"copy.txt","size":12,"contentType":"text/plain","createdBy":w.me})))?;
        tx.patch(Table::DatabaseRows,rows[0].as_str().unwrap(),fields(json!({"values":{"title":"Good","notes":"clean","files":[id]}})))?;
        Ok(())
    }).unwrap();
    // Prove the clean first source actually copies its page and file bytes.
    let control = w.ok(&w.owner, "databaseRowCopies:duplicate", json!({"databaseId":db,"rowIds":[rows[0]]}));
    let copied =
        w.app.store.read(|r| r.get(Table::DatabaseRows, control["ids"][0].as_str().unwrap())).unwrap().unwrap();
    assert_ne!(copied["pageId"], page);
    assert_eq!(copied["values"]["files"].as_array().unwrap().len(), 1);
    let byte_copies = w
        .app
        .store
        .read(|r| {
            Ok(r.conn().query_row(
                "select count(*) from fileChunks where bytes=?1",
                [b"copied bytes".as_slice()],
                |row| row.get::<_, i64>(0),
            )?)
        })
        .unwrap();
    assert_eq!(byte_copies, 2, "source and successful control both hold the actual bytes");
    raw_copy_cell(&w, &rows[1], "notes", json!("N\0"));
    let before = copy_snapshot(&w);
    let result = w.call(&w.owner, "databaseRowCopies:duplicate", json!({"databaseId":db,"rowIds":[rows[0],rows[1]]}));
    let error = result.expect_err("a later borrowed text must abort earlier row/page/file copies");
    assert!(error.to_string().contains("U+0000"), "{error}");
    assert_eq!(copy_snapshot(&w), before);
}

#[test]
fn legacy_copy_checks_only_cells_that_are_actually_copied_and_keeps_fresh_text_cleanup() {
    let (w, db, rows) = legacy_copy_fixture("legacy-copy-projection");
    raw_copy_cell(&w, &rows[0], "unknown", json!("ignored\0"));
    raw_copy_cell(&w, &rows[0], "made", json!("old automatic\0"));
    raw_copy_cell(&w, &rows[0], "files", json!(["unused file\0"]));
    let result = w.ok(&w.owner, "databaseRowCopies:duplicate", json!({"databaseId":db,"rowIds":[rows[0],rows[0]]}));
    assert_eq!(result["done"], 1);
    let copied = w.app.store.read(|r| r.get(Table::DatabaseRows, result["ids"][0].as_str().unwrap())).unwrap().unwrap();
    assert_eq!(copied["values"]["title"], "Good");
    assert_eq!(copied["values"]["notes"], "clean");
    assert!(copied["values"]["made"].is_number());
    assert!(copied["values"].get("unknown").is_none());
    assert!(copied["values"].get("files").is_none_or(Value::is_null));
    let fresh =
        w.ok(&w.owner, "databases:rowsAdd", json!({"databaseId":db,"rows":[{"title":"Fresh\0","notes":"new\0"}]}));
    let row = w.app.store.read(|r| r.get(Table::DatabaseRows, fresh["ids"][0].as_str().unwrap())).unwrap().unwrap();
    assert_eq!(row["values"]["title"], "Fresh");
    assert_eq!(row["values"]["notes"], "new");
}

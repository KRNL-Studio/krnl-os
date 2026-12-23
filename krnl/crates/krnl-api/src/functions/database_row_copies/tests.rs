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

#[test]
fn a_row_skipped_part_way_leaves_no_copy_behind() {
    let w = World::new("row-copy-skipped");
    let db = w.ok(
        &w.owner,
        "databases:create",
        json!({"workspaceId":w.ws,"name":"Copies","properties":[{"id":"title","name":"Name","type":"title"}]}),
    );
    let added =
        w.ok(&w.owner, "databases:rowsAdd", json!({"databaseId":db,"rows":[{"title":"Busy"},{"title":"Plain"}]}));
    let (busy, plain) = (added["ids"][0].as_str().unwrap(), added["ids"][1].as_str().unwrap());
    let page = w.ok(&w.owner, "databases:ensurePage", json!({"databaseId":db,"rowId":busy}));
    // More attachments on its page than a copy takes: the copy is refused after its row was added.
    w.app
        .store
        .write(|tx| {
            for i in 0..501 {
                tx.insert(
                    Table::DocMedia,
                    fields(json!({"workspaceId":w.ws,"docId":page,"storageId":format!("missing{i}"),"name":"a.txt",
                                  "size":1,"contentType":"text/plain","createdBy":w.me})),
                )?;
            }
            Ok(())
        })
        .unwrap();
    let rows_in = |db: &Value| {
        w.app
            .store
            .read(|r| {
                Ok(r.conn().query_row(
                    "select count(*) from databaseRows where json_extract(doc, '$.databaseId') = ?1",
                    [db.as_str().unwrap()],
                    |row| row.get::<_, i64>(0),
                )?)
            })
            .unwrap()
    };
    assert_eq!(rows_in(&db), 2);

    let copies = w.ok(&w.owner, "databaseRowCopies:duplicate", json!({"databaseId":db,"rowIds":[busy, plain]}));
    assert_eq!(copies["skipped"], json!([{"id":busy,"reason":"Too many template attachments"}]));
    assert_eq!(copies["done"], 1);
    assert_eq!(copies["ids"].as_array().unwrap().len(), 1);
    // Before, the refused copy stayed too: four rows, not three.
    assert_eq!(rows_in(&db), 3);
}

//! Tests ported from hub/convex/databaseTemplates.test.ts.
use super::*;
use crate::functions::world::{person, World};
use crate::storage::{self, UploadRecord};
use krnl_docs::document::{blocks_node, document_markdown};

struct Fixture {
    w: World,
    db: Value,
}
fn fixture(name: &str) -> Fixture {
    let w = World::new(name);
    let db = w.ok(
        &w.owner,
        "databases:create",
        json!({
            "workspaceId": w.ws, "name": "Leads", "properties": [
                {"id":"title","name":"Name","type":"title"}, {"id":"date","name":"Date","type":"date"},
                {"id":"person","name":"Person","type":"person"}, {"id":"text","name":"Notes","type":"text"},
                {"id":"files","name":"Files","type":"files"}
            ]
        }),
    );
    Fixture { w, db }
}
impl Fixture {
    fn call(&self, path: &str, more: Value) -> Value {
        let mut a = fields(more);
        a.insert("databaseId".into(), self.db.clone());
        self.w.ok(&self.w.owner, path, json!(a))
    }
    fn refused(&self, path: &str, more: Value) -> String {
        let mut a = fields(more);
        a.insert("databaseId".into(), self.db.clone());
        self.w.refused(&self.w.owner, path, json!(a))
    }
    fn save(&self, name: &str, values: Value) -> Value {
        self.call("databaseTemplates:save", json!({"name":name,"values":values}))
    }
    fn templates(&self) -> Vec<Value> {
        self.call("databaseTemplates:list", json!({})).as_array().unwrap().clone()
    }
    fn row(&self, id: &Value) -> Value {
        self.call("databases:row", json!({"rowId":id}))
    }
    fn body(&self, page: &Value, blocks: Value) {
        self.w
            .app
            .store
            .write(|w| {
                let me = w.get(Table::Members, &self.w.me)?.unwrap();
                let page = page.as_str().unwrap();
                let doc = w.get(Table::Docs, page)?.unwrap();
                let live = live_document(w, page)?;
                commit_prepared_document(
                    &Ctx::new(&self.w.app, &self.w.owner),
                    w,
                    &me,
                    json!({
                        "docId":page, "content":blocks_node(&blocks)?.to_json_string(), "baseVersion":live.version,
                        "expectedRevision":doc["revision"], "reason":"test template"
                    }),
                )?;
                Ok(())
            })
            .unwrap();
    }
    fn markdown(&self, page: &Value) -> String {
        self.w.app.store.read(|r| Ok(document_markdown(&live_document(r, page.as_str().unwrap())?.doc)?)).unwrap()
    }
}

// TS: databaseTemplates.test.ts:28 "templates copy rich bodies, dynamic defaults and overrides; CRUD and reorder"
#[test]
fn templates_copy_rich_bodies_dynamic_defaults_and_overrides_crud_and_reorder() {
    let d = fixture("template-crud");
    let id = d.save("Inbound", json!({"title":"New @today","date":{"start":"@now"},"person":["@me"]}));
    let template = d.templates()[0].clone();
    d.body(
        &template["pageId"],
        json!([
            {"type":"heading","props":{"level":2},"content":"Call notes"},
            {"type":"paragraph","content":[{"type":"text","text":"Ask about budget","styles":{"bold":true}}]}
        ]),
    );
    d.call("databaseTemplates:configure", json!({"defaultId":id}));
    let added = d.call("databases:rowsAdd", json!({"rows":[{"date":{"start":"2026-11-02"}}]}));
    let row = d.row(&added["ids"][0]);
    assert_eq!(row["values"]["date"], json!({"start":"2026-11-02"}));
    assert!(regex::Regex::new(r"^New \d{4}-\d{2}-\d{2}$").unwrap().is_match(row["values"]["title"].as_str().unwrap()));
    assert_eq!(row["values"]["person"], json!([d.w.me]));
    assert!(d.markdown(&row["pageId"]).contains("**Ask about budget**"));
    let blank = d.call("databases:rowsAdd", json!({"template":"","rows":[{}]}));
    assert!(d.row(&blank["ids"][0]).get("pageId").is_none());
    let copy = d.call("databaseTemplates:duplicate", json!({"templateId":id}));
    d.call("databaseTemplates:configure", json!({"order":[copy,id]}));
    assert_eq!(d.templates()[0]["_id"], copy);
    d.call("databaseTemplates:save", json!({"templateId":copy,"name":"Weekly","values":{"text":"Brief @today"}}));
    d.refused("databaseTemplates:configure", json!({"order":[id,id]}));
    d.call("databaseTemplates:remove", json!({"templateId":id}));
    assert!(d.call("databases:get", json!({}))["database"].get("defaultTemplateId").is_none());
    d.w.refused(&d.w.owner, "docs:get", json!({"docId":template["pageId"]}));
}

// TS: databaseTemplates.test.ts:81 "template paths reject outsiders and foreign IDs"
#[test]
fn template_paths_reject_outsiders_and_foreign_ids() {
    let d = fixture("template-access");
    let id = d.save("Inbound", json!({}));
    let stranger = person("stranger");
    d.w.ok(&stranger, "users:ensure", json!({}));
    let page = d.templates()[0]["pageId"].clone();
    d.w.refused(&stranger, "databaseTemplates:list", json!({"databaseId":d.db}));
    for (path, more) in [
        ("databaseTemplates:save", json!({"name":"No","values":{}})),
        ("databaseTemplates:duplicate", json!({"templateId":id})),
        ("databaseTemplates:remove", json!({"templateId":id})),
        ("databaseTemplates:configure", json!({"defaultId":id})),
        ("databases:rowsAdd", json!({"rows":[{}],"template":"Inbound"})),
    ] {
        let mut a = fields(more);
        a.insert("databaseId".into(), d.db.clone());
        d.w.refused(&stranger, path, json!(a));
    }
    assert_eq!(d.w.ok(&stranger, "docs:get", json!({"docId":page})), Value::Null);
    let other = d.w.ok(&d.w.owner, "databases:create", json!({"workspaceId":d.w.ws,"name":"Other"}));
    d.w.refused(
        &d.w.owner,
        "databaseTemplates:save",
        json!({"databaseId":other,"templateId":id,"name":"Foreign","values":{}}),
    );
    d.w.refused(&d.w.owner, "databaseTemplates:configure", json!({"databaseId":other,"defaultId":id}));
    d.w.refused(&d.w.owner, "knowledge:move", json!({"docId":page,"parentId":null}));
}

// TS: databaseTemplates.test.ts:103 "dynamic tokens resolve at creation time"
#[test]
fn dynamic_tokens_resolve_at_creation_time() {
    let me = fields(json!({"_id":"me","name":"Owner"}));
    let now = super::super::js::date_parse("2026-10-09T12:30:00Z");
    assert_eq!(
        resolve_template_values(&json!({"date":{"start":"@today"},"text":"At @now","person":["@me"]}), &me, now),
        json!({"date":{"start":"2026-10-09"},"text":"At 2026-10-09T12:30:00.000Z","person":["me"]})
    );
}

// TS: databaseTemplates.test.ts:112 "template attachments are privately copied and survive template removal"
#[test]
fn template_attachments_are_privately_copied_and_survive_template_removal() {
    let d = fixture("template-files");
    let id = d.save("With image", json!({}));
    let source = d.templates()[0]["pageId"].clone();
    let storage_id =
        d.w.app
            .store
            .write(|w| {
                storage::put_bytes(w, "template-image", b"img")?;
                storage::record_upload(
                    w,
                    &UploadRecord {
                        path: "template-image".into(),
                        store: "postgres".into(),
                        key: "template-image".into(),
                        workspace_id: d.w.ws.clone(),
                        owner: d.w.me.clone(),
                        size: 3,
                        sha256: "test".into(),
                        content_type: Some("image/png".into()),
                        grant: None,
                    },
                )
            })
            .unwrap();
    d.w.put(Table::DocMedia,json!({"workspaceId":d.w.ws,"docId":source,"storageId":storage_id,"name":"Image","size":3,"contentType":"image/png","createdBy":d.w.me}));
    d.body(&source,json!([
        {"type":"image","props":{"url":format!("atlas://file/{storage_id}")}},
        {"type":"image","props":{"url":format!("https://atlas.test/api/storage/template-image?storageId={storage_id}")}}
    ]));
    d.call("databaseTemplates:save", json!({"templateId":id,"name":"With image","values":{"files":[storage_id]}}));
    let other = d.w.ok(
        &d.w.owner,
        "databases:create",
        json!({"workspaceId":d.w.ws,"name":"Other","properties":[
            {"id":"title","name":"Name","type":"title"},{"id":"files","name":"Files","type":"files"}
        ]}),
    );
    assert!(d
        .w
        .refused(
            &d.w.owner,
            "databaseTemplates:save",
            json!({"databaseId":other,"name":"Foreign file","values":{"files":[storage_id]}})
        )
        .contains("Attach files"));
    let duplicate = d.call("databaseTemplates:duplicate", json!({"templateId":id}));
    assert_ne!(d.templates().iter().find(|t| t["_id"] == duplicate).unwrap()["values"]["files"], json!([storage_id]));
    let added = d.call("databases:rowsAdd", json!({"template":"With image","rows":[{}]}));
    let row = d.row(&added["ids"][0]);
    let attachment =
        d.w.app
            .store
            .read(|r| Ok(crate::access::unique(r, Table::DocMedia, &[("docId", row["pageId"].clone())])?.unwrap()))
            .unwrap();
    assert_eq!(attachment["docId"], row["pageId"]);
    assert_eq!(row["values"]["files"], json!([attachment["storageId"]]));
    let history = d.call("databases:history", json!({"rowId":row["_id"]}));
    assert_eq!(history["page"].as_array().unwrap().len(), 1);
    assert_eq!(history["page"][0]["propertyId"], "__created");
    assert_eq!(history["page"][0]["kind"], "created");
    let markdown = d.markdown(&row["pageId"]);
    let copied = str_of(&attachment, "storageId");
    assert!(markdown.contains(&format!("atlas://file/{copied}")));
    assert!(markdown.contains(&format!("storageId={copied}")));
    assert!(!markdown.contains(&storage_id));
    d.call("databaseTemplates:remove", json!({"templateId":id}));
    assert!(!d.w.ok(&d.w.owner, "docs:get", json!({"docId":row["pageId"]})).is_null());
    let count: i64 =
        d.w.app
            .store
            .read(|r| Ok(r.conn().query_row("select count(distinct id) from fileChunks", [], |r| r.get(0))?))
            .unwrap();
    assert_eq!(count, 3);
}

// TS: databaseTemplates.test.ts:219 "viewers cannot write templates or their bodies; current private folders govern every template path"
#[test]
fn viewers_cannot_write_templates_or_their_bodies_current_private_folders_govern_every_template_path() {
    let d = fixture("template-viewer");
    let viewer = person("viewer");
    d.w.ok(&viewer, "users:ensure", json!({}));
    let user = d
        .w
        .app
        .store
        .read(|r| {
            Ok(crate::access::unique(r, Table::Users, &[("tokenIdentifier", json!(viewer.token_identifier))])?.unwrap())
        })
        .unwrap();
    let member = d.w.put(
        Table::Members,
        json!({"workspaceId":d.w.ws,"userId":user["_id"],"name":"Viewer","kind":"human","role":"member"}),
    );
    d.w.put(Table::Grants,json!({"workspaceId":d.w.ws,"memberId":member,"perms":{"docs":"view","chat":"none","issues":"none","boards":"none","agents":"none"}}));
    let id = d.save("Private preset", json!({}));
    let template = d.w.ok(&viewer, "databaseTemplates:list", json!({"databaseId":d.db}))[0].clone();
    for (path, more) in [
        ("databaseTemplates:save", json!({"templateId":id,"name":"Denied","values":{}})),
        ("databaseTemplates:configure", json!({"defaultId":id})),
        ("databaseTemplates:duplicate", json!({"templateId":id})),
        ("databaseTemplates:remove", json!({"templateId":id})),
    ] {
        let mut a = fields(more);
        a.insert("databaseId".into(), d.db.clone());
        d.w.refused(&viewer, path, json!(a));
    }
    d.w.refused(&viewer, "docs:update", json!({"docId":template["pageId"],"title":"Denied"}));
    let project = d.w.ok(&d.w.owner, "projects:create", json!({"workspaceId":d.w.ws,"name":"Private"}));
    let folder = d.w.ok(&d.w.owner, "folders:create", json!({"projectId":project,"name":"Hidden"}));
    d.w.ok(&d.w.owner, "folders:setAccess", json!({"folderId":folder,"members":[]}));
    d.w.patch(Table::Databases, d.db.as_str().unwrap(), json!({"projectId":project,"folderId":folder}));
    // Not in TS: keep the moved page in its database's project for the review-332 check.
    d.w.patch(Table::Docs, template["pageId"].as_str().unwrap(), json!({"projectId":project}));
    d.w.refused(&viewer, "databaseTemplates:list", json!({"databaseId":d.db}));
    assert_eq!(d.w.ok(&viewer, "docs:get", json!({"docId":template["pageId"]})), Value::Null);
    d.w.refused(&viewer, "prosemirror:getSnapshot", json!({"id":template["pageId"]}));
}

// TS: databaseTemplates.test.ts:262 "schema changes drop presets the new schema rejects, so rows still create and import"
#[test]
fn schema_changes_drop_presets_the_new_schema_rejects_so_rows_still_create_and_import() {
    let d = fixture("template-schema");
    let id = d.save("Inbound", json!({"text":"Kept note","date":{"start":"2026-11-02"},"title":"Preset"}));
    d.call("databaseTemplates:configure", json!({"defaultId":id}));
    d.call(
        "databases:convertProperty",
        json!({"property":{"id":"text","name":"Notes","type":"number"},"batchId":"convert-notes"}),
    );
    let database = d.call("databases:get", json!({}))["database"].clone();
    let properties: Vec<Value> =
        database["properties"].as_array().unwrap().iter().filter(|p| p["id"] != "date").cloned().collect();
    d.call("databases:properties", json!({"properties":properties}));
    let added = d.call("databases:rowsAdd", json!({"rows":[{"title":"Imported"},{"title":"Second"}]}));
    assert_eq!(added["ids"].as_array().unwrap().len(), 2);
    assert_eq!(d.templates()[0]["values"], json!({"title":"Preset"}));
}

// TS: databaseTemplates.test.ts:289 "email addresses that contain a token are literal text, while standalone tokens still expand"
#[test]
fn email_addresses_that_contain_a_token_are_literal_text_while_standalone_tokens_still_expand() {
    let me = fields(json!({"name":"Rohit","_id":"member-1"}));
    let now = super::super::js::date_parse("2026-10-10T09:00:00Z");
    let values = json!({"email":"sales@meta.com","other":"rohit@me.com"});
    assert_eq!(resolve_template_values(&values, &me, now), values);
    assert_eq!(
        resolve_template_values(&json!({"text":"Owner @me, due @today"}), &me, now),
        json!({"text":"Owner Rohit, due 2026-10-10"})
    );
}

// TS: databaseDataBugs.test.ts:29 "a relation preset to a deleted row is dropped, so rows still add and upsert"
#[test]
fn a_relation_preset_to_a_deleted_row_is_dropped_so_rows_still_add_and_upsert() {
    let d = fixture("template-deleted-relation");
    let acme = d.call("databases:rowsAdd", json!({"rows":[{"title":"Acme"}]}))["ids"][0].clone();
    let leads = d.w.ok(&d.w.owner,"databases:create",json!({"workspaceId":d.w.ws,"name":"Leads","properties":[
        {"id":"title","name":"Name","type":"title"},
        {"id":"company","name":"Company","type":"relation","settings":{"relation":{"databaseId":d.db,"twoWay":false}}}
    ]}));
    let id = d.w.ok(
        &d.w.owner,
        "databaseTemplates:save",
        json!({"databaseId":leads,"name":"Acme lead","values":{"company":[acme]}}),
    );
    d.w.ok(&d.w.owner, "databaseTemplates:configure", json!({"databaseId":leads,"defaultId":id}));
    d.call("databases:rowsUpdate", json!({"edits":[{"rowId":acme,"values":{},"archived":true}]}));
    let added = d.w.ok(&d.w.owner, "databases:rowsAdd", json!({"databaseId":leads,"rows":[{"title":"Ravi"}]}));
    let row = d.w.ok(&d.w.owner, "databases:row", json!({"databaseId":leads,"rowId":added["ids"][0]}));
    assert_eq!(row["values"].get("company").unwrap_or(&json!([])), &json!([]));
    let upsert = d.w.ok(
        &d.w.owner,
        "databases:rowsAdd",
        json!({"databaseId":leads,"keyProperty":"title","rows":[{"title":"Ravi"},{"title":"Meera"}]}),
    );
    assert_eq!(upsert["added"], 1);
    assert_eq!(upsert["updated"], 1);
}

// TS: lib/access.ts:570-575 docPlace; review-332 project check.
#[test]
fn template_pages_follow_the_database_place_and_refuse_missing_or_archived_owners() {
    let d = fixture("template-place");
    let id = d.save("Inbound", json!({}));
    let page = d.templates()[0]["pageId"].as_str().unwrap().to_owned();
    let project = d.w.ok(&d.w.owner, "projects:create", json!({"workspaceId":d.w.ws,"name":"Private"}));
    let folder = d.w.ok(&d.w.owner, "folders:create", json!({"projectId":project,"name":"Hidden"}));
    d.w.patch(Table::Databases, d.db.as_str().unwrap(), json!({"projectId":project,"folderId":folder}));
    d.w.patch(Table::Docs, &page, json!({"projectId":project}));
    let place = || {
        d.w.app
            .store
            .read(|r| {
                let ctx = Ctx::new(&d.w.app, &d.w.owner);
                let me = r.get(Table::Members, &d.w.me)?.unwrap();
                let doc = r.get(Table::Docs, &page)?.unwrap();
                Ok(crate::access::access(&ctx, r, &me).doc_place(&doc, None))
            })
            .unwrap()
    };
    let placed = place().unwrap();
    assert_eq!(placed.project_id.as_deref(), project.as_str());
    assert_eq!(placed.folder_id.as_deref(), folder.as_str());
    d.w.patch(Table::Databases, d.db.as_str().unwrap(), json!({"archived":true}));
    assert!(matches!(place(), Err(AppError::App { code: "not_found", ref message })
        if message == "No such template page"));
    d.w.patch(Table::Databases, d.db.as_str().unwrap(), json!({"archived":false}));
    d.w.patch(Table::Docs, &page, json!({"projectId":null}));
    assert!(matches!(place(), Err(AppError::App { code: "not_found", ref message })
        if message == "No such template page"));
    d.w.patch(Table::Docs, &page, json!({"projectId":project}));
    d.w.app.store.write(|w| w.delete(Table::DatabaseTemplates, id.as_str().unwrap())).unwrap();
    assert!(matches!(place(), Err(AppError::App { code: "not_found", ref message })
        if message == "No such template page"));
}

// TS: databaseTemplates.ts:145-151: an absent expectedRevision is omitted, and baseVersion still guards the copy.
#[test]
fn copying_a_template_to_a_page_without_revision_metadata_uses_its_live_version() {
    let d = fixture("template-no-revision");
    d.save("Inbound", json!({}));
    let source = d.templates()[0]["pageId"].clone();
    d.body(&source, json!([{"type":"paragraph","content":"Copied body"}]));
    let row = d.call("databases:rowsAdd", json!({"template":"","rows":[{}]}))["ids"][0].clone();
    let page = d.call("databases:ensurePage", json!({"rowId":row}));
    d.w.patch(Table::Docs, page.as_str().unwrap(), json!({"revision":null}));
    d.w.app
        .store
        .write(|w| {
            let me = w.get(Table::Members, &d.w.me)?.unwrap();
            let copied = copy_template_page(
                &Ctx::new(&d.w.app, &d.w.owner),
                w,
                &me,
                d.db.as_str().unwrap(),
                row.as_str().unwrap(),
                source.as_str().unwrap(),
            )?;
            assert!(copied.is_empty());
            Ok(())
        })
        .unwrap();
    assert!(d.markdown(&page).contains("Copied body"));
}

fn external_template_raw(w: &World, table: Table, id: &str, key: &str, value: Value) {
    w.app
        .store
        .write(|tx| {
            let text: String =
                tx.conn().query_row(&format!("select doc from {} where id=?1", table.name()), [id], |r| r.get(0))?;
            let mut doc: Value = serde_json::from_str(&text)?;
            doc[key] = value;
            Ok(tx.conn().execute(&format!("update {} set doc=?2 where id=?1", table.name()), [id, &doc.to_string()])?)
        })
        .unwrap();
}

type TemplateSnapshot = (Vec<(String, String, f64, String)>, Vec<(String, i64, Vec<u8>)>);
fn external_template_snapshot(w: &World) -> TemplateSnapshot {
    w.app
        .store
        .read(|r| {
            let mut out = Vec::new();
            for table in Table::ALL {
                let mut s = r.conn().prepare(&format!("select id,created,doc from {} order by id", table.name()))?;
                out.extend(
                    s.query_map([], |r| Ok((table.name().to_owned(), r.get(0)?, r.get(1)?, r.get(2)?)))?
                        .collect::<Result<Vec<_>, _>>()?,
                );
            }
            let mut ops = r.conn().prepare("select seq,hlc,tbl,id,field,value from ops order by seq")?;
            let rows = ops.query_map([], |row| {
                let values = (
                    row.get::<_, i64>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, i64>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, String>(4)?,
                    row.get::<_, Option<String>>(5)?,
                );
                Ok(("ops".to_owned(), values.0.to_string(), 0.0, serde_json::to_string(&values).unwrap()))
            })?;
            out.extend(rows.collect::<Result<Vec<_>, _>>()?);
            let mut s = r.conn().prepare("select id,n,bytes from fileChunks order by id,n")?;
            let bytes = s.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?.collect::<Result<Vec<_>, _>>()?;
            Ok((out, bytes))
        })
        .unwrap()
}

fn external_template_image(d: &Fixture, id: &Value) -> (Value, String, String) {
    let page = d.templates().iter().find(|t| t["_id"] == *id).unwrap()["pageId"].clone();
    let storage =
        d.w.app
            .store
            .write(|tx| {
                storage::put_bytes(tx, "external-image", b"old image bytes")?;
                storage::record_upload(
                    tx,
                    &UploadRecord {
                        path: "external-image".into(),
                        store: "postgres".into(),
                        key: "external-image".into(),
                        workspace_id: d.w.ws.clone(),
                        owner: d.w.me.clone(),
                        size: 15,
                        sha256: "fixture".into(),
                        content_type: Some("image/png".into()),
                        grant: None,
                    },
                )
            })
            .unwrap();
    let media=d.w.put(Table::DocMedia,json!({"workspaceId":d.w.ws,"docId":page,"storageId":storage,"name":"Image","size":15,"contentType":"image/png","createdBy":d.w.me}));
    d.body(&page, json!([{"type":"image","props":{"url":format!("atlas://file/{storage}")}}]));
    (page, storage, media)
}

fn external_provenance_template_presets_remain_inert_across_duplicate_with_and_without_page(with_page: bool) {
    let d = fixture("external-template-preset");
    let target = d.w.ok(&d.w.owner, "databases:create", json!({"workspaceId":d.w.ws,"name":"Targets"}));
    let target_row = d.w.ok(&d.w.owner, "databases:rowsAdd", json!({"databaseId":target,"rows":[{"title":"Target"}]}))
        ["ids"][0]
        .clone();
    let mut props = d.call("databases:get", json!({}))["database"]["properties"].clone();
    props.as_array_mut().unwrap().push(json!({"id":"rel","name":"Link","type":"relation","settings":{"relation":{"databaseId":target,"twoWay":false}}}));
    d.call("databases:properties", json!({"properties":props}));
    let id = d.save("Preset", json!({}));
    if with_page {
        let (_, storage, _) = external_template_image(&d, &id);
        d.call("databaseTemplates:save", json!({"templateId":id,"name":"Preset","values":{"files":[storage]}}));
    } else {
        d.w.patch(Table::DatabaseTemplates, id.as_str().unwrap(), json!({"pageId":null}));
    }
    let mut values = d.templates().iter().find(|t| t["_id"] == id).unwrap()["values"].clone();
    values["rel"] = json!([format!("{}\0", target_row.as_str().unwrap())]);
    external_template_raw(&d.w, Table::DatabaseTemplates, id.as_str().unwrap(), "values", values.clone());
    let original = d.call("databases:rowsAdd", json!({"template":"Preset","rows":[{}]}));
    assert_eq!(d.row(&original["ids"][0])["values"]["rel"], json!([]), "old raw preset is inert");
    let before = external_template_snapshot(&d.w);
    let ops = d.w.app.store.ops_since(0, 10000).unwrap();
    let result = d.w.call(&d.w.owner, "databaseTemplates:duplicate", json!({"databaseId":d.db,"templateId":id}));
    if let Ok(copy) = &result {
        let name = d.templates().iter().find(|t| t["_id"] == *copy).unwrap()["name"].clone();
        let added = d.call("databases:rowsAdd", json!({"template":name,"rows":[{}]}));
        assert_eq!(
            d.row(&added["ids"][0])["values"]["rel"],
            json!([]),
            "duplicate cleaned an inert preset into a live link"
        );
    }
    let error = result.expect_err("unsafe borrowed template must refuse");
    assert!(error.to_string().contains("U+0000"), "{error}");
    assert_eq!(
        external_template_snapshot(&d.w),
        before,
        "templates, pages, content, media, storage, file bytes, edges and jobs roll back"
    );
    assert_eq!(d.w.app.store.ops_since(0, 10000).unwrap(), ops);
    values["rel"] = json!([target_row]);
    external_template_raw(&d.w, Table::DatabaseTemplates, id.as_str().unwrap(), "values", values);
    let copy = d.call("databaseTemplates:duplicate", json!({"templateId":id}));
    let name = d.templates().iter().find(|t| t["_id"] == copy).unwrap()["name"].clone();
    let added = d.call("databases:rowsAdd", json!({"template":name,"rows":[{}]}));
    assert_eq!(d.row(&added["ids"][0])["values"]["rel"], json!([target_row]));
    assert_eq!(d.row(&added["ids"][0]).get("pageId").is_some(), with_page);
}

#[test]
fn external_provenance_template_preset_without_page() {
    external_provenance_template_presets_remain_inert_across_duplicate_with_and_without_page(false);
}
#[test]
fn external_provenance_template_preset_with_page_and_file() {
    external_provenance_template_presets_remain_inert_across_duplicate_with_and_without_page(true);
}

fn external_provenance_template_copy_checks_other_borrowed_fields_and_rolls_back_files(field: &str) {
    let d = fixture("external-template-fields");
    let id = d.save("Safe", json!({}));
    let (page, mut storage, mut media) = external_template_image(&d, &id);
    if ["mediaName", "storageKey", "storageHash"].contains(&field) {
        // The first safe attachment is copied before the late unsafe claim refuses.
        storage =
            d.w.app
                .store
                .write(|tx| {
                    storage::put_bytes(tx, "external-late-image", b"later")?;
                    storage::record_upload(
                        tx,
                        &UploadRecord {
                            path: "external-late-image".into(),
                            store: "postgres".into(),
                            key: "external-late-image".into(),
                            workspace_id: d.w.ws.clone(),
                            owner: d.w.me.clone(),
                            size: 5,
                            sha256: "fixture".into(),
                            content_type: Some("image/png".into()),
                            grant: None,
                        },
                    )
                })
                .unwrap();
        media=d.w.put(Table::DocMedia,json!({"workspaceId":d.w.ws,"docId":page,"storageId":storage,"name":"Late","size":5,"contentType":"image/png","createdBy":d.w.me}));
    }
    match field {
        "name" => {
            external_template_raw(&d.w, Table::DatabaseTemplates, id.as_str().unwrap(), "name", json!("old\0name"))
        }
        "pageId" => external_template_raw(
            &d.w,
            Table::DatabaseTemplates,
            id.as_str().unwrap(),
            "pageId",
            json!(format!("{}\0", page.as_str().unwrap())),
        ),
        "projectId" | "folderId" => external_template_raw(
            &d.w,
            Table::Docs,
            page.as_str().unwrap(),
            field,
            json!(format!(
                "{}\0",
                krnl_core::new_id(if field == "projectId" { Table::Projects } else { Table::Folders })
            )),
        ),
        "mediaName" => external_template_raw(&d.w, Table::DocMedia, &media, "name", json!("old\0name")),
        "storageKey" => external_template_raw(&d.w, Table::Storage, &storage, "key", json!("external-late-image\0")),
        _ => external_template_raw(&d.w, Table::Storage, &storage, "sha256", json!("old\0hash")),
    }
    let before = external_template_snapshot(&d.w);
    let ops = d.w.app.store.ops_since(0, 10000).unwrap();
    let result = d.w.call(&d.w.owner, "databaseTemplates:duplicate", json!({"databaseId":d.db,"templateId":id}));
    let error = result.expect_err(&format!("borrowed {field} must refuse"));
    assert!(error.to_string().contains("U+0000"), "{field}: {error}");
    assert_eq!(external_template_snapshot(&d.w), before, "{field}: partial copies must roll back");
    assert_eq!(d.w.app.store.ops_since(0, 10000).unwrap(), ops, "{field}");
}
#[test]
fn external_provenance_template_name() {
    external_provenance_template_copy_checks_other_borrowed_fields_and_rolls_back_files("name");
}

#[test]
fn external_provenance_template_page_id() {
    external_provenance_template_copy_checks_other_borrowed_fields_and_rolls_back_files("pageId");
}

#[test]
fn external_provenance_template_project_id() {
    external_provenance_template_copy_checks_other_borrowed_fields_and_rolls_back_files("projectId");
}

#[test]
fn external_provenance_template_folder_id() {
    external_provenance_template_copy_checks_other_borrowed_fields_and_rolls_back_files("folderId");
}

#[test]
fn external_provenance_template_media_name() {
    external_provenance_template_copy_checks_other_borrowed_fields_and_rolls_back_files("mediaName");
}

#[test]
fn external_provenance_template_storage_key() {
    external_provenance_template_copy_checks_other_borrowed_fields_and_rolls_back_files("storageKey");
}

#[test]
fn external_provenance_template_storage_hash() {
    external_provenance_template_copy_checks_other_borrowed_fields_and_rolls_back_files("storageHash");
}

#[test]
fn external_provenance_fresh_template_text_still_strips_nul_control() {
    let d = fixture("external-fresh-text");
    let id = d.save("New\0template", json!({"text":"new\0 value","title":"literal\\u0000"}));
    let template = d.templates().into_iter().find(|t| t["_id"] == id).unwrap();
    assert_eq!(template["name"], "Newtemplate");
    assert_eq!(template["values"]["text"], "new value");
    assert_eq!(template["values"]["title"], "literal\\u0000");
    let copy = d.call("databaseTemplates:duplicate", json!({"templateId":id}));
    let name = d.templates().into_iter().find(|t| t["_id"] == copy).unwrap()["name"].clone();
    let added = d.call("databases:rowsAdd", json!({"template":name,"rows":[{}]}));
    assert_eq!(d.row(&added["ids"][0])["values"]["text"], "new value");
}

// TS: databaseTemplates.ts:100 and prosemirror.ts:447 keep bodies as JSON-encoded strings.
#[test]
fn parent_encoded_template_body_preserves_nul_text() {
    let d = fixture("encoded-template-body");
    let id = d.save("Body", json!({}));
    let (page, storage, _) = external_template_image(&d, &id);
    let text = "pasted\0body literal\\u0000";
    // Use the normal prepared-document writer, rather than a raw legacy row fixture.
    d.body(
        &page,
        json!([{"type":"paragraph","content":text},
               {"type":"image","props":{"url":format!("atlas://file/{storage}")}}]),
    );
    let text_of = |page: &Value| {
        d.w.app.store.read(|r| Ok(live_document(r, page.as_str().unwrap())?.doc.text_content())).unwrap()
    };
    assert!(text_of(&page).contains(text));
    let copy = d.call("databaseTemplates:duplicate", json!({"templateId":id}));
    let template = d.templates().into_iter().find(|t| t["_id"] == copy).unwrap();
    assert!(text_of(&template["pageId"]).contains(text));
    let added = d.call("databases:rowsAdd", json!({"template":template["name"],"rows":[{}]}));
    assert!(text_of(&d.row(&added["ids"][0])["pageId"]).contains(text));
}

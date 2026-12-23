//! Export assertions from the TypeScript tests, plus refusals and detail paging.
use super::*;
use crate::functions::fields;
use crate::functions::prosemirror::commit_prepared_document;
use crate::functions::world::{person, World};
use krnl_docs::document::blocks_node;

struct Fixture {
    w: World,
    db: Value,
}

fn title() -> Value {
    json!({"id":"title","name":"Name","type":"title"})
}

fn fixture(name: &str) -> Fixture {
    let w = World::new(name);
    let db = w.ok(&w.owner, "databases:create", json!({"workspaceId":w.ws,"name":"Leads"}));
    Fixture { w, db }
}

impl Fixture {
    fn args(&self, more: Value) -> Value {
        let mut a = fields(more);
        a.insert("databaseId".into(), self.db.clone());
        Value::Object(a)
    }
    fn call(&self, path: &str, more: Value) -> Value {
        self.w.ok(&self.w.owner, path, self.args(more))
    }
    fn archive(&self) -> Value {
        self.call("databaseExport:archivePage", json!({}))
    }
    fn add(&self, rows: Value) -> Vec<Value> {
        self.call("databases:rowsAdd", json!({"rows":rows}))["ids"].as_array().unwrap().clone()
    }
    fn page(&self, row: &Value) -> Value {
        self.call("databases:ensurePage", json!({"rowId":row}))
    }
    fn details(&self, row: &Value, resource: &str, cursor: Option<&str>) -> Value {
        let mut a = json!({"rowId":row,"resource":resource});
        if let Some(c) = cursor {
            a["cursor"] = json!(c);
        }
        self.call("databaseExport:archiveDetails", a)
    }
    fn body(&self, page: &Value) {
        self.w
            .app
            .store
            .write(|w| {
                let me = w.get(Table::Members, &self.w.me)?.unwrap();
                let id = page.as_str().unwrap();
                let doc = w.get(Table::Docs, id)?.unwrap();
                commit_prepared_document(
                    &Ctx::new(&self.w.app, &self.w.owner),
                    w,
                    &me,
                    json!({
                        "docId":id,"expectedRevision":doc.get("revision"),
                        "content":blocks_node(&json!([
                            {"type":"heading","props":{"level":2},"content":"Quote"},
                            {"type":"paragraph","content":"Quoted ₹20,000"}
                        ]))?.to_json_string()
                    }),
                )?;
                Ok(())
            })
            .unwrap();
    }
    fn refusal(&self, path: &str, more: Value, code: &str, message: &str) {
        match self.w.call(&self.w.owner, path, self.args(more)) {
            Err(AppError::App { code: got, message: words, .. }) => {
                assert_eq!(got, code);
                assert_eq!(words, message);
            }
            other => panic!("expected {code}: {message}, got {other:?}"),
        }
    }
}

// TS: hub/convex/databaseExport.test.ts:7. All assertions, including the live editor body and ACL.
#[test]
fn json_archive_includes_archived_rows_live_rich_pages_and_comments_under_database_acl() {
    let f = fixture("export-rich");
    let row = f.add(json!([{"title":"Acme"}]))[0].clone();
    let page = f.page(&row);
    f.body(&page);
    f.call("databasePages:comment", json!({"rowId":row,"body":"Accepted"}));
    f.call("databases:rowsUpdate", json!({"edits":[{"rowId":row,"values":{},"archived":true}]}));
    let archive = f.archive();
    assert_eq!(archive["database"]["properties"][0]["type"], "title");
    assert_eq!(archive["views"].as_array().unwrap().len(), 1);
    assert_eq!(archive["rows"][0]["archived"], true);
    assert_eq!(archive["rows"][0]["page"]["blocks"][0]["type"], "heading");
    assert!(archive["rows"][0]["page"]["markdown"].as_str().unwrap().contains("₹20,000"));
    assert_eq!(archive["rows"][0]["comments"][0]["body"], "Accepted");
    let outsider = person("outsider");
    f.w.ok(&outsider, "users:ensure", json!({}));
    assert!(f.w.call(&outsider, "databaseExport:archivePage", f.args(json!({}))).is_err());
}

// TS: hub/convex/databaseExportPaging.test.ts:13. SQL float configuration is specific to Postgres;
// close creation times, the three batches and the late insertion exercise the same sequence cursor.
#[test]
fn json_export_lists_every_row_once_across_pages() {
    let f = fixture("export-paging");
    let mut created = Vec::new();
    for batch in 0..3 {
        created.extend(f.add(json!((0..68).map(|i| json!({"title":format!("Lead {batch}-{i}")})).collect::<Vec<_>>())));
    }
    f.w.app
        .store
        .write(|w| {
            for (i, id) in created.iter().enumerate() {
                w.conn().execute(
                    "update databaseRows set created = ?1 where id = ?2",
                    krnl_store::rusqlite::params![1_793_896_283_157.0 + i as f64 * 0.001, id.as_str().unwrap()],
                )?;
            }
            Ok(())
        })
        .unwrap();
    let mut exported = Vec::new();
    let mut pages = 0;
    let mut args = json!({});
    loop {
        let page = f.call("databaseExport:archivePage", args);
        pages += 1;
        exported.extend(page["rows"].as_array().unwrap().iter().map(|r| r["_id"].clone()));
        if pages == 1 {
            assert!(page.get("database").is_some());
            assert_eq!(page["cursor"], "100");
            created.extend(f.add(json!([{"title":"Late lead"}])));
        } else {
            assert!(page.get("database").is_none());
            assert!(page.get("views").is_none());
        }
        if page["cursor"].is_null() {
            break;
        }
        args = json!({"cursor":page["cursor"]});
    }
    assert_eq!(pages, 3);
    assert_eq!(exported.iter().map(Value::to_string).collect::<std::collections::HashSet<_>>().len(), exported.len());
    assert_eq!(exported, created);
}

// TS: hub/convex/databaseExportPaging.test.ts:51. The exact refusal is also asserted.
#[test]
fn json_export_refuses_a_cursor_it_did_not_issue() {
    let f = fixture("export-bad-cursor");
    for cursor in ["{\"not\":\"a sequence\"}", "NaN", "Infinity", "-Infinity", "1e999", "1,000"] {
        f.refusal(
            "databaseExport:archivePage",
            json!({"cursor":cursor}),
            "bad_request",
            "This export cursor is not valid. Start the export again.",
        );
    }
}

// TS: hub/convex/databaseDataBugs.test.ts:100. Covers the stored values, search and export assertions.
#[test]
fn deleting_a_property_removes_its_values_from_search_and_export() {
    let f = fixture("export-deleted-property");
    f.call("databases:properties", json!({"properties":[title(),{"id":"notes","name":"Notes","type":"text"}]}));
    let row = f.add(json!([{"title":"Acme","notes":"confidential pricing"}]))[0].clone();
    f.call("databases:properties", json!({"properties":[title()]}));
    let stored = f.w.app.store.read(|r| r.get(Table::DatabaseRows, row.as_str().unwrap())).unwrap().unwrap();
    assert!(stored.get("values").unwrap().get("notes").is_none());
    assert!(!str_of(&stored, "searchText").contains("confidential"));
    assert!(!f.archive()["rows"].to_string().contains("confidential"));
    // Imported stale values are filtered even before any property-change cleanup can run.
    f.w.patch(
        Table::DatabaseRows,
        row.as_str().unwrap(),
        json!({"values":{"title":"Acme","notes":"confidential pricing"}}),
    );
    assert!(!f.archive()["rows"].to_string().contains("confidential"));
}

// TS: hub/convex/databasePersonal.test.ts:5,42-45. The export branch of the list/open/export/embed loop;
// editing, other lists and embeds belong to their own modules.
#[test]
fn personal_views_are_creator_only_on_export_and_viewers_can_own_views() {
    let f = fixture("export-personal");
    let viewer = person("viewer");
    let user = f.w.put(Table::Users, json!({"tokenIdentifier":viewer.token_identifier,"name":"Viewer"}));
    let member = f.w.put(
        Table::Members,
        json!({"workspaceId":f.w.ws,"userId":user,"name":"Viewer","kind":"human","role":"member"}),
    );
    f.w.put(Table::Grants, json!({"workspaceId":f.w.ws,"memberId":member,"perms":{"docs":"view","chat":"none","issues":"none","boards":"none","agents":"none"}}));
    let personal = f.w.ok(
        &viewer,
        "databases:saveView",
        f.args(json!({
            "name":"My leads","type":"table","visibility":"personal",
            "config":{"filters":{"propertyId":"title","op":"contains","value":"Acme"}}
        })),
    );
    let seen = f.w.ok(&viewer, "databaseExport:archivePage", f.args(json!({})));
    assert!(seen["views"].as_array().unwrap().iter().any(|v| v["_id"] == personal));
    assert!(!f.archive()["views"].as_array().unwrap().iter().any(|v| v["_id"] == personal));
}

// TS: hub/convex/databaseComputed.test.ts:175,239-241. The archive assertions; computed reads and
// SQL refusals belong to databases. Seed materialised computed cells to prove neither is exported.
#[test]
fn computed_export_does_not_reveal_restricted_related_inputs() {
    let f = fixture("export-computed");
    let target = f.w.ok(&f.w.owner, "databases:create", json!({"workspaceId":f.w.ws,"name":"Secret amounts","properties":[title(),{"id":"amount","name":"Amount","type":"number"}]}));
    let inputs = f.w.ok(
        &f.w.owner,
        "databases:rowsAdd",
        json!({"databaseId":target,"rows":[{"title":"Secret title","amount":900}]}),
    )["ids"]
        .clone();
    f.call("databases:properties", json!({"properties":[title(),
        {"id":"rel","name":"Inputs","type":"relation","settings":{"relation":{"databaseId":target}}},
        {"id":"total","name":"Total","type":"rollup","settings":{"rollup":{"relationId":"rel","propertyId":"amount","operation":"sum"}}},
        {"id":"formula","name":"Formula","type":"formula","settings":{"formula":{"expression":"prop(\"Total\") * 2","resultType":"number"}}}
    ]}));
    let row = f.add(json!([{"title":"Visible row","rel":inputs}]))[0].clone();
    f.call("databases:saveView", json!({"name":"Formula sorted","type":"table","config":{"sorts":[{"propertyId":"formula","direction":"desc"}]}}));
    f.w.patch(Table::DatabaseRows, row.as_str().unwrap(), json!({"values":{"title":"Visible row","rel":inputs,"total":900,"formula":1800},"computedErrors":{"total":"restricted"}}));
    let (guest, _) = f.w.join("guest");
    let project = f.w.ok(&f.w.owner, "projects:create", json!({"workspaceId":f.w.ws,"name":"Private"}));
    let folder = f.w.ok(&f.w.owner, "folders:create", json!({"projectId":project,"name":"Hidden"}));
    f.w.ok(&f.w.owner, "folders:setAccess", json!({"folderId":folder,"members":[]}));
    f.w.patch(Table::Databases, target.as_str().unwrap(), json!({"projectId":project,"folderId":folder}));
    let archive = f.w.ok(&guest, "databaseExport:archivePage", f.args(json!({})));
    assert!(archive["rows"][0]["values"].get("total").is_none());
    assert!(archive["rows"][0]["values"].get("formula").is_none());
    assert!(archive["rows"][0].get("computedErrors").is_none());
}

// TS: hub/convex/databaseAgent.test.ts:220,294-303. Export links and schema only; agent dispatch,
// CSV mapping, computed query answers and bulk writes are covered in their own modules.
#[test]
fn archives_preserve_relation_links_and_target_schema_ids() {
    let f = fixture("export-links");
    let target = f.w.ok(&f.w.owner, "databases:create", json!({"workspaceId":f.w.ws,"name":"Invoices"}));
    let invoices = f.w.ok(
        &f.w.owner,
        "databases:rowsAdd",
        json!({"databaseId":target,"rows":[{"title":"Invoice A"},{"title":"Invoice B"}]}),
    )["ids"]
        .clone();
    f.call("databases:properties", json!({"properties":[title(),{"id":"rel","name":"Invoices","type":"relation","settings":{"relation":{"databaseId":target}}}]}));
    let imported = f.add(json!([{"title":"CSV lead","rel":[invoices[1]]}]));
    let source_archive = f.archive();
    let target_archive = f.w.ok(&f.w.owner, "databaseExport:archivePage", json!({"databaseId":target}));
    assert_eq!(source_archive["rows"][0]["values"]["rel"], json!([invoices[1]]));
    let relation =
        source_archive["database"]["properties"].as_array().unwrap().iter().find(|p| p["id"] == "rel").unwrap();
    let paired = relation["settings"]["relation"]["pairedPropertyId"].as_str().unwrap();
    let row = target_archive["rows"].as_array().unwrap().iter().find(|r| r["_id"] == invoices[1]).unwrap();
    assert_eq!(row["values"][paired], json!(imported));
    assert_eq!(relation["settings"]["relation"]["databaseId"], target_archive["database"]["_id"]);
}

// TS: hub/convex/databaseAgent.test.ts:386,418-424. The two archive assertions; CSV cell formatting
// and parsing belong to shared/databaseCsv and database_shared, so supply their resolved values.
#[test]
fn archives_keep_relation_ids_for_comma_titles_and_separate_title_pieces() {
    let f = fixture("export-comma-titles");
    let target = f.w.ok(&f.w.owner, "databases:create", json!({"workspaceId":f.w.ws,"name":"People"}));
    let people = f.w.ok(
        &f.w.owner,
        "databases:rowsAdd",
        json!({"databaseId":target,"rows":[{"title":"Smith, John"},{"title":"Asha"},{"title":"Smith"}]}),
    )["ids"]
        .clone();
    f.call("databases:properties", json!({"properties":[title(),
        {"id":"rel","name":"Contacts","type":"relation","settings":{"relation":{"databaseId":target}}},
        {"id":"tags","name":"Tags","type":"multi_select","settings":{"options":[{"id":"big","name":"Big, urgent","color":"red"},{"id":"new","name":"New","color":"blue"}]}}
    ]}));
    let first = f.add(json!([{"title":"Lead","rel":[people[0],people[1]],"tags":["big","new"]}]))[0].clone();
    let archive = f.archive();
    let row = archive["rows"].as_array().unwrap().iter().find(|r| r["_id"] == first).unwrap();
    assert_eq!(row["values"]["rel"], json!([people[0], people[1]]));
    let second = f.add(json!([{"title":"Two","rel":[people[2],people[1]]}]))[0].clone();
    let archive = f.archive();
    let row = archive["rows"].as_array().unwrap().iter().find(|r| r["_id"] == second).unwrap();
    assert_eq!(row["values"]["rel"], json!([people[2], people[1]]));
}

#[test]
fn missing_database_and_row_refusals_and_access_precede_cursors_and_row_pages() {
    let f = fixture("export-refusals");
    let absent_db = krnl_core::id::new_id(Table::Databases);
    let absent_row = krnl_core::id::new_id(Table::DatabaseRows);
    for path in ["databaseExport:archivePage", "databaseExport:archiveDetails"] {
        let mut a = json!({"databaseId":absent_db,"cursor":"bad"});
        if path.ends_with("Details") {
            a["rowId"] = json!(absent_row);
            a["resource"] = json!("attachments");
        }
        assert_eq!(f.w.refused(&f.w.owner, path, a), "No such database");
    }
    f.refusal(
        "databaseExport:archiveDetails",
        json!({"rowId":absent_row,"resource":"comments"}),
        "not_found",
        "No such row",
    );
    let other = f.w.ok(&f.w.owner, "databases:create", json!({"workspaceId":f.w.ws,"name":"Other"}));
    let foreign = f.w.ok(&f.w.owner, "databases:rowsAdd", json!({"databaseId":other,"rows":[{"title":"Foreign"}]}))
        ["ids"][0]
        .clone();
    f.refusal(
        "databaseExport:archiveDetails",
        json!({"rowId":foreign,"resource":"attachments"}),
        "not_found",
        "No such row",
    );
    let outsider = person("outsider");
    f.w.ok(&outsider, "users:ensure", json!({}));
    assert_eq!(
        f.w.refused(
            &outsider,
            "databaseExport:archiveDetails",
            f.args(json!({"rowId":absent_row,"resource":"comments","cursor":"bad"}))
        ),
        "You are not in this workspace"
    );
    f.w.patch(Table::Databases, f.db.as_str().unwrap(), json!({"archived":true}));
    f.refusal("databaseExport:archivePage", json!({"cursor":"bad"}), "not_found", "No such database");
    f.refusal(
        "databaseExport:archiveDetails",
        json!({"rowId":absent_row,"resource":"comments"}),
        "not_found",
        "No such database",
    );
}

#[test]
fn conversion_refuses_page_before_bad_cursor_but_details_still_work() {
    let f = fixture("export-conversion");
    let row = f.add(json!([{"title":"Acme"}]))[0].clone();
    f.w.patch(Table::Databases, f.db.as_str().unwrap(), json!({"conversion":{}}));
    f.refusal(
        "databaseExport:archivePage",
        json!({"cursor":"bad"}),
        "conflict",
        "Finish the property conversion before exporting",
    );
    assert_eq!(f.details(&row, "comments", None)["page"], json!([]));
}

#[test]
fn invalid_row_pages_refuse_both_queries_and_comments_ignore_page_links() {
    let f = fixture("export-invalid-page");
    let rows = f.add(json!([{"title":"A"},{"title":"B"}]));
    let page = f.page(&rows[0]);
    for patch in [json!({"databaseRowId":rows[1]}), json!({"databaseRowId":rows[0],"workspaceId":"foreign"})] {
        f.w.patch(Table::Docs, page.as_str().unwrap(), patch);
        f.refusal("databaseExport:archivePage", json!({}), "not_found", "Invalid row page");
        f.refusal(
            "databaseExport:archiveDetails",
            json!({"rowId":rows[0],"resource":"attachments"}),
            "not_found",
            "Invalid row page",
        );
        assert_eq!(f.details(&rows[0], "comments", None)["page"], json!([]));
    }
}

#[test]
fn absent_pages_and_imported_missing_fields_do_not_panic() {
    let f = fixture("export-imported");
    let row = f.w.put(Table::DatabaseRows, json!({"databaseId":f.db,"sequence":1,"values":{}}));
    assert_eq!(f.archive()["rows"][0]["page"], Value::Null);
    assert_eq!(
        f.details(&json!(row), "attachments", Some("bad")),
        json!({"page":[],"isDone":true,"continueCursor":""})
    );
    let missing_page = krnl_core::id::new_id(Table::Docs);
    f.w.patch(Table::DatabaseRows, &row, json!({"pageId":missing_page}));
    assert_eq!(f.archive()["rows"][0]["page"], Value::Null);
    assert_eq!(f.details(&json!(row), "attachments", None), json!({"page":[],"isDone":true,"continueCursor":""}));
    f.w.patch(Table::DatabaseRows, &row, json!({"pageId":null}));
    let page = f.page(&json!(row));
    f.w.patch(Table::Docs, page.as_str().unwrap(), json!({"revision":null}));
    assert_eq!(f.archive()["rows"][0]["page"]["revision"], 0);
}

#[test]
fn numeric_cursors_follow_javascript_number_and_metadata_requires_an_absent_cursor() {
    let f = fixture("export-number-cursor");
    f.add(json!([{"title":"A"},{"title":"B"},{"title":"C"}]));
    for (cursor, count) in [
        ("", 3),
        (" \u{feff}", 3),
        ("-1", 3),
        ("0x2", 1),
        ("0b10", 1),
        ("0o2", 1),
        ("2e0", 1),
        ("1.5", 2),
        ("+2", 1),
        ("999", 0),
    ] {
        let page = f.call("databaseExport:archivePage", json!({"cursor":cursor}));
        assert_eq!(page["rows"].as_array().unwrap().len(), count, "{cursor}");
        assert!(page.get("database").is_none());
        assert!(page.get("views").is_none());
    }
}

#[test]
fn argument_validation_rejects_unknown_fields_null_cursors_wrong_ids_and_resources() {
    let f = fixture("export-args");
    let row = f.add(json!([{"title":"A"}]))[0].clone();
    for (path, a) in [
        ("databaseExport:archivePage", json!({"cursor":null})),
        ("databaseExport:archivePage", json!({"extra":1})),
        ("databaseExport:archiveDetails", json!({"rowId":row,"resource":"bad"})),
        ("databaseExport:archiveDetails", json!({"rowId":row,"resource":{"comments":null}})),
        ("databaseExport:archiveDetails", json!({"rowId":row,"resource":"comments","cursor":null})),
        ("databaseExport:archiveDetails", json!({"rowId":f.db,"resource":"comments"})),
        ("databaseExport:archiveDetails", json!({"rowId":row,"resource":"comments","extra":1})),
    ] {
        assert!(matches!(f.w.call(&f.w.owner, path, f.args(a)), Err(AppError::BadArgs(_))));
    }
    assert!(matches!(
        f.w.call(&f.w.owner, "databaseExport:archivePage", json!({"databaseId":row})),
        Err(AppError::BadArgs(_))
    ));
}

#[test]
fn archive_caps_resources_at_1000_and_details_page_all_comments_and_live_attachments() {
    let f = fixture("export-resources");
    let row = f.add(json!([{"title":"A"}]))[0].clone();
    let page = f.page(&row);
    let (comments,attachments) = f.w.app.store.write(|w| {
        let mut comments = Vec::new();
        let mut attachments = Vec::new();
        for i in 0..1001 {
            comments.push(json!(w.insert(Table::DatabaseComments,fields(json!({"workspaceId":f.w.ws,"databaseId":f.db,"rowId":row,"body":format!("Comment {i}"),"by":f.w.me})))?));
            w.insert(Table::DocMedia,fields(json!({"docId":page,"name":"Removed","removedAt":1})))?;
            attachments.push(json!(w.insert(Table::DocMedia,fields(json!({"docId":page,"name":format!("File {i}")})))?));
        }
        Ok((comments,attachments))
    }).unwrap();
    let archive = f.archive();
    assert_eq!(archive["rows"][0]["comments"].as_array().unwrap().len(), 1000);
    assert_eq!(archive["rows"][0]["commentsComplete"], false);
    assert_eq!(archive["rows"][0]["page"]["attachments"].as_array().unwrap().len(), 1000);
    assert_eq!(archive["rows"][0]["page"]["attachmentsComplete"], false);
    for (resource, expected) in [("comments", comments), ("attachments", attachments)] {
        let mut all = Vec::new();
        let mut cursor = None;
        let mut pages = 0;
        loop {
            let details = f.details(&row, resource, cursor.as_deref());
            pages += 1;
            all.extend(details["page"].as_array().unwrap().iter().map(|v| v["_id"].clone()));
            if details["isDone"] == true {
                assert_eq!(details["continueCursor"], "_end_cursor");
                break;
            }
            assert_eq!(details["page"].as_array().unwrap().len(), 100);
            cursor = Some(details["continueCursor"].as_str().unwrap().to_owned());
        }
        assert_eq!(pages, 11);
        assert_eq!(all, expected);
        assert_eq!(f.details(&row, resource, Some("_end_cursor"))["page"], json!([]));
    }
    for resource in ["comments", "attachments"] {
        assert!(matches!(
            f.w.call(
                &f.w.owner,
                "databaseExport:archiveDetails",
                f.args(json!({"rowId":row,"resource":resource,"cursor":"bad"}))
            ),
            Err(AppError::BadArgs(_))
        ));
    }
}

#[test]
fn removed_at_falsy_values_differ_between_archive_and_detail_filters() {
    let f = fixture("export-removed-at");
    let row = f.add(json!([{"title":"A"}]))[0].clone();
    let page = f.page(&row);
    for removed in [Value::Null, json!(false), json!(0), json!("")] {
        f.w.put(Table::DocMedia, json!({"docId":page,"removedAt":removed}));
    }
    let kept = f.w.put(Table::DocMedia, json!({"docId":page}));
    assert_eq!(f.archive()["rows"][0]["page"]["attachments"].as_array().unwrap().len(), 5);
    let details = f.details(&row, "attachments", None);
    assert_eq!(details["page"].as_array().unwrap().len(), 1);
    assert_eq!(details["page"][0]["_id"], kept);
    assert_eq!(f.archive()["rows"][0]["page"]["attachmentsComplete"], true);
    assert_eq!(f.archive()["rows"][0]["commentsComplete"], true);
}

#[test]
fn stored_cells_keep_their_exact_json_and_only_computed_and_deleted_properties_are_omitted() {
    let f = fixture("export-cell-kinds");
    let related = f.w.put(Table::DatabaseRows, json!({"databaseId":f.db,"sequence":2,"values":{"title":"Related"}}));
    let values = json!({
        "title":"Smith, John", "text":"Quoted ₹20,000\nNext line", "number":0.125,
        "select":"new", "status":"open", "multi_select":["big","new"],
        "date":{"start":"2026-11-11","end":"2026-11-12","timeZone":"Asia/Kolkata"},
        "person":[f.w.me], "checkbox":false, "url":"https://example.com/a,b",
        "email":"lead@example.com", "phone":"+91 9999999999", "files":[{"name":"Quote, final"}],
        "created_time":123, "created_by":f.w.me, "edited_time":456, "edited_by":f.w.me,
        "unique_id":1, "relation":[related]
    });
    let properties: Vec<_> = values
        .as_object()
        .unwrap()
        .keys()
        .map(|kind| {
            let mut property = json!({"id":kind,"name":kind,"type":kind});
            if kind == "relation" {
                property["settings"] = json!({"relation":{"databaseId":f.db,"twoWay":false}});
            }
            property
        })
        .collect();
    f.w.patch(Table::Databases, f.db.as_str().unwrap(), json!({"properties":properties}));
    let mut stored = fields(values.clone());
    stored.insert("removed".into(), json!("stale secret"));
    let row = f.w.put(Table::DatabaseRows, json!({"databaseId":f.db,"sequence":1,"values":stored}));
    let archive = f.archive();
    assert_eq!(archive["rows"][0]["_id"], row);
    assert_eq!(archive["rows"][0]["values"], values);
}

#[test]
fn restricted_database_refuses_both_queries_before_cursor_and_row_checks() {
    let f = fixture("export-restricted");
    let (guest, _) = f.w.join("guest");
    let project = f.w.ok(&f.w.owner, "projects:create", json!({"workspaceId":f.w.ws,"name":"Private"}));
    let folder = f.w.ok(&f.w.owner, "folders:create", json!({"projectId":project,"name":"Hidden"}));
    f.w.ok(&f.w.owner, "folders:setAccess", json!({"folderId":folder,"members":[]}));
    f.w.patch(Table::Databases, f.db.as_str().unwrap(), json!({"projectId":project,"folderId":folder}));
    for (path, a) in [
        ("databaseExport:archivePage", json!({"cursor":"bad"})),
        (
            "databaseExport:archiveDetails",
            json!({"rowId":krnl_core::id::new_id(Table::DatabaseRows),"resource":"comments","cursor":"bad"}),
        ),
    ] {
        assert_eq!(f.w.refused(&guest, path, f.args(a)), "No such database");
    }
}

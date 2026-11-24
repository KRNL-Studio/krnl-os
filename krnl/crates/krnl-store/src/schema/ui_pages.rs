//! The Intelligent UI's tables (docs/VISION-AND-ARCHITECTURE.md, Phase 2): a Knowledge App Page (`uiPages`),
//! a versioned Tier 1 layout spec bound to databases by their stable ids, and a sandboxed Tier 2 widget
//! (`uiWidgets`), a versioned HTML bundle with the manifest of what it may read and do. Only the core has
//! them, so their numbers are the core's own (krnl-core `Table::UiPages`, `Table::UiWidgets`).

use super::{Migration, Schema};
use crate::Index;
use krnl_core::Table;

pub(super) static SCHEMA: Schema = Schema {
    migrations: &[Migration {
        name: "uiPages/001-tables",
        sql: concat!(
            "create table uiPages (id text primary key, created real not null, doc text not null) without rowid;\n",
            key!("uiPages", "workspaceId"),
            key!("uiPages", "projectId"),
            key!("uiPages", "folderId"),
            key!("uiPages", "slug"),
            key!("uiPages", "embeddedInDocId"),
            "create index uiPages_by_workspaceId on uiPages (ix_workspaceId_t, ix_workspaceId_v, created, id);\n",
            "create index uiPages_by_workspaceId_and_projectId on uiPages",
            " (ix_workspaceId_t, ix_workspaceId_v, ix_projectId_t, ix_projectId_v, created, id);\n",
            "create index uiPages_by_workspaceId_and_slug on uiPages",
            " (ix_workspaceId_t, ix_workspaceId_v, ix_slug_t, ix_slug_v, created, id);\n",
            "create index uiPages_by_folderId on uiPages (ix_folderId_t, ix_folderId_v, created, id);\n",
            "create index uiPages_by_embeddedInDocId on uiPages (ix_embeddedInDocId_t, ix_embeddedInDocId_v, created, id);\n",
            "create table uiWidgets (id text primary key, created real not null, doc text not null) without rowid;\n",
            key!("uiWidgets", "workspaceId"),
            key!("uiWidgets", "projectId"),
            key!("uiWidgets", "slug"),
            "create index uiWidgets_by_workspaceId on uiWidgets (ix_workspaceId_t, ix_workspaceId_v, created, id);\n",
            "create index uiWidgets_by_workspaceId_and_projectId on uiWidgets",
            " (ix_workspaceId_t, ix_workspaceId_v, ix_projectId_t, ix_projectId_v, created, id);\n",
            "create index uiWidgets_by_workspaceId_and_slug on uiWidgets",
            " (ix_workspaceId_t, ix_workspaceId_v, ix_slug_t, ix_slug_v, created, id);\n",
        ),
    }, Migration {
        name: "uiPages/002-widget-folder-and-embedded-cleanup",
        sql: concat!(
            // A widget can be filed in a folder of its project, and leaves it when the folder goes.
            key!("uiWidgets", "folderId"),
            "create index uiWidgets_by_folderId on uiWidgets (ix_folderId_t, ix_folderId_v, created, id);\n",
            // An install is found again by the name it was made under, never a page's slug, which changes.
            key!("uiPages", "installKey"),
            "create index uiPages_by_workspaceId_and_installKey on uiPages",
            " (ix_workspaceId_t, ix_workspaceId_v, ix_installKey_t, ix_installKey_v, created, id);\n",
            // A page inside a doc is wherever the doc is: one made before that keeps no place of its own.
            "update uiPages set doc = json_remove(doc, '$.projectId', '$.folderId')",
            " where json_type(doc, '$.embeddedInDocId') = 'text'",
            " and (json_type(doc, '$.projectId') is not null or json_type(doc, '$.folderId') is not null);\n",
            // An install made before then is named as it was made: its own name, its first page's slug,
            // or (for Round 1 single-page records without `pages`/`install`) the page's own slug. Write
            // both the indexed top-level `installKey` and nested `template.installKey` for replay.
            "update uiPages set doc = json_set(doc, '$.installKey',",
            " coalesce(json_extract(doc, '$.template.installKey'), json_extract(doc, '$.template.install'),",
            " (select json_extract(p.doc, '$.slug') from uiPages p where p.id = json_extract(uiPages.doc, '$.template.pages[0]')),",
            " json_extract(doc, '$.slug')),",
            " '$.template.installKey',",
            " coalesce(json_extract(doc, '$.template.installKey'), json_extract(doc, '$.template.install'),",
            " (select json_extract(p.doc, '$.slug') from uiPages p where p.id = json_extract(uiPages.doc, '$.template.pages[0]')),",
            " json_extract(doc, '$.slug')))",
            " where json_type(doc, '$.template') = 'object'",
            " and (json_type(doc, '$.installKey') is null or json_type(doc, '$.template.installKey') is null)",
            " and coalesce(json_extract(doc, '$.template.installKey'), json_extract(doc, '$.template.install'),",
            " (select json_extract(p.doc, '$.slug') from uiPages p where p.id = json_extract(uiPages.doc, '$.template.pages[0]')),",
            " json_extract(doc, '$.slug')) is not null;\n",
        ),
    }, Migration {
        name: "uiPages/003-database-template-ownership",
        sql: concat!(
            // Stamp pre-existing template-owned databases directly on `databases` with the install's
            // immutable `templateInstallKey` and `templateRef` so `db_list` reports ownership atomically
            // with no page-listing cap.
            "update databases set doc = json_set(doc,",
            " '$.templateInstallKey', coalesce(json_extract(doc, '$.templateInstallKey'),",
            " (select coalesce(json_extract(p.doc, '$.installKey'), json_extract(p.doc, '$.template.installKey'))",
            " from uiPages p, json_each(p.doc, '$.template.databases') d",
            " where json_type(p.doc, '$.template.databases') = 'array'",
            " and json_extract(d.value, '$.id') = databases.id",
            " and coalesce(json_extract(p.doc, '$.installKey'), json_extract(p.doc, '$.template.installKey')) is not null",
            " order by p.created asc, p.id asc limit 1)),",
            " '$.templateRef', coalesce(json_extract(doc, '$.templateRef'),",
            " (select json_extract(d.value, '$.ref')",
            " from uiPages p, json_each(p.doc, '$.template.databases') d",
            " where json_type(p.doc, '$.template.databases') = 'array'",
            " and json_extract(d.value, '$.id') = databases.id",
            " and json_type(d.value, '$.ref') = 'text'",
            " order by p.created asc, p.id asc limit 1)))",
            " where exists (select 1 from uiPages p, json_each(p.doc, '$.template.databases') d",
            " where json_type(p.doc, '$.template.databases') = 'array'",
            " and json_extract(d.value, '$.id') = databases.id",
            " and coalesce(json_extract(p.doc, '$.installKey'), json_extract(p.doc, '$.template.installKey')) is not null",
            " and json_type(d.value, '$.ref') = 'text')",
            " and (json_type(doc, '$.templateInstallKey') is null or json_type(doc, '$.templateRef') is null);\n",
        ),
    }],
    indexes: &[
        Index::new(Table::UiPages, "by_workspaceId", &["workspaceId"]),
        Index::new(Table::UiPages, "by_workspaceId_and_projectId", &["workspaceId", "projectId"]),
        Index::new(Table::UiPages, "by_workspaceId_and_slug", &["workspaceId", "slug"]),
        Index::new(Table::UiPages, "by_folderId", &["folderId"]),
        Index::new(Table::UiPages, "by_embeddedInDocId", &["embeddedInDocId"]),
        Index::new(Table::UiPages, "by_workspaceId_and_installKey", &["workspaceId", "installKey"]),
        Index::new(Table::UiWidgets, "by_workspaceId", &["workspaceId"]),
        Index::new(Table::UiWidgets, "by_workspaceId_and_projectId", &["workspaceId", "projectId"]),
        Index::new(Table::UiWidgets, "by_workspaceId_and_slug", &["workspaceId", "slug"]),
        Index::new(Table::UiWidgets, "by_folderId", &["folderId"]),
    ],
};

#[cfg(test)]
mod tests {
    use crate::{connect, temp_db, Doc, Index, Order, Store};
    use krnl_core::access::Viewer;
    use krnl_core::{new_id, Table};
    use serde_json::{json, Value};

    const UPGRADE: &str = "uiPages/002-widget-folder-and-embedded-cleanup";

    fn all(r: &crate::Read, index: &str, table: Table, eq: &[(&str, &str)]) -> Vec<String> {
        let mut range = Index::get(table, index).unwrap().all();
        for (k, v) in eq {
            range = range.eq(k, *v);
        }
        let anyone = Viewer { user_id: String::new(), memberships: Default::default() };
        r.walk(&range, Order::Asc, None)
            .unwrap()
            .visible_take(&anyone, &|_: &Viewer, _: &Doc| true, 100)
            .into_iter()
            .map(|d| d.get()["_id"].as_str().unwrap().to_owned())
            .collect()
    }

    // A database stamped with uiPages/001 alone (Round 1) gets the widget folder index, the install index and
    // its embedded pages cleaned of a place of their own, once, without touching anything else.
    #[test]
    fn a_round_one_database_is_upgraded_by_the_new_migration() {
        let path = temp_db("ui-pages-upgrade");
        let key = [5u8; 32];
        let (embedded, standalone, first, second, round1_install, widget) = (
            new_id(Table::UiPages),
            new_id(Table::UiPages),
            new_id(Table::UiPages),
            new_id(Table::UiPages),
            new_id(Table::UiPages),
            new_id(Table::UiWidgets),
        );
        let ws = new_id(Table::Workspaces);
        let project = new_id(Table::Projects);
        let folder = new_id(Table::Folders);
        {
            let conn = connect(&path, &key).unwrap();
            conn.execute_batch("create table migrations (name text primary key, at real not null) without rowid")
                .unwrap();
            conn.pragma_update(None, "user_version", crate::NAMED).unwrap();
            for m in super::super::migrations().filter(|m| m.name != UPGRADE) {
                conn.execute_batch(m.sql).unwrap();
                conn.execute("insert into migrations values (?1, 1.0)", [m.name]).unwrap();
            }
            let record = json!({ "id": "crm@v1", "install": null, "pages": [first, second] });
            let round1_record = json!({ "id": "burn-tracker@v1", "databases": [], "widgets": [] });
            let rows: [(&str, &str, Value); 6] = [
                (
                    "uiPages",
                    &embedded,
                    json!({ "workspaceId": ws, "embeddedInDocId": new_id(Table::Docs),
                    "projectId": project, "folderId": folder, "title": "Inside" }),
                ),
                ("uiPages", &standalone, json!({ "workspaceId": ws, "projectId": project, "folderId": folder })),
                ("uiPages", &first, json!({ "workspaceId": ws, "slug": "crm", "template": record })),
                ("uiPages", &second, json!({ "workspaceId": ws, "slug": "crm-costs", "template": record })),
                (
                    "uiPages",
                    &round1_install,
                    json!({ "workspaceId": ws, "slug": "burn-tracker", "template": round1_record }),
                ),
                (
                    "uiWidgets",
                    &widget,
                    json!({ "workspaceId": ws, "projectId": project, "folderId": folder,
                    "slug": "gauge", "manifest": { "slug": "gauge" }, "htmlBundle": "x".repeat(400 * 1024),
                    "bundleBytes": 400 * 1024 }),
                ),
            ];
            for (table, id, doc) in rows {
                conn.execute(
                    &format!("insert into {table} (id, created, doc) values (?1, 1.0, ?2)"),
                    (id, doc.to_string()),
                )
                .unwrap();
            }
        }
        let store = Store::open(&path, &key).unwrap();
        store
            .read(|r| {
                assert_eq!(
                    all(r, "by_folderId", Table::UiWidgets, &[("folderId", &folder)]),
                    std::slice::from_ref(&widget)
                );
                let page = r.get(Table::UiPages, &embedded)?.unwrap();
                assert!(page.get("projectId").is_none() && page.get("folderId").is_none(), "{page:?}");
                assert_eq!(page["title"], "Inside");
                let page = r.get(Table::UiPages, &standalone)?.unwrap();
                assert_eq!((&page["projectId"], &page["folderId"]), (&json!(project), &json!(folder)));
                let mut installed = all(
                    r,
                    "by_workspaceId_and_installKey",
                    Table::UiPages,
                    &[("workspaceId", &ws), ("installKey", "crm")],
                );
                installed.sort();
                let mut want = vec![first.clone(), second.clone()];
                want.sort();
                assert_eq!(installed, want);
                // Both row-level installKey and nested template.installKey are populated,
                // including for Round 1 records that lacked `template.install` and `template.pages`.
                let first_doc = r.get(Table::UiPages, &first)?.unwrap();
                assert_eq!(first_doc["template"]["installKey"], "crm");
                let r1_installed = all(
                    r,
                    "by_workspaceId_and_installKey",
                    Table::UiPages,
                    &[("workspaceId", &ws), ("installKey", "burn-tracker")],
                );
                assert_eq!(r1_installed, vec![round1_install.clone()]);
                let r1_doc = r.get(Table::UiPages, &round1_install)?.unwrap();
                assert_eq!(r1_doc["installKey"], "burn-tracker");
                assert_eq!(r1_doc["template"]["installKey"], "burn-tracker");
                let ran: i64 =
                    r.conn().query_row("select count(*) from migrations where name = ?1", [UPGRADE], |x| x.get(0))?;
                assert_eq!(ran, 1);
                Ok(())
            })
            .unwrap();
        drop(store);
        Store::open(&path, &key).unwrap();
    }

    // A widget's manifest and size are read without its markup, which SQLite keeps; the markup is read alone.
    #[test]
    fn a_widget_is_read_without_its_markup_and_its_markup_alone() {
        let store = Store::open(&temp_db("ui-widget-light"), &[6u8; 32]).unwrap();
        let html = "x".repeat(400 * 1024);
        let id = store
            .write(|w| {
                w.insert(
                    Table::UiWidgets,
                    json!({ "workspaceId": new_id(Table::Workspaces), "slug": "gauge", "manifest": { "slug": "gauge" },
                            "htmlBundle": html })
                    .as_object()
                    .unwrap()
                    .clone(),
                )
            })
            .unwrap();
        store
            .read(|r| {
                let (row, bytes) = r.get_without(Table::UiWidgets, &id, "htmlBundle")?.unwrap();
                assert!(row.get("htmlBundle").is_none());
                assert_eq!(
                    (&row["slug"], &row["manifest"], &row["_id"]),
                    (&json!("gauge"), &json!({ "slug": "gauge" }), &json!(id))
                );
                assert_eq!(bytes, 400 * 1024);
                assert_eq!(r.get_field(Table::UiWidgets, &id, "htmlBundle")?, Some(json!(html)));
                assert_eq!(r.get_field(Table::UiWidgets, &id, "title")?, None);
                let (_, none) = r.get_without(Table::UiWidgets, &id, "title")?.unwrap();
                assert_eq!(none, 0);
                assert!(r.get_without(Table::UiWidgets, &new_id(Table::UiWidgets), "htmlBundle")?.is_none());
                Ok(())
            })
            .unwrap();
    }

    #[test]
    fn database_template_ownership_backfill_stamps_existing_databases() {
        let path = temp_db("ui-pages-003-db-ownership");
        let key = [7u8; 32];
        let store = Store::open(&path, &key).unwrap();
        let ws = new_id(Table::Workspaces);
        let (tpl_db, standalone_db) = store
            .write(|w| {
                let tpl_db = w.insert(
                    Table::Databases,
                    json!({ "workspaceId": ws, "name": "Metered Infra" }).as_object().unwrap().clone(),
                )?;
                let standalone_db = w.insert(
                    Table::Databases,
                    json!({ "workspaceId": ws, "name": "Standalone" }).as_object().unwrap().clone(),
                )?;
                w.insert(
                    Table::UiPages,
                    json!({
                        "workspaceId": ws,
                        "slug": "burn-copy",
                        "installKey": "burn-copy",
                        "template": {
                            "id": "burn-tracker@v2",
                            "installKey": "burn-copy",
                            "databases": [{ "ref": "db_burn_metered", "id": tpl_db }]
                        }
                    })
                    .as_object()
                    .unwrap()
                    .clone(),
                )?;
                // Simulate a store opened before uiPages/003 ran.
                w.conn()
                    .execute("delete from migrations where name = 'uiPages/003-database-template-ownership'", [])?;
                Ok((tpl_db, standalone_db))
            })
            .unwrap();
        drop(store);
        let reopened = Store::open(&path, &key).unwrap();
        reopened
            .read(|r| {
                let d = r.get(Table::Databases, &tpl_db)?.unwrap();
                assert_eq!(d["templateInstallKey"], "burn-copy");
                assert_eq!(d["templateRef"], "db_burn_metered");
                let s = r.get(Table::Databases, &standalone_db)?.unwrap();
                assert!(s.get("templateInstallKey").is_none());
                assert!(s.get("templateRef").is_none());
                Ok(())
            })
            .unwrap();
    }
}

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
        // Retained as a no-op so profiles opened by commit 4723ff98 keep a known migration ledger;
        // database template ownership is now derived atomically from `uiPages` on read (`db_list`).
        name: "uiPages/003-database-template-ownership",
        sql: "select 1;",
    }, Migration {
        // Indexed template predicate so SQLite skips unrelated pages (and their 1 MiB `spec` docs)
        // before fetching `doc` when resolving template database ownership (`db_list`) or legacy
        // rematerialized installs (`install_pages`).
        name: "uiPages/004-template-index",
        sql: concat!(
            "alter table uiPages add column ix_hasTemplate_t as",
            " (case json_type(doc, '$.template') when 'object' then 1 else 0 end) virtual;\n",
            "create index uiPages_by_workspaceId_and_hasTemplate on uiPages",
            " (ix_workspaceId_t, ix_workspaceId_v, ix_hasTemplate_t, created, id);\n",
            "create index uiPages_by_workspaceId_and_hasTemplate_and_installKey on uiPages",
            " (ix_workspaceId_t, ix_workspaceId_v, ix_hasTemplate_t, ix_installKey_t, created, id);\n",
        ),
    }, Migration {
        // Indexed predicate identifying ONLY legacy/mismatched template rows (keyless rematerialized
        // rows, Phase 2B rows without `template.source`, or rows whose `002`-backfilled `installKey`
        // differs from their canonical built-in/named install key). Modern template rows evaluate to
        // `0`, so `install_pages` fallback seeks zero modern rows and never reads unrelated `spec`s.
        name: "uiPages/005-legacy-template-index",
        sql: concat!(
            "alter table uiPages add column ix_legacyTemplate_t as (",
            "case",
            " when json_type(doc, '$.template') is not 'object' then 0",
            " when json_type(doc, '$.installKey') is null then 1",
            " when json_type(doc, '$.template.source') is null then 1",
            " when json_type(doc, '$.template.install') = 'text'",
            " and json_extract(doc, '$.installKey') is not json_extract(doc, '$.template.install') then 1",
            " when json_extract(doc, '$.template.source') = 'builtin'",
            " and json_extract(doc, '$.template.install') is null",
            " and substr(coalesce(json_extract(doc, '$.template.id'), ''), 1, 14) = 'burn-tracker@v'",
            " and json_extract(doc, '$.installKey') is not 'burn-tracker' then 1",
            " else 0 end) virtual;\n",
            "create index uiPages_by_workspaceId_and_legacyTemplate on uiPages",
            " (ix_workspaceId_t, ix_workspaceId_v, ix_legacyTemplate_t, created, id);\n",
        ),
    },
    Migration {
        name: "uiPages/006-legacy-history-index",
        sql: "create index uiPages_legacy_history on uiPages(id)
              where json_type(doc, '$.template') = 'object'
                and (json_type(doc, '$.template.source') is null or coalesce(doc ->> '$.installKey', '') = '');",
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
        let (_path_dir, path) = temp_db("ui-pages-upgrade");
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
            let mut conn = connect(&path, &key).unwrap();
            let tx = conn.transaction().unwrap();
            tx.execute_batch("create table migrations (name text primary key, at real not null) without rowid")
                .unwrap();
            tx.pragma_update(None, "user_version", crate::NAMED).unwrap();
            for m in super::super::migrations()
                .filter(|m| !(m.name.starts_with("uiPages/") && m.name != "uiPages/001-tables"))
            {
                tx.execute_batch(m.sql).unwrap();
                tx.execute("insert into migrations values (?1, 1.0)", [m.name]).unwrap();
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
                tx.execute(
                    &format!("insert into {table} (id, created, doc) values (?1, 1.0, ?2)"),
                    (id, doc.to_string()),
                )
                .unwrap();
            }
            tx.commit().unwrap();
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
        let (_store_dir, store_path) = temp_db("ui-widget-light");
        let store = Store::open(&store_path, &[6u8; 32]).unwrap();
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
    fn template_page_queries_use_the_indexed_template_predicate() {
        let (_store_dir, store_path) = temp_db("ui-pages-template-index-plan");
        let store = Store::open(&store_path, &[7u8; 32]).unwrap();
        let ws = new_id(Table::Workspaces);
        store
            .read(|r| {
                let plan = |sql: &str| -> rusqlite::Result<Vec<String>> {
                    let mut stmt = r.conn().prepare(&format!("explain query plan {sql}"))?;
                    let rows = stmt.query_map([&ws], |row| row.get::<_, String>(3))?;
                    rows.collect()
                };
                let owners = plan(
                    "select id, json_extract(doc, '$.installKey'), json_extract(doc, '$.template'), json_extract(doc, '$.slug') \
                     from uiPages \
                     where ix_workspaceId_t = 4 and ix_workspaceId_v = ?1 and ix_hasTemplate_t = 1 \
                     order by created asc, id asc",
                )?;
                assert!(
                    owners.iter().any(|l| l.contains("uiPages_by_workspaceId_and_hasTemplate")),
                    "expected template index in owners plan: {owners:?}"
                );
                assert!(
                    !owners.iter().any(|l| l.contains("TEMP B-TREE")),
                    "unexpected temp b-tree in owners plan: {owners:?}"
                );
                let legacy = plan(
                    "select id, json_extract(doc, '$.installKey'), json_extract(doc, '$.template'), json_extract(doc, '$.slug') \
                     from uiPages \
                     where ix_workspaceId_t = 4 and ix_workspaceId_v = ?1 and ix_legacyTemplate_t = 1 \
                     order by created asc, id asc",
                )?;
                assert!(
                    legacy.iter().any(|l| l.contains("uiPages_by_workspaceId_and_legacyTemplate")),
                    "expected legacy template index in plan: {legacy:?}"
                );
                assert!(
                    !legacy.iter().any(|l| l.contains("TEMP B-TREE")),
                    "unexpected temp b-tree in legacy plan: {legacy:?}"
                );
                Ok(())
            })
            .unwrap();
        let (plain, modern_custom, modern_builtin, modern_named, keyless, p2b, renamed_pre002, upgraded_renamed_named) = (
            new_id(Table::UiPages),
            new_id(Table::UiPages),
            new_id(Table::UiPages),
            new_id(Table::UiPages),
            new_id(Table::UiPages),
            new_id(Table::UiPages),
            new_id(Table::UiPages),
            new_id(Table::UiPages),
        );
        store
            .write(|w| {
                let put = |id: &str, doc: Value| -> rusqlite::Result<()> {
                    w.conn().execute(
                        "insert into uiPages (id, created, doc) values (?1, 1.0, ?2)",
                        (id, doc.to_string()),
                    )?;
                    Ok(())
                };
                put(&plain, json!({ "workspaceId": ws, "slug": "plain", "title": "Plain page" }))?;
                put(&modern_custom, json!({ "workspaceId": ws, "installKey": "crm", "template": { "id": "crm@v1", "source": "custom", "install": null } }))?;
                put(&modern_builtin, json!({ "workspaceId": ws, "installKey": "burn-tracker", "template": { "id": "burn-tracker@v2", "source": "builtin", "install": null } }))?;
                put(&modern_named, json!({ "workspaceId": ws, "installKey": "burn-q2", "template": { "id": "burn-tracker@v2", "source": "builtin", "install": "burn-q2" } }))?;
                put(&keyless, json!({ "workspaceId": ws, "template": { "id": "crm@v1", "source": "custom", "install": null } }))?;
                put(&p2b, json!({ "workspaceId": ws, "installKey": "renamed-copy", "template": { "id": "burn-tracker@v1", "installKey": "renamed-copy" } }))?;
                put(&renamed_pre002, json!({ "workspaceId": ws, "installKey": "my-burn", "template": { "id": "burn-tracker@v1", "source": "builtin", "install": null } }))?;
                put(&upgraded_renamed_named, json!({ "workspaceId": ws, "installKey": "renamed-copy", "template": { "id": "burn-tracker@v2", "source": "builtin", "install": "burn-q2" } }))?;
                Ok(())
            })
            .unwrap();
        let flagged: Vec<String> = store
            .read(|r| {
                let mut stmt = r.conn().prepare(
                    "select id from uiPages where ix_workspaceId_t = 4 and ix_workspaceId_v = ?1 and ix_legacyTemplate_t = 1",
                )?;
                let rows = stmt.query_map([&ws], |row| row.get::<_, String>(0))?;
                Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
            })
            .unwrap();
        assert_eq!(flagged.len(), 4);
        for id in [&keyless, &p2b, &renamed_pre002, &upgraded_renamed_named] {
            assert!(flagged.contains(id), "expected legacy row {id} in {flagged:?}");
        }
        for id in [&plain, &modern_custom, &modern_builtin, &modern_named] {
            assert!(!flagged.contains(id), "non-legacy row {id} must not be scanned as legacy");
        }
    }
}

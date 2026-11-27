//! what's true?'s tables (hub/convex/schema.ts:991-1019): the product a project's docs are kept true in, at most
//! one per project, and each event what's true? sent with what it came to. The table numbers are the hub's
//! (hub/server/engine/registry.ts:109-110). Product credentials live in encrypted device-local SQL state.

use super::{Migration, Schema};
use crate::Index;
use krnl_core::Table;

pub(super) static SCHEMA: Schema = Schema {
    migrations: &[Migration {
        name: "whats_true/001-tables",
        sql: concat!(
            "create table whatsTrueLinks (id text primary key, created real not null, doc text not null) without rowid;\n",
            key!("whatsTrueLinks", "projectId"),
            key!("whatsTrueLinks", "workspaceId"),
            "create index whatsTrueLinks_by_projectId on whatsTrueLinks (ix_projectId_t, ix_projectId_v, created, id);\n",
            "create index whatsTrueLinks_by_workspaceId on whatsTrueLinks (ix_workspaceId_t, ix_workspaceId_v, created, id);\n",
            "create table whatsTrueEvents (id text primary key, created real not null, doc text not null) without rowid;\n",
            key!("whatsTrueEvents", "projectId"),
            key!("whatsTrueEvents", "eventId"),
            "create index whatsTrueEvents_by_projectId_and_eventId on whatsTrueEvents (ix_projectId_t, ix_projectId_v, ix_eventId_t, ix_eventId_v, created, id)",
        ),
    }, Migration {
        name: "whats_true/002-local-product-credentials",
        sql: "create table productSealingKey (
    singleton integer primary key check (singleton = 1),
    secret blob not null check (length(secret) = 32)
) without rowid;
insert into productSealingKey values (1, randomblob(32));
create table productCredentials (
    integration text not null,
    ownerId text not null,
    productId text not null,
    origin text not null,
    credential text not null,
    tokenId text,
    legacy integer not null check (legacy in (0, 1)),
    primary key (integration, ownerId, productId, origin)
) without rowid;
insert or ignore into productCredentials
    select 'docs', id, doc ->> '$.productId', doc ->> '$.origin',
        doc ->> '$.credential', doc ->> '$.tokenId', 1
    from whatsTrueLinks
    where json_type(doc, '$.productId') = 'text' and json_type(doc, '$.origin') = 'text'
        and json_type(doc, '$.credential') = 'text';
with oldLinks as (
    select p.id, case j.type when 'object' then j.value end as link
    from projects p, json_each(case json_type(p.doc, '$.whatChanged')
        when 'array' then p.doc -> '$.whatChanged'
        when 'object' then json_array(p.doc -> '$.whatChanged') end) j
)
insert or ignore into productCredentials
    select 'releases', id, link ->> '$.productId', link ->> '$.origin',
        link ->> '$.credential', link ->> '$.tokenId', 1
    from oldLinks where json_type(link, '$.productId') = 'text'
        and json_type(link, '$.origin') = 'text' and json_type(link, '$.credential') = 'text';
update whatsTrueLinks set doc = json_set(doc, '$.credentialMode', 'device')
    where json_type(doc, '$.credential') = 'text';
update whatsTrueLinks set doc = json_remove(doc, '$.credential', '$.tokenId')
    where json_type(doc, '$.credential') is not null or json_type(doc, '$.tokenId') is not null;
delete from ops where tbl = 10360 and field in ('credential', 'tokenId');
update projects set doc = json_set(doc, '$.whatChanged', json(
    case json_type(doc, '$.whatChanged')
        when 'object' then json_remove(doc -> '$.whatChanged', '$.credential', '$.tokenId')
        when 'array' then (select json_group_array(json(json_remove(doc -> ('$.whatChanged[' || key || ']'),
            '$.credential', '$.tokenId'))) from json_each(doc, '$.whatChanged'))
    end))
    where json_type(doc, '$.whatChanged') in ('object', 'array');
update ops set value = case json_type(value)
    when 'object' then json_remove(value, '$.credential', '$.tokenId')
    when 'array' then (select json_group_array(json(json_remove(ops.value -> ('$[' || j.key || ']'),
        '$.credential', '$.tokenId'))) from json_each(ops.value) j)
    end where tbl = 10012 and field = 'whatChanged' and json_type(value) in ('object', 'array');
create trigger productCredentials_deletedDocsLink after delete on whatsTrueLinks
    begin delete from productCredentials where integration = 'docs' and ownerId = old.id; end;
create trigger productCredentials_deletedProject after delete on projects
    begin delete from productCredentials where integration = 'releases' and ownerId = old.id; end;",
    }, Migration {
        name: "whats_true/003-keep-legacy-release-reader",
        // R5 switches the live reader and writer together. Until then preserve
        // the legacy document's credential shape in this encrypted profile.
        // The already scrubbed operation history stays scrubbed.
        sql: "update projects as p set doc = json_set(p.doc, '$.whatChanged', json(
            case json_type(p.doc, '$.whatChanged')
                when 'object' then coalesce((
                    select json_set(p.doc -> '$.whatChanged', '$.credential', c.credential)
                    from productCredentials c where c.integration = 'releases' and c.ownerId = p.id
                      and c.productId = p.doc ->> '$.whatChanged.productId'
                      and c.origin = p.doc ->> '$.whatChanged.origin'
                ), p.doc -> '$.whatChanged')
                when 'array' then (
                    select json_group_array(json(case when c.credential is null then p.doc -> ('$.whatChanged[' || j.key || ']')
                        else json_set(j.value, '$.credential', c.credential) end))
                    from json_each(p.doc, '$.whatChanged') j
                    left join productCredentials c on c.integration = 'releases' and c.ownerId = p.id
                      and c.productId = (p.doc -> ('$.whatChanged[' || j.key || ']')) ->> '$.productId'
                      and c.origin = (p.doc -> ('$.whatChanged[' || j.key || ']')) ->> '$.origin'
                )
            end))
            where json_type(p.doc, '$.whatChanged') in ('object', 'array')
              and exists(select 1 from productCredentials c where c.integration = 'releases' and c.ownerId = p.id);",
    }],
    indexes: &[
        Index::new(Table::WhatsTrueLinks, "by_projectId", &["projectId"]),
        Index::new(Table::WhatsTrueLinks, "by_workspaceId", &["workspaceId"]),
        Index::new(Table::WhatsTrueEvents, "by_projectId_and_eventId", &["projectId", "eventId"]),
    ],
};

#[cfg(test)]
mod tests {
    use super::super::migrations;
    use crate::{connect, temp_db, Store};
    use serde_json::{json, Value};

    #[test]
    fn product_migration_keeps_metadata_and_removes_credentials_from_the_journal() {
        let (_path_dir, path) = temp_db("product-credential-upgrade");
        let key = [64; 32];
        let docs_link = krnl_core::id::new_id(krnl_core::Table::WhatsTrueLinks);
        let single_project = krnl_core::id::new_id(krnl_core::Table::Projects);
        let multi_project = krnl_core::id::new_id(krnl_core::Table::Projects);
        let metadata = json!({"productId":"product","origin":"https://sample.example","name":"Sample"});
        let mut legacy = metadata.clone();
        legacy["credential"] = json!("legacy-credential-fixture");
        legacy["tokenId"] = json!("legacy-id-fixture");
        {
            let mut conn = connect(&path, &key).unwrap();
            let tx = conn.transaction().unwrap();
            tx.execute_batch("create table migrations(name text primary key,at real not null) without rowid").unwrap();
            tx.pragma_update(None, "user_version", crate::NAMED).unwrap();
            for migration in migrations().filter(|m| {
                !matches!(
                    m.name,
                    "whats_true/002-local-product-credentials" | "whats_true/003-keep-legacy-release-reader"
                )
            }) {
                tx.execute_batch(migration.sql).unwrap();
                tx.execute("insert into migrations values (?1,42.25)", [migration.name]).unwrap();
            }
            tx.execute(
                "insert into whatsTrueLinks(id,created,doc) values(?1,12.5,?2)",
                (&docs_link, legacy.to_string()),
            )
            .unwrap();
            for (project, links) in [(&single_project, legacy.clone()), (&multi_project, json!([legacy]))] {
                tx.execute(
                    "insert into projects(id,created,doc) values(?1,12.5,?2)",
                    (project, json!({"whatChanged":links}).to_string()),
                )
                .unwrap();
                tx.execute(
                    "insert into ops(hlc,tbl,id,field,value) values(?1,10012,?1,'whatChanged',?2)",
                    (project, links.to_string()),
                )
                .unwrap();
            }
            tx.execute(
                "insert into ops(hlc,tbl,id,field,value) values('docs-legacy',10360,?1,'tokenId',?2)",
                (&docs_link, legacy["tokenId"].to_string()),
            )
            .unwrap();
            tx.commit().unwrap();
        }

        let mut first_key = None;
        for _ in 0..2 {
            let store = Store::open(&path, &key).unwrap();
            store
                .read(|r| {
                    let c = r.conn();
                    let secret: [u8; 32] = c.query_row("select secret from productSealingKey", [], |row| row.get(0))?;
                    assert_eq!(*first_key.get_or_insert(secret), secret);
                    let count: u32 = c.query_row(
                        "select count(*) from productCredentials where credential = ?1 and tokenId = ?2 and legacy = 1",
                        ("legacy-credential-fixture", "legacy-id-fixture"),
                        |row| row.get(0),
                    )?;
                    assert_eq!(count, 3);
                    let mut readable = metadata.clone();
                    readable["credential"] = json!("legacy-credential-fixture");
                    for (project, expected) in
                        [(&single_project, readable.clone()), (&multi_project, json!([readable]))]
                    {
                        let row = r.get(krnl_core::Table::Projects, project)?.unwrap();
                        assert_eq!(row["whatChanged"], expected);
                    }
                    let doc = r.get(krnl_core::Table::WhatsTrueLinks, &docs_link)?.unwrap();
                    assert!(doc.get("credential").is_none() && doc.get("tokenId").is_none());
                    assert_eq!(doc["credentialMode"], "device");
                    Ok(())
                })
                .unwrap();
            let (ops, _) = store.ops_since(0, 10).unwrap();
            assert_eq!(ops.len(), 2);
            for op in ops {
                let value: Value = op.value.unwrap();
                assert!(!value.to_string().contains("legacy-"));
            }
        }
    }
}

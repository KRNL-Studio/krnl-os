//! A page's attachments (hub/convex/filesAccess.ts): `docMedia`, each row the claim one page has on
//! one stored file (`_storage`, storage.rs). A file is read through the claim that holds it, so the
//! page's access decides who may read the file.

use super::{Migration, Schema};
use crate::Index;
use krnl_core::Table;

pub(super) static SCHEMA: Schema = Schema {
    // TS: hub/convex/schema.ts:1229-1242
    migrations: &[Migration {
        name: "filesAccess/001-doc-media",
        sql: concat!(
            "create table docMedia (id text primary key, created real not null, doc text not null) without rowid;\n",
            key!("docMedia", "docId"),
            key!("docMedia", "storageId"),
            key!("docMedia", "workspaceId"),
            "create index docMedia_by_docId on docMedia (ix_docId_t, ix_docId_v, created, id);\n",
            "create index docMedia_by_storageId on docMedia (ix_storageId_t, ix_storageId_v, created, id);\n",
            "create index docMedia_by_workspaceId on docMedia (ix_workspaceId_t, ix_workspaceId_v, created, id)",
        ),
    }, Migration {
        name: "filesAccess/002-retained-scope",
        sql: concat!(
            "alter table docMedia add column ix_retainedPlace_projectId_t as (case when json_type(doc, '$.retainedPlace.projectId') = 'text' then 4 else 0 end) virtual;",
            "alter table docMedia add column ix_retainedPlace_projectId_v as (ifnull(doc ->> '$.retainedPlace.projectId', 0)) virtual;",
            "alter table docMedia add column ix_retainedPlace_folderId_t as (case when json_type(doc, '$.retainedPlace.folderId') = 'text' then 4 else 0 end) virtual;",
            "alter table docMedia add column ix_retainedPlace_folderId_v as (ifnull(doc ->> '$.retainedPlace.folderId', 0)) virtual;",
            "create index docMedia_by_retained_project on docMedia (ix_workspaceId_t, ix_workspaceId_v, ix_retainedPlace_projectId_t, ix_retainedPlace_projectId_v, created, id);",
            "create index docMedia_by_retained_folder on docMedia (ix_workspaceId_t, ix_workspaceId_v, ix_retainedPlace_folderId_t, ix_retainedPlace_folderId_v, created, id);",
        ),
    }],
    indexes: &[
        Index::new(Table::DocMedia, "by_docId", &["docId"]),
        Index::new(Table::DocMedia, "by_storageId", &["storageId"]),
        Index::new(Table::DocMedia, "by_workspaceId", &["workspaceId"]),
        Index::new(Table::DocMedia, "by_retained_project", &["workspaceId", "retainedPlace.projectId"]),
        Index::new(Table::DocMedia, "by_retained_folder", &["workspaceId", "retainedPlace.folderId"]),
    ],
};

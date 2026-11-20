//! what's true?'s tables (hub/convex/schema.ts:991-1019): the product a project's docs are kept true in, at most
//! one per project, and each event what's true? sent with what it came to. The table numbers are the hub's
//! (hub/server/engine/registry.ts:109-110). A link an export brought has no `credential` and no `tokenId`
//! (hub/convex/lib/purge.ts:316-318), so here both are optional.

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
    }],
    indexes: &[
        Index::new(Table::WhatsTrueLinks, "by_projectId", &["projectId"]),
        Index::new(Table::WhatsTrueLinks, "by_workspaceId", &["workspaceId"]),
        Index::new(Table::WhatsTrueEvents, "by_projectId_and_eventId", &["projectId", "eventId"]),
    ],
};

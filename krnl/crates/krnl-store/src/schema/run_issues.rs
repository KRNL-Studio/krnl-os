//! The runIssues table of schema.ts: the other issues of a batch run, written by cover and read by onIssueOfAnother
//! (lib/agentHooks.ts, agent_hooks.rs).

use super::{Migration, Schema};
use crate::Index;
use krnl_core::Table;

pub(super) static SCHEMA: Schema = Schema {
    migrations: &[Migration {
        name: "runIssues/001-table",
        sql: concat!(
            "create table runIssues (id text primary key, created real not null, doc text not null) without rowid;\n",
            key!("runIssues", "issueId"),
            key!("runIssues", "agentId"),
            key!("runIssues", "runOrder"),
            key!("runIssues", "runId"),
            "create index runIssues_by_issueId_and_agentId_and_runOrder on runIssues",
            " (ix_issueId_t, ix_issueId_v, ix_agentId_t, ix_agentId_v, ix_runOrder_t, ix_runOrder_v, created, id);\n",
            "create index runIssues_by_runId on runIssues (ix_runId_t, ix_runId_v, created, id)",
        ),
    }],
    indexes: &[
        Index::new(Table::RunIssues, "by_issueId_and_agentId_and_runOrder", &["issueId", "agentId", "runOrder"]),
        Index::new(Table::RunIssues, "by_runId", &["runId"]),
    ],
};

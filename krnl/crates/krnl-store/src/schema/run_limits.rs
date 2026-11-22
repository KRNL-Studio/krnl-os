//! The indexes runLimits.ts and lib/runPolicy.ts walk on tables other modules made: a person's runs
//! on a device and the runs a device's agents started, each counted over a rolling day, and a
//! workspace's device keys. The runs table's `deviceKeyId` and `starterId` key columns come from
//! access/002-held-runs.

use super::{Migration, Schema};
use crate::Index;
use krnl_core::Table;

pub(super) static SCHEMA: Schema = Schema {
    migrations: &[
        Migration {
            name: "runLimits/001-indexes",
            sql: concat!(
            "create index runs_by_deviceKeyId_and_starterId on runs",
            " (ix_deviceKeyId_t, ix_deviceKeyId_v, ix_starterId_t, ix_starterId_v, created, id);\n",
            key!("runs", "requesterKeyId"),
            "create index runs_by_requesterKeyId on runs (ix_requesterKeyId_t, ix_requesterKeyId_v, created, id);\n",
            key!("apiKeys", "workspaceId"),
            "create index apiKeys_by_workspaceId on apiKeys (ix_workspaceId_t, ix_workspaceId_v, created, id)",
        ),
        },
        Migration {
            name: "runLimits/002-connected-keys",
            sql: concat!(
                key!("apiKeys", "revoked"),
                "create index apiKeys_by_workspaceId_and_revoked on apiKeys",
                " (ix_workspaceId_t, ix_workspaceId_v, ix_revoked_t, ix_revoked_v, created, id);",
            ),
        },
    ],
    indexes: &[
        Index::new(Table::Runs, "by_deviceKeyId_and_starterId", &["deviceKeyId", "starterId"]),
        Index::new(Table::Runs, "by_requesterKeyId", &["requesterKeyId"]),
        Index::new(Table::ApiKeys, "by_workspaceId", &["workspaceId"]),
        Index::new(Table::ApiKeys, "by_workspaceId_and_revoked", &["workspaceId", "revoked"]),
    ],
};

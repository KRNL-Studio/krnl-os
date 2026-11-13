//! The indexes runs.ts walks on the runs table: a workspace's runs by status, an issue's, a
//! thread's and a chain's runs, and the runs a device is held to or running. The `heldOn`,
//! `deviceKeyId` and `status` key columns come from access/002-held-runs.

use super::{Migration, Schema};
use crate::Index;
use krnl_core::Table;

pub(super) static SCHEMA: Schema = Schema {
    migrations: &[
        Migration {
            name: "runs/001-indexes",
            sql: concat!(
                key!("runs", "workspaceId"),
                key!("runs", "issueId"),
                key!("runs", "threadId"),
                key!("runs", "chainRootId"),
                "create index runs_by_workspaceId_and_status on runs",
                " (ix_workspaceId_t, ix_workspaceId_v, ix_status_t, ix_status_v, created, id);\n",
                "create index runs_by_heldOn on runs (ix_heldOn_t, ix_heldOn_v, created, id);\n",
                "create index runs_by_deviceKeyId_and_status on runs",
                " (ix_deviceKeyId_t, ix_deviceKeyId_v, ix_status_t, ix_status_v, created, id);\n",
                "create index runs_by_issueId on runs (ix_issueId_t, ix_issueId_v, created, id);\n",
                "create index runs_by_threadId on runs (ix_threadId_t, ix_threadId_v, created, id);\n",
                "create index runs_by_chainRootId on runs (ix_chainRootId_t, ix_chainRootId_v, created, id)",
            ),
        },
        Migration {
            name: "runs/002-runner-indexes",
            sql: concat!(
                key!("runs", "agentId"),
                key!("runs", "heartbeatAt"),
                key!("runs", "order"),
                "create index runs_by_agentId_and_status on runs",
                " (ix_agentId_t, ix_agentId_v, ix_status_t, ix_status_v, created, id);\n",
                "create index runs_by_deviceKeyId_and_status_and_starterId_and_heartbeatAt on runs",
                " (ix_deviceKeyId_t, ix_deviceKeyId_v, ix_status_t, ix_status_v, ix_starterId_t, ix_starterId_v,",
                " ix_heartbeatAt_t, ix_heartbeatAt_v, created, id);\n",
                "create index runs_by_issueId_and_agentId_and_status_and_order on runs",
                " (ix_issueId_t, ix_issueId_v, ix_agentId_t, ix_agentId_v, ix_status_t, ix_status_v,",
                " ix_order_t, ix_order_v, created, id)",
            ),
        },
        Migration {
            // TS: hub/convex/schema.ts:1413-1414.
            name: "runs/003-export-parent-indexes",
            sql: concat!(
                key!("runs", "channelId"),
                key!("runs", "projectId"),
                "create index runs_by_channelId on runs (ix_channelId_t, ix_channelId_v, created, id);\n",
                "create index runs_by_projectId on runs (ix_projectId_t, ix_projectId_v, created, id);\n",
            ),
        },
    ],
    indexes: &[
        Index::new(Table::Runs, "by_workspaceId_and_status", &["workspaceId", "status"]),
        Index::new(Table::Runs, "by_heldOn", &["heldOn"]),
        Index::new(Table::Runs, "by_deviceKeyId_and_status", &["deviceKeyId", "status"]),
        Index::new(Table::Runs, "by_issueId", &["issueId"]),
        Index::new(Table::Runs, "by_threadId", &["threadId"]),
        Index::new(Table::Runs, "by_chainRootId", &["chainRootId"]),
        Index::new(Table::Runs, "by_channelId", &["channelId"]),
        Index::new(Table::Runs, "by_projectId", &["projectId"]),
        Index::new(Table::Runs, "by_agentId_and_status", &["agentId", "status"]),
        Index::new(
            Table::Runs,
            "by_deviceKeyId_and_status_and_starterId_and_heartbeatAt",
            &["deviceKeyId", "status", "starterId", "heartbeatAt"],
        ),
        Index::new(
            Table::Runs,
            "by_issueId_and_agentId_and_status_and_order",
            &["issueId", "agentId", "status", "order"],
        ),
    ],
};

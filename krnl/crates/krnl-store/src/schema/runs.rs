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
            name: "runs/003-conversation-indexes",
            sql: concat!(
                key!("runs", "channelId"),
                "create index runs_by_threadId_and_agentId_and_status on runs ",
                "(ix_threadId_t, ix_threadId_v, ix_agentId_t, ix_agentId_v, ix_status_t, ix_status_v, created, id);",
                "create index runs_by_channelId_and_agentId_and_status_and_threadId on runs ",
                "(ix_channelId_t, ix_channelId_v, ix_agentId_t, ix_agentId_v, ix_status_t, ix_status_v, ",
                "ix_threadId_t, ix_threadId_v, created, id);",
            ),
        },
        Migration {
            name: "runs/004-thread-quota-index",
            sql: concat!(
                key!("runs", "threadQuotaId"),
                "create index runs_by_threadQuotaId on runs (ix_threadQuotaId_t, ix_threadQuotaId_v, created, id);",
            ),
        },
        Migration {
            name: "runs/005-outstanding-holds",
            sql: concat!(
                // Derive the key on every row, including runs written before this migration.
                "alter table runs add column ix_outstandingHold_t as (3) virtual;\n",
                "alter table runs add column ix_outstandingHold_v as (",
                " coalesce(doc ->> '$.status', '') != 'queued'",
                " and coalesce(doc ->> '$.releasedAt', 0) = 0",
                " and (coalesce(doc ->> '$.releaseHash', '') != ''",
                " or coalesce(doc ->> '$.retained', 0) = 1",
                " or coalesce(doc ->> '$.endedAt', 0) = 0)) virtual;\n",
                "create index runs_by_heldOn_and_outstandingHold_and_deviceKeyId on runs",
                " (ix_heldOn_t, ix_heldOn_v, ix_outstandingHold_t, ix_outstandingHold_v,",
                " ix_deviceKeyId_t, ix_deviceKeyId_v, created, id);\n",
                "create index runs_by_deviceKeyId_and_outstandingHold on runs",
                " (ix_deviceKeyId_t, ix_deviceKeyId_v, ix_outstandingHold_t, ix_outstandingHold_v, created, id);\n",
                "create index runs_by_workspaceId_and_outstandingHold on runs",
                " (ix_workspaceId_t, ix_workspaceId_v, ix_outstandingHold_t, ix_outstandingHold_v, created, id);",
            ),
        },
        Migration {
            name: "runs/006-agent-holds",
            sql: "create index runs_by_agentId_and_outstandingHold on runs
                  (ix_agentId_t, ix_agentId_v, ix_outstandingHold_t, ix_outstandingHold_v, created, id);",
        },
    ],
    indexes: &[
        Index::new(Table::Runs, "by_workspaceId_and_status", &["workspaceId", "status"]),
        Index::new(
            Table::Runs,
            "by_heldOn_and_outstandingHold_and_deviceKeyId",
            &["heldOn", "outstandingHold", "deviceKeyId"],
        ),
        Index::new(Table::Runs, "by_deviceKeyId_and_outstandingHold", &["deviceKeyId", "outstandingHold"]),
        Index::new(Table::Runs, "by_workspaceId_and_outstandingHold", &["workspaceId", "outstandingHold"]),
        Index::new(Table::Runs, "by_heldOn", &["heldOn"]),
        Index::new(Table::Runs, "by_deviceKeyId_and_status", &["deviceKeyId", "status"]),
        Index::new(Table::Runs, "by_issueId", &["issueId"]),
        Index::new(Table::Runs, "by_threadId", &["threadId"]),
        Index::new(Table::Runs, "by_threadQuotaId", &["threadQuotaId"]),
        Index::new(Table::Runs, "by_threadId_and_agentId_and_status", &["threadId", "agentId", "status"]),
        Index::new(
            Table::Runs,
            "by_channelId_and_agentId_and_status_and_threadId",
            &["channelId", "agentId", "status", "threadId"],
        ),
        Index::new(Table::Runs, "by_chainRootId", &["chainRootId"]),
        Index::new(Table::Runs, "by_agentId_and_outstandingHold", &["agentId", "outstandingHold"]),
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

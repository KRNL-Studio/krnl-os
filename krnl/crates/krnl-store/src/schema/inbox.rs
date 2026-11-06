//! The inbox's index (hub/convex/inbox.ts): a member's open items newest first, and the ones
//! moved to Done at one moment, for undo.

use super::{Migration, Schema};
use crate::Index;
use krnl_core::Table;

pub(super) static SCHEMA: Schema = Schema {
    migrations: &[Migration {
        name: "inbox/001-recipient-and-done",
        sql: concat!(
            key!("notifications", "recipientId"),
            key!("notifications", "doneAt"),
            "create index notifications_by_recipientId_and_doneAt on notifications",
            " (ix_recipientId_t, ix_recipientId_v, ix_doneAt_t, ix_doneAt_v, created, id)",
        ),
    }],
    indexes: &[Index::new(Table::Notifications, "by_recipientId_and_doneAt", &["recipientId", "doneAt"])],
};

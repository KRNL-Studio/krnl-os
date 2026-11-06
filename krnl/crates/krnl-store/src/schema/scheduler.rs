//! The functions the app has scheduled to run later (Convex's `_scheduled_functions`, which today's
//! engine keeps in its documents table: hub/server/engine/runtime.ts:1249). A row is a job: the
//! function's path, its arguments, when it is due and its state. The scheduler (krnl-api) finds the
//! jobs that are due, and the finished ones to purge, through the two indexes here, by state and
//! then time, with the same expressions its queries use.

use super::{Migration, Schema};

pub(super) static SCHEMA: Schema = Schema {
    migrations: &[Migration {
        name: "scheduler/001-scheduled-functions",
        sql: concat!(
            "create table _scheduled_functions (id text primary key, created real not null, doc text not null)",
            " without rowid;\n",
            "create index _scheduled_functions_by_state_and_scheduledTime on _scheduled_functions",
            " (doc ->> '$.state.kind', doc ->> '$.scheduledTime');\n",
            "create index _scheduled_functions_by_state_and_completedTime on _scheduled_functions",
            " (doc ->> '$.state.kind', doc ->> '$.completedTime')",
        ),
    }],
    indexes: &[],
};

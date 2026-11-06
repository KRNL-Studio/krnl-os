//! The agent API's tables (agentApi.ts): what each agent was last heard doing.

use super::{Migration, Schema};
use crate::Index;

pub(super) static SCHEMA: Schema = Schema {
    migrations: &[Migration {
        name: "agent_api/001-agent-status",
        // TS: hub/convex/schema.ts:1302, with its indexes by_memberId and by_workspaceId.
        sql: "create table agentStatus (id text primary key, created real not null, doc text not null) without rowid;
     create index agentStatus_by_member on agentStatus (doc ->> '$.memberId', created, id);
     create index agentStatus_by_workspace on agentStatus (doc ->> '$.workspaceId', created, id)",
    }],
    indexes: &[] as &[Index],
    search_indexes: &[],
};

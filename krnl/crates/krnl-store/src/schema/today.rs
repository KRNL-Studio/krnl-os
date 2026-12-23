//! Time ranges for the activity strip. Issues and board operations inherit the
//! workspace from their parent. The other ranges start with the workspace.
use super::{Migration, Schema};

pub(super) static SCHEMA: Schema = Schema {
    migrations: &[
        Migration {
            name: "today/001-activity-ranges",
            sql: "
        create index today_activity on issueActivity(created);
        create index today_revisions on docRevisions(doc ->> '$.workspaceId', ix_createdAt_v);
        create index today_runs on runs(ix_workspaceId_v, doc ->> '$.endedAt')
            where doc ->> '$.endedAt' is not null;
        create index today_message_edits on messages(ix_workspaceId_v, doc ->> '$.editedAt')
            where doc ->> '$.editedAt' is not null;
        create index today_board_ops on boardOps(created);
        create index today_board_comments on boardComments(doc ->> '$.workspaceId', created);
        create index today_changes on databaseChanges(doc ->> '$.workspaceId', created);
        create index today_comments on databaseComments(doc ->> '$.workspaceId', created);",
        },
        Migration {
            name: "today/002-table-changes",
            sql: "
        create index today_table_changes on databaseChanges(doc ->> '$.workspaceId', created, doc ->> '$.databaseId',
            doc ->> '$.relationDatabaseId', doc ->> '$.batchId', doc ->> '$.rowId', doc ->> '$.pending', doc ->> '$.derived');
        drop index today_changes;",
        },
        Migration {
            // SQLite still looks up the table for every row it reads from an index on expressions, whatever its plan
            // says, because these tables have no rowid. A month of a bot's changes is about 100,000 lookups, so what the
            // strip asks of a change is kept in a table of its own.
            name: "today/003-table-events",
            sql: "
        create table today_table_events (workspaceId text not null, at real not null, id text not null,
            databaseId text, relationDatabaseId text, batchId text, rowId text,
            primary key (workspaceId, at, id)) without rowid;
        insert into today_table_events select doc ->> '$.workspaceId', created, id, doc ->> '$.databaseId',
            doc ->> '$.relationDatabaseId', doc ->> '$.batchId', doc ->> '$.rowId' from databaseChanges
            where doc ->> '$.workspaceId' is not null
            and not coalesce(doc ->> '$.pending',0) and not coalesce(doc ->> '$.derived',0);
        create trigger today_table_events_insert after insert on databaseChanges
            when new.doc ->> '$.workspaceId' is not null
            and not coalesce(new.doc ->> '$.pending',0) and not coalesce(new.doc ->> '$.derived',0) begin
            insert into today_table_events values (new.doc ->> '$.workspaceId', new.created, new.id,
                new.doc ->> '$.databaseId', new.doc ->> '$.relationDatabaseId', new.doc ->> '$.batchId',
                new.doc ->> '$.rowId'); end;
        create trigger today_table_events_update after update of created, doc on databaseChanges begin
            delete from today_table_events
                where workspaceId = old.doc ->> '$.workspaceId' and at = old.created and id = old.id;
            insert into today_table_events select new.doc ->> '$.workspaceId', new.created, new.id,
                new.doc ->> '$.databaseId', new.doc ->> '$.relationDatabaseId', new.doc ->> '$.batchId',
                new.doc ->> '$.rowId' where new.doc ->> '$.workspaceId' is not null
                and not coalesce(new.doc ->> '$.pending',0) and not coalesce(new.doc ->> '$.derived',0); end;
        create trigger today_table_events_delete after delete on databaseChanges begin
            delete from today_table_events
                where workspaceId = old.doc ->> '$.workspaceId' and at = old.created and id = old.id; end;
        drop index today_table_changes;",
        },
    ],
    indexes: &[],
};

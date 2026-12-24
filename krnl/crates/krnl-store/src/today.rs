//! Bounded activity reads. The API checks access to each parent before counting
//! anything. Never subscribe to docUpdates or docEdits (live typing).
use crate::{docs::row_to_doc, Doc, Read};
use anyhow::{bail, Result};
use krnl_core::{access::Walk, Table};
use rusqlite::OptionalExtension;
use std::collections::HashMap;

/// Rows read for a day, for the caller to check who may see each.
type DayRows = Walk<std::vec::IntoIter<Doc>>;

impl Read<'_> {
    /// A day's messages and their parents can span more encrypted pages than
    /// the default 2 MiB holds. Let this reader keep up to 8 MiB as needed
    /// across live reads. This is local to the connection and never persisted.
    pub fn prepare_day(&self) -> Result<()> {
        let size: i64 = self.conn.pragma_query_value(None, "cache_size", |r| r.get(0))?;
        if (-8191..0).contains(&size) {
            self.conn.pragma_update(None, "cache_size", -8192)?;
        }
        Ok(())
    }

    /// Activity that cannot be read with a workspace creation-time walk. Start
    /// with the time index even for rows that only name their parent. Pin the
    /// dependency even if the first event of the day has yet to arrive.
    pub fn day_events(
        &self,
        table: Table,
        workspace: &str,
        start: i64,
        end: i64,
    ) -> Result<Walk<impl Iterator<Item = Doc> + use<>>> {
        let sql = day_sql(table)?;
        self.reads.borrow_mut().add(format!("ws:{workspace}"), table.name());
        let mut stmt = self.conn.prepare_cached(sql)?;
        let mut rows = stmt.query((workspace, start, end))?;
        let mut events = Vec::new();
        while let Some(row) = rows.next()? {
            let mut event = row_to_doc(row.get(0)?, row.get(1)?, row.get_ref(2)?.as_str()?)?;
            event.insert("workspaceId".into(), workspace.into());
            events.push(event);
        }
        Ok(Walk::new(events.into_iter()))
    }

    /// What was done to issues, and the issues it was done to but for those `known`, each read once. A change names only
    /// its issue, and joining the two reads all of the issue again for every change, its description too. The words of
    /// a comment stay in SQLite: the strip only counts it.
    pub fn day_issue_activity(
        &self,
        workspace: &str,
        start: i64,
        end: i64,
        known: &dyn Fn(&str) -> bool,
    ) -> Result<(DayRows, DayRows)> {
        self.reads.borrow_mut().add(format!("ws:{workspace}"), Table::IssueActivity.name());
        let mut find = self.conn.prepare_cached(ISSUE_HERE)?;
        let (mut issues, mut events) = (Vec::new(), Vec::new());
        let mut asked: HashMap<String, bool> = HashMap::new();
        let mut stmt = self.conn.prepare_cached(ISSUE_ACTIVITY)?;
        let mut rows = stmt.query((start, end))?;
        while let Some(row) = rows.next()? {
            let Ok(id) = row.get_ref(2)?.as_str() else { continue };
            if !known(id) && !asked.contains_key(id) {
                let issue = find
                    .query_row((id, workspace), |r| Ok((r.get(0)?, r.get::<_, String>(1)?)))
                    .optional()?
                    .map(|(created, body)| row_to_doc(id.to_owned(), created, &body))
                    .transpose()?;
                asked.insert(id.to_owned(), issue.is_some());
                issues.extend(issue);
            }
            if asked.get(id) == Some(&false) {
                continue;
            }
            let mut event = row_to_doc(row.get(0)?, row.get(1)?, row.get_ref(3)?.as_str_or_null()?.unwrap_or("{}"))?;
            event.insert("issueId".into(), id.into());
            event.insert("workspaceId".into(), workspace.into());
            events.push(event);
        }
        Ok((Walk::new(issues.into_iter()), Walk::new(events.into_iter())))
    }

    /// The pages made in a day, without their words. They come from the list kept beside the pages, because finding a
    /// page by its id reads all the words of others on the way.
    pub fn day_pages(&self, workspace: &str, start: i64, end: i64) -> Result<DayRows> {
        self.reads.borrow_mut().add(format!("ws:{workspace}"), Table::Docs.name());
        let mut stmt = self.conn.prepare_cached(PAGES)?;
        let mut rows = stmt.query((workspace, start, end))?;
        let mut pages = Vec::new();
        while let Some(row) = rows.next()? {
            pages.push(row_to_doc(row.get(0)?, row.get(1)?, row.get_ref(2)?.as_str()?)?);
        }
        Ok(Walk::new(pages.into_iter()))
    }

    /// What was done to tables. An AI can fill thousands of cells in one call, so everything one call did to a table
    /// within `step` is one event. A row that is archived or gone since does not count.
    pub fn day_table_changes(
        &self,
        workspace: &str,
        start: i64,
        end: i64,
        step: i64,
    ) -> Result<Walk<impl Iterator<Item = Doc> + use<>>> {
        self.reads.borrow_mut().add(format!("ws:{workspace}"), Table::DatabaseChanges.name());
        let mut find = self.conn.prepare_cached(ROW_THERE)?;
        let mut known: HashMap<String, bool> = HashMap::new();
        let mut last = (-1, String::new(), String::new(), String::new());
        let mut stmt = self.conn.prepare_cached(TABLE_CHANGES)?;
        let mut rows = stmt.query((workspace, start, end))?;
        let mut events = Vec::new();
        while let Some(change) = rows.next()? {
            let text = |i| anyhow::Ok(change.get_ref(i)?.as_str_or_null()?.unwrap_or_default());
            let at = change.get::<_, f64>(0)?;
            let (slot, table, other, call, row) = ((at as i64 - start) / step, text(1)?, text(2)?, text(3)?, text(4)?);
            if !call.is_empty() && last.0 == slot && last.1 == table && last.2 == other && last.3 == call {
                continue;
            }
            let there = match known.get(row) {
                Some(&there) => there,
                None => {
                    let there = find.exists((row, table, workspace))?;
                    known.insert(row.to_owned(), there);
                    there
                }
            };
            if !there {
                continue;
            }
            last = (slot, table.to_owned(), other.to_owned(), call.to_owned());
            let mut event = Doc::new();
            event.insert("_creationTime".into(), at.into());
            event.insert("workspaceId".into(), workspace.into());
            event.insert("databaseId".into(), table.into());
            if !other.is_empty() {
                event.insert("relationDatabaseId".into(), other.into());
            }
            events.push(event);
        }
        Ok(Walk::new(events.into_iter()))
    }

    /// A table and its rows are heard at their own ids, and a day can change thousands. Each is announced to its
    /// workspace too, so the day listens there, once.
    pub fn hear_day_at(&self, workspace: &str) {
        let mut reads = self.reads.borrow_mut();
        for table in [Table::Databases, Table::DatabaseRows] {
            for tables in reads.0.values_mut() {
                tables.remove(table.name());
            }
            reads.add(format!("ws:{workspace}"), table.name());
        }
        reads.0.retain(|_, tables| !tables.is_empty());
    }

    /// Only the channel and the time leave SQLite. The last edit may be on a
    /// different day to the post. Older edits are no longer in the store.
    pub fn day_messages(
        &self,
        workspace: &str,
        start: i64,
        end: i64,
        deleted_body: &str,
    ) -> Result<Walk<impl Iterator<Item = (String, i64)> + use<>>> {
        self.reads.borrow_mut().add(format!("ws:{workspace}"), Table::Messages.name());
        let mut stmt = self.conn.prepare_cached(MESSAGES)?;
        let events = stmt
            .query_map((workspace, start, end, deleted_body), |row| {
                Ok((row.get::<_, Option<String>>(0)?.unwrap_or_default(), row.get::<_, f64>(1)? as i64))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(Walk::new(events.into_iter()))
    }
}

fn day_sql(table: Table) -> Result<&'static str> {
    Ok(match table {
        Table::DocRevisions => {
            "select id,created,json_object(
                    'docId',ix_docId_v,'createdAt',ix_createdAt_v,'createdBy',doc ->> '$.createdBy',
                    'kind',doc ->> '$.kind','reason',doc ->> '$.reason')
                from docRevisions where doc ->> '$.workspaceId' = ?1
                and ix_createdAt_v >= ?2 and ix_createdAt_v < ?3 order by ix_createdAt_v desc"
        }
        Table::Runs => {
            "select id,created,json_object(
                    'agentId',doc ->> '$.agentId','status',doc ->> '$.status','endedAt',doc ->> '$.endedAt',
                    'projectId',doc ->> '$.projectId','issueId',doc ->> '$.issueId',
                    'channelId',doc ->> '$.channelId','parentRunId',doc ->> '$.parentRunId')
                from runs where ix_workspaceId_v = ?1
                and doc ->> '$.endedAt' >= ?2 and doc ->> '$.endedAt' < ?3"
        }
        Table::BoardOps => {
            "select a.id,a.created,json_object('boardId',a.ix_boardId_v)
                from boardOps a cross join boards b on b.id = a.ix_boardId_v
                where b.ix_workspaceId_v = ?1 and a.created >= ?2 and a.created < ?3"
        }
        Table::BoardComments => {
            "select id,created,json_object('boardId',ix_boardId_v)
                from boardComments where doc ->> '$.workspaceId' = ?1 and created >= ?2 and created < ?3"
        }
        Table::DatabaseComments => {
            "select id,created,json_object('databaseId',doc ->> '$.databaseId','rowId',ix_rowId_v)
                from databaseComments where doc ->> '$.workspaceId' = ?1 and created >= ?2 and created < ?3"
        }
        _ => bail!("No day range for {}", table.name()),
    })
}

const ISSUE_ACTIVITY: &str = "
            select id, created, doc ->> '$.issueId', case when doc ->> '$.kind' = 'change' then doc end
            from issueActivity where created >= ?1 and created < ?2";
const ISSUE_HERE: &str = "select created, doc from issues where id = ?1 and ix_workspaceId_v = ?2";

/// The index holds the time but not the head, and SQLite opens a row before it looks at the time. So one read finds the
/// pages in the index alone, and the other opens only those.
const PAGES: &str = "
            select h.id, h.created, h.head -> '$[0]' from page_heads p cross join page_heads h on h.id = p.id
            where p.workspaceId = ?1 and p.created >= ?2 and p.created < ?3";

/// Kept beside the changes by their triggers (schema/today.rs), so no change itself is opened.
const TABLE_CHANGES: &str = "
            select at, databaseId, relationDatabaseId, batchId, rowId from today_table_events
            where workspaceId = ?1 and at >= ?2 and at < ?3 order by at";
const ROW_THERE: &str = "
            select 1 from databaseRows where id = ?1 and ix_databaseId_v = ?2 and doc ->> '$.workspaceId' = ?3
              and not coalesce(doc ->> '$.archived',0)";

const MESSAGES: &str = "
            select doc ->> '$.channelId', created from messages
            where ix_workspaceId_t = 4 and ix_workspaceId_v = ?1 and created >= ?2 and created < ?3
              and json_type(doc,'$.deletedAt') is null
              and (json_type(doc,'$.editedAt') is null or doc ->> '$.body' != ?4)
            union all
            select doc ->> '$.channelId', doc ->> '$.editedAt' from messages
            where ix_workspaceId_v = ?1 and doc ->> '$.editedAt' >= ?2 and doc ->> '$.editedAt' < ?3
              and json_type(doc,'$.deletedAt') is null and doc ->> '$.body' != ?4";

#[test]
fn day_queries_use_time_ranges_and_primary_key_lookups() {
    let (_dir, path) = crate::temp_db("today-plans");
    let store = crate::Store::open_for_test(&path, &[1; 32]).unwrap();
    store
        .read(|r| {
            for (table, index) in [
                (Table::IssueActivity, "today_activity"),
                (Table::Docs, "SEARCH p USING COVERING INDEX page_heads_in_workspace"),
                (Table::DocRevisions, "today_revisions"),
                (Table::Runs, "today_runs"),
                (Table::Messages, "today_message_edits"),
                (Table::BoardOps, "today_board_ops"),
                (Table::BoardComments, "today_board_comments"),
                (Table::DatabaseComments, "today_comments"),
                (Table::DatabaseChanges, "today_table_events USING PRIMARY KEY (workspaceId=? AND at>? AND at<?)"),
            ] {
                let sql = match table {
                    Table::Messages => MESSAGES,
                    Table::DatabaseChanges => TABLE_CHANGES,
                    Table::IssueActivity => ISSUE_ACTIVITY,
                    Table::Docs => PAGES,
                    _ => day_sql(table)?,
                };
                let mut stmt = r.conn().prepare(&format!("explain query plan {sql}"))?;
                let params = vec!["1"; stmt.parameter_count()];
                let plan = stmt
                    .query_map(rusqlite::params_from_iter(params), |row| row.get::<_, String>(3))?
                    .collect::<rusqlite::Result<Vec<_>>>()?
                    .join("\n");
                assert!(plan.contains(index) && !plan.contains("SCAN ") && !plan.contains("TEMP B-TREE"), "{plan}");
                if table == Table::Messages {
                    assert!(plan.contains("messages_by_workspaceId"), "{plan}");
                }
            }
            Ok(())
        })
        .unwrap();
}

#[test]
fn what_the_strip_reads_of_a_change_follows_the_change() {
    let (_dir, path) = crate::temp_db("today-table-events");
    let kept = |store: &crate::Store| -> Vec<(String, f64, String, Option<String>)> {
        store
            .read(|r| {
                Ok(r.conn()
                    .prepare("select workspaceId, at, id, batchId from today_table_events order by at, id")?
                    .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))?
                    .collect::<rusqlite::Result<_>>()?)
            })
            .unwrap()
    };
    let run = |store: &crate::Store, sql: &str| store.write(|w| Ok(w.conn().execute_batch(sql)?)).unwrap();
    let store = crate::Store::open_for_test(&path, &[1; 32]).unwrap();
    run(
        &store,
        r#"insert into databaseChanges (id, created, doc) values
            ('a', 1, '{"workspaceId":"w","databaseId":"d","rowId":"r","batchId":"b"}'),
            ('b', 2, '{"workspaceId":"w","databaseId":"d","rowId":"r","pending":true}'),
            ('c', 3, '{"workspaceId":"w","databaseId":"d","rowId":"r","derived":true}'),
            ('d', 4, '{"databaseId":"d","rowId":"r"}')"#,
    );
    let a = ("w".to_owned(), 1., "a".to_owned(), Some("b".to_owned()));
    let b = ("w".to_owned(), 2., "b".to_owned(), None);
    assert_eq!(kept(&store), std::slice::from_ref(&a));
    // One that was waiting for a person counts from when it was allowed.
    run(&store, "update databaseChanges set doc = json_remove(doc, '$.pending') where id = 'b'");
    assert_eq!(kept(&store), [a.clone(), b.clone()]);
    run(&store, "update databaseChanges set created = 5 where id = 'a'");
    let later = ("w".to_owned(), 5., "a".to_owned(), Some("b".to_owned()));
    assert_eq!(kept(&store), [b.clone(), later.clone()]);
    // A database from before this table existed is read into it when it is opened.
    run(
        &store,
        "drop trigger today_table_events_insert; drop trigger today_table_events_update;
         drop trigger today_table_events_delete; drop table today_table_events;
         create index today_table_changes on databaseChanges(created);
         delete from migrations where name = 'today/003-table-events'",
    );
    drop(store);
    let store = crate::Store::open_for_test(&path, &[1; 32]).unwrap();
    assert_eq!(kept(&store), [b, later.clone()]);
    run(&store, "delete from databaseChanges where id = 'b'");
    assert_eq!(kept(&store), [later]);
}

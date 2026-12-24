//! A channel's threads, the last answered first.

use anyhow::Result;
use krnl_core::access::Walk;
use krnl_core::Table;

use crate::docs::row_to_doc;
use crate::{track, Doc, Page, Read};

/// One seek in `messages_by_channel` for each thread finds the next message that was answered, so the channel's other
/// messages are not read. A thread is placed by the time that its first message says it was last answered.
const THREADS: &str = "
    with recursive answered(id) as (
        select min(doc ->> '$.parentId') from messages where doc ->> '$.channelId' = ?1 and doc ->> '$.parentId' > ''
        union all
        select (select min(doc ->> '$.parentId') from messages
                where doc ->> '$.channelId' = ?1 and doc ->> '$.parentId' > answered.id)
        from answered where answered.id is not null)
    select m.id, coalesce(m.doc ->> '$.lastReplyAt', m.created)
    from answered cross join messages m on m.id = answered.id
    where m.doc ->> '$.replyCount' > 0";
const MESSAGE: &str = "select created, doc from messages where id = ?1";

/// When a thread was last answered, which is its place among the others.
pub fn answered_at(root: &Doc) -> f64 {
    root.get("lastReplyAt").or_else(|| root.get("_creationTime")).and_then(|at| at.as_f64()).unwrap_or(0.0)
}

impl<'c> Read<'c> {
    /// The first messages of the threads in `channel`, the last answered first, from after `after`, whose `created` is
    /// the time of an answer. A message is read whole only when the walk reaches it.
    pub fn threads_in<'r>(
        &'r self,
        channel: &str,
        after: Option<Page>,
    ) -> Result<Walk<impl Iterator<Item = Doc> + use<'r, 'c>>> {
        track::note_range_read(self, Table::Messages, &[("channelId".to_owned(), channel.into())])?;
        let mut threads = self
            .conn
            .prepare_cached(THREADS)?
            .query_map([channel], |r| Ok(Page { id: r.get(0)?, created: r.get(1)? }))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        let newest_first = |a: &Page, b: &Page| b.created.total_cmp(&a.created).then_with(|| b.id.cmp(&a.id));
        if let Some(after) = after {
            threads.retain(|t| newest_first(&after, t).is_lt());
        }
        threads.sort_unstable_by(newest_first);
        Ok(Walk::new(threads.into_iter().map_while(|t| {
            let read = self.root_of(t.id);
            read.map_err(|e| self.walk_failed(e.context("reading messages"))).ok()
        })))
    }

    fn root_of(&self, id: String) -> Result<Doc> {
        let mut find = self.conn.prepare_cached(MESSAGE)?;
        let (created, doc): (f64, String) = find.query_row([&id], |r| Ok((r.get(0)?, r.get(1)?)))?;
        row_to_doc(id, created, &doc)
    }
}

#[test]
fn threads_are_found_by_seeks_and_not_by_reading_the_channel() {
    let (_dir, path) = crate::temp_db("thread-plan");
    let store = crate::Store::open_for_test(&path, &[1; 32]).unwrap();
    let plan = store
        .read(|r| {
            let mut stmt = r.conn().prepare(&format!("explain query plan {THREADS}"))?;
            let plan = stmt.query_map(["c"], |row| row.get::<_, String>(3))?.collect::<rusqlite::Result<Vec<_>>>()?;
            Ok(plan)
        })
        .unwrap();
    // The next thread by the index alone, for the first and for each after it, and then its first message.
    let seek = "SEARCH messages USING COVERING INDEX messages_by_channel (<expr>=? AND <expr>>?)";
    let reads = plan.iter().filter(|p| !p.ends_with("answered") && (p.starts_with("SEARCH") || p.starts_with("SCAN")));
    assert_eq!(reads.collect::<Vec<_>>(), [seek, seek, "SEARCH m USING PRIMARY KEY (id=?)"], "{plan:?}");
}

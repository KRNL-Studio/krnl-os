//! A channel's threads, the last answered first.

use anyhow::Result;
use krnl_core::access::Walk;
use krnl_core::Table;

use crate::docs::{row_to_doc, BATCH};
use crate::{track, Doc, Page, Read};

/// The threads after a place, from an index that holds only them (schema/chat.rs, `messages_by_answer`). SQLite uses it
/// only for the expressions it was made with, and the 0 must stay a constant. `answered <= ?2` says nothing new, but
/// SQLite cannot start in the middle of the index from the pair alone.
const THREADS: &str = "
    select id, created, doc, coalesce(doc ->> '$.lastReplyAt', created) as answered
    from messages indexed by messages_by_answer
    where doc ->> '$.channelId' = ?1 and doc ->> '$.replyCount' > 0
        and answered <= ?2 and (answered, id) < (?2, ?3)
    order by answered desc, id desc limit ?4";

/// When a thread was last answered, which is its place among the others.
pub fn answered_at(root: &Doc) -> f64 {
    root.get("lastReplyAt").or_else(|| root.get("_creationTime")).and_then(|at| at.as_f64()).unwrap_or(0.0)
}

impl<'c> Read<'c> {
    /// The first messages of the threads in `channel`, the last answered first, from after `after`, whose `created` is
    /// the time of an answer. They are read a batch at a time, as the walk reaches them.
    pub fn threads_in<'r>(
        &'r self,
        channel: &str,
        after: Option<Page>,
    ) -> Result<Walk<impl Iterator<Item = Doc> + use<'r, 'c>>> {
        track::note_range_read(self, Table::Messages, &[("channelId".to_owned(), channel.into())])?;
        let channel = channel.to_owned();
        let mut next = Some(after.unwrap_or(Page { created: f64::INFINITY, id: String::new() }));
        let batches = std::iter::from_fn(move || {
            let read = self.threads_after(&channel, &next.take()?);
            let (threads, last) = read.map_err(|e| self.walk_failed(e.context("reading messages"))).ok()?;
            next = last;
            Some(threads)
        });
        Ok(Walk::new(batches.flatten()))
    }

    /// The threads after `after`, and the place of the last of them when more may follow.
    fn threads_after(&self, channel: &str, after: &Page) -> Result<(Vec<Doc>, Option<Page>)> {
        let mut last = None;
        let threads = self
            .conn
            .prepare_cached(THREADS)?
            .query_and_then((channel, after.created, &after.id, BATCH as i64), |r| {
                let id: String = r.get(0)?;
                last = Some(Page { created: r.get(3)?, id: id.clone() });
                row_to_doc(id, r.get(1)?, &r.get::<_, String>(2)?)
            })?
            .collect::<Result<Vec<_>>>()?;
        let more = threads.len() == BATCH;
        Ok((threads, last.filter(|_| more)))
    }
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;

    use krnl_core::access::{Viewer, Visible};
    use serde_json::json;

    use super::*;
    use crate::{temp_db, Store};

    #[test]
    fn a_walk_gives_each_thread_once_in_order_over_several_batches_and_from_any_place() {
        let (_dir, path) = temp_db("threads");
        let store = Store::open_for_test(&path, &[1; 32]).unwrap();
        let mut want = Vec::new();
        store
            .write(|w| {
                for i in 0..200 {
                    // Seven at a time are answered at the same moment. An old message may not say when it was.
                    let mut root = json!({ "channelId": "c", "replyCount": 1, "lastReplyAt": 1_000 + i / 7 });
                    if i % 10 == 0 {
                        root.as_object_mut().unwrap().remove("lastReplyAt");
                    }
                    let id = w.insert(Table::Messages, root.as_object().unwrap().clone())?;
                    let thread = w.get(Table::Messages, &id)?.unwrap();
                    want.push(Page { created: answered_at(&thread), id });
                    // Not threads of this channel: no answer, none left, and a thread elsewhere.
                    for other in [
                        json!({ "channelId": "c" }),
                        json!({ "channelId": "c", "replyCount": 0 }),
                        json!({ "channelId": "d", "replyCount": 1 }),
                    ] {
                        w.insert(Table::Messages, other.as_object().unwrap().clone())?;
                    }
                }
                Ok(())
            })
            .unwrap();
        want.sort_by(|a, b| b.created.total_cmp(&a.created).then_with(|| b.id.cmp(&a.id)));
        let anyone = Viewer { user_id: "u".into(), memberships: HashMap::new() };
        let from = |after: Option<Page>| {
            store
                .read(|r| {
                    Ok(r.threads_in("c", after)?.visible_page(&anyone, &|_: &Viewer, _: &Doc| true, usize::MAX).0)
                })
                .unwrap()
                .into_iter()
                .map(Visible::into_inner)
                .map(|d| Page { created: answered_at(&d), id: d["_id"].as_str().unwrap().into() })
                .collect::<Vec<_>>()
        };
        assert_eq!(from(None), want);
        for i in [0, 63, 64, 130, 199] {
            assert_eq!(from(Some(want[i].clone())), want[i + 1..], "after {i}");
        }
    }
}

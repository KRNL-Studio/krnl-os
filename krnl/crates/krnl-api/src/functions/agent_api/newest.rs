//! Short lists of the newest rows, read only as far as they go.
use std::collections::VecDeque;

use krnl_core::access::{check, Viewer, Visible};
use krnl_core::AppResult;
use krnl_store::{Cursor, Doc, IndexRange, Order, Read};
use serde_json::Value;

use super::names::decide;
use crate::access::in_workspace;

/// Rows a `Newest` reads at a time at most, and in all.
const STEP: usize = 64;
const NEWEST_BUDGET: usize = 512;

type Keep<'a> = Box<dyn Fn(&Doc) -> AppResult<bool> + 'a>;

/// An index range from its newest row, a few rows at a time, with the rows `keep` accepts. The database is
/// encrypted, so each row costs a page or two to decrypt: nothing is read before it is asked for.
pub(crate) struct Newest<'a, 'c> {
    r: &'a Read<'c>,
    range: IndexRange,
    columns: &'a [&'a str],
    keep: Keep<'a>,
    step: usize,
    budget: usize,
    read: usize,
    /// How many of them `keep` turned away.
    refused: usize,
    after: Option<Cursor>,
    ready: VecDeque<Doc>,
    ended: bool,
    /// It read all it may, so there can be more.
    pub cut: bool,
}

impl<'a, 'c> Newest<'a, 'c> {
    /// `step` is how many rows to read first. `columns` must hold the index's own fields, which say where the
    /// next rows start.
    pub fn new(r: &'a Read<'c>, range: IndexRange, columns: &'a [&'a str], step: usize, keep: Keep<'a>) -> Self {
        let (after, ready) = (None, VecDeque::new());
        let step = step.clamp(1, STEP);
        let (read, refused) = (0, 0);
        Newest {
            r,
            range,
            columns,
            keep,
            step,
            budget: NEWEST_BUDGET,
            read,
            refused,
            after,
            ready,
            ended: false,
            cut: false,
        }
    }

    /// Stop after `rows`, for a list that is not worth a long search.
    pub fn within(mut self, rows: usize) -> Self {
        self.budget = rows;
        self
    }

    /// The next row this code may decide about. Whoever shows it proves access first. `want` is how many more
    /// rows the caller has a use for: more are read at once only while rows are turned away.
    pub fn next(&mut self, want: usize) -> AppResult<Option<Doc>> {
        while self.ready.is_empty() && !self.ended {
            let step = self.step.min(want.max(1) + self.refused).min(self.budget - self.read);
            let walk =
                self.r.walk_projected_batch(&self.range, Order::Desc, self.columns, self.after.as_ref(), step)?;
            let rows = decide(walk, step);
            self.ended = rows.len() < step;
            self.read += rows.len();
            self.after = rows.last().map(|d| self.range.index().cursor(d));
            for row in rows {
                if (self.keep)(&row)? {
                    self.ready.push_back(row);
                } else {
                    self.refused += 1;
                }
            }
            if !self.ended && self.read >= self.budget {
                (self.ended, self.cut) = (true, true);
            }
            self.step = self.read.clamp(self.step, STEP);
        }
        Ok(self.ready.pop_front())
    }
}

/// The newest `n` rows of several lists together, and whether there may be more. Each list is read only as
/// far as this needs.
pub(crate) fn newest_of(viewer: &Viewer, mut lists: Vec<Newest>, n: usize) -> AppResult<(Vec<Visible<Doc>>, bool)> {
    let mut heads = lists.iter_mut().map(|l| l.next(n + 1)).collect::<AppResult<Vec<_>>>()?;
    let mut rows = vec![];
    while let Some(i) = latest(&heads, made) {
        if rows.len() == n {
            return Ok((rows, true));
        }
        let row = std::mem::replace(&mut heads[i], lists[i].next(n - rows.len())?);
        rows.extend(row.and_then(|row| check(viewer, row, &in_workspace)));
    }
    Ok((rows, lists.iter().any(|l| l.cut)))
}

/// Which head is the newest, by `at`.
pub(crate) fn latest(heads: &[Option<Doc>], at: impl Fn(&Doc) -> f64) -> Option<usize> {
    let newest = heads.iter().enumerate().filter_map(|(i, d)| Some((i, at(d.as_ref()?))));
    newest.max_by(|a, b| a.1.total_cmp(&b.1)).map(|(i, _)| i)
}

/// When a row was made.
pub(crate) fn made(d: &Doc) -> f64 {
    d.get("_creationTime").and_then(Value::as_f64).unwrap_or(0.0)
}

#[cfg(test)]
mod tests {
    use krnl_core::Table;
    use krnl_store::Index;
    use serde_json::json;

    use super::*;
    use crate::access::viewer_for;
    use crate::functions::world::World;

    /// Two authors with a message each in turn, from 0 (the oldest) to 99, of which only some are kept.
    #[test]
    fn lists_merge_newest_first_and_say_when_there_may_be_more() {
        let w = World::new("newest");
        let authors = [w.me.clone(), w.join("priya").1];
        for i in 0..100 {
            let row = json!({ "workspaceId": w.ws, "channelId": w.general, "authorId": authors[i % 2], "kind": "message", "body": i.to_string() });
            let id = w.put(Table::Messages, row);
            w.backdate(Table::Messages, &id, (1_000 - i as i64) as f64 * 1_000.0);
        }
        let read = |n: usize, within: usize, keep: fn(usize) -> bool| {
            let read = |r: &Read| {
                let me = r.get(Table::Members, &w.me)?.unwrap();
                let list = |author: &String| {
                    let range = Index::get(Table::Messages, "by_authorId")?.eq("authorId", author.as_str());
                    let keep = move |d: &Doc| Ok(keep(d["body"].as_str().unwrap().parse().unwrap()));
                    Ok(Newest::new(r, range, &["workspaceId", "authorId", "body"], 2, Box::new(keep)).within(within))
                };
                let lists = authors.iter().map(list).collect::<anyhow::Result<Vec<_>>>()?;
                let (rows, more) = newest_of(&viewer_for(&me), lists, n)?;
                let body = |row: &Visible<Doc>| row.get()["body"].as_str().unwrap().parse::<usize>().unwrap();
                Ok((rows.iter().map(body).collect::<Vec<_>>(), more))
            };
            w.app.store.read(read).unwrap()
        };
        assert_eq!(read(5, 512, |_| true), (vec![99, 98, 97, 96, 95], true));
        // Rows turned away are passed by, however many come before the next one kept.
        assert_eq!(read(3, 512, |i| i % 40 == 0), (vec![80, 40, 0], false));
        assert_eq!(read(2, 512, |i| i % 40 == 0), (vec![80, 40], true));
        // A list that stops early cannot say that it had them all.
        assert_eq!(read(3, 20, |i| i % 40 == 0), (vec![80], true));
        assert_eq!(read(3, 512, |_| false), (vec![], false));
    }
}

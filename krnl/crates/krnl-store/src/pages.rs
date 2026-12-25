//! What a list needs of a page: everything but its words, and the lines a small picture of it shows. A page can be a
//! megabyte of text, and a list of two hundred would read them all to say what they are called. The triggers in
//! `schema/library.rs` keep this copy beside each page. They keep what the page says as well, as plain text, for a
//! search, which reads hundreds of pages to rank them.

use std::collections::BTreeMap;

use anyhow::Result;
use krnl_core::access::Walk;
use krnl_core::Table;
use krnl_docs::knowledge::page_text;
use rusqlite::functions::FunctionFlags;
use rusqlite::{Connection, OptionalExtension};
use serde::de::{Deserialize, Deserializer, IgnoredAny, SeqAccess, Visitor};
use serde_json::value::RawValue;
use serde_json::{json, Value};

use crate::docs::{projected_row, row_to_doc, Rows, Tracked};
use crate::search::Hit;
use crate::{track, Doc, Read};

/// The fields that hold a page's words, which its copy in `page_heads` is without.
pub(crate) const WORDS: [&str; 3] = ["blocks", "markdown", "searchTail"];

/// The lines a page's picture has room for.
const LINES: usize = 10;
/// A line longer than this fills the picture's width.
const LONGEST: usize = 400;

/// What a page says.
pub struct PageWords {
    /// Its blocks, as JSON.
    pub blocks: Option<String>,
    /// Its Markdown, or nothing where it has none.
    pub markdown: String,
}

/// What a list puts a page in order by.
pub struct PageAt {
    pub id: String,
    pub made: f64,
    pub edited: f64,
    pub title: String,
}

const IN_WORKSPACE: &str = "select id, created, coalesce(updatedAt, 0), coalesce(title, '') from page_heads \
                            where workspaceId = ?1 and ofRow = 0";
const HEAD: &str = "select created, head from page_heads where id = ?1";
const NEWEST: &str =
    "select id, created from page_heads where workspaceId = ?1 order by created desc, id desc limit ?2";
const MADE_IN: &str = "select id, created from page_heads \
                       where workspaceId = ?1 and ofRow in (0, 1) and projectId is ?2 order by created, id";
const HEADS_OF: &str = "select id, created, head from page_heads \
                        where workspaceId = ?1 and ofRow = 0 and projectId is ?2 order by created desc, id desc";

fn pages_in(of_project: bool, of_status: bool) -> String {
    let project = if of_project { " and projectId = ?2" } else { "" };
    let status = if of_status { " and coalesce(head ->> '$[0].status', 'draft') = ?3" } else { "" };
    format!("{IN_WORKSPACE}{project}{status}")
}

impl<'c> Read<'c> {
    /// Every page of a workspace, or of one project of it, but for the pages behind table rows, which are read in
    /// their table. Of one status (a page that names none is a draft), or of any. In no order.
    pub fn pages_in(&self, workspace: &str, project: Option<&str>, status: Option<&str>) -> Result<Vec<PageAt>> {
        self.reads.borrow_mut().add(format!("ws:{workspace}"), Table::Docs.name());
        let mut find = self.conn.prepare_cached(&pages_in(project.is_some(), status.is_some()))?;
        let params = [workspace, project.unwrap_or_default(), status.unwrap_or_default()];
        let named = find.parameter_count();
        let pages = find.query_map(rusqlite::params_from_iter(&params[..named]), |r| {
            Ok(PageAt { id: r.get(0)?, made: r.get(1)?, edited: r.get(2)?, title: r.get(3)? })
        })?;
        Ok(pages.collect::<rusqlite::Result<_>>()?)
    }

    /// The pages of one project, or of none, without their words, the newest first, but for the pages behind table rows.
    pub fn heads_of(&self, workspace: &str, project: Option<&str>) -> Result<Vec<Doc>> {
        self.reads.borrow_mut().add(format!("ws:{workspace}"), Table::Docs.name());
        heads(self.conn.prepare_cached(HEADS_OF)?.query((workspace, project))?)
    }

    /// The newest `n` pages of a workspace, or of one project of it, made at or before `until`. Without their words, and
    /// without the pages behind table rows.
    pub fn newest_heads(
        &self,
        workspace: &str,
        project: Option<&str>,
        until: Option<f64>,
        n: usize,
    ) -> Result<Vec<Doc>> {
        self.reads.borrow_mut().add(format!("ws:{workspace}"), Table::Docs.name());
        let mut find = self.conn.prepare_cached(&newest_heads(project.is_some()))?;
        let until = until.unwrap_or(f64::MAX);
        let rows = match project {
            Some(project) => find.query((workspace, until, n, project))?,
            None => find.query((workspace, until, n))?,
        };
        heads(rows)
    }

    /// The newest `n` pages of a workspace, the ones behind table rows too, with these fields alone: a `walk_projected`
    /// down `by_workspaceId`, which has SQLite open each page itself for its place in that index.
    pub fn newest_pages<'r>(&'r self, workspace: &str, n: usize, fields: &[&str]) -> Result<Walk<Tracked<'r, 'c>>> {
        self.listed(NEWEST, (workspace, n), &[("workspaceId".into(), workspace.into())], fields)
    }

    /// The pages of one project, or of none, the ones behind table rows too, in the order they were made and with these
    /// fields alone: a `walk_projected` up `by_workspaceId_and_projectId`, as `newest_pages` is down its own.
    pub fn pages_made_in<'r>(
        &'r self,
        workspace: &str,
        project: Option<&str>,
        fields: &[&str],
    ) -> Result<Walk<Tracked<'r, 'c>>> {
        let within = [("workspaceId".into(), workspace.into()), ("projectId".into(), project.into())];
        self.listed(MADE_IN, (workspace, project), &within, fields)
    }

    fn listed<'r>(
        &'r self,
        sql: &str,
        params: impl rusqlite::Params,
        within: &[(String, Value)],
        fields: &[&str],
    ) -> Result<Walk<Tracked<'r, 'c>>> {
        let pinned = track::note_range_read(self, Table::Docs, within)?;
        let mut find = self.conn.prepare_cached(sql)?;
        let pages = find.query_map(params, |r| Ok(Hit::listed(r.get(0)?, r.get(1)?)))?;
        let pages = pages.collect::<rusqlite::Result<Vec<_>>>()?;
        let rows = Rows::Search(pages.into_iter(), projected_row(Table::Docs, fields));
        Ok(Walk::new(Tracked::new(self, Table::Docs, pinned, rows)))
    }

    /// A page's words as they are stored, with nothing read from them. `page_head` has the rest of the page. For a
    /// caller that has noted what it reads.
    pub fn page_words(&self, id: &str) -> Result<Option<PageWords>> {
        let mut find = self.conn.prepare_cached("select doc from docs where id = ?1")?;
        let mut found = find.query([id])?;
        let Some(row) = found.next()? else { return Ok(None) };
        let page = row.get_ref(0)?.as_str()?;
        #[cfg(any(test, feature = "testkit"))]
        crate::test_support::DECODED.with(|n| n.set(n.get() + page.len()));
        Ok(Some(words(page)?))
    }

    /// What a page says, as `krnl_docs::knowledge::page_text` tells it from its words, and as short as that is: nothing
    /// else of the page is read. None: ask its words, which say why where they cannot be read. For a caller that has
    /// noted what it reads.
    pub fn page_text(&self, id: &str) -> Result<Option<String>> {
        let mut find = self.conn.prepare_cached("select text from page_text where id = ?1")?;
        let text: Option<String> = find.query_row([id], |r| r.get(0)).optional()?.flatten();
        #[cfg(any(test, feature = "testkit"))]
        crate::test_support::DECODED.with(|n| n.set(n.get() + text.as_ref().map_or(0, String::len)));
        Ok(text)
    }

    /// A page without its words, and the lines of its picture as `[kind, length]`.
    pub fn page_head(&self, id: &str) -> Result<Option<(Doc, Value)>> {
        let row: Option<(f64, String)> =
            self.conn.prepare_cached(HEAD)?.query_row([id], |r| Ok((r.get(0)?, r.get(1)?))).optional()?;
        let Some((created, head)) = row else { return Ok(None) };
        let (fields, lines): (&RawValue, Value) = serde_json::from_str(&head)?;
        let page = row_to_doc(id.to_owned(), created, fields.get())?;
        track::note_doc_read(self, Table::Docs, &page)?;
        Ok(Some((page, lines)))
    }
}

/// The ids come from the index alone, so only the pages wanted are read.
fn newest_heads(of_project: bool) -> String {
    let project = if of_project { " and projectId = ?4" } else { "" };
    format!(
        "select id, created, head from page_heads where id in (select id from page_heads \
         where workspaceId = ?1 and ofRow = 0{project} and created <= ?2 order by created desc, id desc limit ?3) \
         order by created desc, id desc"
    )
}

fn heads(mut rows: rusqlite::Rows) -> Result<Vec<Doc>> {
    let mut pages = Vec::new();
    while let Some(row) = rows.next()? {
        let (fields, _): (&RawValue, IgnoredAny) = serde_json::from_str(row.get_ref(2)?.as_str()?)?;
        pages.push(row_to_doc(row.get(0)?, row.get(1)?, fields.get())?);
    }
    Ok(pages)
}

/// Registers what the triggers call.
pub(crate) fn register(conn: &Connection) -> rusqlite::Result<()> {
    let flags = FunctionFlags::SQLITE_UTF8 | FunctionFlags::SQLITE_DETERMINISTIC | FunctionFlags::SQLITE_INNOCUOUS;
    conn.create_scalar_function("krnl_page_head", 1, flags, |ctx| {
        let page = ctx.get_raw(0).as_str().map_err(|e| rusqlite::Error::UserFunctionError(e.into()))?;
        head(page).map_err(|e| rusqlite::Error::UserFunctionError(e.into()))
    })?;
    conn.create_scalar_function("krnl_page_text", 1, flags, |ctx| Ok(ctx.get_raw(0).as_str().ok().and_then(text)))
}

/// A page's words, from its row.
fn words(page: &str) -> serde_json::Result<PageWords> {
    #[derive(serde::Deserialize)]
    struct Page<'a> {
        #[serde(borrow)]
        blocks: Option<&'a RawValue>,
        #[serde(borrow)]
        markdown: Option<&'a RawValue>,
    }
    let page: Page = serde_json::from_str(page)?;
    let markdown = page.markdown.and_then(|m| serde_json::from_str(m.get()).ok()).unwrap_or_default();
    Ok(PageWords { blocks: page.blocks.map(|b| b.get().to_owned()), markdown })
}

/// What a page says, or nothing where that cannot be told. A trigger asks, and an error or a panic in one would refuse
/// the page itself.
fn text(page: &str) -> Option<String> {
    let text = || {
        let words = words(page).ok()?;
        page_text(words.blocks.as_deref(), &words.markdown).ok()
    };
    std::panic::catch_unwind(text).ok().flatten()
}

/// `[the page without its words, its lines]`. A change to either needs a migration that fills `page_heads` again.
fn head(page: &str) -> serde_json::Result<String> {
    let mut fields: BTreeMap<String, &RawValue> = serde_json::from_str(page)?;
    let blocks = fields.remove("blocks").and_then(|b| serde_json::from_str::<TopLines>(b.get()).ok());
    let markdown = fields.remove("markdown").and_then(|m| serde_json::from_str::<String>(m.get()).ok());
    fields.remove("searchTail");
    let lines = match (blocks, markdown) {
        (Some(TopLines(lines)), _) => lines,
        (None, Some(markdown)) => markdown_lines(&markdown),
        (None, None) => Vec::new(),
    };
    serde_json::to_string(&(fields, lines))
}

/// The lines at the top of a page's blocks: h1 to h3, a paragraph, a list item, code, a quote, a picture, a table or
/// something shown from elsewhere. Lines with nothing in them are left out. The blocks after them are passed over
/// without being read.
struct TopLines(Vec<Value>);

impl<'de> Deserialize<'de> for TopLines {
    fn deserialize<D: Deserializer<'de>>(blocks: D) -> Result<Self, D::Error> {
        struct Top;
        impl<'de> Visitor<'de> for Top {
            type Value = TopLines;
            fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
                f.write_str("a list of blocks")
            }
            fn visit_seq<A: SeqAccess<'de>>(self, mut blocks: A) -> Result<TopLines, A::Error> {
                let mut lines = Vec::new();
                while lines.len() < LINES {
                    let Some(block) = blocks.next_element::<Value>()? else { return Ok(TopLines(lines)) };
                    block_lines(&[block], &mut lines);
                }
                while blocks.next_element::<IgnoredAny>()?.is_some() {}
                Ok(TopLines(lines))
            }
        }
        blocks.deserialize_seq(Top)
    }
}

/// How many characters of a line a picture shows.
pub fn line_length(s: &str) -> usize {
    s.trim().chars().take(LONGEST).count()
}

fn block_lines(blocks: &[Value], out: &mut Vec<Value>) {
    for b in blocks {
        if out.len() >= LINES {
            return;
        }
        let words = inline_length(&b["content"]);
        let line = match b["type"].as_str().unwrap_or_default() {
            "heading" => ("h", words),
            "paragraph" => ("p", words),
            "bulletListItem" | "numberedListItem" | "checkListItem" | "toggleListItem" => ("l", words),
            "codeBlock" => ("c", words),
            "quote" => ("q", words),
            "image" | "video" => ("i", 1),
            "table" => ("t", b["content"]["rows"].as_array().map_or(1, Vec::len).min(LONGEST)),
            "divider" => ("d", 1),
            _ => ("e", 1),
        };
        if line.1 > 0 {
            out.push(json!([line.0, line.1]));
        }
        if let Some(children) = b["children"].as_array() {
            block_lines(children, out);
        }
    }
}

/// How many characters a block's text has, links and mentions included.
fn inline_length(content: &Value) -> usize {
    let mut length = 0;
    for part in content.as_array().into_iter().flatten() {
        length += match part["text"].as_str() {
            Some(text) => text.chars().take(LONGEST).count(),
            None if part["content"].is_array() => inline_length(&part["content"]),
            None => part["props"]["label"].as_str().map_or(6, |label| label.chars().take(LONGEST).count()),
        };
        if length >= LONGEST {
            return LONGEST;
        }
    }
    length
}

fn markdown_lines(markdown: &str) -> Vec<Value> {
    let mut out = Vec::new();
    let mut code = false;
    for line in markdown.lines() {
        if out.len() >= LINES {
            break;
        }
        let line = line.trim();
        if line.starts_with("```") {
            code = !code;
            continue;
        }
        let (kind, words) = if code {
            ("c", line)
        } else if line.starts_with('#') {
            ("h", line.trim_start_matches('#'))
        } else if line.starts_with("![") {
            ("i", "x")
        } else if let Some(item) = ["- ", "* ", "+ "].iter().find_map(|mark| line.strip_prefix(mark)) {
            ("l", item)
        } else if line.split_once(". ").is_some_and(|(n, _)| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit())) {
            ("l", line)
        } else if let Some(quote) = line.strip_prefix('>') {
            ("q", quote)
        } else if line.starts_with('|') {
            ("t", line)
        } else if matches!(line, "---" | "***" | "___") {
            ("d", "x")
        } else {
            ("p", line)
        };
        let length = line_length(words);
        if length > 0 {
            out.push(json!([kind, length]));
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use krnl_core::{new_id, Table};
    use serde_json::json;

    use super::{pages_in, HEAD, HEADS_OF, MADE_IN, NEWEST};
    use crate::{temp_db, Doc, Index, Order, SearchIndex, Store};

    fn fields(v: serde_json::Value) -> Doc {
        v.as_object().unwrap().clone()
    }

    /// The order's titles, and each page's copy beside the page itself without its words.
    fn kept(store: &Store, workspace: &str, project: Option<&str>) -> Vec<String> {
        store
            .read(|r| {
                let mut titles = Vec::new();
                for at in r.pages_in(workspace, project, None)? {
                    let (head, _) = r.page_head(&at.id)?.unwrap();
                    let mut page = r.get(Table::Docs, &at.id)?.unwrap();
                    page.retain(|field, _| !super::WORDS.contains(&field.as_str()));
                    assert_eq!(head, page);
                    assert_eq!(page["updatedAt"].as_f64(), Some(at.edited));
                    titles.push(at.title);
                }
                titles.sort();
                // The same pages all at once.
                let of = |project: Option<&str>| r.heads_of(workspace, project);
                let mut heads = of(project)?;
                if project.is_none() {
                    let projects: Vec<String> = r
                        .conn()
                        .prepare("select distinct projectId from page_heads where projectId is not null")?
                        .query_map([], |row| row.get(0))?
                        .collect::<rusqlite::Result<_>>()?;
                    for project in &projects {
                        heads.extend(of(Some(project))?);
                    }
                }
                heads.sort_by_key(|page| page["title"].to_string());
                assert_eq!(heads.iter().map(|page| page["title"].as_str().unwrap()).collect::<Vec<_>>(), titles);
                for page in heads {
                    assert_eq!(Some(&page), r.page_head(page["_id"].as_str().unwrap())?.map(|(head, _)| head).as_ref());
                }
                Ok(titles)
            })
            .unwrap()
    }

    #[test]
    fn what_a_list_reads_of_a_page_follows_the_page() {
        let (_dir, path) = temp_db("page-heads");
        let store = Store::open_for_test(&path, &[1; 32]).unwrap();
        let [ws, project, row] = [Table::Workspaces, Table::Projects, Table::DatabaseRows].map(new_id);
        let page = |title: &str, more: serde_json::Value| {
            let mut page = fields(json!({ "workspaceId": ws, "title": title, "updatedAt": 5, "searchTail": "x" }));
            page.extend(fields(more));
            store.write(|w| w.insert(Table::Docs, page)).unwrap()
        };
        let plan = page(
            "Plan",
            json!({ "projectId": project, "icon": "📌", "blocks": [
            { "type": "heading", "content": [{ "type": "text", "text": "Goals" }] }] }),
        );
        let notes = page("Notes", json!({ "markdown": "# Hello\n\nThere" }));
        page("Row", json!({ "databaseRowId": row, "markdown": "In its table" }));
        let picture = |id: &str| store.read(|r| Ok(r.page_head(id)?.unwrap().1)).unwrap();
        assert_eq!(kept(&store, &ws, None), ["Notes", "Plan"]);
        assert_eq!(kept(&store, &ws, Some(&project)), ["Plan"]);
        assert_eq!((picture(&plan), picture(&notes)), (json!([["h", 5]]), json!([["h", 5], ["p", 5]])));
        let of = |status: &str, project: Option<&str>| -> Vec<String> {
            let found = store.read(|r| r.pages_in(&ws, project, Some(status))).unwrap();
            found.into_iter().map(|at| at.title).collect()
        };
        store.write(|w| w.patch(Table::Docs, &plan, fields(json!({ "status": "in_review" })))).unwrap();
        assert_eq!(
            (of("in_review", None), of("in_review", Some(&project))),
            (vec!["Plan".into()], vec!["Plan".into()])
        );
        assert_eq!((of("draft", None), of("draft", Some(&project))), (vec!["Notes".into()], vec![]));

        store
            .write(|w| {
                w.patch(Table::Docs, &notes, fields(json!({ "title": "Minutes", "updatedAt": 9, "markdown": "- One" })))
            })
            .unwrap();
        assert_eq!(kept(&store, &ws, None), ["Minutes", "Plan"]);
        assert_eq!(picture(&notes), json!([["l", 3]]));

        // A database from before the copies existed is read into them when it is opened.
        store
            .write(|w| {
                Ok(w.conn().execute_batch(
                    "drop table page_heads; drop trigger page_heads_insert; drop trigger page_heads_update;
                     drop trigger page_heads_delete;
                     create index docs_by_workspaceId_and_databaseRowId_and_projectId_and_updatedAt on docs (created);
                     delete from migrations where name = 'library/002-page-heads'",
                )?)
            })
            .unwrap();
        drop(store);
        let store = Store::open_for_test(&path, &[1; 32]).unwrap();
        assert_eq!(kept(&store, &ws, None), ["Minutes", "Plan"]);
        store.write(|w| w.delete(Table::Docs, &plan)).unwrap();
        assert_eq!(kept(&store, &ws, None), ["Minutes"]);
        assert!(store.read(|r| r.page_head(&plan)).unwrap().is_none());
    }

    /// Each page in the store, what is kept of its words, and what they are when read again.
    fn said(store: &Store) -> Vec<(String, Option<String>, Option<String>)> {
        store
            .read(|r| {
                let sql =
                    "select docs.id, doc, n is null, text from docs left join page_text using (id) order by docs.id";
                let mut pages = r.conn().prepare(sql)?;
                let pages = pages.query_map([], |row| {
                    assert!(!row.get::<_, bool>(2)?, "a page has no row");
                    Ok((row.get(0)?, row.get(3)?, super::text(&row.get::<_, String>(1)?)))
                })?;
                let pages: Vec<_> = pages.collect::<rusqlite::Result<_>>()?;
                let kept: usize = r.conn().query_row("select count(*) from page_text", [], |row| row.get(0))?;
                assert_eq!(kept, pages.len(), "words are kept of a page that is gone");
                Ok(pages)
            })
            .unwrap()
    }

    #[test]
    fn what_a_page_says_is_kept_beside_it_whatever_is_done_to_it() {
        let (_dir, path) = temp_db("page-text");
        let store = Store::open_for_test(&path, &[1; 32]).unwrap();
        let mut dice = 7_u64;
        let mut roll = |n: usize| {
            dice = dice.wrapping_mul(6_364_136_223_846_793_005).wrapping_add(1_442_695_040_888_963_407);
            (dice >> 33) as usize % n
        };
        let deep = (0..101).fold(json!("in"), |inside, _| json!([inside]));
        let words =
            ["Goals", "日本語", "it's **bold** and [a link](https://example.test)", "📌 \"quoted\"\\", "", "line\ntwo"];
        let mut pages: Vec<String> = Vec::new();
        for _ in 0..300 {
            let text = format!("{} {}", words[roll(6)], roll(50));
            let nested = json!([{ "type": "paragraph", "children": [{ "type": "quote", "content": words[roll(6)] }],
                                  "content": [{ "type": "text", "text": text, "styles": {} }] },
                                { "type": "databaseView", "props": { "databaseId": "d", "name": text } }]);
            let change = match roll(7) {
                0 => json!({ "blocks": nested }),
                1 => json!({ "blocks": null, "markdown": text }),
                2 => json!({ "blocks": [], "markdown": text }),
                3 => json!({ "blocks": deep }),
                4 => json!({ "blocks": text }),
                5 => json!({ "blocks": false, "markdown": text }),
                _ => json!({ "title": text }),
            };
            store
                .write(|w| match roll(10) {
                    0..=3 => w.insert(Table::Docs, fields(change)).map(|id| pages.push(id)),
                    4 if !pages.is_empty() => w.delete(Table::Docs, &pages.swap_remove(roll(pages.len()))).map(|_| ()),
                    _ if !pages.is_empty() => {
                        w.patch(Table::Docs, &pages[roll(pages.len())], fields(change)).map(|_| ())
                    }
                    _ => Ok(()),
                })
                .unwrap();
            for (id, kept, now) in said(&store) {
                assert_eq!(kept, now, "{id}");
            }
        }
        let all = said(&store);
        assert_eq!(all.len(), pages.len());
        assert!(all.iter().any(|(_, kept, _)| kept.is_none()) && all.iter().any(|(_, kept, _)| kept.is_some()));

        // A database from before the copies existed is read into them when it is opened.
        let undo = "drop table page_text; drop trigger page_text_insert; drop trigger page_text_update;
                    drop trigger page_text_delete; delete from migrations where name = 'library/003-page-text'";
        store.write(|w| Ok(w.conn().execute_batch(undo)?)).unwrap();
        drop(store);
        let store = Store::open_for_test(&path, &[1; 32]).unwrap();
        assert_eq!(said(&store), all);
        for (id, kept, _) in &all {
            assert_eq!(&store.read(|r| r.page_text(id)).unwrap(), kept);
        }

        // A change that leaves the words as they were does not write them again.
        let page = fields(json!({ "title": "Plan", "markdown": "Some # words" }));
        let id = store.write(|w| w.insert(Table::Docs, page)).unwrap();
        let refuse = "create trigger keep_words before update on page_text begin select raise(abort, 'written'); end";
        store.write(|w| Ok(w.conn().execute_batch(refuse)?)).unwrap();
        let patch = |change| store.write(|w| w.patch(Table::Docs, &id, fields(change)));
        patch(json!({ "title": "Another", "markdown": "Some words" })).unwrap();
        assert!(patch(json!({ "markdown": "Other words" })).is_err());

        // All of a workspace's pages at once, and nothing they said is left.
        store.write(|w| Ok(w.conn().execute_batch("delete from docs")?)).unwrap();
        assert!(said(&store).is_empty());
    }

    #[test]
    fn a_page_nobody_can_read_says_nothing_and_raises_nothing() {
        for page in ["", "null", "7", "{", "[]", r#"{"blocks":[1]"#, r#"{"markdown":"a","markdown":"b"}"#] {
            assert_eq!(super::text(page), None, "{page}");
        }
        for (page, says) in [
            ("{}", ""),
            (r#"{"markdown":7}"#, ""),
            (r#"{"markdown":"\ud800"}"#, ""),
            (r##"{"blocks":null,"markdown":"# A"}"##, "A"),
            (r#"{"blocks":0,"markdown":"B"}"#, "B"),
            (r#"{"blocks":"C","markdown":"B"}"#, "C"),
            (r#"{"blocks":{"text":"D"}}"#, "D"),
        ] {
            assert_eq!(super::text(page).as_deref(), Some(says), "{page}");
        }
    }

    #[test]
    fn a_few_fields_of_a_page_are_read_without_its_words() {
        let (_dir, path) = temp_db("page-fields");
        let store = Store::open_for_test(&path, &[1; 32]).unwrap();
        let ws = new_id(Table::Workspaces);
        let page = json!({ "workspaceId": ws, "title": "Plan \"A\" 📌", "markdown": "The quartzline", "searchTail": "end",
                           "updatedAt": 5.5, "parentId": null, "archived": false, "tags": ["one", { "two": 2 }] });
        let id = store.write(|w| w.insert(Table::Docs, fields(page))).unwrap();
        let asked = ["workspaceId", "title", "updatedAt", "parentId", "archived", "tags", "status"];
        let viewer = krnl_core::access::Viewer { user_id: "test".into(), memberships: Default::default() };
        let read = |asked: &[&str]| -> Vec<Doc> {
            let found = SearchIndex::get(Table::Docs, "search_markdown").unwrap().search("markdown", "quartzline");
            let walked = Index::get(Table::Docs, "by_workspaceId").unwrap().eq("workspaceId", ws.as_str());
            store
                .read(|r| {
                    let found = r.search_projected(&found.eq("workspaceId", ws.as_str()), asked)?;
                    let walked = r.walk_projected(&walked, Order::Asc, asked)?;
                    let newest = r.newest_pages(&ws, 9, asked)?;
                    let mut pages = r.get_by_ids_projected(Table::Docs, &[json!(id)], ("workspaceId", &ws), asked)?;
                    for walk in [found, walked, newest] {
                        pages.extend(
                            walk.visible_take(&viewer, &|_: &_, _: &_| true, 9).into_iter().map(|p| p.into_inner()),
                        );
                    }
                    Ok(pages)
                })
                .unwrap()
        };
        let mut page = store.read(|r| r.get(Table::Docs, &id)).unwrap().unwrap();
        let with_words = [&asked[..], &["markdown"]].concat();
        page.retain(|field, _| field.starts_with('_') || with_words.contains(&field.as_str()));
        assert_eq!(read(&with_words), vec![page.clone(); 4]);
        page.remove("markdown");
        assert_eq!(read(&asked), vec![page.clone(); 4]);

        // The page itself is not looked at: here its title is another one, and only the copy still has the first.
        store
            .write(|w| {
                w.conn().execute_batch(
                    "drop trigger page_heads_update; update docs set doc = json_set(doc, '$.title', 'Other');",
                )?;
                Ok(())
            })
            .unwrap();
        assert_eq!(read(&asked), vec![page; 4]);
    }

    #[test]
    fn pages_in_the_order_they_were_made_come_as_a_walk_of_the_index_gives_them() {
        let (_dir, path) = temp_db("newest-pages");
        let store = Store::open_for_test(&path, &[1; 32]).unwrap();
        let (ws, other) = (new_id(Table::Workspaces), new_id(Table::Workspaces));
        let project = new_id(Table::Projects);
        store
            .write(|w| {
                for n in 0..9 {
                    let mut page =
                        json!({ "workspaceId": if n == 4 { &other } else { &ws }, "title": format!("Page {n}") });
                    if n == 5 {
                        page["databaseRowId"] = json!(new_id(Table::DatabaseRows));
                    }
                    if n >= 5 && n != 7 {
                        page["projectId"] = json!(project);
                    }
                    w.insert(Table::Docs, fields(page))?;
                }
                w.insert(Table::Docs, fields(json!({ "title": "In no workspace" })))?;
                // Three were made at one moment.
                w.conn().execute_batch(
                    "update docs set created = 7 where doc ->> 'title' in ('Page 1', 'Page 6', 'Page 8')",
                )?;
                Ok(())
            })
            .unwrap();
        let viewer = krnl_core::access::Viewer { user_id: "test".into(), memberships: Default::default() };
        let fields = ["title", "databaseRowId"];
        for n in [0, 1, 6, 7, 20] {
            let [walked, newest] = store
                .read(|r| {
                    let range = Index::get(Table::Docs, "by_workspaceId")?.eq("workspaceId", ws.as_str());
                    let walks = [r.walk_projected(&range, Order::Desc, &fields)?, r.newest_pages(&ws, n, &fields)?];
                    Ok(walks.map(|walk| -> Vec<Doc> {
                        let rows = walk.visible_rows(&viewer, &|_: &_, _: &_| true).take(n);
                        rows.map(|page| page.into_inner()).collect()
                    }))
                })
                .unwrap();
            assert_eq!(newest, walked);
            assert_eq!(newest.len(), n.min(8));
        }
        for (project, count) in [(Some(project.as_str()), 3), (None, 5)] {
            let [walked, made] = store
                .read(|r| {
                    let range = Index::get(Table::Docs, "by_workspaceId_and_projectId")?
                        .eq("workspaceId", ws.as_str())
                        .eq("projectId", json!(project));
                    let walks =
                        [r.walk_projected(&range, Order::Asc, &fields)?, r.pages_made_in(&ws, project, &fields)?];
                    Ok(walks.map(|walk| -> Vec<Doc> {
                        walk.visible_rows(&viewer, &|_: &_, _: &_| true).map(|page| page.into_inner()).collect()
                    }))
                })
                .unwrap();
            assert_eq!(made, walked);
            assert_eq!(made.len(), count);
        }
    }

    #[test]
    fn a_picture_stops_at_its_last_line_whatever_comes_after() {
        let line = json!({ "type": "paragraph", "content": [{ "type": "text", "text": "Words" }] });
        let nested =
            json!({ "type": "bulletListItem", "content": line["content"], "children": vec![line.clone(); 20] });
        let lines = |page: serde_json::Value| -> serde_json::Value {
            serde_json::from_str::<(Doc, serde_json::Value)>(&super::head(&page.to_string()).unwrap()).unwrap().1
        };
        let ten = |first: &str| {
            let mut lines = vec![json!(["p", 5]); 10];
            lines[0] = json!([first, 5]);
            json!(lines)
        };
        assert_eq!(lines(json!({ "blocks": vec![line.clone(); 30] })), ten("p"));
        assert_eq!(lines(json!({ "blocks": [nested, line] })), ten("l"));
        // Odd rows must never stop a write.
        assert_eq!(lines(json!({ "blocks": null, "markdown": "One" })), json!([["p", 3]]));
        assert_eq!(lines(json!({ "blocks": "odd", "markdown": 4 })), json!([]));
        assert_eq!(lines(json!({})), json!([]));
    }

    #[test]
    fn a_list_opens_no_page() {
        let (_dir, path) = temp_db("page-heads-plan");
        let store = Store::open_for_test(&path, &[1; 32]).unwrap();
        let plan = |sql: &str| {
            store
                .read(|r| {
                    let mut plan = r.conn().prepare(&format!("explain query plan {sql}"))?;
                    let params = vec!["1"; plan.parameter_count()];
                    let lines = plan.query_map(rusqlite::params_from_iter(params), |row| row.get::<_, String>(3))?;
                    Ok(lines.collect::<rusqlite::Result<Vec<_>>>()?.join("\n"))
                })
                .unwrap()
        };
        let whole = plan(&pages_in(false, false));
        assert!(whole.contains("COVERING INDEX page_heads_in_workspace (workspaceId=? AND ofRow=?)"), "{whole}");
        let one = plan(&pages_in(true, false));
        assert!(
            one.contains("COVERING INDEX page_heads_in_workspace (workspaceId=? AND ofRow=? AND projectId=?)"),
            "{one}"
        );
        // A status is in the copy itself, which holds no words either.
        let some = plan(&pages_in(true, true));
        assert!(
            some.contains("USING INDEX page_heads_in_workspace (workspaceId=? AND ofRow=? AND projectId=?)"),
            "{some}"
        );
        assert!(plan(HEAD).contains("page_heads USING PRIMARY KEY (id=?)"));
        let heads = plan(HEADS_OF);
        assert!(heads.contains("INDEX page_heads_in_workspace (workspaceId=? AND ofRow=? AND projectId=?)"), "{heads}");
        let newest = plan(NEWEST);
        assert!(
            newest.contains("SEARCH page_heads USING COVERING INDEX page_heads_in_workspace (workspaceId=?)"),
            "{newest}"
        );
        let made = plan(MADE_IN);
        let by = "COVERING INDEX page_heads_in_workspace (workspaceId=? AND ofRow=? AND projectId=?)";
        assert!(made.contains(by), "{made}");
        // The newest few are chosen by an index alone. Only they are opened.
        for (of_project, by) in
            [(false, "workspaceId=? AND ofRow=?"), (true, "workspaceId=? AND ofRow=? AND projectId=?")]
        {
            let newest = plan(&super::newest_heads(of_project));
            assert!(newest.contains("SEARCH page_heads USING PRIMARY KEY (id=?)"), "{newest}");
            assert!(newest.contains(&format!("COVERING INDEX page_heads_in_workspace ({by})")), "{newest}");
        }
    }
}

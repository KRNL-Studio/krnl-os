//! Likely duplicates of an issue (KOB-126): open issues of the same project whose titles share most of
//! their words. A port of hub/convex/lib/duplicates.ts's titles and likeness, with the order
//! issues:duplicateChoices gives its choices, and openTitles and duplicatesOf check agent filings.
//!
//! Characters are classed as JavaScript classes them: `toLowerCase`, then NFKD (ICU4X's data, as V8
//! uses ICU's), then letters and numbers by their Unicode general category. `cases.json`
//! (tools/duplicates-cases.mjs) checks this against today's code.

use std::collections::BTreeSet;

use krnl_core::{AppResult, Table};
use krnl_store::{Doc, Index, Order, Read};
use serde_json::json;

use icu_normalizer::DecomposingNormalizerBorrowed;
use icu_properties::props::{GeneralCategory, GeneralCategoryGroup};
use icu_properties::CodePointMapData;

use super::issues::key_of;
use super::js::js_len;
use super::str_of;
use crate::access::{take, Access, Feature, Level, Place};

/// Words too common to say two titles are about the same thing. TS: lib/duplicates.ts:8
const COMMON: [&str; 27] = [
    "the", "and", "for", "with", "from", "that", "this", "into", "when", "not", "are", "its", "was", "has", "have",
    "but", "all", "can", "does", "any", "one", "should", "would", "could", "add", "make", "use",
];

/// Titles this alike are reported as likely duplicates. TS: lib/duplicates.ts:38
pub const LIKELY: f64 = 0.6;

const OPEN: [&str; 5] = ["triage", "backlog", "todo", "in_progress", "in_review"];
const READ_MAX: usize = 2000;

/// An open issue ready to compare with a filing. TS: lib/duplicates.ts:43
pub(crate) struct Candidate {
    pub id: String,
    pub key: String,
    pub title: String,
    pub words: BTreeSet<String>,
}

/// A project's open issues the agent may view, in status and rank order.
// TS: hub/convex/lib/duplicates.ts:46 (openTitles)
pub(crate) fn open_titles(r: &Read, ac: &Access, project: &Doc) -> AppResult<Vec<Candidate>> {
    let mut out = Vec::new();
    let mut read = 0;
    for status in OPEN {
        let range = Index::get(Table::Issues, "by_projectId_and_status_and_rank")?
            .eq("projectId", json!(str_of(project, "_id")))
            .eq("status", json!(status));
        for issue in take(r.walk(&range, Order::Asc, None)?, READ_MAX + 1 - read, |_| true) {
            read += 1;
            if read > READ_MAX {
                return Ok(out);
            }
            if ac.can(&Place::of(&issue), Feature::Issues, Level::View)? {
                out.push(Candidate {
                    id: str_of(&issue, "_id").to_owned(),
                    key: key_of(project, &issue),
                    title: str_of(&issue, "title").to_owned(),
                    words: words_of(str_of(&issue, "title")),
                });
            }
        }
    }
    Ok(out)
}

/// At most three likely duplicates, with equal scores kept in candidate order.
// TS: hub/convex/lib/duplicates.ts:67 (duplicatesOf)
pub(crate) fn duplicates_of<'a>(title: &str, candidates: &'a [Candidate], skip: Option<&str>) -> Vec<&'a Candidate> {
    let words = words_of(title);
    let mut scored: Vec<_> = candidates
        .iter()
        .filter(|c| Some(c.id.as_str()) != skip)
        .map(|c| (c, likeness(&words, &c.words)))
        .filter(|(_, score)| *score >= LIKELY)
        .collect();
    scored.sort_by(|a, b| b.1.total_cmp(&a.1));
    scored.into_iter().take(3).map(|(c, _)| c).collect()
}

/// JavaScript's `\s`: Unicode's white space without U+0085, and U+FEFF (as `js_trim`).
fn js_space(c: char) -> bool {
    (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}'
}

fn category(c: char) -> GeneralCategory {
    CodePointMapData::<GeneralCategory>::new().get(c)
}

/// `\p{N}`.
fn number(c: char) -> bool {
    GeneralCategoryGroup::Number.contains(category(c))
}

/// `[\p{L}\p{N}\s]`.
fn kept(c: char) -> bool {
    let g = category(c);
    GeneralCategoryGroup::Letter.contains(g) || GeneralCategoryGroup::Number.contains(g) || js_space(c)
}

/// A title's telling words: lower case, without punctuation, common words or a plural "s". Numbers
/// count, however short: "Step 3" and "Step 4" are different issues. TS: lib/duplicates.ts:16
pub fn words_of(title: &str) -> BTreeSet<String> {
    // Lower case first, then NFKD: what decomposes to a capital (𝐀 to A) stays one, as there.
    let lower = title.to_lowercase();
    let plain: String = DecomposingNormalizerBorrowed::new_nfkd()
        .normalize(&lower)
        .chars()
        .map(|c| if kept(c) { c } else { ' ' })
        .collect();
    // `split(/\s+/)` gives an empty word only at either end, and every empty word is dropped.
    plain
        .split(js_space)
        .filter(|w| (js_len(w) > 2 || (!w.is_empty() && w.chars().all(number))) && !COMMON.contains(w))
        .map(|w| match w.strip_suffix('s') {
            Some(stem) if js_len(w) > 3 && !w.ends_with("ss") => stem.to_owned(),
            _ => w.to_owned(),
        })
        .collect()
}

/// How alike two titles are, from 0 to 1: the words they share, of all the words either has.
/// TS: lib/duplicates.ts:28
pub fn likeness(a: &BTreeSet<String>, b: &BTreeSet<String>) -> f64 {
    let shared = a.iter().filter(|w| b.contains(*w)).count();
    let all = a.len() + b.len() - shared;
    // One shared word is not enough to call two issues the same, unless it is all either title says.
    if all == 0 || (shared < 2 && !(shared == 1 && all == 1)) {
        return 0.0;
    }
    shared as f64 / all as f64
}

/// `rows` by how alike their titles are to `words`, likeliest first and in their own order among
/// equals (JavaScript's sort is stable), each with whether it is likely the same issue.
/// TS: issues.ts:960 (duplicateChoices)
pub fn likeliest<T>(words: &BTreeSet<String>, rows: Vec<T>, title: impl Fn(&T) -> &str) -> Vec<(T, bool)> {
    let mut scored: Vec<(T, f64)> = rows
        .into_iter()
        .map(|row| {
            let score = likeness(words, &words_of(title(&row)));
            (row, score)
        })
        .collect();
    scored.sort_by(|a, b| b.1.total_cmp(&a.1));
    scored.into_iter().map(|(row, score)| (row, score >= LIKELY)).collect()
}

#[cfg(test)]
mod tests;

//! What a saved view keeps: hub/shared/issueView.ts `cleanView` and `isDefaultView`, and the
//! `issueViewShape` validator (schema.ts) they read.
//!
//! `cleanView` is `parseView(viewQuery(view))`: the view is written out as address parameters and
//! read back, so each part is cleaned twice and a search cut in the middle of a character comes back
//! with U+FFFD in its place, as URLSearchParams turns half a surrogate pair into one.
//! `view_cases.json` (tools/issue-view-cases.mjs) holds views and what today's code keeps of each.

use krnl_core::collate::utf16_cmp;
use serde::{Deserialize, Serialize};

use crate::functions::js::{js_len, js_trim};

/// shared/issueView.ts `ISSUE_STATUSES`, in their order.
#[derive(Deserialize, Clone, Copy, PartialEq, Eq, Debug)]
#[serde(rename_all = "snake_case")]
pub enum Status {
    Triage,
    Backlog,
    Todo,
    InProgress,
    InReview,
    Done,
    Canceled,
}

const STATUSES: [Status; 7] = [
    Status::Triage,
    Status::Backlog,
    Status::Todo,
    Status::InProgress,
    Status::InReview,
    Status::Done,
    Status::Canceled,
];

impl Status {
    fn name(self) -> &'static str {
        match self {
            Status::Triage => "triage",
            Status::Backlog => "backlog",
            Status::Todo => "todo",
            Status::InProgress => "in_progress",
            Status::InReview => "in_review",
            Status::Done => "done",
            Status::Canceled => "canceled",
        }
    }
}

#[derive(Deserialize, Serialize, Clone, Copy, PartialEq, Eq, Debug)]
#[serde(rename_all = "lowercase")]
pub enum Who {
    All,
    Me,
    Agents,
    None,
}

#[derive(Deserialize, Serialize, Clone, Copy, PartialEq, Eq, Debug)]
#[serde(rename_all = "lowercase")]
pub enum SortKey {
    Priority,
    Updated,
    Created,
    Due,
    Title,
}

#[derive(Deserialize, Serialize, Clone, Copy, PartialEq, Eq, Debug)]
#[serde(rename_all = "lowercase")]
pub enum Dir {
    Asc,
    Desc,
}

#[derive(Deserialize, Serialize, Clone, Copy, PartialEq, Eq, Debug)]
#[serde(deny_unknown_fields)]
pub struct Sort {
    by: SortKey,
    dir: Dir,
}

/// A view as `issueViewShape` takes it. TS: schema.ts:49
#[derive(Deserialize, Debug)]
#[serde(deny_unknown_fields)]
pub struct ViewArg {
    q: String,
    who: Who,
    folder: String,
    pins: bool,
    #[serde(default, deserialize_with = "crate::functions::args::optional")]
    stale: Option<bool>,
    labels: Vec<String>,
    priorities: Vec<f64>,
    statuses: Vec<Status>,
    #[serde(deserialize_with = "crate::functions::args::required")]
    sort: Option<Sort>,
}

/// A view in its one plain form (shared/issueView.ts `IssueView`), as it is stored and listed.
#[derive(Serialize, PartialEq, Debug)]
pub struct View {
    q: String,
    who: Who,
    folder: String,
    pins: bool,
    stale: bool,
    labels: Vec<String>,
    priorities: Vec<i64>,
    statuses: Vec<&'static str>,
    sort: Option<Sort>,
}

const Q_MAX: usize = 200;
const LABEL_TEXT_MAX: usize = 64;
const LABELS_FILTER_MAX: usize = 20;
const FOLDER_MAX: usize = 64;

/// `cleanQ` written out and read back: `q.trim().slice(0, 200)`, set as a parameter, read, and
/// trimmed and cut again. A character the cut halves is U+FFFD. TS: shared/issueView.ts:76
fn clean_q(q: &str) -> String {
    let mut once = String::new();
    let mut units = 0;
    for c in js_trim(q).chars() {
        units += c.len_utf16();
        if units > Q_MAX {
            if units - c.len_utf16() < Q_MAX {
                once.push('\u{FFFD}');
            }
            break;
        }
        once.push(c);
    }
    // The second cut never cuts: the first left at most 200 units, and U+FFFD is one.
    js_trim(&once).to_owned()
}

/// `cleanLabels`: trimmed, lower-case, at most 64 units, each once, in JavaScript's order, the first
/// 20. TS: shared/issueView.ts:80
fn clean_labels<'a>(labels: impl IntoIterator<Item = &'a str>) -> Vec<String> {
    let mut clean: Vec<String> = Vec::new();
    for l in labels {
        let l = js_trim(l).to_lowercase();
        if !l.is_empty() && js_len(&l) <= LABEL_TEXT_MAX && !clean.contains(&l) {
            clean.push(l);
        }
    }
    clean.sort_by(|a, b| utf16_cmp(a, b));
    clean.truncate(LABELS_FILTER_MAX);
    clean
}

/// `cleanPriorities`: whole numbers 0 to 4, each once, in order. TS: shared/issueView.ts:84
fn clean_priorities(values: &[f64]) -> Vec<i64> {
    let mut out: Vec<i64> =
        values.iter().filter(|p| p.fract() == 0.0 && (0.0..5.0).contains(*p)).map(|p| *p as i64).collect();
    out.sort_unstable();
    out.dedup();
    out
}

/// `cleanStatuses`: each once, in `ISSUE_STATUSES` order. TS: shared/issueView.ts:86
fn clean_statuses(values: &[Status]) -> Vec<&'static str> {
    STATUSES.into_iter().filter(|s| values.contains(s)).map(Status::name).collect()
}

/// `cleanView`, which is `parseView(viewQuery(view))`. TS: shared/issueView.ts:229
pub fn clean_view(v: &ViewArg) -> View {
    // viewQuery writes the cleaned labels and parseView cleans them again.
    let labels = clean_labels(clean_labels(v.labels.iter().map(String::as_str)).iter().map(String::as_str));
    // An empty folder is written as `folder=` and read back as no folder. TS: shared/issueView.ts:216
    let folder =
        if !v.folder.is_empty() && js_len(&v.folder) <= FOLDER_MAX { v.folder.clone() } else { "all".to_owned() };
    View {
        q: clean_q(&v.q),
        who: v.who,
        folder,
        pins: v.pins,
        stale: v.stale == Some(true),
        labels,
        priorities: clean_priorities(&v.priorities),
        statuses: clean_statuses(&v.statuses),
        // Written as `sort` and, when not the first direction, `dir`, and read back the same.
        sort: v.sort,
    }
}

/// `isDefaultView`: nothing filtered and no sort. TS: shared/issueView.ts:248
pub fn is_default_view(v: &View) -> bool {
    js_trim(&v.q).is_empty()
        && v.who == Who::All
        && v.folder == "all"
        && !v.pins
        && !v.stale
        && v.labels.is_empty()
        && v.priorities.is_empty()
        && v.statuses.is_empty()
        && v.sort.is_none()
}

#[cfg(test)]
mod tests {
    use serde::Deserialize;
    use serde_json::Value;

    use super::*;

    #[derive(Deserialize)]
    struct Cases {
        cases: Vec<Case>,
    }

    #[derive(Deserialize)]
    struct Case {
        view: Value,
        clean: Value,
        #[serde(rename = "isDefault")]
        is_default: bool,
    }

    #[test]
    fn views_are_kept_as_today() {
        let cases: Cases = serde_json::from_str(include_str!("view_cases.json")).unwrap();
        assert_eq!(cases.cases.len(), 815);
        let wrong: Vec<String> = cases
            .cases
            .iter()
            .filter_map(|c| {
                let arg: ViewArg = serde_json::from_value(c.view.clone()).unwrap();
                let clean = clean_view(&arg);
                let got = serde_json::to_value(&clean).unwrap();
                let default = is_default_view(&clean);
                (got != c.clean || default != c.is_default)
                    .then(|| format!("{}: {got} {default}, today {} {}", c.view, c.clean, c.is_default))
            })
            .collect();
        assert!(wrong.is_empty(), "{} of {}: {wrong:#?}", wrong.len(), cases.cases.len());
    }

    #[test]
    fn a_view_is_only_what_the_validator_takes() {
        let ok = serde_json::json!({ "q": "", "who": "all", "folder": "all", "pins": false, "labels": [],
                                     "priorities": [], "statuses": [], "sort": null });
        assert!(serde_json::from_value::<ViewArg>(ok.clone()).is_ok());
        for (field, bad) in [
            ("who", serde_json::json!("everyone")),
            ("statuses", serde_json::json!(["open"])),
            ("stale", Value::Null),
            ("sort", serde_json::json!({ "by": "rank", "dir": "asc" })),
            ("sort", serde_json::json!({ "by": "title", "dir": "up" })),
            ("sort", serde_json::json!({ "by": "title", "dir": "asc", "more": 1 })),
            ("priorities", serde_json::json!(["1"])),
            ("extra", serde_json::json!(true)),
        ] {
            let mut v = ok.clone();
            v[field] = bad;
            assert!(serde_json::from_value::<ViewArg>(v.clone()).is_err(), "{v}");
        }
        let mut no_sort = ok.clone();
        no_sort.as_object_mut().unwrap().remove("sort");
        assert!(serde_json::from_value::<ViewArg>(no_sort).is_err());
    }
}

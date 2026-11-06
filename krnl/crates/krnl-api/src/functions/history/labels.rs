//! Labels: what a session was about, written by the person's own Claude and judged by Jev, both run by
//! the CLI (atlas-history-label.mjs); the topics grouped per project; and the decisions and open work
//! found in sessions, settled against later ones. TS: history.ts:177-351

use krnl_core::access::Viewer;
use krnl_core::{AppResult, Table};
use krnl_store::{Doc, Order, Read, Write};
use serde::Deserialize;
use serde_json::{json, Map, Value};

use super::{
    copy, cut, index, items_of, label_text, name_of, number, opt_num, opt_str, plain, scrub, session_by, slice_end,
    sync_node, unique_of, walk_own,
};
use crate::functions::args::optional;
use crate::functions::js::{js_number, js_slice, truthy};
use crate::functions::{fields, now_ms, str_of};

/// Jev's answers below this are kept but flagged. TS: history.ts:192
const LOW: f64 = 0.6;

#[derive(Deserialize, Clone, Copy, PartialEq, Eq, Debug)]
#[serde(rename_all = "lowercase")]
pub enum ItemType {
    Decision,
    Open,
}

impl ItemType {
    fn name(self) -> &'static str {
        match self {
            ItemType::Decision => "decision",
            ItemType::Open => "open",
        }
    }
}

#[derive(Deserialize, Clone, Copy, PartialEq, Eq, Debug)]
#[serde(rename_all = "lowercase")]
pub enum ItemState {
    Superseded,
    Resolved,
}

impl ItemState {
    fn name(self) -> &'static str {
        match self {
            ItemState::Superseded => "superseded",
            ItemState::Resolved => "resolved",
        }
    }
}

/// TS: history.ts:180 itemIn
#[derive(Deserialize, Debug)]
#[serde(deny_unknown_fields)]
pub struct ItemIn {
    #[serde(rename = "type")]
    kind: ItemType,
    seq: f64,
    text: String,
}

/// What the writer sends for a session; kind and outcome are Claude's answers, sent only when there is
/// no Jev to judge them. TS: history.ts:182 writtenIn
#[derive(Deserialize, Debug)]
#[serde(deny_unknown_fields)]
pub struct WrittenIn {
    source: String,
    id: String,
    summary: String,
    topic: String,
    #[serde(default, deserialize_with = "optional")]
    kind: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    outcome: Option<String>,
    count: f64,
    items: Vec<ItemIn>,
}

#[derive(Deserialize, Debug)]
#[serde(deny_unknown_fields)]
pub struct Conf {
    kind: f64,
    outcome: f64,
    topic: f64,
}

#[derive(Deserialize, Debug)]
#[serde(deny_unknown_fields)]
pub struct JudgedItem {
    pub id: String,
    conf: f64,
    #[serde(default, deserialize_with = "optional")]
    state: Option<ItemState>,
}

/// What Jev sends for a session. TS: history.ts:183 judgedIn
#[derive(Deserialize, Debug)]
#[serde(deny_unknown_fields)]
pub struct JudgedIn {
    source: String,
    id: String,
    kind: String,
    outcome: String,
    topic: String,
    conf: Conf,
    pub items: Vec<JudgedItem>,
}

#[derive(Deserialize, Debug)]
#[serde(deny_unknown_fields)]
pub struct RetopicIn {
    source: String,
    id: String,
    topic: String,
    #[serde(default, deserialize_with = "optional")]
    heading: Option<String>,
}

#[derive(Deserialize, Debug)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ReprojectIn {
    source: String,
    id: String,
    project: String,
    from_seq: f64,
}

#[derive(Deserialize, Debug)]
#[serde(deny_unknown_fields)]
pub struct StateIn {
    pub id: String,
    pub state: ItemState,
}

/// Every session of a person's, newest first, helper threads too, the first 4000. TS: history.ts:212
fn everything(r: &Read, viewer: &Viewer) -> AppResult<Vec<Doc>> {
    let range = index(Table::HistorySessions, "by_userId_and_endedAt")?.eq("userId", viewer.user_id.as_str());
    Ok(plain(walk_own(r, viewer, &range, Order::Desc, 4000)?))
}

/// Conversations you had. Helper threads are kept and searchable, but not summarised, mapped or listed
/// unless asked for. TS: history.ts:214
fn all(r: &Read, viewer: &Viewer) -> AppResult<Vec<Doc>> {
    Ok(everything(r, viewer)?.into_iter().filter(|s| !truthy(s.get("automated"))).collect())
}

/// A JavaScript object used as a map: its keys come back as `Object.entries` gives them, the ones that
/// are array indexes first in numeric order, then the rest in the order they were added.
struct JsObject<T> {
    entries: Vec<(String, T)>,
}

impl<T> JsObject<T> {
    fn new() -> Self {
        JsObject { entries: Vec::new() }
    }

    fn get_mut(&mut self, key: &str) -> Option<&mut T> {
        self.entries.iter_mut().find(|(k, _)| k == key).map(|(_, v)| v)
    }

    fn entry(&mut self, key: &str, make: impl FnOnce() -> T) -> &mut T {
        if self.get_mut(key).is_none() {
            self.entries.push((key.to_owned(), make()));
        }
        self.get_mut(key).expect("just added")
    }

    fn into_entries(self) -> Vec<(String, T)> {
        let index = |k: &str| k.parse::<u32>().ok().filter(|n| *n != u32::MAX && n.to_string() == k);
        let (mut numbered, named): (Vec<_>, Vec<_>) = self.entries.into_iter().partition(|(k, _)| index(k).is_some());
        numbered.sort_by_key(|(k, _)| index(k));
        numbered.extend(named);
        numbered
    }
}

/// Topic names by project, with how many sessions have each. TS: history.ts:227 topicCounts
///
/// A name that a plain JavaScript object inherits (`toString`, `constructor`, `valueOf` and the like) is
/// an ordinary name here. Today's code reads the inherited member first: a topic `toString` after another
/// topic of its project counts from the function, as "function toString() { [native code] }1", and a
/// project `constructor` starts from `Object`, so its topic `keys` counts as "function keys() ...1".
fn topic_counts(rows: &[Doc]) -> Vec<(String, Vec<(String, f64)>)> {
    let mut topics: JsObject<JsObject<f64>> = JsObject::new();
    for s in rows {
        let Some(topic) = opt_str(s, "topic").filter(|t| !t.is_empty()) else { continue };
        *topics.entry(str_of(s, "project"), JsObject::new).entry(topic, || 0.0) += 1.0;
    }
    topics.into_entries().into_iter().map(|(p, n)| (p, n.into_entries())).collect()
}

fn counts_json(topics: Vec<(String, Vec<(String, f64)>)>) -> Value {
    let out: Map<String, Value> = topics
        .into_iter()
        .map(|(p, n)| (p, Value::Object(n.into_iter().map(|(t, c)| (t, js_number(c))).collect())))
        .collect();
    Value::Object(out)
}

/// A few messages from the start, middle and end of a session: enough to write about it.
/// TS: history.ts:200 digest
fn digest(r: &Read, viewer: &Viewer, s: &Doc, first: usize, last: usize) -> AppResult<Vec<Value>> {
    let messages = index(Table::HistoryMessages, "by_sessionId_and_seq")?;
    let id = str_of(s, "_id");
    let count = number(s, "messageCount");
    // A Map keyed by seq: a message met again replaces the one there.
    let mut rows: Vec<Doc> = Vec::new();
    let mut set = |m: Doc| match rows.iter().position(|x| number(x, "seq") == number(&m, "seq")) {
        Some(at) => rows[at] = m,
        None => rows.push(m),
    };
    for m in plain(walk_own(r, viewer, &messages.eq("sessionId", id), Order::Asc, first)?) {
        set(m);
    }
    if count > first as f64 {
        for m in plain(walk_own(r, viewer, &messages.eq("sessionId", id), Order::Desc, last)?) {
            set(m);
        }
    }
    if count > 40.0 {
        for k in 1..=8 {
            let seq = first as f64 + ((count - first as f64 - last as f64) * k as f64 / 9.0).floor();
            let range = messages.eq("sessionId", id).eq("seq", js_number(seq));
            for m in plain(walk_own(r, viewer, &range, Order::Asc, 1)?) {
                set(m);
            }
        }
    }
    rows.sort_by(|a, b| number(a, "seq").partial_cmp(&number(b, "seq")).unwrap_or(std::cmp::Ordering::Equal));
    Ok(rows
        .iter()
        .map(|m| {
            let role = str_of(m, "role");
            let text = js_slice(str_of(m, "text"), if role == "user" { 600 } else { 450 });
            json!({ "seq": m["seq"], "role": role, "text": text })
        })
        .collect())
}

/// Sessions that need a summary (new, or grown a lot since), with what the writer needs to read, and
/// the topic names already in use, so the writer reuses one that fits. TS: history.ts:217 pendingWrite
pub fn pending_write(r: &Read, viewer: &Viewer, limit: f64, idle_ms: f64) -> AppResult<Value> {
    let rows = all(r, viewer)?;
    // idleMs: sessions still being written are left alone until they have been quiet a while.
    let need: Vec<&Doc> = rows
        .iter()
        .filter(|s| {
            let count = number(s, "messageCount");
            now_ms() - number(s, "endedAt") >= idle_ms
                && count >= 2.0
                && (!truthy(s.get("writtenAt")) || count >= opt_num(s, "labeledCount").unwrap_or(0.0) * 1.5 + 10.0)
        })
        .collect();
    let need = &need[..slice_end(need.len(), limit)];
    let topics: Map<String, Value> = topic_counts(&rows)
        .into_iter()
        .map(|(p, mut n)| {
            n.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal));
            (p, n.into_iter().take(25).map(|(t, _)| Value::String(t)).collect())
        })
        .collect();
    let mut sessions = Vec::with_capacity(need.len());
    for s in need {
        sessions
            .push(json!({ "source": s["source"], "id": s["sourceId"], "project": s["project"], "title": s["title"],
                              "count": s["messageCount"], "messages": digest(r, viewer, s, 10, 8)? }));
    }
    Ok(json!({ "topics": topics, "sessions": sessions }))
}

/// Sessions with a summary but no judgement yet, and the topic names the writer used in each project.
/// TS: history.ts:234 pendingJudge
pub fn pending_judge(r: &Read, viewer: &Viewer, limit: f64) -> AppResult<Value> {
    let rows = all(r, viewer)?;
    let topics = topic_counts(&rows);
    let need: Vec<&Doc> = rows
        .iter()
        .filter(|s| {
            truthy(s.get("writtenAt")) && (!truthy(s.get("judgedAt")) || number(s, "judgedAt") < number(s, "writtenAt"))
        })
        .collect();
    let mut sessions = Vec::new();
    for s in &need[..slice_end(need.len(), limit)] {
        let d = digest(r, viewer, s, 2, 3)?;
        let items = plain(items_of(r, viewer, str_of(s, "_id"), 20)?);
        let opening = d.iter().find(|m| m["role"] == "user").and_then(|m| m["text"].as_str()).unwrap_or_default();
        let ending: Vec<String> = d[d.len().saturating_sub(3)..]
            .iter()
            .map(|m| format!("{}: {}", m["role"].as_str().unwrap_or_default(), m["text"].as_str().unwrap_or_default()))
            .collect();
        let items: Vec<Value> =
            items.iter().map(|i| json!({ "id": i["_id"], "type": i["type"], "text": i["text"] })).collect();
        sessions.push(json!({
            "source": s["source"], "id": s["sourceId"], "project": s["project"], "title": s["title"],
            "summary": opt_str(s, "summary").unwrap_or_default(), "topic": opt_str(s, "topic").unwrap_or_default(),
            "opening": opening, "ending": ending.join("\n"), "items": items,
        }));
    }
    Ok(json!({ "sessions": sessions, "topics": counts_json(topics) }))
}

/// The writer's summary, topic and items for each session; Claude's kind and outcome only where Jev has
/// not answered. TS: history.ts:252 applyWritten
pub fn apply_written(w: &Write, viewer: &Viewer, results: &[WrittenIn]) -> AppResult<()> {
    for r in results {
        let Some(s) = session_by(w, viewer, &r.source, &r.id)? else { continue };
        let s = s.into_inner();
        let id = str_of(&s, "_id").to_owned();
        // A label cut through a two-unit character cannot be stored, and fails the call. See `Cut`.
        let summary = cut(&scrub(&r.summary), 600).stored("historySessions.summary")?.to_owned();
        let topic = cut(&scrub(&r.topic), 60).stored("historySessions.topic")?.to_owned();
        // Claude's kind and outcome stand until Jev judges the session, and never replace Jev's. A session
        // labelled before KOB-57 has no labelledBy, and then only Jev could have set its kind.
        let jevs =
            s.get("labelledBy") == Some(&json!("jev")) || (!truthy(s.get("labelledBy")) && s.contains_key("kind"));
        let label = match (&r.kind, &r.outcome) {
            (Some(kind), Some(outcome)) if !jevs && !kind.is_empty() && !outcome.is_empty() => {
                let kind = cut(&scrub(kind), 40).stored("historySessions.kind")?.to_owned();
                Some((kind, cut(&scrub(outcome), 40).stored("historySessions.outcome")?.to_owned()))
            }
            _ => None,
        };
        let mut patch = fields(json!({ "summary": summary, "topic": topic, "writtenAt": js_number(now_ms()),
                                       "labeledCount": js_number(r.count) }));
        let mut seen = s.clone();
        seen.insert("summary".into(), json!(summary));
        seen.insert("topic".into(), json!(topic));
        if let Some((kind, outcome)) = &label {
            for (k, v) in [("kind", json!(kind)), ("outcome", json!(outcome)), ("labelledBy", json!("claude"))] {
                patch.insert(k.into(), v.clone());
                seen.insert(k.into(), v);
            }
            // `conf: undefined, flagged: undefined`: Claude's answers have no confidence.
            patch.insert("conf".into(), Value::Null);
            patch.insert("flagged".into(), Value::Null);
        }
        patch.insert("searchText".into(), json!(label_text(&seen)));
        w.patch(Table::HistorySessions, &id, patch)?;
        sync_node(w, &id)?;
        for old in plain(items_of(w, viewer, &id, 50)?) {
            w.delete(Table::HistoryItems, str_of(&old, "_id"))?;
        }
        let messages = index(Table::HistoryMessages, "by_sessionId_and_seq")?;
        for i in r.items.iter().take(12) {
            let range = messages.eq("sessionId", id.as_str()).eq("seq", js_number(i.seq));
            let m = unique_of(Table::HistoryMessages, walk_own(w, viewer, &range, Order::Asc, 2)?)?;
            let at = m.as_ref().map_or_else(|| s["startedAt"].clone(), |m| m.get()["at"].clone());
            let text = scrub(&i.text);
            let text = cut(&text, 400).stored("historyItems.text")?;
            w.insert(
                Table::HistoryItems,
                fields(json!({ "userId": viewer.user_id, "sessionId": id, "type": i.kind.name(),
                               "seq": if m.is_some() { js_number(i.seq) } else { json!(0) },
                               "text": text, "project": s["project"], "topic": topic, "at": at })),
            )?;
        }
    }
    Ok(())
}

/// Jev's judgement of each session, and of the items in it. TS: history.ts:273 applyJudged
pub fn apply_judged(w: &Write, viewer: &Viewer, results: &[JudgedIn]) -> AppResult<()> {
    for r in results {
        let Some(s) = session_by(w, viewer, &r.source, &r.id)? else { continue };
        let s = s.into_inner();
        let id = str_of(&s, "_id").to_owned();
        let flagged = r.conf.kind.min(r.conf.outcome).min(r.conf.topic) < LOW;
        let (kind, outcome) = (scrub(&r.kind), scrub(&r.outcome));
        let topic = cut(&scrub(&r.topic), 60).stored("historySessions.topic")?.to_owned();
        let mut seen = s.clone();
        for (k, v) in [("kind", &kind), ("outcome", &outcome), ("topic", &topic)] {
            seen.insert(k.into(), json!(v));
        }
        let conf = json!({ "kind": js_number(r.conf.kind), "outcome": js_number(r.conf.outcome),
                           "topic": js_number(r.conf.topic) });
        w.patch(
            Table::HistorySessions,
            &id,
            fields(json!({ "kind": kind, "outcome": outcome, "topic": topic, "conf": conf, "flagged": flagged,
                           "labelledBy": "jev", "judgedAt": js_number(now_ms()), "searchText": label_text(&seen) })),
        )?;
        sync_node(w, &id)?;
        for i in &r.items {
            let Some(item) = w.get(Table::HistoryItems, &i.id)? else { continue };
            if str_of(&item, "userId") != viewer.user_id {
                continue;
            }
            let mut patch = fields(json!({ "conf": js_number(i.conf), "topic": topic,
                                           "flagged": i.conf < LOW && i.state.is_none() }));
            if let Some(state) = i.state {
                patch.insert("state".into(), json!(state.name()));
            }
            w.patch(Table::HistoryItems, &i.id, patch)?;
        }
    }
    Ok(())
}

/// Projects with sessions whose topics have not been grouped yet, with every recent session of each so
/// the grouping sees them together. TS: history.ts:292 pendingCluster
pub fn pending_cluster(r: &Read, viewer: &Viewer) -> AppResult<Value> {
    let rows: Vec<Doc> = all(r, viewer)?.into_iter().filter(|s| truthy(s.get("writtenAt"))).collect();
    // A Map: projects in the order they are first met.
    let mut by_project: Vec<(String, Vec<&Doc>)> = Vec::new();
    for s in &rows {
        let project = str_of(s, "project");
        match by_project.iter_mut().find(|(p, _)| p == project) {
            Some((_, ss)) => ss.push(s),
            None => by_project.push((project.to_owned(), vec![s])),
        }
    }
    let clustered = |s: &Doc| truthy(s.get("clusteredAt"));
    let mut out = Map::new();
    for (project, ss) in by_project {
        if !ss.iter().any(|s| !clustered(s) || number(s, "writtenAt") > number(s, "clusteredAt")) {
            continue;
        }
        let shown: Vec<Value> = ss
            .iter()
            .take(160)
            .map(|s| {
                json!({
                    "source": s["source"], "id": s["sourceId"], "title": js_slice(name_of(s), 90),
                    "summary": js_slice(opt_str(s, "summary").unwrap_or_default(), 260),
                    "topic": opt_str(s, "topic").unwrap_or_default(),
                    "settled": clustered(s) && number(s, "writtenAt") <= number(s, "clusteredAt"),
                })
            })
            .collect();
        out.insert(project, Value::Array(shown));
    }
    Ok(Value::Object(out))
}

/// The grouping's topic and heading for each session. Only a session that moved to another topic goes
/// back to the judge; the rest keep their labels. TS: history.ts:304 applyRetopic
pub fn apply_retopic(w: &Write, viewer: &Viewer, results: &[RetopicIn]) -> AppResult<()> {
    for r in results {
        let Some(s) = session_by(w, viewer, &r.source, &r.id)? else { continue };
        let s = s.into_inner();
        let id = str_of(&s, "_id").to_owned();
        let topic = cut(&scrub(&r.topic), 60).stored("historySessions.topic")?.to_owned();
        // `(r.heading && scrub(r.heading).slice(0, 90)) || s.heading`: a lone half is true, and then fails.
        let scrubbed = r.heading.as_deref().filter(|h| !h.is_empty()).map(scrub);
        let heading = match scrubbed.as_deref().map(|h| cut(h, 90)).filter(|h| !h.is_empty()) {
            Some(h) => Some(json!(h.stored("historySessions.heading")?)),
            None => s.get("heading").cloned(),
        };
        let mut seen = s.clone();
        seen.insert("topic".into(), json!(topic));
        match &heading {
            Some(h) => seen.insert("heading".into(), h.clone()),
            None => seen.remove("heading"),
        };
        let mut patch = fields(json!({ "topic": topic, "heading": heading, "clusteredAt": js_number(now_ms()),
                                       "searchText": label_text(&seen) }));
        if opt_str(&s, "topic") != Some(topic.as_str()) {
            patch.insert("judgedAt".into(), Value::Null);
        }
        w.patch(Table::HistorySessions, &id, patch)?;
        for i in plain(items_of(w, viewer, &id, 50)?) {
            w.patch(Table::HistoryItems, str_of(&i, "_id"), fields(json!({ "topic": topic })))?;
        }
        sync_node(w, &id)?;
    }
    Ok(())
}

/// Everything the cross-session pass compares: decisions and open items by topic, and what each
/// session ended up saying. TS: history.ts:319 crosscheck
pub fn crosscheck(r: &Read, viewer: &Viewer) -> AppResult<Value> {
    let sessions: Vec<Doc> = all(r, viewer)?.into_iter().filter(|s| truthy(s.get("judgedAt"))).collect();
    let mut items = Vec::new();
    for s in &sessions {
        for i in plain(items_of(r, viewer, str_of(s, "_id"), 20)?) {
            let mut item = fields(json!({
                "id": i["_id"], "created": i["_creationTime"], "session": s["_id"], "type": i["type"],
                "project": i["project"], "topic": opt_str(&i, "topic").unwrap_or_default(), "at": i["at"],
                "text": i["text"], "conf": i.get("conf").cloned().unwrap_or(json!(0)),
            }));
            copy(&i, &mut item, "state");
            items.push(Value::Object(item));
        }
    }
    let sessions: Vec<Value> = sessions
        .iter()
        .map(|s| {
            json!({ "id": s["_id"], "project": s["project"], "topic": opt_str(s, "topic").unwrap_or_default(),
                    "at": s["endedAt"], "judged": s.get("judgedAt").cloned().unwrap_or(json!(0)),
                    "summary": opt_str(s, "summary").unwrap_or_default() })
        })
        .collect();
    Ok(json!({ "items": items, "sessions": sessions }))
}

/// Items the cross-check settled. TS: history.ts:326 applyItemStates
pub fn apply_item_states(w: &Write, viewer: &Viewer, states: &[(String, ItemState)]) -> AppResult<()> {
    for (id, state) in states {
        let Some(i) = w.get(Table::HistoryItems, id)? else { continue };
        if str_of(&i, "userId") == viewer.user_id {
            w.patch(Table::HistoryItems, id, fields(json!({ "state": state.name() })))?;
        }
    }
    Ok(())
}

/// Move one session (and everything denormalised from it) to another project, a thousand messages per
/// call. TS: history.ts:334 reprojectSession
pub fn reproject_session(w: &Write, viewer: &Viewer, r: &ReprojectIn) -> AppResult<Value> {
    let s = session_by(w, viewer, &r.source, &r.id)?.map(|s| s.into_inner());
    let project = cut(&r.project, 60);
    let Some(s) = s.filter(|s| !project.is(str_of(s, "project"))) else {
        return Ok(json!({ "next": null, "changed": false }));
    };
    // Every path from here stores the project, so one cut through a two-unit character fails the call.
    let project = project.stored("historySessions.project")?;
    let id = str_of(&s, "_id");
    let range =
        index(Table::HistoryMessages, "by_sessionId_and_seq")?.eq("sessionId", id).gte("seq", js_number(r.from_seq));
    let rows = plain(walk_own(w, viewer, &range, Order::Asc, 1000)?);
    for m in &rows {
        if str_of(m, "project") != project {
            w.patch(Table::HistoryMessages, str_of(m, "_id"), fields(json!({ "project": project })))?;
        }
    }
    if rows.len() == 1000 {
        return Ok(json!({ "next": js_number(number(&rows[999], "seq") + 1.0), "changed": false }));
    }
    for i in plain(items_of(w, viewer, id, 50)?) {
        w.patch(Table::HistoryItems, str_of(&i, "_id"), fields(json!({ "project": project })))?;
    }
    w.patch(Table::HistorySessions, id, fields(json!({ "project": project })))?;
    sync_node(w, id)?;
    Ok(json!({ "next": null, "changed": true }))
}

/// The watcher says it is on, whether it labels with Claude, and whether it has a key for Jev.
/// TS: history.ts:348 watching
pub fn watching(w: &Write, user_id: &str, claude: Option<bool>, jev: Option<bool>) -> AppResult<Value> {
    let watch = json!({ "at": js_number(now_ms()), "claude": claude == Some(true), "jev": jev == Some(true) });
    w.patch(Table::Users, user_id, fields(json!({ "historyWatch": watch })))?;
    Ok(Value::Null)
}

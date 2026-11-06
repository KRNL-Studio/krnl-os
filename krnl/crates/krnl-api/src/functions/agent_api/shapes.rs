//! The shapes agents read (agentApi.ts:571-710): issues, messages, checklists and claims, with names
//! in place of ids. A field today's backend leaves undefined is left out, as `JSON.stringify` drops it.

use std::cell::RefCell;
use std::collections::HashMap;

use krnl_core::id::is_id_of;
use krnl_core::{AppError, AppResult, Table};
use krnl_store::{Doc, Read};
use serde_json::{json, Map, Value};

use super::args::js_number_json;
use super::checklist::checklist_of;
use crate::access::{folder_path, Access};
use crate::functions::js::{js_len, js_slice, truthy};
use crate::functions::people::mention_ids;
use crate::functions::{now_ms, str_of};

/// shared/claims.ts: a claim lasts this long after its holder was last heard from.
const CLAIM_LAPSE_MS: f64 = 30.0 * 60_000.0;

fn id(d: &Doc) -> &str {
    str_of(d, "_id")
}

fn number(d: &Doc, field: &str) -> Option<f64> {
    d.get(field).and_then(Value::as_f64)
}

/// `new Date(ms).toISOString()`: `2026-11-06T05:36:00.123Z`. A time that is not one throws a
/// RangeError there, which reaches the agent as a server error.
pub fn iso(ms: f64) -> AppResult<String> {
    if !ms.is_finite() || ms.abs() > 8.64e15 {
        return Err(AppError::Internal(anyhow::anyhow!("RangeError: Invalid time value")));
    }
    // `new Date` drops any fraction of a millisecond towards zero.
    let ms = ms.trunc() as i64;
    let days = ms.div_euclid(86_400_000);
    let of_day = ms.rem_euclid(86_400_000);
    // Days since 1970 to a civil date (Howard Hinnant's `civil_from_days`).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    let year = if (0..=9999).contains(&year) {
        format!("{year:04}")
    } else {
        format!("{}{:06}", if year < 0 { '-' } else { '+' }, year.abs())
    };
    let (h, m, s, milli) = (of_day / 3_600_000, of_day / 60_000 % 60, of_day / 1000 % 60, of_day % 1000);
    Ok(format!("{year}-{month:02}-{day:02}T{h:02}:{m:02}:{s:02}.{milli:03}Z"))
}

/// lib/mentions.ts `plain`: each `<@memberId>` as @Name, or @someone for a name it does not know.
pub fn plain(body: &str, names: &HashMap<String, String>) -> String {
    let mut out = String::with_capacity(body.len());
    let mut rest = body;
    while let Some(at) = rest.find("<@") {
        let after = &rest[at + 2..];
        let n = after.bytes().take_while(|b| b.is_ascii_lowercase() || b.is_ascii_digit()).count();
        if (10..=64).contains(&n) && after.as_bytes().get(n) == Some(&b'>') {
            out.push_str(&rest[..at]);
            out.push('@');
            out.push_str(names.get(&after[..n]).map_or("someone", String::as_str));
            rest = &after[n + 1..];
        } else {
            out.push_str(&rest[..at + 1]);
            rest = &rest[at + 1..];
        }
    }
    out.push_str(rest);
    out
}

/// Rows many answers share (authors, channels, projects, folder paths), read once per call.
/// TS: agentApi.ts:664 lookups
pub struct Lookups<'r, 'c> {
    r: &'r Read<'c>,
    rows: RefCell<HashMap<String, Option<Doc>>>,
    paths: RefCell<HashMap<String, String>>,
}

impl<'r, 'c> Lookups<'r, 'c> {
    pub fn new(r: &'r Read<'c>) -> Self {
        Lookups { r, rows: RefCell::default(), paths: RefCell::default() }
    }

    pub fn row(&self, table: Table, row_id: &str) -> AppResult<Option<Doc>> {
        if let Some(d) = self.rows.borrow().get(row_id) {
            return Ok(d.clone());
        }
        let d = self.r.get(table, row_id)?;
        self.rows.borrow_mut().insert(row_id.to_owned(), d.clone());
        Ok(d)
    }

    /// A folder's path, read up through its parents, at most 32 deep: "" for one that is gone.
    pub fn folder(&self, folder_id: &str) -> AppResult<String> {
        if let Some(p) = self.paths.borrow().get(folder_id) {
            return Ok(p.clone());
        }
        let mut names: Vec<String> = Vec::new();
        let mut x = self.r.get(Table::Folders, folder_id)?;
        while let Some(f) = x.filter(|_| names.len() < 32) {
            names.insert(0, str_of(&f, "name").to_owned());
            x = match f.get("parentId").and_then(Value::as_str).filter(|p| !p.is_empty()) {
                Some(p) => self.r.get(Table::Folders, p)?,
                None => None,
            };
        }
        let path = names.join(" / ");
        self.paths.borrow_mut().insert(folder_id.to_owned(), path.clone());
        Ok(path)
    }
}

/// A field as `JSON.stringify` writes it: left out when undefined, kept when null.
fn put(o: &mut Map<String, Value>, k: &str, v: Option<Value>) {
    if let Some(v) = v {
        o.insert(k.into(), v);
    }
}

/// `${x}` for a field: "undefined" when it is absent.
pub fn template(v: Option<&Value>) -> String {
    match v {
        None => "undefined".into(),
        Some(Value::String(s)) => s.clone(),
        Some(Value::Number(n)) => n.as_f64().map(js_number_json).unwrap_or_default(),
        Some(Value::Null) => "null".into(),
        Some(v) => v.to_string(),
    }
}

/// A message as an agent reads it. `max` cuts its text. TS: agentApi.ts:683
pub fn message_out(m: &Doc, look: &Lookups, max: Option<f64>) -> AppResult<Value> {
    let body = str_of(m, "body");
    let mut names: Vec<(String, String)> = Vec::new();
    for mid in mention_ids(body) {
        let x = if is_id_of(&mid, Table::Members) { look.row(Table::Members, &mid)? } else { None };
        if let Some(x) = x {
            names.push((mid, str_of(&x, "name").to_owned()));
        }
    }
    let channel = look.row(Table::Channels, str_of(m, "channelId"))?;
    let project_id =
        channel.as_ref().and_then(|c| c.get("projectId")).and_then(Value::as_str).filter(|p| !p.is_empty());
    let project = match project_id {
        Some(p) => look.row(Table::Projects, p)?,
        None => None,
    };
    let folder_id = channel.as_ref().and_then(|c| c.get("folderId")).and_then(Value::as_str).filter(|f| !f.is_empty());
    let folder = match folder_id {
        Some(f) => look.folder(f)?,
        None => String::new(),
    };
    let text = plain(body, &names.iter().cloned().collect());
    let text = match max.filter(|x| *x != 0.0 && !x.is_nan()) {
        Some(max) if js_len(&text) as f64 > max => {
            let cut = js_slice(&text, max as usize);
            format!("{}…", cut.trim_end_matches(|c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}'))
        }
        _ => text,
    };
    let channel_name = template(channel.as_ref().and_then(|c| c.get("name")));
    let place = match &project {
        Some(p) => {
            let folder = if folder.is_empty() { String::new() } else { format!(" / {folder}") };
            format!("{}{folder} #{channel_name}", str_of(p, "name"))
        }
        None => format!("#{channel_name}"),
    };
    let mut o = Map::new();
    o.insert("id".into(), json!(id(m)));
    put(&mut o, "by", look.row(Table::Members, str_of(m, "authorId"))?.and_then(|a| a.get("name").cloned()));
    o.insert("text".into(), json!(text));
    if !names.is_empty() {
        // A Map by id, so one name per id however often it is mentioned.
        let mut seen: Vec<&str> = Vec::new();
        let mut values: Vec<&str> = Vec::new();
        for (k, v) in &names {
            if !seen.contains(&k.as_str()) {
                seen.push(k);
                values.push(v);
            }
        }
        o.insert("mentions".into(), json!(values));
    }
    put(&mut o, "kind", m.get("kind").cloned());
    o.insert("at".into(), json!(iso(number(m, "_creationTime").unwrap_or(f64::NAN))?));
    o.insert("where".into(), json!(place));
    o.insert("thread".into(), m.get("parentId").filter(|p| !p.is_null()).cloned().unwrap_or_else(|| json!(id(m))));
    if truthy(m.get("needsReply")) {
        o.insert("needsReply".into(), m["needsReply"].clone());
    }
    if truthy(m.get("resolved")) {
        o.insert("resolved".into(), m["resolved"].clone());
    }
    if truthy(m.get("replyCount")) {
        o.insert("replies".into(), m["replyCount"].clone());
    }
    Ok(Value::Object(o))
}

/// A member's name, when they are still a row. TS: agentApi.ts:571 nameOf
pub fn name_of(r: &Read, member_id: Option<&str>) -> AppResult<Option<Value>> {
    let Some(mid) = member_id.filter(|m| !m.is_empty()) else { return Ok(None) };
    Ok(r.get(Table::Members, mid)?.and_then(|m| m.get("name").cloned()))
}

/// TS: agentApi.ts:582
pub fn issue_summary(i: &Doc) -> Value {
    let mut o = Map::new();
    o.insert("id".into(), json!(id(i)));
    for k in ["title", "status", "priority"] {
        put(&mut o, k, i.get(k).cloned());
    }
    Value::Object(o)
}

/// An issue's key: `${project?.key}-${number}`, "undefined" for a project that is gone.
fn key_text(project: Option<&Doc>, i: &Doc) -> String {
    format!("{}-{}", template(project.and_then(|p| p.get("key"))), template(i.get("number")))
}

/// TS: agentApi.ts:586
pub fn issue_out(r: &Read, i: &Doc, ac: &Access) -> AppResult<Value> {
    let p = r.get(Table::Projects, str_of(i, "projectId"))?;
    let mut o = Map::new();
    o.insert("id".into(), json!(id(i)));
    o.insert("key".into(), json!(key_text(p.as_ref(), i)));
    for k in ["title", "status", "priority"] {
        put(&mut o, k, i.get(k).cloned());
    }
    put(&mut o, "assignee", name_of(r, i.get("assigneeId").and_then(Value::as_str))?);
    put(&mut o, "due", i.get("dueDate").cloned());
    put(&mut o, "labels", i.get("labels").cloned());
    put(&mut o, "project", p.as_ref().and_then(|p| p.get("name").cloned()));
    if let Some(f) = i.get("folderId").and_then(Value::as_str).filter(|f| !f.is_empty()) {
        let folders = ac.folders()?;
        put(&mut o, "folder", folder_path(&folders, Some(f)).map(Value::String));
    }
    put(&mut o, "description", i.get("description").cloned());
    o.insert(
        "description_revision".into(),
        i.get("descriptionRevision").filter(|v| !v.is_null()).cloned().unwrap_or(json!(0)),
    );
    if let Some(claim) = i.get("claim").filter(|c| truthy(Some(c))) {
        o.insert("claim".into(), claim_out(r, claim)?);
    }
    family_out(r, i, ac, &mut o)?;
    Ok(Value::Object(o))
}

/// Its parent's key, when it is a sub-issue the agent can see the parent of, and how far its own
/// sub-issues are (KOB-127). TS: agentApi.ts:607
fn family_out(r: &Read, i: &Doc, ac: &Access, o: &mut Map<String, Value>) -> AppResult<()> {
    let parent = match i.get("parentId").and_then(Value::as_str).filter(|p| !p.is_empty()) {
        Some(p) => r.get(Table::Issues, p)?,
        None => None,
    };
    if let Some(parent) = parent {
        if ac.open(parent.get("folderId").and_then(Value::as_str))? {
            // lib/subIssues.ts keyOf: `${project?.key ?? '?'}-${number}`.
            let project = r.get(Table::Projects, str_of(&parent, "projectId"))?;
            let key = project
                .as_ref()
                .and_then(|p| p.get("key"))
                .filter(|k| !k.is_null())
                .map_or("?".into(), |k| template(Some(k)));
            o.insert("parent".into(), json!(format!("{key}-{}", template(parent.get("number")))));
        }
    }
    if let Some(children) = i.get("children").filter(|c| truthy(Some(c))) {
        o.insert(
            "sub_issues_done".into(),
            json!(format!("{} of {}", template(children.get("done")), template(children.get("total")))),
        );
    }
    Ok(())
}

/// An issue's "Done when" list, each item with whether it is ticked, by whom, when and with what proof.
/// TS: agentApi.ts:616
pub fn checklist_out(r: &Read, i: &Doc) -> AppResult<Value> {
    let ticks: Vec<&Value> = i.get("ticks").and_then(Value::as_array).map(|t| t.iter().collect()).unwrap_or_default();
    // A Map by text: a later tick of the same text wins.
    let tick_for =
        |text: &str| ticks.iter().rev().find(|t| t.get("text").and_then(Value::as_str) == Some(text)).copied();
    let mut out = Vec::new();
    for (n, text) in checklist_of(i.get("description").and_then(Value::as_str)).into_iter().enumerate() {
        let t = tick_for(&text);
        let mut o = Map::new();
        o.insert("item".into(), json!(n + 1));
        o.insert("text".into(), json!(text));
        o.insert("done".into(), json!(t.is_some()));
        if let Some(t) = t {
            put(&mut o, "by", name_of(r, t.get("by").and_then(Value::as_str))?);
            o.insert("at".into(), json!(iso(t.get("at").and_then(Value::as_f64).unwrap_or(f64::NAN))?));
            if truthy(t.get("ref")) {
                o.insert("ref".into(), t["ref"].clone());
            }
        }
        out.push(Value::Object(o));
    }
    Ok(Value::Array(out))
}

/// Whether a description has a "Done when" list.
pub fn has_checklist(i: &Doc) -> bool {
    !checklist_of(i.get("description").and_then(Value::as_str)).is_empty()
}

/// When a claim lapses. In the past for a holder who has left, been archived or whose session has
/// gone. TS: lib/claims.ts:19 claimLapsesAt
fn claim_lapses_at(r: &Read, claim: &Value) -> AppResult<f64> {
    let at = claim.get("at").and_then(Value::as_f64).unwrap_or(f64::NAN);
    let holder = match claim.get("memberId").and_then(Value::as_str) {
        Some(m) => r.get(Table::Members, m)?,
        None => None,
    };
    let Some(_) = holder.filter(|h| !truthy(h.get("removed")) && !truthy(h.get("archivedAt"))) else { return Ok(at) };
    let mut heard = at;
    if truthy(claim.get("sessionId")) {
        // The session's last call, from `liveSessions`: T4 adds that table and its writers come with it.
        krnl_core::unported!("lib/claims:claimLapsesAt for a session's claim");
    } else if let Some(run_id) = claim.get("runId").and_then(Value::as_str).filter(|r| !r.is_empty()) {
        let Some(run) = r.get(Table::Runs, run_id)? else { return Ok(at) };
        if let Some(ended) = run.get("endedAt").filter(|e| !e.is_null()) {
            return Ok(at.max(ended.as_f64().unwrap_or(f64::NAN)));
        }
        heard = heard.max(number(&run, "heartbeatAt").unwrap_or(0.0));
    } else {
        let member = claim.get("memberId").cloned().unwrap_or(Value::Null);
        let status = crate::access::unique(r, Table::AgentStatus, &[("memberId", member)])?;
        if let Some(alone) = status.as_ref().and_then(|s| number(s, "aloneAt")).filter(|a| *a != 0.0) {
            heard = heard.max(alone);
        }
    }
    Ok(heard + CLAIM_LAPSE_MS)
}

/// Who holds an issue's claim and when it lapses (KOB-14). TS: agentApi.ts:632 claimOut, with
/// lib/claims.ts claimHolder
fn claim_out(r: &Read, claim: &Value) -> AppResult<Value> {
    let lapses_at = claim_lapses_at(r, claim)?;
    let holder = match claim.get("memberId").and_then(Value::as_str) {
        Some(m) => r.get(Table::Members, m)?,
        None => None,
    };
    let by = holder.as_ref().and_then(|h| h.get("name").cloned()).unwrap_or_else(|| json!("Someone who has left"));
    Ok(json!({ "by": by, "lapses_at": iso(lapses_at)?, "lapsed": now_ms() >= lapses_at }))
}

/// KOB-128: what an agent is told about projects with no repository connected, where a merge moves
/// nothing. TS: agentApi.ts:577
pub fn after_merge(projects: &[String]) -> String {
    let (names, their) = match projects {
        [one] => (one.clone(), "its"),
        [rest @ .., last] => (format!("{} and {last}", rest.join(", ")), "their"),
        [] => ("undefined".into(), "its"),
    };
    format!(
        "No GitHub repository is connected to {names}, so merging a PR won't move {their} issues. Once the PR merges, set the status yourself: In review if the issue's description has a Done when list, otherwise Done."
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn times_print_as_javascript_prints_them() {
        assert_eq!(iso(0.0).unwrap(), "1970-01-01T00:00:00.000Z");
        assert_eq!(iso(1_762_407_360_123.9).unwrap(), "2025-11-06T05:36:00.123Z");
        assert_eq!(iso(-1.0).unwrap(), "1969-12-31T23:59:59.999Z");
        assert!(iso(f64::NAN).is_err());
    }

    #[test]
    fn mentions_become_names_or_someone() {
        let names = HashMap::from([("abcdefghij".to_owned(), "Rohit".to_owned())]);
        assert_eq!(plain("hi <@abcdefghij> and <@klmnopqrst>, <@short>", &names), "hi @Rohit and @someone, <@short>");
        assert_eq!(plain("<@<@abcdefghij>", &names), "<@@Rohit");
    }

    #[test]
    fn after_merge_names_one_project_or_several() {
        assert!(after_merge(&["Atlas (KOB)".into()])
            .starts_with("No GitHub repository is connected to Atlas (KOB), so merging a PR won't move its issues."));
        assert!(after_merge(&["A (A)".into(), "B (B)".into(), "C (C)".into()])
            .contains("to A (A), B (B) and C (C), so merging a PR won't move their issues."));
    }
}

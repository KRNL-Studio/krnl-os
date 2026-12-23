//! lib/runPolicy.ts: who may start runs on a device and how many, how far each person's runs reach
//! there (KOB-11), and refusing a run that has moved to another device.
//!
//! Two of its parts came first, with the access model that needs them: `perRequest` is the access
//! model's `once` and `Memo` (access/mod.rs), and `deviceFor` is `access::device_for`
//! (access/runs.rs). The rest is here, in the file's order.

use std::cell::RefCell;
use std::collections::HashMap;

use krnl_core::access::{Viewer, Walk};
use krnl_core::{AppError, AppResult, Table};
use krnl_store::{Doc, IndexRange, Order, Read, Write};
use serde::Deserialize;
use serde_json::{json, Map, Value};

use super::js::{js_number, js_number_text, truthy};
use super::notify::{notify, Notice};
use super::{fields, now_ms, str_of};

pub(crate) const DAY: f64 = 86_400_000.0;
const USAGE_DISPLAY_MAX: usize = 1000;

/* ------------------------------------------------------------------ reads */

/// A reader that lets every row through, for rows the policy counts or decides on and never shows.
fn decides() -> Viewer {
    Viewer { user_id: String::new(), memberships: HashMap::new() }
}

/// Up to `n` rows of a walk (a query's `.take(n)`), for counting and deciding, never a reply.
pub(super) fn rows_of(walk: Walk<impl Iterator<Item = Doc>>, n: usize) -> Vec<Doc> {
    walk.visible_take(&decides(), &|_: &Viewer, _: &Doc| true, n).into_iter().map(|d| d.into_inner()).collect()
}

/// Whether any row of a walk passes `test`, reading no further than the first that does (a
/// `for await` that returns true at the first). A test that fails ends the walk with its error.
pub(super) fn any_row(
    walk: Walk<impl Iterator<Item = Doc>>,
    test: impl Fn(&Doc) -> AppResult<bool>,
) -> AppResult<bool> {
    let failed: RefCell<Option<AppError>> = RefCell::new(None);
    let pass = |_: &Viewer, d: &Doc| {
        test(d).unwrap_or_else(|e| {
            *failed.borrow_mut() = Some(e);
            false
        })
    };
    let found = walk.take_while(|_| failed.borrow().is_none()).visible_take(&decides(), &pass, 1);
    match failed.into_inner() {
        Some(e) => Err(e),
        None => Ok(!found.is_empty()),
    }
}

/// The one row in an index range, as Convex's `.unique()` reads it: a second row is an error, not a
/// choice between them.
fn unique_in(r: &Read, range: &IndexRange) -> AppResult<Option<Doc>> {
    let mut rows = rows_of(r.walk(range, Order::Asc, None)?, 2);
    if rows.len() > 1 {
        let ids: Vec<&str> = rows.iter().map(|d| str_of(d, "_id")).collect();
        return Err(AppError::Internal(anyhow::anyhow!(
            "unique() query returned more than one result from table {}: [{}, ...]",
            range.index().table().name(),
            ids.join(", ")
        )));
    }
    Ok(rows.pop())
}

/// An index of today's schema, by its name there.
pub(super) fn index(table: Table, name: &str) -> AppResult<&'static krnl_store::Index> {
    Ok(krnl_store::Index::get(table, name)?)
}

/// The rows of `range` made in the last 24 hours, newest first: the walk stops at the first row
/// older than that, as `.gt('_creationTime', Date.now() - DAY)` with `.order('desc')` does.
fn in_the_last_day<'r, 'c>(
    r: &'r Read<'c>,
    range: &IndexRange,
) -> AppResult<Walk<impl Iterator<Item = Doc> + use<'r, 'c>>> {
    let since = now_ms() - DAY;
    let recent = move |d: &Doc| d.get("_creationTime").and_then(Value::as_f64).is_some_and(|c| c > since);
    Ok(r.walk(range, Order::Desc, None)?.take_while(recent))
}

/// A field as `??` reads it: present and not null.
fn given<'d>(d: &'d Map<String, Value>, field: &str) -> Option<&'d Value> {
    d.get(field).filter(|v| !v.is_null())
}

/// A device key's `runSettings`, if it has them.
pub(super) fn settings_of(key: &Doc) -> Option<&Map<String, Value>> {
    key.get("runSettings").and_then(Value::as_object)
}

/// An id list of `runSettings` (`allowed`, `push`).
pub(super) fn ids_in<'d>(settings: Option<&'d Map<String, Value>>, field: &str) -> Vec<&'d str> {
    settings
        .and_then(|s| s.get(field))
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .collect()
}

/// The entry of a list of objects whose `field` is `id` (`list.find((x) => x.field === id)`).
pub(super) fn entry_for<'d>(list: Option<&'d Value>, field: &str, id: &str) -> Option<&'d Value> {
    list.and_then(Value::as_array)?.iter().find(|e| e.get(field).and_then(Value::as_str) == Some(id))
}

/* ------------------------------------------------------------------ access */

/// `accessOut`: whether a person may start a run on a device now, and what they have used of it.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Access {
    pub allowed: bool,
    pub can_request: bool,
    pub reason: Option<String>,
    pub used: usize,
    pub usage_capped: bool,
    pub limit: Option<f64>,
    pub remaining: Option<f64>,
    pub resets_at: Option<f64>,
}

impl Access {
    /// As the UI reads it, without the fields today's backend leaves undefined.
    pub(crate) fn to_value(&self) -> Value {
        let mut o = json!({
            "allowed": self.allowed,
            "used": self.used,
            "usageCapped": self.usage_capped,
            "limit": self.limit.map(js_number),
            "remaining": self.remaining.map(js_number),
        });
        if self.can_request {
            o["canRequest"] = json!(true);
        }
        if let Some(reason) = &self.reason {
            o["reason"] = json!(reason);
        }
        if let Some(at) = self.resets_at {
            o["resetsAt"] = js_number(at);
        }
        o
    }
}

/// `new Date(at).toLocaleString('en-GB', { timeZone: 'UTC', dateStyle: 'medium', timeStyle: 'short' })`
/// as Node's ICU writes it: "6 Sept 2026, 09:05".
fn medium_utc(at: f64) -> String {
    const MONTHS: [&str; 12] = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sept", "Oct", "Nov", "Dec"];
    // `new Date(at)` drops any fraction of a millisecond towards zero. Then days since 1970 to a
    // civil date (Howard Hinnant's `civil_from_days`), and the time of day.
    let ms = at.trunc() as i64;
    let (days, of_day) = (ms.div_euclid(86_400_000), ms.rem_euclid(86_400_000));
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    let (hours, minutes) = (of_day / 3_600_000, of_day % 3_600_000 / 60_000);
    format!("{day} {} {year}, {hours:02}:{minutes:02}", MONTHS[(month - 1) as usize])
}

/// Whether `starter` may start a run on the device `key` (owned by `owner`) now, and their usage in
/// the last 24 hours. The owner always may, without a limit; anyone else only if the owner allowed
/// them, up to their limit. TS: hub/convex/lib/runPolicy.ts:47
pub(crate) fn device_access(r: &Read, key: &Doc, owner: &Doc, starter: &Doc) -> AppResult<Access> {
    let (key_id, starter_id) = (str_of(key, "_id"), str_of(starter, "_id"));
    let settings = settings_of(key);
    let own = starter_id == str_of(owner, "_id");
    let permitted = own || ids_in(settings, "allowed").contains(&starter_id);
    let found = entry_for(settings.and_then(|s| s.get("overrides")), "memberId", starter_id);
    // An override's limit may be null: no limit for that person.
    let limit = if own {
        None
    } else if let Some(o) = found {
        o.get("limit").and_then(Value::as_f64)
    } else {
        Some(settings.and_then(|s| given(s, "dailyLimit")).and_then(Value::as_f64).unwrap_or(20.0))
    };
    // TS: hub/convex/lib/runPolicy.ts:52. Only this person's rolling window is read, bounded by their
    // limit, or by the display cap for people with none: one row past it shows a usage of 1000+.
    let range =
        index(Table::Runs, "by_deviceKeyId_and_starterId")?.eq("deviceKeyId", key_id).eq("starterId", starter_id);
    let take = (USAGE_DISPLAY_MAX + 1).max(limit.unwrap_or(0.0) as usize);
    let rows = rows_of(in_the_last_day(r, &range)?, take);
    let n = rows.len() as f64;
    let used = rows.len().min(USAGE_DISPLAY_MAX);
    let full = limit.is_some_and(|l| n >= l);
    // If a limit was reduced, enough of the newest runs must age out to get below it.
    let resets_at = if !rows.is_empty() && limit != Some(0.0) {
        // `rows[Math.min(rows.length, limit ?? rows.length) - 1]`: a limit that is not a whole number
        // (which `update` refuses) names no row there, and reading it throws.
        let last = match limit {
            Some(l) if l < n => l,
            _ => n,
        };
        let row = (last.fract() == 0.0 && last >= 1.0).then(|| &rows[last as usize - 1]);
        let row = row.ok_or_else(|| AppError::Internal(anyhow::anyhow!("no run {last} of {n} for a limit")))?;
        row.get("_creationTime").and_then(Value::as_f64).map(|c| c + DAY)
    } else {
        None
    };
    let (label, owner_name) = (str_of(key, "label"), str_of(owner, "name"));
    let reason = if !permitted {
        Some(format!("Requests on {label} wait for {owner_name} to send them."))
    } else if full {
        let limit = limit.unwrap_or_default();
        if limit == 0.0 {
            Some(format!(
                "{owner_name} has set your run limit on {label} to 0. Ask {owner_name} to change it on the Agents page."
            ))
        } else {
            let runs = if limit == 1.0 { "run" } else { "runs" };
            let at = medium_utc(resets_at.unwrap_or_default());
            Some(format!(
                "You have used your {} {runs} on {label} in the last 24 hours; the next run becomes available {at} UTC. Ask {owner_name} to change your limit on the Agents page.",
                js_number_text(limit)
            ))
        }
    } else {
        None
    };
    Ok(Access {
        allowed: permitted && !full,
        can_request: !permitted,
        reason,
        used,
        usage_capped: rows.len() > USAGE_DISPLAY_MAX,
        limit,
        remaining: limit.map(|l| if permitted { (l - n).max(0.0) } else { 0.0 }),
        resets_at,
    })
}

/* ------------------------------------------------------------------ levels */

/// How far a run reaches on its device (schema.ts `runLevel`): a chat run has the KRNL OS tools only,
/// an edit run a shell and files as well.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum RunLevel {
    Chat,
    Edit,
}

impl RunLevel {
    /// A stored level. Only `'chat'` is chat, as every reader compares it (`=== 'chat'`).
    fn of(v: Option<&Value>) -> RunLevel {
        if v.and_then(Value::as_str) == Some("chat") {
            RunLevel::Chat
        } else {
            RunLevel::Edit
        }
    }
}

pub(crate) const CHAT_NO_FILES: &str =
    "This run is chat only, so it cannot upload files from its device. Ask the device's owner for edit access.";

/// How far a person's runs of an agent reach on a device (KOB-11). The owner's always edit. Someone
/// allowed before levels existed has no entry and keeps edit; anyone else not given a level is at
/// chat. TS: hub/convex/lib/runPolicy.ts:77
pub(crate) fn level_for(key: &Doc, person_id: &str, agent_id: &str) -> RunLevel {
    if key.get("createdBy").and_then(Value::as_str) == Some(person_id) {
        return RunLevel::Edit;
    }
    let settings = settings_of(key);
    let Some(entry) = entry_for(settings.and_then(|s| s.get("levels")), "memberId", person_id) else {
        return if ids_in(settings, "allowed").contains(&person_id) { RunLevel::Edit } else { RunLevel::Chat };
    };
    let for_agent = entry_for(entry.get("agents"), "agentId", agent_id).and_then(|a| a.get("level"));
    RunLevel::of(for_agent.filter(|l| !l.is_null()).or_else(|| entry.get("level")))
}

/// A run reaches only as far as everyone behind it may: chat if any of them is at chat.
/// TS: hub/convex/lib/runPolicy.ts:85
pub(crate) fn run_level_of(key: &Doc, run: &Doc) -> RunLevel {
    let people: Vec<&str> = match given(run, "accountableStarterIds") {
        Some(ids) => ids.as_array().into_iter().flatten().filter_map(Value::as_str).collect(),
        None => ["requesterOwnerId", "starterId", "requestedBy"]
            .iter()
            .find_map(|f| given(run, f))
            .and_then(Value::as_str)
            .into_iter()
            .collect(),
    };
    let agent_id = str_of(run, "agentId");
    // A one-off grant is for this asker and this device alone. A standing chat limit still wins.
    if let Some(sender) = run.get("sentBy") {
        if run.get("approvedLevel").and_then(Value::as_str) != Some("edit")
            || Some(sender) != key.get("createdBy")
            || run.get("deviceKeyId") != key.get("_id")
        {
            return RunLevel::Chat;
        }
        let allowed = ids_in(settings_of(key), "allowed");
        if people.iter().all(|id| {
            (Some(*id) == run.get("requestedBy").and_then(Value::as_str) && !allowed.contains(id))
                || level_for(key, id, agent_id) == RunLevel::Edit
        }) {
            return RunLevel::Edit;
        }
        return RunLevel::Chat;
    }
    if people.iter().any(|id| level_for(key, id, agent_id) == RunLevel::Chat) {
        RunLevel::Chat
    } else {
        RunLevel::Edit
    }
}

/* ------------------------------------------------------------------ agents' runs */

/// Agents on a device may start this many runs in a rolling day unless its owner sets another number.
pub(crate) const AGENT_RUNS_DEFAULT: f64 = 30.0;
pub(crate) const AGENT_RUNS_MAX: f64 = 1000.0;

/// `agentRunsOn`'s answer: the runs a device's agents started in the last 24 hours, and its cap.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct AgentRuns {
    pub used: usize,
    pub limit: f64,
}

impl AgentRuns {
    pub(crate) fn to_value(self) -> Value {
        json!({ "used": self.used, "limit": js_number(self.limit) })
    }
}

/// The runs agents on a device started in the last 24 hours, against its cap. Every agent on the
/// device counts, the owner's own too, whatever thread or issue it is in: a person's run is never
/// counted. TS: hub/convex/lib/runPolicy.ts:96
pub(crate) fn agent_runs_on(r: &Read, key: &Doc) -> AppResult<AgentRuns> {
    let limit = settings_of(key)
        .and_then(|s| given(s, "agentDailyLimit"))
        .and_then(Value::as_f64)
        .unwrap_or(AGENT_RUNS_DEFAULT);
    // Today's backend walks the window oldest first. Only the count is used, and walking it newest
    // first counts the same rows, up to the same cap.
    let range = index(Table::Runs, "by_requesterKeyId")?.eq("requesterKeyId", str_of(key, "_id"));
    let rows = rows_of(in_the_last_day(r, &range)?, limit as usize);
    Ok(AgentRuns { used: rows.len(), limit })
}

/* ------------------------------------------------------------------ refusals */

/// Ends a run as failed, saying why.
fn fail_run(w: &Write, run: &Doc, tail: &str) -> AppResult<()> {
    let end = json!({ "status": "failed", "endedAt": js_number(now_ms()), "tail": tail });
    w.patch(Table::Runs, str_of(run, "_id"), fields(end))?;
    Ok(())
}

/// A queued run whose agent now runs on another device (the agent was moved, or the device was set
/// up again) starts there only under that device's own policy, for everyone behind the run.
/// Otherwise it fails here, saying why, and its starters hear it. A run still on the device it was
/// queued for is not checked again: its starters were checked when it was queued, and its own place
/// in the count would refuse it. Returns whether the run was refused. TS: hub/convex/lib/runPolicy.ts:109
pub(crate) fn refuse_moved_run(w: &Write, viewer: &Viewer, key: &Doc, run: &Doc) -> AppResult<bool> {
    let Some(refused) = moved_run_refusal(w, key, run)? else { return Ok(false) };
    fail_run(w, run, &refused.tail)?;
    if let Some((owner, person)) = &refused.to {
        notify_refusal(w, viewer, key, owner, person, &refused.tail)?;
    }
    Ok(true)
}

/// Why `refuse_moved_run` refuses a run, and whom it tells.
pub(crate) struct MovedRefusal {
    tail: String,
    /// The device's owner and the person whose request was refused.
    to: Option<(Doc, Doc)>,
}

/// A read-only check of whether this device can start a moved run. TS: hub/convex/lib/runPolicy.ts:119
pub(crate) fn moved_run_refusal(r: &Read, key: &Doc, run: &Doc) -> AppResult<Option<MovedRefusal>> {
    if run.get("deviceKeyId").and_then(Value::as_str) == Some(str_of(key, "_id")) {
        return Ok(None);
    }
    let label = str_of(key, "label");
    let refused = |tail| Some(MovedRefusal { tail, to: None });
    if run.contains_key("sentBy") {
        return Ok(refused("The owner sent this request on another device.".into()));
    }
    let owner = r.get(Table::Members, str_of(key, "createdBy"))?.filter(|o| {
        str_of(o, "kind") == "human" && !truthy(o.get("removed")) && o.get("workspaceId") == key.get("workspaceId")
    });
    let Some(owner) = owner else {
        return Ok(refused(format!("{label} has no active owner, so it cannot start this run.")));
    };
    let starters: Vec<&str> = match given(run, "accountableStarterIds") {
        Some(ids) => ids.as_array().into_iter().flatten().filter_map(Value::as_str).collect(),
        None => {
            given(run, "starterId").or_else(|| given(run, "requestedBy")).and_then(Value::as_str).into_iter().collect()
        }
    };
    for id in starters {
        if id == str_of(&owner, "_id") {
            continue;
        }
        let person = r
            .get(Table::Members, id)?
            .filter(|p| !truthy(p.get("removed")) && p.get("workspaceId") == key.get("workspaceId"));
        let Some(person) = person else {
            return Ok(refused(format!(
                "Someone behind this run is no longer in the workspace, so {label} cannot start it."
            )));
        };
        let access = device_access(r, key, &owner, &person)?;
        if !access.allowed {
            let tail = access.reason.unwrap_or_default();
            return Ok(Some(MovedRefusal { tail, to: Some((owner, person)) }));
        }
    }
    Ok(None)
}

/// Called before returning a refusal, so the receipt and the notification commit together. Writes
/// go one at a time, so concurrent refusals also tell the owner once. TS: hub/convex/lib/runPolicy.ts:135
pub(crate) fn notify_refusal(
    w: &Write,
    viewer: &Viewer,
    key: &Doc,
    owner: &Doc,
    starter: &Doc,
    reason: &str,
) -> AppResult<()> {
    let (key_id, starter_id) = (str_of(key, "_id"), str_of(starter, "_id"));
    let range = index(Table::RunRefusals, "by_deviceKeyId_and_starterId")?
        .eq("deviceKeyId", key_id)
        .eq("starterId", starter_id);
    let row = unique_in(w, &range)?;
    let now = now_ms();
    if let Some(row) = &row {
        if row.get("notifiedAt").and_then(Value::as_f64).is_some_and(|at| now - at < DAY) {
            return Ok(());
        }
    }
    match &row {
        Some(row) => {
            w.patch(Table::RunRefusals, str_of(row, "_id"), fields(json!({ "notifiedAt": js_number(now) })))?;
        }
        None => {
            let receipt = json!({ "workspaceId": key.get("workspaceId"), "deviceKeyId": key_id, "starterId": starter_id,
                                  "notifiedAt": js_number(now) });
            w.insert(Table::RunRefusals, fields(receipt))?;
        }
    }
    let notice = Notice {
        workspace_id: str_of(key, "workspaceId").to_owned(),
        kind: "run",
        actor_id: Some(starter_id.to_owned()),
        title: format!("{} could not start a run on {}", str_of(starter, "name"), str_of(key, "label")),
        preview: Some(reason.to_owned()),
        ..Notice::default()
    };
    notify(w, viewer, str_of(owner, "_id"), notice)
}

/// TS: hub/convex/lib/runPolicy.ts:147
pub(crate) fn starters_live(r: &Read, run: &Doc) -> AppResult<bool> {
    for id in crate::access::starters_of(run) {
        let member = r.get(Table::Members, &id)?;
        if member.is_none_or(|m| truthy(m.get("removed")) || m.get("workspaceId") != run.get("workspaceId")) {
            return Ok(false);
        }
    }
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn times_read_as_todays_backend_writes_them() {
        // `new Date(Date.UTC(2026, m, 6, 9, 5, 30, 999)).toLocaleString('en-GB', ...)` on Node 24 (ICU 78).
        let months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sept", "Oct", "Nov", "Dec"];
        let sixths = [
            1767690330999.0,
            1770368730999.0,
            1772787930999.0,
            1775466330999.0,
            1778058330999.0,
            1780736730999.0,
            1783328730999.0,
            1786007130999.0,
            1788685530999.0,
            1791277530999.0,
            1793955930999.0,
            1796547930999.0,
        ];
        for (at, month) in sixths.iter().zip(months) {
            assert_eq!(medium_utc(*at), format!("6 {month} 2026, 09:05"));
        }
        assert_eq!(medium_utc(1768607940000.0), "16 Jan 2026, 23:59");
        assert_eq!(medium_utc(1768521600000.0), "16 Jan 2026, 00:00");
        assert_eq!(medium_utc(1768521599999.9), "15 Jan 2026, 23:59", "a fraction of a millisecond is dropped");
    }

    #[test]
    fn levels_are_the_owners_then_each_persons_then_their_agents() {
        let key = fields(json!({
            "_id": "k", "createdBy": "owner",
            "runSettings": { "allowed": ["old", "sam"], "dailyLimit": 20, "overrides": [],
                             "levels": [{ "memberId": "sam", "level": "chat", "agents": [{ "agentId": "scout", "level": "edit" }] }] },
        }));
        assert_eq!(level_for(&key, "owner", "codex"), RunLevel::Edit, "the owner");
        assert_eq!(level_for(&key, "old", "codex"), RunLevel::Edit, "allowed before levels existed");
        assert_eq!(level_for(&key, "new", "codex"), RunLevel::Chat, "given no level");
        assert_eq!(level_for(&key, "sam", "codex"), RunLevel::Chat);
        assert_eq!(level_for(&key, "sam", "scout"), RunLevel::Edit, "a level for one agent");
        assert_eq!(run_level_of(&key, &fields(json!({ "agentId": "codex", "requestedBy": "owner" }))), RunLevel::Edit);
        let both = fields(json!({ "agentId": "codex", "requestedBy": "x", "accountableStarterIds": ["owner", "sam"] }));
        assert_eq!(run_level_of(&key, &both), RunLevel::Chat, "chat if anyone behind it is at chat");
        let asked = fields(json!({ "agentId": "codex", "requestedBy": "new", "starterId": "owner" }));
        assert_eq!(run_level_of(&key, &asked), RunLevel::Edit, "the quota starter before who asked");
    }
}

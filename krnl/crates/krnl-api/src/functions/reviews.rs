//! Review rounds and project limits. TS: hub/convex/reviews.ts:1-287.
use super::args::{args, id_arg, optional};
use super::issues::{add_activity, create_issue, CreateIssueArgs};
use super::js::{js_len, js_number_text, js_slice, js_trim, truthy};
use super::prosemirror::take_rows;
use super::working_rules::rules_of;
use super::{fields, now_ms, str_of, Functions, Run};
use crate::access::{assert_can_at, perms_at, require_member, seen_member, Feature, Level, Place};
use crate::rpc::{Ctx, Reply};
use krnl_core::access::Visible;
use krnl_core::{AppError, AppResult, Table};
use krnl_store::{Doc, Index, IndexRange, Order, Read, Write};
use serde::Deserialize;
use serde_json::{json, Value};

pub const FUNCTIONS: Functions = &[
    ("reviews:list", Run::Query(list)),
    ("reviews:add", Run::Mutation(add)),
    ("reviews:allowRound", Run::Mutation(allow_round)),
    ("reviews:promote", Run::Mutation(promote)),
];
pub(crate) const MAX_ROUNDS_LIMIT: usize = 10;
const FINDINGS_MAX: usize = 50;
const FINDING_MAX: usize = 2000;
const BLOCKING_MAX: usize = 10;
const BLOCKING_TEXT_MAX: usize = 200;

// TS: hub/convex/reviews.ts:15 (REVIEW_DEFAULTS)
pub(crate) static REVIEW_DEFAULTS: std::sync::LazyLock<Value> = std::sync::LazyLock::new(
    || json!({"maxRounds": 2, "blocking": ["data loss", "access leaked to someone who should not have it", "one issue's work running twice"]}),
);
pub(crate) fn review_defaults() -> Value {
    REVIEW_DEFAULTS.clone()
}
// TS: hub/convex/reviews.ts:28 (reviewRulesOf)
pub(crate) fn review_rules_of(r: &Read, workspace: &str, project: &str) -> AppResult<Value> {
    Ok(rules_of(r, workspace, Some(project))?.and_then(|r| r.get("review").cloned()).unwrap_or_else(review_defaults))
}
// TS: hub/convex/reviews.ts:41 (reviewRulesOut)
pub(crate) fn review_rules_out(r: &Value) -> Value {
    json!({"max_rounds": r["maxRounds"], "blocking": r["blocking"]})
}
// TS: hub/convex/reviews.ts:44 (cleanReviewRules)
pub(crate) fn clean_review_rules(max: f64, blocking: &[String]) -> AppResult<Value> {
    if !max.is_finite() || max.fract() != 0.0 || !(1.0..=MAX_ROUNDS_LIMIT as f64).contains(&max) {
        return Err(bad("Allow between 1 and 10 review rounds"));
    }
    let mut clean = Vec::new();
    for b in blocking {
        let b = js_trim(b);
        if !b.is_empty() && !clean.contains(&b) {
            clean.push(b);
        }
    }
    if clean.len() > BLOCKING_MAX {
        return Err(bad("Name at most 10 kinds of blocking finding"));
    }
    if clean.iter().any(|b| js_len(b) > BLOCKING_TEXT_MAX) {
        return Err(bad("Each kind of blocking finding can be at most 200 characters"));
    }
    Ok(json!({"maxRounds": max, "blocking": clean}))
}
fn bad(message: impl Into<String>) -> AppError {
    AppError::app("bad_request", message)
}
fn missing(message: &str) -> AppError {
    AppError::app("not_found", message)
}
fn n(row: &Doc, field: &str) -> f64 {
    row.get(field).and_then(Value::as_f64).unwrap_or(0.0)
}
fn plural(n: f64, word: &str) -> String {
    format!("{} {word}{}", js_number_text(n), if n == 1.0 { "" } else { "s" })
}
fn key_of(r: &Read, issue: &Doc) -> AppResult<(Doc, String)> {
    let p = r.get(Table::Projects, str_of(issue, "projectId"))?.expect("an issue's project exists");
    let key = format!("{}-{}", str_of(&p, "key"), js_number_text(n(issue, "number")));
    Ok((p, key))
}
fn range(issue: &str) -> AppResult<IndexRange> {
    Ok(Index::get(Table::Reviews, "by_issueId_and_round")?.all().eq("issueId", issue))
}
fn latest_round(r: &Read, issue: &str) -> AppResult<Option<Doc>> {
    Ok(take_rows(r.walk(&range(issue)?, Order::Desc, None)?, 1).pop())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Finding {
    pub(crate) text: String,
    pub(crate) blocking: bool,
}
pub(crate) struct ReviewInput {
    pub(crate) reviewer: String,
    pub(crate) model: Option<String>,
    pub(crate) verdict: String,
    pub(crate) findings: Vec<Finding>,
    pub(crate) pr: Option<String>,
    pub(crate) commit: Option<String>,
}
// TS: hub/convex/reviews.ts:80 (addReview)
pub(crate) fn add_review(ctx: &Ctx, w: &Write, me: &Doc, issue: &Doc, a: ReviewInput) -> AppResult<Value> {
    assert_can_at(ctx, w, me, &Place::of(issue), Feature::Issues, Level::Comment, "issue")?;
    let (project, key) = key_of(w, issue)?;
    let rules = review_rules_of(w, str_of(issue, "workspaceId"), str_of(issue, "projectId"))?;
    let latest = latest_round(w, str_of(issue, "_id"))?;
    let round = latest.as_ref().map_or(0.0, |r| n(r, "round")) + 1.0;
    let max = rules["maxRounds"].as_f64().unwrap();
    let extra = n(issue, "extraRounds");
    let limit = max + extra;
    if round > limit {
        let more = if truthy(issue.get("extraRounds")) {
            format!(", and {} more a person allowed", js_number_text(extra))
        } else {
            String::new()
        };
        return Err(AppError::app(
            "conflict",
            format!(
                "{key} has had {}, the most {} allows ({}{more}). Stop reviewing: merge, or leave what is left as findings. A person can allow one more round on the issue's page.",
                plural(limit, "review round"), str_of(&project, "name"), plural(max, "round")
            ),
        ));
    }
    let reviewer = js_slice(js_trim(&a.reviewer), 100);
    if reviewer.is_empty() {
        return Err(bad("Name the reviewer"));
    }
    if a.findings.len() > FINDINGS_MAX {
        return Err(bad("Record at most 50 findings in one round"));
    }
    let findings: Vec<Value> = a
        .findings
        .iter()
        .map(|f| json!({"text": js_slice(js_trim(&f.text), FINDING_MAX), "blocking": f.blocking}))
        .collect();
    if findings.iter().any(|f| f["text"] == "") {
        return Err(bad("A finding needs some text"));
    }
    let blocking = findings.iter().filter(|f| f["blocking"] == true).count();
    if a.verdict == "approve" && blocking > 0 {
        return Err(bad("A round that approves has no blocking findings. Record it as changes, or mark the findings as not blocking"));
    }
    let mut row = fields(json!({
        "workspaceId": issue["workspaceId"],
        "issueId": issue["_id"],
        "round": round,
        "reviewer": reviewer,
        "verdict": a.verdict,
        "findings": findings,
        "by": me["_id"],
        "at": now_ms(),
    }));
    for (k, v, max) in
        [("model", a.model.as_deref(), 100), ("pr", a.pr.as_deref(), 300), ("commit", a.commit.as_deref(), 64)]
    {
        if let Some(v) = v.map(|s| js_slice(js_trim(s), max)).filter(|s| !s.is_empty()) {
            row.insert(k.into(), json!(v));
        }
    }
    w.insert(Table::Reviews, row)?;
    w.patch(
        Table::Issues,
        str_of(issue, "_id"),
        fields(json!({"review":{"round":round,"blocking":blocking,"verdict":a.verdict}})),
    )?;
    let model = a.model.filter(|s| !s.is_empty()).map_or(String::new(), |m| format!(" ({m})"));
    let said = if a.verdict == "approve" { "approved" } else { "changes asked for" };
    let nonblocking =
        if findings.len() > blocking { format!(", {} not blocking", findings.len() - blocking) } else { String::new() };
    add_activity(
        w,
        str_of(issue, "_id"),
        str_of(me, "_id"),
        "change",
        &format!(
            "recorded review round {} of {} by {reviewer}{model}: {said}, {}{nonblocking}",
            js_number_text(round),
            js_number_text(limit),
            plural(blocking as f64, "blocking finding")
        ),
    )?;
    Ok(json!({"round":round,"of":limit,"blocking":blocking}))
}
// TS: hub/convex/reviews.ts:128 (assertNoBlockingFindings)
pub(crate) fn assert_no_blocking_findings(me: &Doc, issue: &Doc, key: &str) -> AppResult<()> {
    if str_of(me, "kind") == "human"
        || !truthy(issue.get("review"))
        || issue["review"]["blocking"].as_f64() == Some(0.0)
    {
        return Ok(());
    }
    let blocking = issue["review"]["blocking"].as_f64().unwrap_or(0.0);
    Err(AppError::app(
        "conflict",
        format!(
            "{key}'s latest review round left {}. Fix them and record a round that approves, or ask a person to mark it done.",
            plural(blocking, "blocking finding")
        ),
    ))
}
// TS: hub/convex/reviews.ts:155 (roundsOf)
pub(crate) fn rounds_of(r: &Read, issue: &str) -> AppResult<Vec<Value>> {
    let rows = take_rows(r.walk(&range(issue)?, Order::Asc, None)?, MAX_ROUNDS_LIMIT * 4);
    let mut out = Vec::new();
    for row in rows {
        let mut findings = row["findings"].as_array().unwrap().clone();
        for f in &mut findings {
            if let Some(id) = f.get("issueId").and_then(Value::as_str) {
                if let Some(made) = r.place(Table::Issues, id)? {
                    f["issueKey"] = json!(key_of(r, &made)?.1);
                }
            }
        }
        let mut view = fields(json!({
            "_id": row["_id"],
            "round": row["round"],
            "reviewer": row["reviewer"],
            "verdict": row["verdict"],
            "findings": findings,
            "at": row["at"],
        }));
        for k in ["model", "pr", "commit"] {
            if let Some(v) = row.get(k) {
                view.insert(k.into(), v.clone());
            }
        }
        out.push(Value::Object(view));
    }
    Ok(out)
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct IssueArgs {
    issue_id: String,
}
fn issue_arg(a: Value) -> AppResult<String> {
    let a: IssueArgs = args(a)?;
    id_arg(&a.issue_id, Table::Issues, "issueId")?;
    Ok(a.issue_id)
}
// TS: hub/convex/reviews.ts:182 (list)
fn list(ctx: &Ctx, r: &Read, a: Value) -> Reply {
    let id = issue_arg(a)?;
    let Some(issue) = r.one(Table::Issues, &id)? else { return Ok(Visible::empty()) };
    let Some((_, me)) = seen_member(ctx, r, str_of(&issue, "workspaceId"))? else { return Ok(Visible::empty()) };
    let level = perms_at(ctx, r, me.get(), &Place::of(&issue))?.issues;
    if level < Level::View {
        return Ok(Visible::empty());
    }
    let rules = review_rules_of(r, str_of(&issue, "workspaceId"), str_of(&issue, "projectId"))?;
    let rounds = rounds_of(r, &id)?;
    let person = str_of(me.get(), "kind") == "human";
    Ok(me.map(|_| {
        json!({
            "rounds": rounds,
            "maxRounds": rules["maxRounds"],
            "extraRounds": issue.get("extraRounds").filter(|n| !n.is_null()).cloned().unwrap_or(json!(0)),
            "blocking": rules["blocking"],
            "canRecord": level >= Level::Comment,
            "canDecide": person && level >= Level::Edit,
        })
    }))
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AddArgs {
    issue_id: String,
    #[serde(default, deserialize_with = "optional")]
    reviewer: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    model: Option<String>,
    verdict: Verdict,
    findings: Vec<Finding>,
    #[serde(default, deserialize_with = "optional")]
    pr: Option<String>,
    #[serde(default, deserialize_with = "optional")]
    commit: Option<String>,
}
#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum Verdict {
    Approve,
    Changes,
}
// TS: hub/convex/reviews.ts:215 (add)
fn add(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let a: AddArgs = args(a)?;
    id_arg(&a.issue_id, Table::Issues, "issueId")?;
    let issue = w.get(Table::Issues, &a.issue_id)?.ok_or_else(|| missing("No such issue"))?;
    let me = require_member(ctx, w, str_of(&issue, "workspaceId"))?;
    add_review(
        ctx,
        w,
        &me,
        &issue,
        ReviewInput {
            reviewer: a.reviewer.unwrap_or_else(|| str_of(&me, "name").into()),
            model: a.model,
            verdict: match a.verdict {
                Verdict::Approve => "approve",
                Verdict::Changes => "changes",
            }
            .into(),
            findings: a.findings,
            pr: a.pr,
            commit: a.commit,
        },
    )
}
fn decider(ctx: &Ctx, w: &Write, issue: &Doc, what: &str) -> AppResult<Doc> {
    let me = require_member(ctx, w, str_of(issue, "workspaceId"))?;
    if str_of(&me, "kind") != "human" {
        return Err(AppError::app("forbidden", format!("Only a person can {what}")));
    }
    assert_can_at(ctx, w, &me, &Place::of(issue), Feature::Issues, Level::Edit, "issue")?;
    Ok(me)
}
// TS: hub/convex/reviews.ts:243 (allowRound)
fn allow_round(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let id = issue_arg(a)?;
    let issue = w.get(Table::Issues, &id)?.ok_or_else(|| missing("No such issue"))?;
    let me = decider(ctx, w, &issue, "allow another review round")?;
    let extra = n(&issue, "extraRounds") + 1.0;
    w.patch(Table::Issues, &id, fields(json!({"extraRounds":extra})))?;
    add_activity(w, &id, str_of(&me, "_id"), "change", "allowed one more review round")?;
    Ok(json!(extra))
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PromoteArgs {
    review_id: String,
    index: f64,
}
// TS: hub/convex/reviews.ts:258 (promote)
fn promote(ctx: &Ctx, w: &Write, a: Value) -> AppResult<Value> {
    let a: PromoteArgs = args(a)?;
    id_arg(&a.review_id, Table::Reviews, "reviewId")?;
    let review = w.get(Table::Reviews, &a.review_id)?.ok_or_else(|| missing("No such review"))?;
    let issue = w.get(Table::Issues, str_of(&review, "issueId"))?.ok_or_else(|| missing("No such review"))?;
    let me = decider(ctx, w, &issue, "make a finding an issue")?;
    let mut findings = review["findings"].as_array().unwrap().clone();
    let f = if a.index >= 0.0 && a.index.fract() == 0.0 { findings.get_mut(a.index as usize) } else { None }
        .ok_or_else(|| missing("No such finding"))?;
    if truthy(f.get("issueId")) {
        return Err(AppError::app("conflict", "That finding is an issue already"));
    }
    let (_, key) = key_of(w, &issue)?;
    let text = f["text"].as_str().unwrap();
    let first = text.split('\n').next().unwrap_or_default();
    let title = if js_len(first) > 120 { format!("{}...", js_slice(first, 117)) } else { first.into() };
    let model = review
        .get("model")
        .and_then(Value::as_str)
        .filter(|m| !m.is_empty())
        .map_or(String::new(), |m| format!(" ({m})"));
    let blocked = if f["blocking"] == true { ". It blocked that round." } else { "." };
    let description = format!(
        "From review round {} of {key}, by {}{model}{blocked}\n\n{text}",
        js_number_text(n(&review, "round")),
        str_of(&review, "reviewer")
    );
    let made = create_issue(
        ctx,
        w,
        &me,
        &CreateIssueArgs {
            project_id: str_of(&issue, "projectId").into(),
            folder_id: issue.get("folderId").and_then(Value::as_str).map(str::to_owned),
            title,
            description: Some(description),
            status: Some("backlog".into()),
            ..Default::default()
        },
    )?;
    f["issueId"] = json!(made.id);
    w.patch(Table::Reviews, &a.review_id, fields(json!({"findings":findings})))?;
    add_activity(
        w,
        str_of(&issue, "_id"),
        str_of(&me, "_id"),
        "change",
        &format!("made a finding from review round {} an issue: {}", js_number_text(n(&review, "round")), made.key),
    )?;
    Ok(json!({"id":made.id,"key":made.key}))
}

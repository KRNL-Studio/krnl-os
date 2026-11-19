//! Agent review recording and listing. TS: hub/convex/agentApi.ts:1965-2006.
use super::args::{issue_ref, need, str, Args};
use super::names::issue_for;
use super::shapes::iso;
use super::writes::plain;
use super::Verified;
use crate::access::access;
use crate::functions::reviews::{add_review, review_rules_of, review_rules_out, rounds_of, Finding, ReviewInput};
use crate::functions::str_of;
use crate::rpc::Ctx;
use krnl_core::access::Visible;
use krnl_core::{AppError, AppResult};
use krnl_store::{Doc, Read, Write};
use serde_json::{json, Value};

// TS: hub/convex/agentApi.ts:1965 (review_add)
pub(super) fn review_add(ctx: &Ctx, w: &Write, me: &Doc, a: &Args, _: &Verified) -> AppResult<Visible<Value>> {
    let issue = issue_for(w, &access(ctx, w, me), me, issue_ref(a)?)?;
    let verdict = need(a, "verdict")?;
    if verdict != "approve" && verdict != "changes" {
        return Err(AppError::app("bad_request", "verdict is approve or changes"));
    }
    let empty = Vec::new();
    let raw = match a.get("findings") {
        None => &empty,
        Some(Value::Array(items)) => items,
        _ => return Err(AppError::app("bad_request", "findings is a list of {text, blocking}")),
    };
    let findings = raw
        .iter()
        .enumerate()
        .map(|(n, f)| {
            let text = f
                .get("text")
                .and_then(Value::as_str)
                .ok_or_else(|| AppError::app("bad_request", format!("findings[{n}] needs text")))?;
            Ok(Finding { text: text.into(), blocking: f.get("blocking") == Some(&Value::Bool(true)) })
        })
        .collect::<AppResult<Vec<_>>>()?;
    let input = ReviewInput {
        reviewer: str(a, "reviewer", 100)?.unwrap_or_else(|| str_of(me, "name")).into(),
        model: str(a, "model", 100)?.map(str::to_owned),
        verdict: verdict.into(),
        findings,
        pr: str(a, "pr", 300)?.map(str::to_owned),
        commit: str(a, "commit", 64)?.map(str::to_owned),
    };
    let mut out = add_review(ctx, w, me, &issue, input)?;
    let rules = review_rules_of(w, str_of(&issue, "workspaceId"), str_of(&issue, "projectId"))?;
    out["rules"] = review_rules_out(&rules);
    if out["round"].as_f64() >= out["of"].as_f64() {
        out["last"] = json!(
            "That was the last round allowed. Don't ask for another review: merge, or leave what is left as findings."
        );
    }
    Ok(plain(out))
}

// TS: hub/convex/agentApi.ts:1988 (review_list)
pub(super) fn review_list(ctx: &Ctx, r: &Read, me: &Doc, a: &Args) -> AppResult<Visible<Value>> {
    let issue = issue_for(r, &access(ctx, r, me), me, issue_ref(a)?)?;
    let rules = review_rules_of(r, str_of(&issue, "workspaceId"), str_of(&issue, "projectId"))?;
    let rounds = rounds_of(r, str_of(&issue, "_id"))?;
    let mut out = Vec::new();
    for round in rounds {
        let findings: Vec<Value> = round["findings"]
            .as_array()
            .unwrap()
            .iter()
            .map(|f| {
                let mut v = json!({"text":f["text"],"blocking":f["blocking"]});
                if let Some(key) = f.get("issueKey") {
                    v["issue"] = key.clone();
                }
                v
            })
            .collect();
        let mut v = json!({"round":round["round"],"reviewer":round["reviewer"],"verdict":round["verdict"],"findings":findings,"at":iso(round["at"].as_f64().unwrap())?});
        for k in ["model", "pr", "commit"] {
            if let Some(s) = round.get(k).filter(|s| s.as_str().is_some_and(|s| !s.is_empty())) {
                v[k] = s.clone();
            }
        }
        out.push(v);
    }
    Ok(plain(
        json!({"rules":review_rules_out(&rules),"allowed":rules["maxRounds"].as_f64().unwrap()+issue.get("extraRounds").and_then(Value::as_f64).unwrap_or(0.0),"rounds":out}),
    ))
}

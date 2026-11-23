//! The Releases tools that ask what changed? (hub/convex/whatChanged.ts:763-861, KOB-142), which the
//! agent dispatcher sends here. Enabling, listing what could be enabled and unlinking are an owner's
//! or admin's decision, made as the device's owner and never in a run; reading drafts and capturing
//! an issue go through the project's link as the agent, never above editor.

use krnl_core::{AppError, AppResult, Table};
use serde_json::{json, Map, Value};

use super::attempts::Operation;
use super::links::{dispatch, enable_for, issue_capture, js_string, products_for, unlink_for, EnableArgs};
use super::links_of;
use crate::access::access;
use crate::functions::agent_api::names::{issue_for, project_for};
use crate::functions::agent_caller::{agent_member, Caller};
use crate::functions::js::{js_len, js_trim, to_iso_string};
use crate::functions::str_of;
use crate::rpc::ActionCtx;

fn fail(code: &'static str, message: impl Into<String>) -> AppError {
    AppError::app(code, message)
}

fn bad(message: impl Into<String>) -> AppError {
    fail("bad_request", message)
}

// TS: whatChanged.ts:765-771 productNamed: a product the project links, by its id, address or name.
// One it does not link is passed on as named, for linkFor to refuse.
pub(crate) fn product_named(links: &[Value], reference: &str) -> String {
    let want = js_trim(reference).to_lowercase();
    let text = |l: &Value, k: &str| l.get(k).and_then(Value::as_str).map(str::to_owned);
    let hit = links
        .iter()
        .find(|l| text(l, "productId").as_deref() == Some(reference))
        .or_else(|| links.iter().find(|l| text(l, "slug").as_deref() == Some(want.as_str())))
        .or_else(|| links.iter().find(|l| text(l, "name").is_some_and(|n| n.to_lowercase() == want)));
    hit.and_then(|l| text(l, "productId")).unwrap_or_else(|| reference.to_owned())
}

/// What an agent's Releases call names (TS agentTarget's answer).
struct Target {
    project_id: String,
    issue_id: Option<String>,
    product_id: Option<String>,
}

// TS: whatChanged.ts:773-791 agentTarget: the project, issue and linked product an agent's Releases
// call names, as it may see them.
fn agent_target(
    ctx: &ActionCtx,
    by: &Caller,
    project: Option<&str>,
    issue: Option<&str>,
    product: Option<&str>,
) -> AppResult<Target> {
    ctx.query(|ctx, r| {
        let me = agent_member(ctx, r, Some(by))?
            .ok_or_else(|| AppError::Internal(anyhow::anyhow!("a caller with no agent")))?;
        let issue = match issue {
            Some(i) => Some(issue_for(r, &access(ctx, r, &me), &me, i)?),
            None => None,
        };
        let project = match project {
            Some(p) => project_for(ctx, r, &me, Some(p))?,
            None => match &issue {
                Some(i) => r.get(Table::Projects, str_of(i, "projectId"))?,
                None => None,
            },
        };
        let Some(project) = project else { return Err(bad("Name the project: its name, key or id")) };
        if let Some(i) = &issue {
            if str_of(i, "projectId") != str_of(&project, "_id") {
                return Err(bad(format!("That issue is not in {}", str_of(&project, "name"))));
            }
        }
        Ok(Target {
            project_id: str_of(&project, "_id").to_owned(),
            issue_id: issue.map(|i| str_of(&i, "_id").to_owned()),
            product_id: product.map(|p| product_named(links_of(&project), p)),
        })
    })
}

// TS: whatChanged.ts:793-799 text: text an agent's call gives, refused as the app would refuse it
// rather than cut.
fn text<'a>(a: &'a Map<String, Value>, k: &str, max: usize) -> AppResult<Option<&'a str>> {
    match a.get(k) {
        None => Ok(None),
        Some(Value::String(x)) if !js_trim(x).is_empty() && js_len(x) <= max => Ok(Some(x)),
        Some(_) => Err(bad(format!("{k} must be text of at most {max} characters"))),
    }
}

// TS: whatChanged.ts:801-806 answered: what what changed? answered, or its refusal in our words.
fn answered(res: Value) -> AppResult<Value> {
    if res.get("ok") == Some(&Value::Bool(true)) {
        return Ok(res.get("data").cloned().unwrap_or(Value::Null));
    }
    let error = res.get("error");
    let code = match error.and_then(|e| e.get("code")).and_then(Value::as_str) {
        Some("not_found") => "not_found",
        Some("unauthorized" | "forbidden") => "forbidden",
        _ => "bad_request",
    };
    let message = match error.and_then(|e| e.get("message")) {
        None | Some(Value::Null) => "no reason given".to_owned(),
        Some(m) => js_string(m),
    };
    Err(fail(code, format!("what changed?: {message}")))
}

// TS: whatChanged.ts:809 rows: the objects in a list.
fn rows(x: Option<&Value>) -> Vec<&Value> {
    match x {
        Some(Value::Array(a)) => a.iter().filter(|y| y.is_object() || y.is_array()).collect(),
        _ => Vec::new(),
    }
}

/// `{ k: row.k, ... }` for the fields that are there, as JSON.stringify leaves out undefined.
fn picked(row: &Value, keys: &[&str]) -> Map<String, Value> {
    keys.iter().filter_map(|k| row.get(*k).map(|v| ((*k).to_owned(), v.clone()))).collect()
}

/// `x ?? y`: `x` unless it is null or not there.
fn given(x: Option<&Value>) -> Option<&Value> {
    x.filter(|v| !v.is_null())
}

// TS: whatChanged.ts:812-825 draftsOf: the changes not yet released and the releases not yet
// published, from a product's workspace.get.
fn drafts_of(data: &Value) -> AppResult<Value> {
    let changes: Vec<Value> = rows(data.get("entries"))
        .into_iter()
        .filter(|e| e.get("state").and_then(Value::as_str) != Some("released"))
        .take(200)
        .map(|e| {
            let mut out = picked(e, &["id", "title", "kind", "state"]);
            let sources: Vec<Value> = rows(e.get("sources"))
                .into_iter()
                .map(|x| {
                    given(x.get("label"))
                        .or_else(|| given(x.get("url")))
                        .or(x.get("type"))
                        .cloned()
                        .unwrap_or(Value::Null)
                })
                .collect();
            out.insert("sources".into(), json!(sources));
            Value::Object(out)
        })
        .collect();
    let mut releases = Vec::new();
    for r in rows(data.get("releases"))
        .into_iter()
        .filter(|r| r.get("state").and_then(Value::as_str) != Some("published"))
        .take(50)
    {
        let mut out = picked(r, &["id", "title", "version", "kind", "state"]);
        out.insert("changes".into(), json!(r.get("entryIds").and_then(Value::as_array).map_or(0, Vec::len)));
        // `new Date(x).toISOString()` for a number, which throws for one past the dates JavaScript has.
        if let Some(at) = r.get("updatedAt").and_then(Value::as_f64) {
            let iso = to_iso_string(at).ok_or_else(|| AppError::Internal(anyhow::anyhow!("Invalid time value")))?;
            out.insert("updated".into(), json!(iso));
        }
        releases.push(Value::Object(out));
    }
    Ok(json!({ "changes": changes, "releases": releases }))
}

// TS: whatChanged.ts:830-861 agentCall
pub(crate) fn agent_call(ctx: &ActionCtx, by: &Caller, action: &str, args: &Value) -> AppResult<Value> {
    let empty = Map::new();
    let a = args.as_object().unwrap_or(&empty);
    let project = text(a, "project", 200)?;
    let product = text(a, "product", 200)?;
    if action == "release_capture" {
        let issue = text(a, "issue", 200)?.ok_or_else(|| bad("Name the issue: its key, like KOB-3, or its id"))?;
        let t = agent_target(ctx, by, project, Some(issue), product)?;
        let issue_id = t.issue_id.as_deref().unwrap_or_default();
        let entry = issue_capture(ctx, &t.project_id, issue_id, Some(by))?;
        let operation = Operation::for_agent((&t.project_id, &t.product_id, "captureIssue", &t.issue_id))?;
        return answered(dispatch(
            ctx,
            &t.project_id,
            t.product_id.as_deref(),
            "entry.create",
            &entry,
            Some(by),
            Some(operation),
        )?);
    }
    let Some(project) = project else { return Err(bad("Name the project: its name, key or id")) };
    if action == "release_products" {
        let t = agent_target(ctx, by, Some(project), None, None)?;
        return products_for(ctx, &t.project_id, Some(by));
    }
    if action == "release_enable" {
        let t = agent_target(ctx, by, Some(project), None, None)?;
        let workspace = text(a, "workspace", 200)?
            .ok_or_else(|| bad("Name the what changed? workspace: its id from release_products"))?;
        let slug = text(a, "slug", 100)?;
        let name = text(a, "name", 200)?;
        let timezone = text(a, "timezone", 100)?;
        let owned = |s: Option<&str>| s.map(str::to_owned);
        let enable = EnableArgs {
            project_id: t.project_id,
            workspace_id: workspace.to_owned(),
            product_id: owned(product),
            slug: owned(slug),
            name: owned(name),
            timezone: owned(timezone),
            operation_id: None,
        };
        let made = enable_for(ctx, &enable, Some(by))?;
        let mut out = json!({ "product": made["productId"], "slug": made["slug"], "url": made["publicUrl"] });
        if made.get("notice").is_some_and(|n| !n.is_null()) {
            out["notice"] = made["notice"].clone();
        }
        return Ok(out);
    }
    let t = agent_target(ctx, by, Some(project), None, product)?;
    if action == "release_unlink" {
        return unlink_for(ctx, &t.project_id, t.product_id.as_deref(), Some(by));
    }
    if action == "release_drafts" {
        let read = dispatch(ctx, &t.project_id, t.product_id.as_deref(), "workspace.get", &json!({}), Some(by), None)?;
        return drafts_of(&answered(read)?);
    }
    Err(bad("Unknown Releases tool"))
}

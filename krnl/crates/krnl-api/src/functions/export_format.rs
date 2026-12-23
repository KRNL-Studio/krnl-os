//! The server-used formatting in hub/shared/exportFormat.ts. ZIP/README/download formatting is client-only.
use super::{
    js::{js_trim, truthy},
    str_of,
};
use krnl_core::{AppError, AppResult};
use krnl_store::Doc;
use serde_json::{json, Value};

// TS: hub/shared/exportFormat.ts:24.
pub(crate) fn slug(text: &str) -> String {
    let plain = icu_normalizer::DecomposingNormalizerBorrowed::new_nfkd().normalize(text);
    let clean: String = plain.chars().filter(|c| !(('\u{300}'..='\u{36f}').contains(c))).collect();
    let mut out = String::new();
    for c in clean.to_lowercase().chars() {
        if c.is_ascii_lowercase() || c.is_ascii_digit() {
            out.push(c);
        } else if !out.is_empty() && !out.ends_with('-') {
            out.push('-');
        }
    }
    out.truncate(out.len().min(60));
    let clean = out.trim_end_matches('-');
    if clean.is_empty() {
        "untitled".into()
    } else {
        clean.into()
    }
}
// TS: hub/shared/exportFormat.ts:37.
pub(crate) fn short_id(id: &str) -> String {
    id.chars().rev().take(8).collect::<String>().chars().rev().collect()
}
fn number(d: &Doc, field: &str) -> f64 {
    d.get(field).and_then(Value::as_f64).unwrap_or(f64::NAN)
}
fn iso(ms: f64) -> AppResult<String> {
    super::js::to_iso_string(ms).ok_or_else(|| AppError::Internal(anyhow::anyhow!("Invalid time value")))
}
// TS: hub/shared/exportFormat.ts:55.
pub(crate) fn stamp(ms: f64) -> AppResult<String> {
    if !ms.is_finite() || ms.abs() > 8.64e15 {
        return Ok("NaN-NaN-NaN NaN:NaN UTC".into());
    }
    let ms = ms.trunc() as i64;
    let (y, m, d) = super::js::civil_date(ms.div_euclid(86_400_000));
    let time = ms.rem_euclid(86_400_000);
    Ok(format!("{y}-{m:02}-{d:02} {:02}:{:02} UTC", time / 3_600_000, time / 60_000 % 60))
}
pub(crate) fn required_text<'a>(d: &'a Doc, field: &str) -> AppResult<&'a str> {
    d.get(field)
        .and_then(Value::as_str)
        .ok_or_else(|| AppError::Internal(anyhow::anyhow!("Export row has no string {field}")))
}

// TS: hub/shared/exportFormat.ts:64.
fn front(fields: Vec<(&str, Option<Value>)>) -> String {
    let lines: Vec<_> = fields
        .into_iter()
        .filter_map(|(k, v)| {
            let v = v?;
            if v == json!("") || v.as_array().is_some_and(|a| a.is_empty()) {
                return None;
            }
            let text = match v {
                Value::Array(a) => format!("[{}]", a.iter().map(Value::to_string).collect::<Vec<_>>().join(", ")),
                _ => v.to_string(),
            };
            Some(format!("{k}: {text}"))
        })
        .collect();
    format!("---\n{}\n---\n", lines.join("\n"))
}
// TS: hub/shared/exportFormat.ts:84.
pub(crate) fn doc_file(
    d: &Doc,
    project: Option<String>,
    folder: Option<String>,
    updated_by: String,
) -> AppResult<Value> {
    let title = required_text(d, "title")?;
    let head = front(vec![
        ("title", d.get("title").cloned()),
        ("id", d.get("_id").cloned()),
        ("project", project.as_ref().map(|s| json!(s))),
        ("folder", folder.map(|s| json!(s))),
        ("type", d.get("docType").cloned()),
        ("status", d.get("status").cloned()),
        ("tags", d.get("tags").cloned()),
        ("updated", Some(json!(iso(number(d, "updatedAt"))?))),
        ("updatedBy", Some(json!(updated_by))),
        ("archived", truthy(d.get("archived")).then_some(Value::Bool(true))),
    ]);
    let body = js_trim(required_text(d, "markdown")?);
    let heading = if js_trim(body.split('\n').next().unwrap_or_default()) == format!("# {}", js_trim(title)) {
        String::new()
    } else {
        format!("# {}\n\n", if js_trim(title).is_empty() { "Untitled" } else { js_trim(title) })
    };
    Ok(
        json!({"path":format!("docs/{}/{}-{}.md",project.as_deref().unwrap_or("workspace"),slug(title),short_id(str_of(d,"_id"))),"text":format!("{head}\n{heading}{body}\n")}),
    )
}
pub(crate) struct IssueMeta {
    pub key: String,
    pub project: Option<Value>,
    pub assignee: Option<Value>,
    pub creator: String,
    pub comments: Vec<(String, f64, String, String)>,
    pub more: bool,
}
// TS: hub/shared/exportFormat.ts:121.
pub(crate) fn issue_file(i: &Doc, m: IssueMeta) -> AppResult<Value> {
    let priority = number(i, "priority");
    let p = if priority >= 0.0 && priority.fract() == 0.0 {
        ["None", "Urgent", "High", "Medium", "Low"].get(priority as usize).map(|s| s.to_string())
    } else {
        None
    }
    .unwrap_or_else(|| super::database_shared::js_string(i.get("priority")));
    let head = front(vec![
        ("key", Some(json!(m.key))),
        ("id", i.get("_id").cloned()),
        ("project", m.project),
        ("status", i.get("status").cloned()),
        ("priority", Some(json!(p))),
        ("assignee", m.assignee),
        ("creator", Some(json!(m.creator))),
        ("labels", i.get("labels").cloned()),
        ("due", i.get("dueDate").cloned()),
        (
            "created",
            Some(json!(iso(i.get("createdAt").and_then(Value::as_f64).unwrap_or_else(|| number(i, "_creationTime")))?)),
        ),
        ("completed", if truthy(i.get("completedAt")) { Some(json!(iso(number(i, "completedAt"))?)) } else { None }),
    ]);
    let activity = m
        .comments
        .iter()
        .map(|(author, at, kind, body)| {
            Ok(if kind == "comment" {
                format!("**{author}** commented on {}\n\n{}\n", stamp(*at)?, js_trim(body))
            } else {
                format!("*{author}, {}: {}*\n", stamp(*at)?, js_trim(body))
            })
        })
        .collect::<AppResult<Vec<_>>>()?;
    let more =
        if m.more { "\nThere is more activity than fits here. It is all in tables/issueActivity.json.\n" } else { "" };
    let tail =
        if activity.is_empty() { String::new() } else { format!("\n## Activity\n\n{}{more}", activity.join("\n")) };
    Ok(
        json!({"path":format!("issues/{}.md",m.key),"text":format!("{head}\n# {} {}\n\n{}\n{tail}",m.key,js_trim(required_text(i,"title")?),js_trim(str_of(i,"description")))}),
    )
}
// TS: hub/shared/exportFormat.ts:172.
pub(crate) fn message_block(m: &Doc, author: String, dir: String, reply: Option<(String, f64)>) -> AppResult<Value> {
    let at = m.get("createdAt").and_then(Value::as_f64).unwrap_or_else(|| number(m, "_creationTime"));
    let month = iso(at)?.chars().take(7).collect::<String>();
    let kind = if str_of(m, "kind") == "note" { String::new() } else { format!(" · {}", str_of(m, "kind")) };
    let (prefix, to) = match reply {
        Some((name, at)) => ("↳ ", format!(" · replying to {name}, {}", stamp(at)?)),
        None => ("", String::new()),
    };
    Ok(
        json!({"path":format!("channels/{dir}/{month}.md"),"text":format!("{prefix}**{author}** · {}{kind}{to}\n\n{}\n\n",stamp(at)?,js_trim(required_text(m,"body")?))}),
    )
}

//! The public form page. TS: hub/shared/databaseFormHtml.ts, including its static CSS.
use serde_json::{Map, Value};

use super::js::truthy;

pub(super) const TURNSTILE_ORIGIN: &str = "https://challenges.cloudflare.com";
pub(crate) const FORM_BODY_LIMIT: usize = 256 * 1024;
const FORM_TEXT_LIMIT: usize = 20_000;
// TS: hub/shared/databaseFormHtml.ts:29.
pub(super) const FORM_ANSWER_PREFIX: &str = "answer.";
pub(super) const FORM_ENCODED_LIMIT: usize = FORM_BODY_LIMIT + 100 * 200 * FORM_ANSWER_PREFIX.len();

pub(super) struct Feedback {
    pub answers: Map<String, Value>,
    pub errors: Map<String, Value>,
    pub notice: Option<String>,
}

fn escape(value: &str) -> String {
    value
        .chars()
        .map(|c| match c {
            '&' => "&amp;".into(),
            '<' => "&lt;".into(),
            '>' => "&gt;".into(),
            '"' => "&quot;".into(),
            '\'' => "&#39;".into(),
            c => c.to_string(),
        })
        .collect()
}

// TS: hub/shared/databaseFormHtml.ts:35 answerText. Maps own JSON keys, without prototype lookups.
fn answer_text(value: Option<&Value>) -> String {
    match value {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(s)) => s.clone(),
        Some(v @ Value::Object(_)) => {
            v.get("start").and_then(Value::as_str).map(str::to_owned).unwrap_or_else(|| krnl_mcp::js_text(v))
        }
        Some(v) => krnl_mcp::js_text(v),
    }
}

fn text<'a>(value: &'a Value, key: &str) -> &'a str {
    value.get(key).and_then(Value::as_str).unwrap_or_default()
}

// TS: hub/shared/databaseFormHtml.ts:46 formHtml.
pub(super) fn form_html(
    form: Option<&Value>,
    token: &str,
    submitted: bool,
    feedback: Option<&Feedback>,
    site_key: Option<&str>,
) -> String {
    let title = form.map(|f| text(f, "name")).unwrap_or("Form unavailable");
    let site_key = site_key.filter(|k| !k.is_empty());
    let body = match form {
        None => "<p>This form is no longer available.</p>".to_owned(),
        Some(f) if submitted => format!("<p role=\"status\">{}</p>", escape(text(f, "thankYou"))),
        Some(form) => {
            let mut body = feedback
                .map(|f| {
                    format!(
                        "<p role=\"alert\" class=\"error\">{}</p>",
                        escape(f.notice.as_deref().unwrap_or("Please check the marked answers and try again."))
                    )
                })
                .unwrap_or_default();
            body.push_str(&format!("<form method=\"post\" action=\"/api/forms/{}?answers=1\">\n    ", escape(token)));
            for (i, f) in form.get("fields").and_then(Value::as_array).into_iter().flatten().enumerate() {
                let id = format!("f{i}");
                let property_id = text(f, "propertyId");
                let error = feedback.and_then(|f| f.errors.get(property_id)).filter(|v| truthy(Some(v)));
                let raw = feedback.and_then(|f| f.answers.get(property_id));
                let value = answer_text(raw);
                let selected: Vec<String> = match raw {
                    Some(Value::Array(a)) => a.iter().map(|v| answer_text(Some(v))).collect(),
                    other => vec![answer_text(other)],
                };
                let help = text(f, "help");
                let described =
                    [(!help.is_empty()).then(|| format!("{id}-help")), error.map(|_| format!("{id}-error"))]
                        .into_iter()
                        .flatten()
                        .collect::<Vec<_>>()
                        .join(" ");
                let mut attrs = format!("id=\"{id}\" name=\"{FORM_ANSWER_PREFIX}{}\"", escape(property_id));
                if truthy(f.get("required")) {
                    attrs.push_str(" required");
                }
                if error.is_some() {
                    attrs.push_str(" aria-invalid=\"true\"");
                }
                if !described.is_empty() {
                    attrs.push_str(&format!(" aria-describedby=\"{described}\""));
                }
                let kind = text(f, "type");
                let input = match kind {
                    "text" => format!(
                        "<textarea {attrs} maxlength=\"{FORM_TEXT_LIMIT}\" rows=\"4\">{}</textarea>",
                        escape(&value)
                    ),
                    "select" | "status" | "multi_select" => {
                        let options: Vec<&Value> =
                            f.get("options").and_then(Value::as_array).into_iter().flatten().collect();
                        let mut choices = String::new();
                        for v in selected
                            .iter()
                            .filter(|v| !v.is_empty() && !options.iter().any(|o| text(o, "id") == v.as_str()))
                        {
                            choices.push_str(&format!(
                                "<option value=\"{}\" selected disabled>Previous choice (unavailable)</option>",
                                escape(v)
                            ));
                        }
                        for o in options {
                            choices.push_str(&format!(
                                "<option value=\"{}\"{}>{}</option>",
                                escape(text(o, "id")),
                                if selected.iter().any(|v| v == text(o, "id")) { " selected" } else { "" },
                                escape(text(o, "name"))
                            ));
                        }
                        format!(
                            "<select {attrs}{}>{}{choices}</select>",
                            if kind == "multi_select" { " multiple" } else { "" },
                            if kind == "multi_select" { "" } else { "<option value=\"\">Choose…</option>" }
                        )
                    }
                    _ => {
                        let input_type = if error.is_some() && matches!(kind, "number" | "date") {
                            "text"
                        } else {
                            match kind {
                                "number" => "number",
                                "checkbox" => "checkbox",
                                "date" => "date",
                                "email" => "email",
                                "url" => "url",
                                "phone" => "tel",
                                _ => "text",
                            }
                        };
                        let more = if kind == "checkbox" {
                            format!(
                                " value=\"true\"{}",
                                if raw == Some(&Value::Bool(true)) || raw == Some(&Value::String("true".into())) {
                                    " checked"
                                } else {
                                    ""
                                }
                            )
                        } else {
                            let mut more = format!(" value=\"{}\"", escape(&value));
                            if input_type == "number" {
                                more.push_str(" step=\"any\"");
                                for key in ["min", "max"] {
                                    if let Some(v) = f.get(key) {
                                        more.push_str(&format!(" {key}=\"{}\"", krnl_mcp::js_text(v)));
                                    }
                                }
                            } else {
                                more.push_str(" maxlength=\"2000\"");
                            }
                            more
                        };
                        format!("<input {attrs} type=\"{input_type}\"{more}>")
                    }
                };
                body.push_str(&format!(
                    "<div class=\"field\"><label for=\"{id}\">{}{}</label>{input}{}{}</div>",
                    escape(text(f, "label")),
                    if truthy(f.get("required")) { "<span aria-hidden=\"true\"> *</span>" } else { "" },
                    if help.is_empty() {
                        String::new()
                    } else {
                        format!("<p id=\"{id}-help\" class=\"help\">{}</p>", escape(help))
                    },
                    error
                        .map(|v| format!("<p id=\"{id}-error\" class=\"error\">{}</p>", escape(&answer_text(Some(v)))))
                        .unwrap_or_default()
                ));
            }
            body.push_str("\n    <div class=\"trap\" aria-hidden=\"true\"><label for=\"contact\">Leave this empty</label><input id=\"contact\" name=\"_atlas_contact\" tabindex=\"-1\" autocomplete=\"off\"></div>\n    ");
            if let Some(key) = site_key {
                body.push_str(&format!("<div class=\"field\"><div class=\"cf-turnstile\" data-sitekey=\"{}\"></div><noscript><p class=\"help\">Turn on JavaScript to complete the check.</p></noscript></div>",escape(key)));
            }
            body.push_str("\n    <button type=\"submit\">Submit</button></form>");
            body
        }
    };
    let script = site_key
        .map(|_| format!("<script src=\"{TURNSTILE_ORIGIN}/turnstile/v0/api.js\" async defer></script>"))
        .unwrap_or_default();
    format!("<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><meta name=\"robots\" content=\"noindex,nofollow\"><title>{} · KRNL OS</title>{script}<style>{STYLE}</style></head><body><main><div class=\"brand\">KRNL OS</div><h1>{}</h1>{body}</main></body></html>",escape(title),escape(title))
}

const STYLE: &str = r#"
    :root{color-scheme:light dark;font-family:system-ui,sans-serif;background:#faf9f7;color:#252420}*{box-sizing:border-box}body{margin:0;padding:24px 16px}main{max-width:600px;margin:32px auto;background:#fff;border:1px solid #e5e3de;border-radius:14px;padding:clamp(20px,5vw,40px)}h1{font-size:26px;line-height:1.3;margin:0 0 24px;overflow-wrap:anywhere}.brand{font-size:13px;color:#696761;letter-spacing:.08em;margin-bottom:20px}.field{margin-bottom:20px}label{display:block;font-size:15px;font-weight:600;margin-bottom:8px}input,textarea,select{width:100%;font:inherit;background:transparent;color:inherit;border:1px solid #bcb9b1;border-radius:6px;padding:10px}input[type=checkbox]{width:22px;height:22px}input:focus,textarea:focus,select:focus,button:focus-visible{outline:3px solid #ada5ff;outline-offset:2px}.help{font-size:13px;color:#696761;margin:7px 0}.error{color:#9c3030;font-size:14px;overflow-wrap:anywhere}[aria-invalid=true]{border-color:#9c3030}.trap{position:absolute;left:-10000px;width:1px;height:1px;overflow:hidden}button{font:inherit;font-weight:600;padding:12px 24px;border:0;border-radius:6px;color:#fff;background:#5b4bff;cursor:pointer}@media(prefers-color-scheme:dark){:root{background:#171716;color:#f3f2ee}button{background:#6b5bff}main{background:#232321;border-color:#44443f}.brand,.help{color:#bcb9b1}.error{color:#ffb4a2}[aria-invalid=true]{border-color:#ffb4a2}}@media(max-width:480px){main{margin:8px auto}button{width:100%}}
  "#;

#[cfg(test)]
mod tests;

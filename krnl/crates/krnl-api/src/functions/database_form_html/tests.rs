use super::*;

/// Each case, with what hub/shared/databaseFormHtml.ts renders for it. The TS side of the same file is
/// checked by krnl/tools/side-by-side/tests/formHtml.test.mjs, so a change to either renderer fails a test.
const SOURCE_HTML: &str = include_str!("source_html.json");

// TS: hub/convex/databaseForms.test.ts:137,259,425,648,688; shared/databaseFormHtml.ts:29-108. Every widget,
// feedback and the unavailable and thank-you pages, byte for byte as the TS renders the same case.
#[test]
fn all_widgets_feedback_and_static_html_match_the_typescript_source() {
    let entries: Vec<Value> = serde_json::from_str(SOURCE_HTML).unwrap();
    assert_eq!(entries.len(), 12);
    for (i, entry) in entries.iter().enumerate() {
        let case = &entry["case"];
        let feedback = case.get("feedback").map(|f| Feedback {
            answers: f["answers"].as_object().unwrap().clone(),
            errors: f["errors"].as_object().unwrap().clone(),
            notice: f.get("notice").and_then(Value::as_str).map(str::to_owned),
        });
        let actual = form_html(
            case.get("form").filter(|v| !v.is_null()),
            case["token"].as_str().unwrap(),
            case.get("submitted").and_then(Value::as_bool).unwrap_or(false),
            feedback.as_ref(),
            case.get("siteKey").and_then(Value::as_str),
        );
        assert_eq!(actual, entry["html"].as_str().unwrap(), "source HTML case {i}");
    }
}

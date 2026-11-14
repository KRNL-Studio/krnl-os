use super::*;
use serde_json::json;
use std::io::Write;
use std::process::{Command, Stdio};

// TS: hub/convex/databaseForms.test.ts:137,259,425,648,688; shared/databaseFormHtml.ts:30-118.
// Byte-for-byte oracle against the real TS renderer, using Node's installed TypeScript stripping.
// No hosted runtime, credentials, dependencies, server or shared harness is used.
#[test]
#[ignore = "source HTML oracle requires Node with TypeScript stripping; run explicitly"]
fn all_widgets_feedback_and_static_html_match_the_typescript_source() {
    let types = [
        "title",
        "text",
        "number",
        "checkbox",
        "date",
        "email",
        "url",
        "phone",
        "select",
        "status",
        "multi_select",
        "future",
        "__proto__",
        "constructor",
        "toString",
    ];
    let form = json!({"name":"<Contact> & \"'","thankYou":"Thanks <you> & \"'","fields":types.iter().map(|kind|json!({
        "propertyId":kind,"label":format!("<Question {kind}>"),"help":format!("Help & {kind}"),"required":true,"type":if matches!(*kind,"__proto__"|"constructor"|"toString") {"title"} else {*kind},"min":-1.5,"max":100,
        "options":[{"id":"live&","name":"Live <option>"},{"id":"second","name":"Second"}]
    })).collect::<Vec<_>>()});
    let feedback = json!({"notice":"Please <retry> & \"'","answers":{
        "title":"A & B \"'","text":"</textarea><script>alert(1)</script>","number":"101","checkbox":true,"date":{"start":"2026-11-14","end":"2026-11-15"},
        "email":"bad","url":"https://example.com/?x=\"","phone":"call me","select":"gone\"","status":"live&","multi_select":["live&","gone<"],
        "future":{"z":1,"a":[true,false]},"__proto__":"own proto answer","constructor":"own constructor","toString":false
    },"errors":{"number":"Enter a number within the allowed range.","date":"Enter a valid date.","phone":"Bad <phone>","__proto__":"Own <error>"}});
    let mut cases = vec![
        json!({"form":null,"token":"","submitted":false}),
        json!({"form":null,"token":"","submitted":false,"siteKey":"site&\""}),
        json!({"form":form,"token":"opaque&\"'<>","submitted":false}),
        json!({"form":form,"token":"token","submitted":true}),
        json!({"form":form,"token":"token","submitted":false,"feedback":feedback}),
        json!({"form":form,"token":"token","submitted":false,"feedback":feedback,"siteKey":"site&\"<>'"}),
        json!({"form":{"name":"Empty","thankYou":"","fields":[]},"token":"token","submitted":false}),
    ];
    cases.push(json!({"form":form,"token":"token","feedback":{"answers":{},"errors":{}}}));
    for checkbox in [json!("true"), json!(false), json!("false"), Value::Null] {
        let mut f = feedback.clone();
        f["answers"]["checkbox"] = checkbox;
        cases.push(json!({"form":form,"token":"token","feedback":f}));
    }
    let source = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../hub/shared/databaseFormHtml.ts");
    let source = source.canonicalize().unwrap();
    let script="import fs from 'node:fs'; const {formHtml}=await import(process.argv[1]); const cases=JSON.parse(fs.readFileSync(0,'utf8')); process.stdout.write(JSON.stringify(cases.map(c=>formHtml(c.form,c.token,c.submitted??false,c.feedback,c.siteKey))));";
    let mut child = Command::new("node")
        .args(["--input-type=module", "-e", script])
        .arg(url::Url::from_file_path(source).unwrap().as_str())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("Node with TypeScript stripping is required for this source HTML oracle");
    child.stdin.take().unwrap().write_all(&serde_json::to_vec(&cases).unwrap()).unwrap();
    let output = child.wait_with_output().unwrap();
    assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
    let expected: Vec<String> = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(expected.len(), cases.len());
    for (i, (case, expected)) in cases.iter().zip(expected).enumerate() {
        let feedback = case.get("feedback").map(|f| Feedback {
            answers: f["answers"].as_object().unwrap().clone(),
            errors: f["errors"].as_object().unwrap().clone(),
            notice: f["notice"].as_str().map(str::to_owned),
        });
        let actual = form_html(
            case.get("form").filter(|v| !v.is_null()),
            case["token"].as_str().unwrap(),
            case["submitted"].as_bool().unwrap_or(false),
            feedback.as_ref(),
            case["siteKey"].as_str(),
        );
        assert_eq!(actual, expected, "source HTML case {i}");
    }
    println!("HTML ORACLE: {} complete documents match real TypeScript byte for byte", cases.len());
}

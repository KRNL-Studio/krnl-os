//! krnl-docs' steps against today's. `tests/fixtures/steps.json` is what transformSteps
//! (hub/convex/prosemirror.ts:208, on prosemirror-model 1.25.12 and prosemirror-transform 1.12.1)
//! gives for step sequences made from the document corpus: by today's Transform helpers, changed at
//! random, and written to be broken or hostile. It is made by `krnl/tools/docs-oracle/gen-steps.ts`.

use std::collections::BTreeMap;

use krnl_core::AppError;
use krnl_docs::document::parse_document;
use krnl_docs::guards::transform_steps;
use serde_json::Value;

fn fixtures() -> Value {
    serde_json::from_str(include_str!("../fixtures/steps.json")).unwrap()
}

fn message(e: AppError) -> String {
    match e {
        AppError::App { message, .. } => message,
        other => format!("not an app error: {other}"),
    }
}

/// What krnl-docs refuses that today accepts (KOB-300), as gen-steps.ts marks each case today accepts:
/// - `surrogate`: text cut through a surrogate pair, or a step holding half of one, which a Rust
///   string cannot hold;
/// - `fractional`: a position or open depth that is not a whole number below 2^53;
/// - `infinite`: a number past the largest double, which JSON.parse reads as Infinity;
/// - `nesting`: a step, or the page it makes, nesting deeper than `MAX_STORED_JSON_DEPTH` levels of JSON;
/// - `deep`: a page nested deeper than `MAX_STEPS_DOC_NESTING` on the way;
/// - `large`: a page larger than `MAX_STEPS_DOC_SIZE` on the way.
const REFUSED: [&str; 6] = ["surrogate", "fractional", "infinite", "nesting", "deep", "large"];

/// The steps of a case, written out or made from runs of one step (for the cases that need
/// megabytes of them).
fn steps(case: &Value) -> Vec<String> {
    if let Some(steps) = case.get("steps") {
        return steps.as_array().unwrap().iter().map(|s| s.as_str().unwrap().to_owned()).collect();
    }
    let mut steps = Vec::new();
    for run in case["stepsGen"].as_array().unwrap() {
        let fill = run["fill"].as_str().unwrap().repeat(run["fillTimes"].as_u64().unwrap() as usize);
        let step = format!("{}{fill}{}", run["prefix"].as_str().unwrap(), run["suffix"].as_str().unwrap());
        steps.extend(std::iter::repeat_n(step, run["times"].as_u64().unwrap() as usize));
    }
    steps
}

/// Every case is checked and every difference listed, so one run shows the whole picture.
fn report(failures: Vec<String>, checked: usize) {
    if !failures.is_empty() {
        let shown: Vec<&str> = failures.iter().take(25).map(String::as_str).collect();
        panic!("{} of {checked} differ:\n\n{}", failures.len(), shown.join("\n\n"));
    }
}

fn replay() {
    let all = fixtures();
    let documents: Vec<_> = all["documents"]
        .as_array()
        .unwrap()
        .iter()
        .map(|d| parse_document(d["content"].as_str().unwrap()).unwrap())
        .collect();
    let cases = all["cases"].as_array().unwrap();
    let mut failures = Vec::new();
    let mut deviations: BTreeMap<String, usize> = BTreeMap::new();
    for case in cases {
        let name = case["name"].as_str().unwrap();
        let live = &documents[case["doc"].as_u64().unwrap() as usize];
        let got = transform_steps(live, &steps(case)).map(|doc| doc.to_json_string()).map_err(message);
        let kinds: Vec<&str> = case
            .get("deviation")
            .map_or(vec![], |d| d.as_array().unwrap().iter().map(|k| k.as_str().unwrap()).collect());
        for kind in &kinds {
            *deviations.entry(kind.to_string()).or_default() += 1;
        }
        let want = match (case.get("result"), case.get("error")) {
            (Some(_), _) if kinds.iter().any(|k| REFUSED.contains(k)) => Err("Invalid document steps".to_owned()),
            (Some(result), _) => Ok(result.as_str().unwrap().to_owned()),
            (_, Some(error)) => Err(error.as_str().unwrap().to_owned()),
            _ => panic!("{name}: neither a result nor an error"),
        };
        let same = match (&got, &want) {
            // An object inside an attribute keeps its keys sorted here (serde_json's map), in the
            // order they were written today; the documents are otherwise the same.
            (Ok(ours), Ok(theirs)) if kinds.contains(&"keyOrder") => {
                serde_json::from_str::<Value>(ours).unwrap() == serde_json::from_str::<Value>(theirs).unwrap()
            }
            _ => got == want,
        };
        if !same {
            let steps = case.get("steps").map_or("(made from runs)".to_owned(), Value::to_string);
            let steps: String = steps.chars().take(1500).collect();
            failures.push(format!("{name} (document {}): {steps}\n  ours   {got:?}\n  theirs {want:?}", case["doc"]));
        }
    }
    report(failures, cases.len());
    assert!(cases.len() > 3000, "only {} cases", cases.len());
    eprintln!("{} cases, today's deviations: {deviations:?}", cases.len());
}

#[test]
fn steps_make_todays_document_or_todays_refusal() {
    // A 2 MiB stack, as a tokio worker has, so no step needs more than the server gives it.
    let run = std::thread::Builder::new().stack_size(2 << 20).spawn(replay).unwrap();
    if let Err(panic) = run.join() {
        std::panic::resume_unwind(panic);
    }
}

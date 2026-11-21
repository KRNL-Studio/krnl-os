//! krnl-docs against today's code. `tests/fixtures/documents.json` is what hub/convex/lib/document.ts
//! (BlockNote 0.55, y-prosemirror 1.3.7) gives for a corpus of documents; it is made by
//! `krnl/tools/docs-oracle/gen-fixtures.ts`. Set KRNL_DOCS_YRS_OUT to a file path to also write
//! what yrs makes of each document, for `check-yrs.ts` to read back with y-prosemirror.

use base64::Engine;
use krnl_core::AppError;
use krnl_docs::document::{blocks_node, document_blocks, parse_document};
use krnl_docs::yjs::{Mapping, YDoc};
use serde_json::{json, Value};

fn fixtures() -> Value {
    serde_json::from_str(include_str!("fixtures/documents.json")).unwrap()
}

fn message(e: AppError) -> String {
    match e {
        AppError::App { message, .. } => message,
        other => format!("not an app error: {other}"),
    }
}

fn b64(s: &str) -> Vec<u8> {
    base64::engine::general_purpose::STANDARD.decode(s).unwrap()
}

#[test]
fn blocks_become_todays_document_or_todays_refusal() {
    let all = fixtures();
    let cases = all["cases"].as_array().unwrap();
    let mut checked = 0;
    for case in cases {
        let name = case["name"].as_str().unwrap();
        match blocks_node(&case["blocks"]) {
            Ok(doc) => {
                assert!(case["error"].is_null(), "{name}: today refuses with {}", case["error"]);
                let mut pm = doc.to_json_string();
                let mut blocks = Value::Array(document_blocks(&doc).unwrap());
                if case["blocks"] == json!([]) {
                    // An empty document gets one paragraph with a fresh random id, here as today.
                    let ours = blocks[0]["id"].as_str().unwrap().to_owned();
                    let theirs = case["blocksOut"][0]["id"].as_str().unwrap();
                    assert_eq!(uuid::Uuid::parse_str(&ours).unwrap().get_version_num(), 4, "{name}: id");
                    pm = pm.replace(&ours, theirs);
                    blocks[0]["id"] = json!(theirs);
                }
                assert_eq!(pm, case["pmString"].as_str().unwrap(), "{name}: document");
                assert_eq!(blocks, case["blocksOut"], "{name}: blocks read back");
            }
            Err(e) => assert_eq!(Some(message(e).as_str()), case["error"].as_str(), "{name}: refusal"),
        }
        checked += 1;
    }
    assert_eq!(checked, 31);
}

#[test]
fn stored_content_parses_as_today() {
    let all = fixtures();
    for case in all["parses"].as_array().unwrap() {
        let name = case["name"].as_str().unwrap();
        match parse_document(case["content"].as_str().unwrap()) {
            Ok(doc) => assert_eq!(doc.to_json(), case["pm"], "{name}"),
            Err(e) => assert_eq!(Some(message(e).as_str()), case["error"].as_str(), "{name}"),
        }
    }
}

/// yrs writes each document exactly as y-prosemirror does, reads it back unchanged, and reads
/// what y-prosemirror wrote unchanged.
#[test]
fn documents_round_trip_through_yjs_in_y_prosemirrors_layout() {
    let all = fixtures();
    let mut out = serde_json::Map::new();
    let mut checked = 0;
    for case in all["cases"].as_array().unwrap() {
        if !case["error"].is_null() {
            continue;
        }
        let name = case["name"].as_str().unwrap();
        let pm = case["pmString"].as_str().unwrap();
        // The document as stored, as the fixture's Yjs was made from it; the empty document's
        // fresh random id is then today's too.
        let doc = parse_document(pm).unwrap();

        let ours = YDoc::new(1);
        ours.write(&doc, &mut Mapping::default());
        assert_eq!(ours.dump(), case["ydump"], "{name}: layout");
        let read = ours.read();
        assert!(read.repairs.is_empty(), "{name}: {:?}", read.repairs);
        assert_eq!(read.doc.to_json_string(), pm, "{name}: read back");

        let theirs = YDoc::load(2, &[&b64(case["yjs"].as_str().unwrap())]).unwrap();
        let read = theirs.read();
        assert!(read.repairs.is_empty(), "{name}: {:?}", read.repairs);
        assert_eq!(read.doc.to_json_string(), pm, "{name}: read from y-prosemirror");
        assert_eq!(theirs.dump(), case["ydump"], "{name}: their layout");

        // Writing the same document again changes nothing.
        let mut mapping = read.mapping;
        let before = theirs.state_vector();
        theirs.write(&read.doc, &mut mapping);
        assert_eq!(theirs.state_vector(), before, "{name}: rewrite was not a no-op");

        let state = base64::engine::general_purpose::STANDARD.encode(ours.state());
        out.insert(
            name.to_owned(),
            json!({ "update": state, "pm": pm, "ydump": case["ydump"], "markdown": case["markdown"] }),
        );
        checked += 1;
    }
    assert_eq!(checked, 24);
    if let Ok(path) = std::env::var("KRNL_DOCS_YRS_OUT") {
        std::fs::write(path, serde_json::to_string(&Value::Object(out)).unwrap()).unwrap();
    }
}

#[test]
fn a_legacy_yjs_page_reads_back_unchanged_and_writes_no_update() {
    // The fixture predates element marks and includes cells whose colwidth defaults to null.
    let all = fixtures();
    let case = all["cases"].as_array().unwrap().iter().find(|case| case["name"] == "table cells").unwrap();
    let update = b64(case["yjs"].as_str().unwrap());
    let y = YDoc::load(2, &[&update]).unwrap();
    let expected = case["pmString"].as_str().unwrap();
    let read = y.read();
    assert!(read.repairs.is_empty());
    assert_eq!(read.doc.to_json_string(), expected);
    assert_eq!(y.dump(), case["ydump"]);

    let before = y.state();
    let rewritten = y.write(&parse_document(expected).unwrap(), &mut Mapping::default());
    assert_eq!(rewritten, [0, 0]);
    assert_eq!(y.state(), before);
}

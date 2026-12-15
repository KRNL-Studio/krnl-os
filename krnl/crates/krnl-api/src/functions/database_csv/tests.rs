use super::*;

/// What today's `readCsv` and `inferredProperty` answered, from krnl/tools/database-oracle/csv.mts.
#[test]
fn reads_as_papaparse_and_the_hub_read() {
    let cases: Vec<Value> = serde_json::from_str(include_str!("cases.json")).unwrap();
    let mut mismatches = 0;
    for (i, case) in cases.iter().enumerate() {
        let expected = match case.get("error") {
            Some(e) => Err(e.as_str().unwrap().to_owned()),
            None => Ok(case["ok"].clone()),
        };
        let actual = match case["fn"].as_str().unwrap() {
            "readCsv" => read_csv(case["text"].as_str().unwrap())
                .map(|csv| json!({ "headers": csv.headers, "records": csv.records })),
            _ => {
                let cells: Vec<&str> = case["cells"].as_array().unwrap().iter().map(|c| c.as_str().unwrap()).collect();
                Ok(inferred_property("Column", &cells, "p_sheet_x"))
            }
        };
        if actual != expected {
            mismatches += 1;
            eprintln!("case {i} {case}: got {actual:?}");
        }
    }
    eprintln!("{} oracle cases, {mismatches} mismatches", cases.len());
    assert_eq!(mismatches, 0);
}

// TS: hub/tests/database-csv.test.ts:5, without the title the server never asks for.
#[test]
fn quoted_fields_indian_numbers_and_dates_are_read_and_inferred() {
    let csv = read_csv("Name,Quote,Email,Date\r\n\"Acme, Ltd\",\"₹1,25,000\",lead@acme.test,2026-10-08\r\n").unwrap();
    assert_eq!(csv.records, [["Acme, Ltd", "₹1,25,000", "lead@acme.test", "2026-10-08"]]);
    let types: Vec<Value> = (1..4)
        .map(|i| {
            let cells: Vec<&str> = csv.records.iter().map(|r| r[i].as_str()).collect();
            inferred_property(&csv.headers[i], &cells, &format!("p{i}"))["type"].clone()
        })
        .collect();
    assert_eq!(types, ["number", "email", "date"]);
}

// TS: hub/shared/databaseCsv.ts:35-37. Number and Date.parse have different grammars.
#[test]
fn column_inference_uses_javascript_number_and_date_grammars() {
    for (cell, ty) in [
        ("--1", "text"),
        ("+-1", "text"),
        ("-+1", "text"),
        ("++1", "text"),
        ("-1e-2", "number"),
        ("2026-11-20T12:34+0530", "date"),
        ("2026-11-20T12:34-0530", "date"),
        ("2026-11-20T12:34+05:30", "date"),
        ("2026-11-20T12:34+05", "text"),
    ] {
        assert_eq!(inferred_property("Column", &[cell], "p_sheet_x")["type"], ty, "{cell}");
    }
}

// TS: hub/tests/database-csv.test.ts:24
#[test]
fn duplicate_and_empty_headers_become_distinct_and_long_records_are_refused() {
    assert_eq!(read_csv("Name,Name,\nA,B,C").unwrap().headers, ["Name", "Name (2)", "Column 3"]);
    assert!(read_csv("Name\nA,B").err().unwrap().contains("more cells"));
}

/// The size limits, too large for the oracle's file.
#[test]
fn a_header_and_at_most_fifty_thousand_records() {
    let refused = "Use a header, at most 100 columns and 50,000 rows.";
    assert_eq!(read_csv(&format!("h\n{}", "x\n".repeat(50_001))).err().as_deref(), Some(refused));
    assert_eq!(read_csv(&format!("h\n{}", "x\n".repeat(50_000))).unwrap().records.len(), 50_000);
    assert_eq!(read_csv(&format!("{}a", "a,".repeat(100))).err().as_deref(), Some(refused));
}

// TS: hub/tests/database-csv.test.ts:42
#[test]
fn blank_person_tokens_never_match_a_carried_member_without_a_name() {
    let person = json!({"id":"person","name":"People","type":"person"});
    let mapping = [Some(&person)];
    let members = [json!({"id":"nameless"}), json!({"id":"known-id","name":"Known"})];
    let values = csv_values(&["Known,  ,nameless".into()], &mapping, &members).unwrap();
    assert_eq!(values["person"], json!(["known-id", "nameless"]));
    let values = csv_values(&[" , , ".into()], &mapping, &[json!({"id":"blank","name":""})]).unwrap();
    assert_eq!(values["person"], json!([]));
}

/// A long quoted line is read in linear time: each closing quote used to copy the rest of the line.
#[test]
fn a_long_line_of_quoted_cells_is_refused_quickly() {
    let refused = "Use a header, at most 100 columns and 50,000 rows.";
    let header = vec!["\"a,b\""; 200_000].join(",");
    let started = std::time::Instant::now();
    assert_eq!(read_csv(&format!("{header}\nx")).err().as_deref(), Some(refused));
    assert!(started.elapsed() < std::time::Duration::from_secs(20), "{:?}", started.elapsed());
}

/// Spaces between a closing quote and the delimiter are still skipped, a no-break space included.
#[test]
fn spaces_after_a_closing_quote_are_still_skipped() {
    let csv = read_csv("\"Name\"\u{a0} ,\"Age\"  \n\"Ann\" ,\"4\"").unwrap();
    assert_eq!(csv.headers, ["Name", "Age"]);
}

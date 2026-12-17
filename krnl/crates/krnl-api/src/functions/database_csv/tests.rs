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
                Ok(inferred_property(case["name"].as_str().unwrap(), &cells, "p_sheet_x"))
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

// TS: hub/shared/databaseCsv.ts inferredProperty. Signs and exponents are text; dates use Date.parse.
#[test]
fn signs_and_exponents_are_text_and_dates_use_date_parse() {
    for (cell, ty) in [
        ("--1", "text"),
        ("+-1", "text"),
        ("-+1", "text"),
        ("++1", "text"),
        ("-1e-2", "text"),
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

/// A long quoted line is read in linear time: each closing quote used to copy the rest of the line,
/// which made this line take many minutes. No clock is read: a slow run shows as a stuck test.
#[test]
fn a_long_line_of_quoted_cells_is_refused_quickly() {
    let refused = "Use a header, at most 100 columns and 50,000 rows.";
    let header = vec!["\"a,b\""; 200_000].join(",");
    assert_eq!(read_csv(&format!("{header}\nx")).err().as_deref(), Some(refused));
}

/// Spaces between a closing quote and the delimiter are still skipped, a no-break space included.
#[test]
fn spaces_after_a_closing_quote_are_still_skipped() {
    let csv = read_csv("\"Name\"\u{a0} ,\"Age\"  \n\"Ann\" ,\"4\"").unwrap();
    assert_eq!(csv.headers, ["Name", "Age"]);
}

/// The same table as hub/tests/database-csv.test.ts: the column rule written down above
/// `inferredProperty` in hub/shared/databaseCsv.ts. A phone number, a code with a leading zero or a
/// value that only looks numeric stays text.
#[test]
fn a_column_is_a_number_only_when_nothing_is_lost() {
    let none = Value::Null;
    for (cells, ty, settings) in [
        (vec!["+44 20 7946 0958"], "phone", none.clone()),
        (vec!["+44 20 7946 0958", "020 7946 0958", "(020) 7946-0958"], "phone", none.clone()),
        (vec!["007", "012"], "text", none.clone()),
        (vec!["0123456789"], "text", none.clone()),
        (vec!["1e5"], "text", none.clone()),
        (vec!["0x1F"], "text", none.clone()),
        (vec!["Infinity"], "text", none.clone()),
        (vec!["1,5"], "text", none.clone()),
        (vec!["7 000"], "text", none.clone()),
        (vec!["+5"], "text", none.clone()),
        (vec!["1234567890123456"], "text", none.clone()),
        (vec!["123456789012345"], "number", none.clone()),
        (vec!["1,200.50", "1200.50", "0", "-3", "0.25"], "number", none.clone()),
        (vec!["1,25,000", "12,34,567"], "number", none.clone()),
        (vec!["$4.50", "$1,200"], "number", json!({ "format": "currency", "currency": "$" })),
        (vec!["₹ 500", "₹1,25,000"], "number", json!({ "format": "currency", "currency": "₹" })),
        (vec!["$4.50", "6"], "number", none.clone()),
        (vec!["$4.50", "₹6"], "text", none.clone()),
        (vec!["50%", "12.5%"], "number", json!({ "format": "percent" })),
        (vec!["50%", "0.5"], "text", none.clone()),
        (vec!["", "  ", "12", ""], "number", none.clone()),
        (vec!["", " "], "text", none.clone()),
        (vec!["12", "15", "n/a"], "text", none.clone()),
        (vec!["2026-10-08", "2026-10-09T10:00"], "date", none.clone()),
        (vec!["20261008"], "number", none.clone()),
        (vec!["$0.0025", "$0.004"], "number", none.clone()),
        (vec!["12.5%", "1234567890123%"], "text", none.clone()),
        (vec!["2023-2024", "12-10-2026", "50000-60000"], "text", none.clone()),
        (vec!["020-7946-0958"], "phone", none.clone()),
        (vec!["+44 (0) 20 7946 0958 0958 0958 0958"], "text", none.clone()),
    ] {
        let property = inferred_property("Column", &cells, "p");
        assert_eq!(property["type"], ty, "{cells:?}");
        assert_eq!(property.get("settings").cloned().unwrap_or(Value::Null), settings, "{cells:?}");
    }
}

/// The same table as hub/tests/database-csv.test.ts: a word in a name ends at an underscore or where a lower-case
/// letter meets a capital, and only ASCII letters change case. `(?i)` folded the long s into an s, so
/// "whatſapp" was a phone name here and not in the TS.
#[test]
fn a_column_named_for_phone_numbers_reads_plain_digits_as_phone_numbers() {
    for (name, ty) in [
        ("Mobile", "phone"),
        ("WhatsApp number", "phone"),
        ("phone_number", "phone"),
        ("PhoneNumber", "phone"),
        ("mobile_no", "phone"),
        ("homePhone", "phone"),
        ("TEL", "phone"),
        ("Téléphone", "phone"),
        ("Phone2", "phone"),
        ("Phones", "phone"),
        ("MOBILES", "phone"),
        ("WhatsApps", "phone"),
        ("homePhonesList", "phone"),
        ("2nd mobile", "phone"),
        ("iPhone", "phone"),
        ("Hôtel", "phone"),
        ("Amount", "number"),
        ("Hotel", "number"),
        ("HOTEL", "number"),
        ("hotel2", "number"),
        ("Telegram", "number"),
        ("Telstra", "number"),
        ("Phoness", "number"),
        ("Cell", "number"),
        ("Contact no", "number"),
        ("whatſapp", "number"),
        ("電話", "number"),
    ] {
        assert_eq!(inferred_property(name, &["9876543210"], "p")["type"], ty, "{name}");
    }
}

/// As hub/tests/database-csv.test.ts: a column named for phone numbers holds Phone values or text, never a Number.
#[test]
fn a_column_named_for_phone_numbers_is_never_a_number() {
    for (cells, ty) in [
        (vec!["9876543210", "12"], "text"),
        (vec!["9876543210", "n/a"], "text"),
        (vec!["12", "15"], "text"),
        (vec!["+44 20 7946 0958", "9876543210"], "phone"),
    ] {
        assert_eq!(inferred_property("Phone", &cells, "p")["type"], ty, "{cells:?}");
        assert_eq!(inferred_property("phone_number", &cells, "p")["type"], ty, "{cells:?}");
    }
}

/// A phone cell is stored without the spaces round it, so the phone value check accepts it.
#[test]
fn a_phone_cell_is_stored_without_the_spaces_round_it() {
    let csv = read_csv("Name, Phone\nAda, +44 20 7946 0958\n").unwrap();
    let cells: Vec<&str> = csv.records.iter().map(|r| r[1].as_str()).collect();
    let phone = inferred_property(&csv.headers[1], &cells, "p1");
    assert_eq!(phone["type"], "phone");
    let values = csv_values(&csv.records[0], &[None, Some(&phone)], &[]).unwrap();
    assert_eq!(values["p1"], json!("+44 20 7946 0958"));
}

use crate::functions::reviews_tests::Fixture;
use krnl_core::{id::new_id, Table};
use serde_json::json;

#[test]
fn review_add_refuses_an_unknown_verdict() {
    let f = Fixture::new("review-verdict");
    f.no("review_add", json!({"id":f.issue["key"],"verdict":"maybe"}), "bad_request", "verdict is approve or changes");
}
#[test]
fn review_add_refuses_findings_that_are_not_a_list() {
    let f = Fixture::new("review-list");
    f.no(
        "review_add",
        json!({"id":f.issue["key"],"verdict":"approve","findings":null}),
        "bad_request",
        "findings is a list of {text, blocking}",
    );
}
#[test]
fn review_add_refuses_a_finding_without_text() {
    let f = Fixture::new("review-text");
    f.no(
        "review_add",
        json!({"id":f.issue["key"],"verdict":"approve","findings":[null]}),
        "bad_request",
        "findings[0] needs text",
    );
}
#[test]
fn review_add_refuses_a_blank_reviewer() {
    let f = Fixture::new("review-name");
    f.no(
        "review_add",
        json!({"id":f.issue["key"],"verdict":"approve","reviewer":"  "}),
        "bad_request",
        "Name the reviewer",
    );
}
#[test]
fn review_add_refuses_more_than_fifty_findings() {
    let f = Fixture::new("review-count");
    f.no(
        "review_add",
        json!({"id":f.issue["key"],"verdict":"approve","findings":vec![json!({"text":"x"});51]}),
        "bad_request",
        "Record at most 50 findings in one round",
    );
}
#[test]
fn review_add_refuses_a_blank_finding() {
    let f = Fixture::new("review-blank");
    f.no(
        "review_add",
        json!({"id":f.issue["key"],"verdict":"approve","findings":[{"text":"  "}]}),
        "bad_request",
        "A finding needs some text",
    );
}
#[test]
fn review_rules_refuse_too_many_blocking_kinds() {
    let e = crate::functions::reviews::clean_review_rules(2.0, &(0..11).map(|i| i.to_string()).collect::<Vec<_>>())
        .unwrap_err();
    assert_eq!(e.to_string(), "Name at most 10 kinds of blocking finding");
}
#[test]
fn review_rules_refuse_a_long_blocking_kind() {
    let e = crate::functions::reviews::clean_review_rules(2.0, &["x".repeat(201)]).unwrap_err();
    assert_eq!(e.to_string(), "Each kind of blocking finding can be at most 200 characters");
}
#[test]
fn absent_issues_reviews_and_findings_are_refused() {
    let f = Fixture::new("review-absent");
    let issue = new_id(Table::Issues);
    let review = new_id(Table::Reviews);
    for path in ["reviews:add", "reviews:allowRound"] {
        let a = if path == "reviews:add" {
            json!({"issueId":issue,"verdict":"approve","findings":[]})
        } else {
            json!({"issueId":issue})
        };
        f.ui_no(&f.w.app.identity, path, a, "not_found", "No such issue");
    }
    assert!(f.w.ui("reviews:list", json!({"issueId":issue})).is_null());
    f.ui_no(&f.w.app.identity, "reviews:promote", json!({"reviewId":review,"index":0}), "not_found", "No such review");
    f.round("approve", json!([]));
    let r = f.rounds()["rounds"][0]["_id"].clone();
    for index in [-1.0, 0.0, 0.5] {
        f.ui_no(
            &f.w.app.identity,
            "reviews:promote",
            json!({"reviewId":r,"index":index}),
            "not_found",
            "No such finding",
        );
    }
}
#[test]
fn only_a_person_may_allow_rounds_or_promote_findings() {
    let f = Fixture::new("review-decider");
    f.round("approve", json!([{"text":"Later","blocking":false}]));
    let r = f.rounds()["rounds"][0]["_id"].clone();
    f.w.patch(Table::Members, &f.pm, json!({"kind":"agent"}));
    f.ui_no(
        &f.priya,
        "reviews:allowRound",
        json!({"issueId":f.issue["id"]}),
        "forbidden",
        "Only a person can allow another review round",
    );
    f.ui_no(
        &f.priya,
        "reviews:promote",
        json!({"reviewId":r,"index":0}),
        "forbidden",
        "Only a person can make a finding an issue",
    );
}

#[test]
fn review_input_is_trimmed_and_truncated_and_a_false_value_does_not_block() {
    let f = Fixture::new("review-clean");
    let out=f.agent("review_add",json!({"id":f.issue["key"],"reviewer":" Sol ","model":" codex ","pr":" #1 ","commit":" abc ","verdict":"approve","findings":[{"text":format!(" {} ","é".repeat(2001)),"blocking":"true"}]}));
    assert_eq!(out["blocking"], 0);
    let list = f.agent("review_list", json!({"id":f.issue["key"]}));
    let r = &list["rounds"][0];
    assert_eq!(r["reviewer"], "Sol");
    assert_eq!(r["model"], "codex");
    assert_eq!(r["pr"], "#1");
    assert_eq!(r["commit"], "abc");
    assert_eq!(r["findings"][0]["text"], "é".repeat(2000));
    assert_eq!(r["findings"][0]["blocking"], false);
    let activity = f.w.first(Table::IssueActivity, &[("issueId", f.issue["id"].clone())]);
    assert!(activity.is_some());
}

#[test]
fn a_reader_sees_rounds_but_cannot_record_and_an_outsider_sees_nothing() {
    let f = Fixture::new("review-permissions");
    f.round("approve", json!([]));
    let got = f.w.ui_as(&f.priya, "reviews:list", json!({"issueId":f.issue["id"]})).unwrap();
    assert_eq!(got["canRecord"], false);
    assert_eq!(got["canDecide"], false);
    assert_eq!(got["rounds"].as_array().unwrap().len(), 1);
    f.ui_no(
        &f.priya,
        "reviews:add",
        json!({"issueId":f.issue["id"],"verdict":"approve","findings":[]}),
        "forbidden",
        "You need comment access to issues here",
    );
    let stranger =
        crate::Identity { token_identifier: "test|outsider".into(), name: "Outsider".into(), email: String::new() };
    f.w.ui_as(&stranger, "users:ensure", json!({})).unwrap();
    assert!(f.w.ui_as(&stranger, "reviews:list", json!({"issueId":f.issue["id"]})).unwrap().is_null());
    assert!(f.w.ui_as(&stranger, "workingRules:get", f.rule_args()).unwrap().is_null());
    f.w.set_access(
        &f.pm,
        Some(&f.p),
        json!({"chat":"none","issues":"none","docs":"none","boards":"none","agents":"none"}),
    );
    assert!(f.w.ui_as(&f.priya, "reviews:list", json!({"issueId":f.issue["id"]})).unwrap().is_null());
    assert!(f.w.ui_as(&f.priya, "workingRules:get", f.rule_args()).unwrap().is_null());
}

#[test]
fn round_rules_require_a_whole_number_in_range() {
    for max in [0.0, 11.0, 1.5, f64::INFINITY, f64::NAN] {
        assert_eq!(
            crate::functions::reviews::clean_review_rules(max, &[]).unwrap_err().to_string(),
            "Allow between 1 and 10 review rounds"
        );
    }
    for max in [1.0, 10.0] {
        assert!(crate::functions::reviews::clean_review_rules(max, &[" ".into()]).unwrap()["blocking"]
            .as_array()
            .unwrap()
            .is_empty());
    }
}

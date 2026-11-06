//! hub/convex/clientErrors.test.ts and hub/server/client-errors.test.ts, ported. Not here: the three
//! tests of the daily digest's runs, which wait for `digest` (it writes through lib/notify.ts), and
//! the one that runs docs/go-live.md's SQL against Postgres.

use std::sync::Arc;

use axum::http::StatusCode;
use krnl_core::{AppError, Table};
use krnl_store::{Doc, Order, Store};
use serde_json::{json, Value};

use super::digest::{digest_item, DIGEST_NAMED, PREVIEW_MAX};
use super::report::{answer, report_at, CLIENT_ERRORS_PER_MINUTE, SERVER_REPORTS_PER_MINUTE};
use super::scrub::MESSAGE_LIMIT;
use super::{clean_message, clean_route, fingerprint_of, record, rows, Report, MAX_CLIENT_ERRORS};
use crate::functions::{fields, find, now_ms, str_of, Run};
use crate::rpc::Ctx;
use crate::{App, Identity};

fn person(letters: &str) -> Identity {
    Identity {
        token_identifier: format!("test|{letters}"),
        name: letters[..1].to_uppercase() + &letters[1..],
        email: String::new(),
    }
}

fn app(name: &str) -> Arc<App> {
    let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
    let dir = std::env::temp_dir().join(format!("krnl-errors-{}-{name}-{nanos}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let store = Store::open(&dir.join("krnl.db"), &[7u8; 32]).unwrap();
    Arc::new(App::new(store, person("owner"), None))
}

/// A mutation by `who`, in its own transaction.
fn mutate(app: &App, who: &Identity, path: &str, a: Value) -> Value {
    let Some(Run::Mutation(m)) = find(path, "mutation") else { panic!("{path}") };
    let ctx = Ctx::new(app, who);
    app.store.write(|w| m(&ctx, w, a).map_err(anyhow::Error::from)).unwrap()
}

/// Someone signed in with a workspace of their own, as `signIn` and `workspaces:create` make them.
fn owner_of(app: &App, who: &Identity, name: &str) -> String {
    mutate(app, who, "users:ensure", json!({}));
    mutate(app, who, "workspaces:create", json!({ "name": name })).as_str().unwrap().to_owned()
}

/// Every row in the table, oldest first.
fn saved(app: &App) -> Vec<Doc> {
    app.store.read(|r| Ok(rows(r.scan(Table::ClientErrors, &[], Order::Asc, None)?, usize::MAX))).unwrap()
}

/// As clientErrors.test.ts `report`: a browser's report, by nobody signed in.
fn report(app: &App, a: Value) {
    let mut all = json!({ "source": "browser", "message": "TypeError: x is undefined", "route": "/w/abc/docs" });
    for (k, v) in a.as_object().unwrap() {
        all[k] = v.clone();
    }
    report_as(app, None, &all);
}

fn report_as(app: &App, who: Option<&Identity>, a: &Value) {
    let source = if a["source"] == "server" { "server" } else { "browser" };
    let report = Report {
        source,
        message: a["message"].as_str().unwrap(),
        route: a["route"].as_str().unwrap(),
        workspace_id: a["workspaceId"].as_str(),
        commit: None,
        count: a["count"].as_u64().unwrap_or(1),
    };
    let ctx = who.map(|w| Ctx::new(app, w));
    app.store.write(|w| record(w, ctx.as_ref(), &report).map_err(anyhow::Error::from)).unwrap();
}

fn put_rows(app: &App, rows: impl Iterator<Item = Value>) {
    app.store
        .write(|w| {
            for row in rows {
                w.insert(Table::ClientErrors, fields(row))?;
            }
            Ok(())
        })
        .unwrap();
}

fn messages(app: &App) -> Vec<String> {
    saved(app).iter().map(|r| str_of(r, "message").to_owned()).collect()
}

#[test]
fn the_same_error_is_one_row_with_a_count_whatever_numbers_are_in_the_message() {
    let app = app("count");
    report(&app, json!({ "message": "Row 12 is missing" }));
    report(&app, json!({ "message": "Row 345 is missing" }));
    report(&app, json!({ "message": "Row 6 is missing", "count": 5 }));
    let rows = saved(&app);
    assert_eq!(rows.len(), 1);
    let row = &rows[0];
    assert_eq!((str_of(row, "source"), str_of(row, "route")), ("browser", "/w/abc/docs"));
    assert_eq!(row["count"], 7);
    assert!(row["lastSeen"].as_f64() >= row["firstSeen"].as_f64());
}

#[test]
fn the_same_message_on_another_page_or_from_the_server_is_another_row() {
    let app = app("pages");
    report(&app, json!({}));
    report(&app, json!({ "route": "/w/abc/chat" }));
    report(&app, json!({ "source": "server", "route": "issues:create" }));
    let mut got: Vec<(String, String)> =
        saved(&app).iter().map(|r| (str_of(r, "source").into(), str_of(r, "route").into())).collect();
    got.sort();
    let want = [("browser", "/w/abc/chat"), ("browser", "/w/abc/docs"), ("server", "issues:create")];
    assert_eq!(got, want.map(|(s, r)| (s.to_owned(), r.to_owned())));
}

#[test]
fn a_row_keeps_only_a_short_scrubbed_message_and_a_route_without_ids() {
    let app = app("scrubbed");
    let message =
        format!("Could not save for ana@example.com in doc k57abc9def0123456789xyz0123456789 {}", "x".repeat(900));
    let route = "/w/k57abc9def0123456789xyz0123456789/docs/k57zzz9def0123456789xyz0123456789?token=secret#top";
    report(&app, json!({ "message": message, "route": route }));
    let row = &saved(&app)[0];
    let kept = str_of(row, "message");
    assert_eq!(kept.len(), MESSAGE_LIMIT);
    let rest = kept.strip_prefix("Could not save for [email] in doc [id] ").unwrap();
    assert!(!rest.is_empty() && rest.chars().all(|c| c == 'x'), "{kept}");
    assert_eq!(str_of(row, "route"), "/w/:id/docs/:id");
}

#[test]
fn a_report_names_a_workspace_only_when_the_reporter_is_a_member_of_it() {
    let app = app("names");
    let (owner, stranger) = (person("owner"), person("stranger"));
    let ws = owner_of(&app, &owner, "Build");
    mutate(&app, &stranger, "users:ensure", json!({}));
    let at =
        |route: &str, ws: &str| json!({ "source": "browser", "message": "Boom", "route": route, "workspaceId": ws });
    report_as(&app, Some(&owner), &at("/by-owner", &ws));
    report_as(&app, Some(&stranger), &at("/by-stranger", &ws));
    report_as(&app, None, &at("/by-nobody", &ws));
    report_as(&app, Some(&owner), &at("/not-an-id", "nope"));
    let mut by_route: Vec<(String, Option<String>)> = saved(&app)
        .iter()
        .map(|r| (str_of(r, "route").to_owned(), r.get("workspaceId").and_then(Value::as_str).map(str::to_owned)))
        .collect();
    by_route.sort();
    assert_eq!(
        by_route,
        vec![
            ("/by-nobody".into(), None),
            ("/by-owner".into(), Some(ws.clone())),
            ("/by-stranger".into(), None),
            ("/not-an-id".into(), None),
        ]
    );
}

/// The `i`th old row's message, with no digits, so each has a fingerprint of its own.
fn old(i: usize) -> String {
    let letter = |n: usize| char::from(b'a' + (n % 26) as u8);
    format!("old {}{}{}", letter(i / 676), letter(i / 26), letter(i))
}

/// As clientErrors.test.ts's, with the old rows ones a digest has told owners of: until the digest
/// is ported, a row nobody has been told of is never pushed out (the next test). Its rows carry the
/// fingerprints `record` makes, so the one seen again is that row and not a new one.
#[test]
fn only_the_newest_1000_rows_are_kept() {
    let app = app("newest");
    put_rows(
        &app,
        (1..=MAX_CLIENT_ERRORS).map(|i| {
            json!({ "source": "browser", "fingerprint": fingerprint_of("browser", None, &old(i), "/"), "message": old(i),
                    "route": "/", "firstSeen": i, "lastSeen": i, "count": 1, "told": true })
        }),
    );
    report(&app, json!({ "message": "brand new" }));
    let kept = messages(&app);
    assert_eq!(kept.len(), MAX_CLIENT_ERRORS);
    assert!(kept.iter().any(|m| m == "brand new"));
    assert!(!kept.contains(&old(1)));
    assert!(kept.contains(&old(2)));
    // Seen again, an old row is no longer the oldest: the same row, counted twice, waiting to be told.
    report(&app, json!({ "message": old(2), "route": "/" }));
    report(&app, json!({ "message": "another new one" }));
    let after = saved(&app);
    assert_eq!(after.len(), MAX_CLIENT_ERRORS);
    let seen: Vec<&Doc> = after.iter().filter(|r| str_of(r, "message") == old(2)).collect();
    assert_eq!(seen.len(), 1);
    assert_eq!((seen[0]["count"].as_f64(), &seen[0]["told"]), (Some(2.0), &json!(false)));
    assert!(!after.iter().any(|r| str_of(r, "message") == old(3)));
}

#[test]
fn until_the_digest_is_ported_no_error_nobody_has_heard_of_is_pushed_out() {
    let app = app("untold");
    put_rows(
        &app,
        (1..=MAX_CLIENT_ERRORS).map(|i| {
            json!({ "source": "browser", "fingerprint": format!("old-{i}"), "message": format!("old {i}"),
                    "route": "/", "firstSeen": i, "lastSeen": i, "count": 1, "told": false })
        }),
    );
    report(&app, json!({ "message": "brand new" }));
    let kept = messages(&app);
    assert_eq!(kept.len(), MAX_CLIENT_ERRORS + 1);
    assert!(kept.iter().any(|m| m == "old 1") && kept.iter().any(|m| m == "brand new"));
}

#[test]
fn scrubbing() {
    assert_eq!(clean_message("Bearer eyJhbGciOiJSUzI1NiJ9.abc failed"), "Bearer [removed] failed");
    assert_eq!(clean_message("GET /x?code=abc&state=def failed"), "GET /x?code=[removed]&state=[removed] failed");
    assert_eq!(clean_message("id 3f2b8c1e-1111-4222-8333-444455556666 is gone"), "id [id] is gone");
    // The value a check refused is user content: only where it was refused is kept.
    assert_eq!(
        clean_message(
            "ArgumentValidationError: Value does not match validator.\nPath: .name\nValue: \"Ana Rao\"\nValidator: v.number() (in issues:create)"
        ),
        "ArgumentValidationError: Value does not match validator.\nPath: .name\nValue: [removed]\nValidator: v.number() (in issues:create)"
    );
    assert_eq!(
        clean_message(
            "ArgumentValidationError: Validator error: expected no field \"surprise\", got {\"surprise\":\"Ana Rao\"} (in users:me)"
        ),
        "ArgumentValidationError: Validator error: expected no field \"surprise\", got [removed] (in users:me)"
    );
    assert_eq!(clean_message("We got a 500 from the other side"), "We got a 500 from the other side");
    // Ordinary long words stay readable.
    assert_eq!(clean_message("InvalidStateErrorInTheComponent"), "InvalidStateErrorInTheComponent");
    assert_eq!(clean_route("issues:create"), "issues:create");
    assert_eq!(clean_route("/w/12345/p/ab12cd34ef56ab12cd34/issues/7"), "/w/:id/p/:id/issues/:id");
}

fn owned(route: &str, message: &str, count: u64, digested: Option<u64>) -> Doc {
    let mut row = fields(
        json!({ "workspaceId": "workspace", "source": "browser", "route": route, "message": message, "count": count }),
    );
    if let Some(d) = digested {
        row.insert("digested".into(), json!(d));
    }
    row
}

fn unowned(source: &str, route: &str, message: &str, count: u64) -> Doc {
    fields(json!({ "source": source, "route": route, "message": message, "count": count }))
}

#[test]
fn a_digest_names_the_most_frequent_errors_and_counts_the_rest() {
    assert_eq!(DIGEST_NAMED, 3);
    let rows: Vec<Doc> = [1, 5, 2, 4, 3]
        .iter()
        .enumerate()
        .map(|(i, t)| owned(&format!("r{i}"), &format!("m{i}"), 10 + t, Some(10)))
        .collect();
    assert_eq!(
        digest_item(&rows),
        json!({
            "title": "The app hit 5 errors, 15 times in all",
            "preview": "r1 (5 times): m1 · r3 (4 times): m3 · r4 (3 times): m4 · and 2 more",
        })
    );
    assert_eq!(digest_item(&[owned("/", "Big", 12345, None)])["title"], "The app hit an error 12,345 times");
}

#[test]
fn an_error_that_named_no_workspace_shows_only_the_function_of_a_server_error_never_a_message_or_a_page() {
    let item = digest_item(&[
        unowned("server", "users:me", "expected no field \"Acquisition Northwind\"", 2),
        unowned("browser", "/acquisition-northwind", "Secret plan", 1),
        unowned("browser", "/other", "Other secret", 1),
        owned("/w/:id/docs", "Docs broke", 1, None),
    ]);
    assert_eq!(
        item,
        json!({
            "title": "The app hit 4 errors, 5 times in all",
            "preview": "users:me (2 times) · a page outside a workspace (2 times) · /w/:id/docs (once): Docs broke",
        })
    );
    // A stored path the router would not take (an older row, say) is not shown either.
    let item = digest_item(&[unowned("server", "users:me:Acquisition Northwind", "x", 1)]);
    assert_eq!(item["preview"], "a server function (once)");
}

#[test]
fn long_messages_share_the_preview_so_every_named_error_is_in_it() {
    for extra in [0, 2] {
        let rows: Vec<Doc> = (0..3 + extra)
            .map(|i| owned(&format!("/r{i}"), &char::from(b'a' + i as u8).to_string().repeat(500), 9 - i as u64, None))
            .collect();
        let item = digest_item(&rows);
        let preview = item["preview"].as_str().unwrap();
        assert!(preview.encode_utf16().count() as i64 <= PREVIEW_MAX, "{preview}");
        let parts: Vec<&str> = preview.split(" · ").collect();
        assert_eq!(parts[..3].iter().map(|p| p.split(' ').next().unwrap()).collect::<Vec<_>>(), ["/r0", "/r1", "/r2"]);
        assert!(parts[..3].iter().all(|p| p.ends_with('…')));
        if extra > 0 {
            assert_eq!(parts[3], "and 2 more");
        }
    }
}

#[test]
fn a_new_error_pushes_out_the_oldest_one_owners_have_heard_of_however_many_untold_ones_are_older() {
    let app = app("told");
    let row = |fingerprint: String, last_seen: usize, told: bool| {
        let mut row = json!({ "source": "browser", "fingerprint": fingerprint, "message": fingerprint, "route": "/",
                              "firstSeen": last_seen, "lastSeen": last_seen, "count": 1, "told": told });
        if told {
            row["digested"] = json!(1);
        }
        row
    };
    put_rows(
        &app,
        (0..100)
            .map(|i| row(format!("untold-{i}"), i, false))
            .chain((100..MAX_CLIENT_ERRORS).map(|i| row(format!("told-{i}"), i, true))),
    );
    report(&app, json!({ "message": "brand new" }));
    let kept = messages(&app);
    assert_eq!(kept.len(), MAX_CLIENT_ERRORS);
    assert_eq!(kept.iter().filter(|m| m.starts_with("untold-")).count(), 100);
    assert!(!kept.iter().any(|m| m == "told-100"));
    assert!(kept.iter().any(|m| m == "told-101"));
    assert!(kept.iter().any(|m| m == "brand new"));
}

// hub/server/client-errors.test.ts: the endpoint and the server-error hook.

fn post(app: &App, who: Option<&Identity>, body: &str) -> StatusCode {
    answer(app, who, body, now_ms()).status()
}

#[test]
fn post_api_client_error_records_a_report_from_the_browser_signed_in_or_not() {
    let app = app("post");
    let body = json!({ "message": "TypeError: x is undefined", "route": "/w/abcdefghij0123456789/docs?tab=1" });
    let res = answer(&app, None, &body.to_string(), now_ms());
    assert_eq!(res.status(), StatusCode::NO_CONTENT);
    assert_eq!(res.headers()["cache-control"], "no-store");
    let rows = saved(&app);
    assert_eq!(rows.len(), 1);
    let row = &rows[0];
    assert_eq!(
        (str_of(row, "source"), str_of(row, "message"), str_of(row, "route"), &row["count"]),
        ("browser", "TypeError: x is undefined", "/w/:id/docs", &json!(1))
    );
}

#[test]
fn only_the_apps_own_page_can_send_a_report_and_without_the_launch_token_nothing_is_kept() {
    let app = app("token");
    let body = json!({ "message": "TypeError: x is undefined", "route": "/w/abc/docs" }).to_string();
    let send = |token: Option<&str>| {
        let mut headers = axum::http::HeaderMap::new();
        if let Some(t) = token {
            headers.insert(axum::http::header::AUTHORIZATION, format!("Bearer {t}").parse().unwrap());
        }
        let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        let handled = super::report::handle(axum::extract::State(app.clone()), headers, body.clone().into());
        runtime.block_on(handled).status()
    };
    assert_eq!(send(None), StatusCode::UNAUTHORIZED);
    assert_eq!(send(Some("not-the-token")), StatusCode::UNAUTHORIZED);
    assert!(saved(&app).is_empty());
    assert_eq!(send(Some(&app.token.clone())), StatusCode::NO_CONTENT);
    assert_eq!(saved(&app).len(), 1);
}

#[test]
fn a_malformed_or_oversized_report_is_refused_and_nothing_is_kept() {
    let app = app("malformed");
    assert_eq!(post(&app, None, "not json"), StatusCode::BAD_REQUEST);
    assert_eq!(post(&app, None, &json!({ "route": "/x" }).to_string()), StatusCode::BAD_REQUEST);
    assert_eq!(post(&app, None, &json!({ "message": "   ", "route": "/x" }).to_string()), StatusCode::BAD_REQUEST);
    assert_eq!(post(&app, None, &json!({ "message": "x", "route": 7 }).to_string()), StatusCode::BAD_REQUEST);
    let big = json!({ "message": "x".repeat(5000), "route": "/x" }).to_string();
    assert_eq!(post(&app, None, &big), StatusCode::PAYLOAD_TOO_LARGE);
    assert!(saved(&app).is_empty());
}

#[test]
fn reports_are_limited_per_caller_and_one_caller_cannot_use_up_anothers() {
    let app = app("limited");
    for i in 0..CLIENT_ERRORS_PER_MINUTE as usize {
        let body = json!({ "message": format!("Boom {}", "x".repeat(i)), "route": "/" }).to_string();
        assert_eq!(post(&app, None, &body), StatusCode::NO_CONTENT);
    }
    let refused = answer(&app, None, &json!({ "message": "Boom again", "route": "/" }).to_string(), now_ms());
    assert_eq!(refused.status(), StatusCode::TOO_MANY_REQUESTS);
    let wait: u64 = refused.headers()["retry-after"].to_str().unwrap().parse().unwrap();
    assert!(wait > 0);
    // Today's server tells callers apart by their address when signed out; here every page is on this
    // machine, so another caller is another person.
    let body = json!({ "message": "From elsewhere", "route": "/" }).to_string();
    assert_eq!(post(&app, Some(&person("bea")), &body), StatusCode::NO_CONTENT);
    assert_eq!(saved(&app).len(), 11);
}

/// One call through `/api/rpc`'s handler, as `caller`.
fn rpc(app: &Arc<App>, caller: &Identity, calls: Value) -> Value {
    let runtime = tokio::runtime::Builder::new_multi_thread().worker_threads(1).build().unwrap();
    runtime.block_on(crate::rpc::handle_as(app.clone(), caller.clone(), json!({ "calls": calls })))
}

#[test]
fn a_report_does_not_use_up_the_callers_allowance_for_the_app_itself() {
    let app = app("allowance");
    for _ in 0..11 {
        post(&app, None, &json!({ "message": "Boom", "route": "/" }).to_string());
    }
    let answer = rpc(&app, &person("owner"), json!([{ "kind": "query", "path": "users:me", "args": {} }]));
    assert_eq!(answer["results"][0]["status"], "success", "{answer}");
}

#[test]
fn an_rpc_call_that_fails_with_a_server_error_is_recorded_with_its_function() {
    // Arguments the function does not take: the client sees "Server Error". Today's row also has the
    // server's commit, which this build does not know.
    let app = app("server-error");
    let answer = rpc(
        &app,
        &person("owner"),
        json!([{ "kind": "query", "path": "users:me", "args": { "surprise": "Ana Rao" } }]),
    );
    assert_eq!(answer["results"], json!([{ "status": "error", "errorMessage": "Server Error" }]));
    let rows = saved(&app);
    assert_eq!(rows.len(), 1, "{rows:?}");
    let row = &rows[0];
    assert_eq!((str_of(row, "source"), str_of(row, "route"), &row["count"]), ("server", "users:me", &json!(1)));
    assert!(str_of(row, "message").contains("ArgumentValidationError"), "{row:?}");
    assert!(!str_of(row, "message").contains("Ana Rao"), "{row:?}");
}

#[test]
fn a_path_with_more_than_one_colon_names_no_function_it_is_refused_and_nothing_is_recorded() {
    let app = app("colons");
    let call = json!([{ "kind": "query", "path": "users:me:Acquisition Northwind", "args": { "surprise": true } }]);
    let answer = rpc(&app, &person("owner"), call);
    assert!(answer["results"][0]["errorMessage"].as_str().unwrap().contains("Could not find public function"));
    assert!(saved(&app).is_empty());
}

#[test]
fn an_error_a_function_throws_on_purpose_is_not_recorded() {
    let app = app("on-purpose");
    let call = json!([{ "kind": "mutation", "path": "workspaces:create", "args": { "name": "Nobody signed in" } }]);
    let answer = rpc(&app, &person("nobody"), call);
    assert_eq!(answer["results"][0]["status"], "error");
    assert_ne!(answer["results"][0]["errorMessage"], "Server Error");
    assert!(saved(&app).is_empty());
}

#[test]
fn a_server_error_that_keeps_happening_writes_one_row_now_and_then_with_how_many_it_held_back() {
    let app = app("held");
    let t = now_ms();
    report_at(&app, "issues:list", "connection 41 reset", t);
    report_at(&app, "issues:list", "connection 42 reset", t + 1_000.0);
    report_at(&app, "issues:list", "connection 43 reset", t + 2_000.0);
    let rows = saved(&app);
    assert_eq!((rows.len(), str_of(&rows[0], "route"), &rows[0]["count"]), (1, "issues:list", &json!(1)));
    report_at(&app, "issues:list", "connection 44 reset", t + 31_000.0);
    let rows = saved(&app);
    assert_eq!((rows.len(), str_of(&rows[0], "route"), &rows[0]["count"]), (1, "issues:list", &json!(4)));
}

#[test]
fn however_many_different_server_errors_there_are_only_so_many_are_recorded_a_minute() {
    let app = app("minute");
    let t = now_ms() + 10.0 * 60_000.0;
    for i in 0..SERVER_REPORTS_PER_MINUTE as usize + 10 {
        report_at(&app, "issues:vary", &format!("unknown field f{}", "x".repeat(i)), t);
    }
    assert_eq!(saved(&app).len(), SERVER_REPORTS_PER_MINUTE as usize);
    // The next minute starts again.
    report_at(&app, "issues:vary", "a new minute", t + 61_000.0);
    assert_eq!(saved(&app).len(), SERVER_REPORTS_PER_MINUTE as usize + 1);
}

#[test]
fn reporting_a_server_error_never_fails_even_when_it_cannot_be_recorded() {
    let app = app("unwritable");
    let rename = |from: &str, to: &str| {
        let sql = format!("alter table {from} rename to {to}");
        app.store.write(|w| Ok(w.conn().execute(&sql, [])?)).unwrap();
    };
    rename("clientErrors", "clientErrors_away");
    // It tries, fails and says so in the log, and the call that failed is answered as before.
    report_at(&app, "issues:other", "cannot be written", now_ms() + 100.0 * 60_000.0);
    super::report_server_error(&app, "issues:other", &AppError::Internal(anyhow::anyhow!("nor can this")));
    rename("clientErrors_away", "clientErrors");
    assert!(saved(&app).is_empty());
}

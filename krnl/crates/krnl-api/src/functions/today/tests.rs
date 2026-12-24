use super::*;
use crate::functions::{
    fields,
    world::{person, World},
};
use crate::Identity;
use krnl_core::new_id;

const START: i64 = 1_735_689_600_000;
const DAY: i64 = 86_400_000;

fn input(w: &World) -> Value {
    json!({"workspaceId":w.ws,"date":"2025-01-01","timeZone":"UTC"})
}

fn read(w: &World, who: &Identity) -> Value {
    w.app.store.read(|r| Ok(query(&Ctx::new(&w.app, who), r, input(w), START)?.into_inner())).unwrap()
}

fn put(w: &World, table: Table, at: i64, row: Value) -> String {
    let id = new_id(table);
    w.app.store.write(|t| t.insert_moved(table, &id, at as f64, fields(row))).unwrap();
    id
}

fn project(w: &World, name: &str) -> String {
    w.ok(&w.owner, "projects:create", json!({"workspaceId":w.ws,"name":name})).as_str().unwrap().into()
}

fn total(day: &Value) -> u64 {
    day["buckets"].as_array().unwrap().iter().map(|b| b["count"].as_u64().unwrap()).sum()
}

#[test]
fn civil_days_and_date_limits() {
    let now = START + 330 * DAY;
    for (date, zone, quarters) in [
        ("2025-03-09", "America/New_York", 92),
        ("2025-11-02", "America/New_York", 100),
        ("2025-04-06", "Australia/Lord_Howe", 98),
        ("2025-01-01", "Asia/Kolkata", 96),
    ] {
        let window = Window::new(date, zone, now).unwrap();
        assert_eq!(window.end - window.start, quarters * QUARTER);
    }
    // Browsers in India say Calcutta. Many Linux machines no longer have the old names in their own zone files.
    for zone in ["Asia/Kolkata", "Asia/Calcutta"] {
        assert_eq!(Window::new("2025-01-01", zone, START).unwrap().start, START - 19_800_000, "{zone}");
    }
    for date in ["2025-1-1", "2025-01-01T00:00", "2024-02-30", "2025-01-02", "2023-11-28"] {
        assert!(Window::new(date, "UTC", START).is_err(), "{date}");
    }
    assert!(Window::new("2023-11-29", "UTC", START).is_ok());
    assert!(Window::new("2025-01-01", "Unknown/City", START).is_err());
    assert!(Window::new("2025-01-01", "Etc/Unknown", START).is_err());
    assert!(Window::new("2025-01-01", "America/New_York", START).is_err());
}

fn month_for(w: &World, who: &Identity, month: &str, zone: &str, now: i64) -> anyhow::Result<Value> {
    let input = json!({"workspaceId":w.ws,"month":month,"timeZone":zone});
    w.app.store.read(|r| Ok(query_month(&Ctx::new(&w.app, who), r, input, now)?.into_inner()))
}

fn compare_month(w: &World, who: &Identity, month: &str, zone: &str, now: i64) -> Value {
    let result = month_for(w, who, month, zone, now).unwrap();
    let mut date: Date = format!("{month}-01").parse().unwrap();
    let mut days = Vec::new();
    loop {
        let input = json!({"workspaceId":w.ws,"date":date.to_string(),"timeZone":zone});
        let day = w.app.store.read(|r| Ok(query(&Ctx::new(&w.app, who), r, input, now)?.into_inner())).unwrap();
        if total(&day) > 0 {
            let counts: Vec<_> = day["buckets"].as_array().unwrap().iter().map(|b| &b["count"]).collect();
            days.push(json!({"date":date.to_string(),"startsAt":day["startsAt"],"counts":counts}));
        }
        if date == date.last_of_month() {
            break;
        }
        date = date.tomorrow().unwrap();
    }
    assert_eq!(result, json!({"month":month,"timeZone":zone,"days":days}));
    result
}

#[test]
fn month_uses_local_midnights_and_clips_the_400_day_window() {
    let w = World::new("today-month");
    let now = START + 330 * DAY;
    let zone = "America/New_York";
    for (month, date, quarters) in [("2025-03", "2025-03-09", 92), ("2025-11", "2025-11-02", 100)] {
        let window = Window::new(date, zone, now).unwrap();
        for at in [window.start - 1, window.start, window.end - 1, window.end] {
            put(&w, Table::Issues, at, json!({"workspaceId":w.ws,"creatorId":w.me,"title":"Clock"}));
        }
        let result = compare_month(&w, &w.owner, month, zone, START + 365 * DAY);
        assert_eq!(result["days"][1]["counts"].as_array().unwrap().len(), quarters);
    }
    for month in ["2025-1", "2025-13", "2025-02", "2023-10", "2025-01-01"] {
        assert!(month_for(&w, &w.owner, month, "UTC", START).is_err(), "{month}");
    }
    for at in [START - 400 * DAY, START - 399 * DAY, START, START + DAY] {
        put(&w, Table::Issues, at, json!({"workspaceId":w.ws,"creatorId":w.me,"title":"Limit"}));
    }
    for (month, date) in [("2023-11", "2023-11-29"), ("2025-01", "2025-01-01")] {
        let result = month_for(&w, &w.owner, month, "UTC", START).unwrap();
        assert_eq!(result["days"].as_array().unwrap().len(), 1);
        assert_eq!(result["days"][0]["date"], date);
    }
    assert!(month_for(&w, &w.owner, "2025-01", "Asia/Calcutta", START).is_ok());
    assert!(month_for(&w, &w.owner, "2025-01", "Unknown/City", START).is_err());
}

#[test]
fn hidden_work_never_changes_the_strip() {
    let w = World::new("today-access");
    let shared = project(&w, "Shared");
    let private = project(&w, "Hidden");
    let mut readers = Vec::new();
    for role in ["guest", "member", "agent"] {
        let who = person(role);
        let user = w.ok(&who, "users:ensure", json!({}));
        let mut row = json!({"workspaceId":w.ws,"userId":user,"role":role,"kind":"human","name":who.name});
        if role == "agent" {
            let key = w.put(
                Table::ApiKeys,
                json!({"workspaceId":w.ws,"createdBy":w.me,
                "scope":{"projects":[shared],"level":"read","expiresAt":8_000_000_000_000_i64}}),
            );
            row["agent"] = json!({"keyId":key,"createdBy":w.me});
            row["kind"] = json!("agent");
            row["role"] = json!("member");
        }
        let id = w.put(Table::Members, row);
        w.put(
            Table::Grants,
            json!({"workspaceId":w.ws,"memberId":id,"projectId":shared,"perms":crate::access::Perms::VIEW}),
        );
        readers.push((who, id));
    }
    put(&w, Table::Issues, START, json!({"workspaceId":w.ws,"projectId":shared,"creatorId":w.me,"title":"Visible"}));
    let before = read(&w, &readers[0].0);
    assert_eq!(total(&before), 1);
    assert_eq!(before["moments"][0]["title"], "Rohan created Visible");
    let folder = w.put(Table::Folders, json!({"workspaceId":w.ws,"projectId":shared,"restrictedTo":[w.me]}));
    let parent = put(
        &w,
        Table::Docs,
        START,
        json!({"workspaceId":w.ws,"projectId":shared,"folderId":folder,"createdBy":w.me,"title":"Private"}),
    );
    let child = put(
        &w,
        Table::Docs,
        START,
        json!({"workspaceId":w.ws,"projectId":shared,"parentId":parent,"createdBy":w.me,"title":"Private child"}),
    );
    put(
        &w,
        Table::DocRevisions,
        START,
        json!({"workspaceId":w.ws,"docId":child,"kind":"edit","createdBy":w.me,"createdAt":START}),
    );
    for (who, id) in &readers {
        put(
            &w,
            Table::Handoffs,
            START,
            json!({"workspaceId":w.ws,"projectId":shared,"memberId":id,"doing":"Private link",
            "links":[child],"writtenBy":who.name,"closedBy":who.name,"closedAt":START+2}),
        );
    }
    put(
        &w,
        Table::Handoffs,
        START,
        json!({"workspaceId":w.ws,"projectId":shared,"memberId":w.me,"doing":"Personal","writtenBy":"Owner","links":[]}),
    );
    let secret = put(
        &w,
        Table::Issues,
        START,
        json!({"workspaceId":w.ws,"projectId":private,"creatorId":w.me,"title":"Secret"}),
    );
    put(
        &w,
        Table::IssueActivity,
        START,
        json!({"issueId":secret,"kind":"change","body":"moved it from Todo to Done","authorId":w.me}),
    );
    put(
        &w,
        Table::Runs,
        START,
        json!({"workspaceId":w.ws,"projectId":shared,"issueId":secret,"agentId":w.me,"status":"failed","endedAt":START+1}),
    );
    let channel = w.put(Table::Channels, json!({"workspaceId":w.ws,"projectId":shared,"folderId":folder}));
    for id in [&channel, &w.general, &new_id(Table::Channels)] {
        put(&w, Table::Messages, START, json!({"workspaceId":w.ws,"channelId":id,"body":"private","editedAt":START+3}));
    }
    let user = w.ok(&w.owner, "users:me", json!({}))["_id"].clone();
    put(&w, Table::HistoryMessages, START, json!({"userId":user,"text":"Direct conversation"}));
    let board = put(&w, Table::Boards, START, json!({"workspaceId":w.ws,"projectId":private}));
    put(&w, Table::BoardOps, START, json!({"boardId":board,"by":w.me}));
    put(&w, Table::BoardComments, START, json!({"workspaceId":w.ws,"boardId":board,"by":w.me}));
    let db = w.put(Table::Databases, json!({"workspaceId":w.ws,"projectId":shared,"folderId":folder}));
    let row = w.put(Table::DatabaseRows, json!({"workspaceId":w.ws,"databaseId":db}));
    for table in [Table::DatabaseChanges, Table::DatabaseComments] {
        put(&w, table, START, json!({"workspaceId":w.ws,"databaseId":db,"rowId":row,"by":w.me}));
    }
    let visible = compare_month(&w, &readers[0].0, "2025-01", "UTC", START + 31 * DAY);
    assert_eq!(visible["days"].as_array().unwrap().len(), 1);
    assert_eq!(visible["days"][0]["counts"][0], 1);
    for (who, _) in readers {
        assert_eq!(compare_month(&w, &who, "2025-01", "UTC", START + 31 * DAY), visible);
        assert_eq!(read(&w, &who), before, "{}", who.name);
    }
    assert!(total(&read(&w, &w.owner)) > 10);
    assert_ne!(compare_month(&w, &w.owner, "2025-01", "UTC", START + 31 * DAY), visible);
}

#[test]
fn one_call_that_fills_many_cells_is_one_change() {
    let w = World::new("today-calls");
    let p = project(&w, "Sales");
    let table = || w.put(Table::Databases, json!({"workspaceId":w.ws,"projectId":p}));
    let (db, other) = (table(), table());
    let row = |db: &str, archived: bool| {
        w.put(Table::DatabaseRows, json!({"workspaceId":w.ws,"databaseId":db,"archived":archived}))
    };
    let (gone, one, two, there) = (row(&db, true), row(&db, false), row(&db, false), row(&other, false));
    let change = |at: i64, db: &str, row: &str, call: &str| {
        put(
            &w,
            Table::DatabaseChanges,
            START + at,
            json!({"workspaceId":w.ws,"databaseId":db,"rowId":row,"batchId":call}),
        );
    };
    // One call, whatever it touched first.
    for (at, row) in [&gone, &one, &one, &two].into_iter().enumerate() {
        change(at as i64, &db, row, "first");
    }
    assert_eq!(total(&read(&w, &w.owner)), 1);
    // The same call in a second table, the next call, and one that only touched a row that is archived.
    change(4, &other, &there, "first");
    change(5, &db, &one, "second");
    change(6, &db, &gone, "third");
    assert_eq!(total(&read(&w, &w.owner)), 3);
    // One that goes on for longer is counted again in each quarter of an hour, so a month is the sum of its days.
    change(QUARTER, &db, &one, "second");
    assert_eq!(total(&read(&w, &w.owner)), 4);
    // A table that is archived takes its changes with it.
    w.app.store.write(|t| t.patch(Table::Databases, &other, fields(json!({"archived":true})))).unwrap();
    assert_eq!(total(&read(&w, &w.owner)), 3);
}

#[test]
fn an_agent_key_cannot_call_the_personal_rpc_as_its_owner() {
    use crate::functions::agent_dispatch::{dispatch, sha256_hex, Dispatch, Reply};
    let w = World::new("today-agent");
    let key = w.ok(&w.owner, "keys:create", json!({"workspaceId":w.ws,"label":"Device"}));
    let hash = sha256_hex(key["key"].as_str().unwrap());
    let call = Dispatch {
        token_hash: &hash,
        agent: "writer@desk",
        action: "checkin",
        args: &json!({}),
        arg_keys: vec![],
        grant_token_hash: None,
        session: None,
    };
    assert!(matches!(dispatch(&w.app, &call), Reply::Result(_)));
    put(
        &w,
        Table::Handoffs,
        START,
        json!({"workspaceId":w.ws,"memberId":w.me,
        "writtenBy":"Writer via Rohan","doing":"Private","links":[]}),
    );
    assert_eq!(total(&read(&w, &w.owner)), 1);
    let request = Dispatch { action: "today:day", args: &input(&w), ..call };
    assert!(matches!(dispatch(&w.app, &request), Reply::Refused { .. }));
}

#[test]
fn saved_activity_counts_before_grouping_and_excludes_the_next_midnight() {
    let w = World::new("today-activity");
    let p = project(&w, "Design");
    let agent = w.add_agent("Codex");
    let doc = put(&w, Table::Docs, START, json!({"workspaceId":w.ws,"projectId":p,"createdBy":w.me,"title":"Plan"}));
    for i in 0..10 {
        put(
            &w,
            Table::DocRevisions,
            START + i,
            json!({"workspaceId":w.ws,"docId":doc,"createdBy":agent,"createdAt":START+i,"kind":"edit"}),
        );
    }
    put(
        &w,
        Table::DocRevisions,
        START,
        json!({"workspaceId":w.ws,"docId":doc,"createdBy":w.me,"createdAt":START,"kind":"created"}),
    );
    put(
        &w,
        Table::DocRevisions,
        START + 11,
        json!({"workspaceId":w.ws,"docId":doc,"createdBy":w.me,"createdAt":START+11,"kind":"status","reason":"Status: in_review → approved"}),
    );
    put(
        &w,
        Table::Handoffs,
        START + 12,
        json!({"workspaceId":w.ws,"projectId":p,"memberId":w.me,"doing":"Proof","writtenBy":"Editor via Rohan","links":[doc],"closedAt":START+13,"closedBy":"Rohan"}),
    );
    put(
        &w,
        Table::Runs,
        START + 14,
        json!({"workspaceId":w.ws,"projectId":p,"agentId":agent,
        "status":"queued","sentBy":w.me,"approvedLevel":"chat"}),
    );
    for (delta, status) in [(15, "done"), (16, "failed")] {
        put(
            &w,
            Table::Runs,
            START - DAY,
            json!({"workspaceId":w.ws,"projectId":p,"agentId":agent,"status":status,"endedAt":START+delta}),
        );
    }
    for at in [START - 1, START + QUARTER, START + DAY - 1, START + DAY] {
        put(&w, Table::Messages, at, json!({"workspaceId":w.ws,"channelId":w.general,"body":"Hello"}));
    }
    put(
        &w,
        Table::Messages,
        START - 1,
        json!({"workspaceId":w.ws,"channelId":w.general,"editedAt":START+QUARTER,"body":"Edited"}),
    );
    put(&w, Table::Messages, START, json!({"workspaceId":w.ws,"channelId":w.general,"deletedAt":START,"body":"Gone"}));
    let day = read(&w, &w.owner);
    assert_eq!(total(&day), 20);
    assert_eq!(day["buckets"][0]["count"], 17);
    assert_eq!(day["buckets"][1]["count"], 2);
    assert_eq!(day["buckets"][2]["count"], 0);
    assert_eq!(day["buckets"][95]["count"], 1);
    assert_eq!(day["moments"][0]["actor"]["kind"], "agent");
    assert_eq!(day["moments"][6]["title"], "Codex edited Plan");
    let kinds: Vec<_> = day["moments"].as_array().unwrap().iter().map(|m| m["kind"].as_str().unwrap()).collect();
    assert_eq!(
        kinds,
        [
            "runFailed",
            "runFinished",
            "runApproved",
            "handoffClosed",
            "handoffSent",
            "docApproved",
            "docEdited",
            "docCreated"
        ]
    );
}

#[test]
fn only_change_lines_can_report_a_decision() {
    let w = World::new("today-decisions");
    let project = project(&w, "Studio");
    let issue =
        put(&w, Table::Issues, START - DAY, json!({"workspaceId":w.ws,"projectId":project,"title":"Retina exports"}));
    for (i, (kind, body)) in [
        ("comment", "moved it from Todo to Done"),
        ("change", "renamed it to “moved it from Todo to Done”"),
        ("change", "assigned it to Sam"),
        ("change", "moved it from Todo to In review"),
        ("change", "recorded review round 1 of 3 by reviewer: changes asked for, 1 blocking finding"),
        ("change", "recorded review round 2 of 3 by reviewer: approved, 0 blocking findings"),
    ]
    .into_iter()
    .enumerate()
    {
        put(
            &w,
            Table::IssueActivity,
            START + i as i64,
            json!({"issueId":issue,"authorId":w.me,"kind":kind,"body":body}),
        );
    }
    put(
        &w,
        Table::IssueActivity,
        START + 8,
        json!({"issueId":issue,"github":{"url":"https://example.org"},
        "kind":"change","body":"moved it from In review to Done: merged a pull request"}),
    );
    let day = read(&w, &w.owner);
    assert_eq!(total(&day), 7);
    let moments = day["moments"].as_array().unwrap();
    assert_eq!(moments[0]["title"], "GitHub finished Retina exports");
    assert_eq!(moments[0]["actor"]["kind"], "system");
    let kinds: Vec<_> = moments.iter().map(|m| m["kind"].as_str().unwrap()).collect();
    assert_eq!(kinds, ["issueFinished", "issueApproved", "changesRequested", "issueReview", "issueAssigned"]);
}

#[test]
fn work_an_app_did_for_a_person_names_the_app() {
    let w = World::new("today-apps");
    let project = project(&w, "Studio");
    let issue = put(
        &w,
        Table::Issues,
        START,
        json!({"workspaceId":w.ws,"projectId":project,"title":"Retina exports","creatorId":w.me,
            "mcpClient":"Claude","mcpVia":"Rohan"}),
    );
    let done = |by: Value| {
        let mut row = json!({"issueId":issue,"authorId":w.me,"kind":"change","body":"moved it from Todo to Done"});
        row.as_object_mut().unwrap().extend(by.as_object().unwrap().clone());
        row
    };
    put(&w, Table::IssueActivity, START + 1, done(json!({"mcpClient":"Codex","mcpVia":"Rohan"})));
    put(&w, Table::IssueActivity, START + 2, done(json!({})));
    let day = read(&w, &w.owner);
    let said: Vec<_> = day["moments"].as_array().unwrap().iter().map(|m| (&m["title"], &m["actor"]["app"])).collect();
    assert_eq!(
        said,
        [
            (&json!("Rohan finished Retina exports"), &Value::Null),
            (&json!("Codex via Rohan finished Retina exports"), &json!("Codex")),
            (&json!("Claude via Rohan created Retina exports"), &json!("Claude")),
        ]
    );
    assert!(day["moments"].as_array().unwrap().iter().all(|m| m["actor"]["id"] == w.me.as_str()));
}

#[test]
fn bulk_actions_are_distinct_even_in_the_same_millisecond() {
    let w = World::new("today-bulk");
    let p = project(&w, "Delivery");
    let ids: Vec<_> = (0..6)
        .map(|i| w.ok(&w.owner, "issues:create", json!({"projectId":p,"title":format!("Item {i}")}))["id"].clone())
        .collect();
    w.ok(&w.owner, "issueBulk:update", json!({"workspaceId":w.ws,"issueIds":&ids[..5],"status":"done"}));
    w.ok(&w.owner, "issues:update", json!({"issueId":ids[5],"status":"done"}));
    w.app
        .store
        .write(|tx| {
            tx.conn().execute("update issueActivity set created=?1", [START])?;
            Ok(())
        })
        .unwrap();
    let day = read(&w, &w.owner);
    assert_eq!(total(&day), 6);
    assert_eq!(day["moments"].as_array().unwrap().len(), 2);
    assert!(day["moments"].as_array().unwrap().iter().any(|m| m["title"] == "Rohan finished 5 issues"));
}

#[test]
fn the_limit_only_applies_to_headlines_and_typing_is_not_a_dependency() {
    let w = World::new("today-limit");
    let p = project(&w, "Delivery");
    let (empty, reads) = w
        .app
        .store
        .read_tracked(|r| Ok(query(&Ctx::new(&w.app, &w.owner), r, input(&w), START)?.into_inner()))
        .unwrap();
    assert_eq!(total(&empty), 0);
    let tables = &reads.0[&format!("ws:{}", w.ws)];
    for name in ["issues", "issueActivity", "messages", "docRevisions", "docs", "runs"] {
        assert!(tables.contains(name), "{name}");
    }
    assert!(!tables.contains("docUpdates") && !tables.contains("docEdits"));
    for i in 0..61 {
        put(
            &w,
            Table::Issues,
            START + i,
            json!({"workspaceId":w.ws,"projectId":p,"creatorId":w.me,"title":format!("Task {i}")}),
        );
    }
    let day = read(&w, &w.owner);
    assert_eq!(total(&day), 61);
    assert_eq!(day["moments"].as_array().unwrap().len(), 60);
    assert_eq!(day["moments"][0]["at"], START + 60);
    assert_eq!(day["moments"][59]["at"], START + 1);
    assert_eq!(day["moreMoments"], true);
}

#[test]
fn a_busy_day_listens_to_as_many_topics_as_a_quiet_one() {
    let w = World::new("today-topics");
    let p = project(&w, "Delivery");
    let db = put(
        &w,
        Table::Databases,
        START - 1,
        json!({"workspaceId":w.ws,"projectId":p,"createdBy":w.me,"name":"Sales","properties":[]}),
    );
    let change = |i: i64| {
        let mine = json!({"workspaceId":w.ws,"projectId":p,"creatorId":w.me,"createdBy":w.me,"title":"One"});
        put(&w, Table::Issues, START + i, mine.clone());
        put(&w, Table::Docs, START + i, mine);
        let row = put(
            &w,
            Table::DatabaseRows,
            START - 1,
            json!({"workspaceId":w.ws,"databaseId":db,"createdBy":w.me,"title":"Row","values":{}}),
        );
        put(&w, Table::DatabaseChanges, START + i, json!({"workspaceId":w.ws,"databaseId":db,"rowId":row}));
    };
    let topics = || {
        let (day, reads) = w
            .app
            .store
            .read_tracked(|r| Ok(query(&Ctx::new(&w.app, &w.owner), r, input(&w), START)?.into_inner()))
            .unwrap();
        (total(&day), reads.0)
    };
    change(0);
    let (counted, quiet) = topics();
    assert_eq!(counted, 3);
    for heard in ["databases", "databaseRows", "deletionsUnderWay"] {
        assert!(quiet[&format!("ws:{}", w.ws)].contains(heard), "{heard}");
    }
    (1..20).for_each(change);
    assert_eq!(topics(), (60, quiet));
}

/// The day, and how many pages of the database file it looked at.
fn read_counted(w: &World, who: &Identity) -> (Value, i32) {
    use krnl_store::rusqlite::ffi::{sqlite3_db_status, SQLITE_DBSTATUS_CACHE_HIT, SQLITE_DBSTATUS_CACHE_MISS};
    let looked = |r: &Read| {
        let one = |what| {
            let (mut now, mut most) = (0, 0);
            // This read owns the connection, and nothing else uses it meanwhile.
            unsafe { sqlite3_db_status(r.conn().handle(), what, &mut now, &mut most, 1) };
            now
        };
        one(SQLITE_DBSTATUS_CACHE_HIT) + one(SQLITE_DBSTATUS_CACHE_MISS)
    };
    let read = |r: &Read| {
        looked(r);
        let day = query(&Ctx::new(&w.app, who), r, input(w), START)?.into_inner();
        Ok((day, looked(r)))
    };
    w.app.store.read(read).unwrap()
}

#[test]
fn a_busy_day_does_not_read_the_words_of_an_issue_or_a_page_for_each_change() {
    let w = World::new("today-words");
    let p = project(&w, "Studio");
    // Each is about 100 pages of the database file.
    let words = "A long brief. ".repeat(30_000);
    let issue = |at| {
        let row = json!({"workspaceId":w.ws,"projectId":p,"creatorId":w.me,"title":"Brief","description":words});
        put(&w, Table::Issues, at, row)
    };
    let page = |at| {
        let row = json!({"workspaceId":w.ws,"projectId":p,"createdBy":w.me,"title":"Plan","markdown":words});
        put(&w, Table::Docs, at, row)
    };
    let (old, new, plan) = (issue(START - DAY), issue(START), page(START - DAY));
    for i in 0..20 {
        page(START + i);
        for id in [&old, &new] {
            put(
                &w,
                Table::IssueActivity,
                START + i,
                json!({"issueId":id,"kind":"comment","body":"Yes","authorId":w.me}),
            );
        }
        let edit = json!({"workspaceId":w.ws,"docId":plan,"kind":"edit","createdBy":w.me,"createdAt":START+i});
        put(&w, Table::DocRevisions, START + i, edit);
        // A hand-off from the day before, which links to a page.
        let note = json!({"workspaceId":w.ws,"projectId":p,"memberId":w.me,"writtenBy":"Owner","links":[plan]});
        put(&w, Table::Handoffs, START - DAY + i, note);
    }
    let (day, looked) = read_counted(&w, &w.owner);
    assert_eq!(total(&day), 1 + 20 + 40 + 20);
    assert_eq!(day["moments"].as_array().unwrap().len(), 1 + 20 + 1);
    // About 1,100. It was 47,000 when each change read its issue again, and each page and hand-off its words.
    assert!(looked < 3_000, "the day looked at {looked} pages of the file");
}

#[test]
fn work_on_the_issues_of_another_workspace_is_neither_counted_nor_heard() {
    let w = World::new("today-elsewhere");
    let p = project(&w, "Studio");
    let other = new_id(Table::Workspaces);
    let mine = json!({"workspaceId":w.ws,"projectId":p,"creatorId":w.me,"title":"Mine"});
    let change = |issue: &str, at| {
        let row = json!({"issueId":issue,"kind":"change","body":"moved it from Todo to Done","authorId":w.me});
        put(&w, Table::IssueActivity, at, row);
    };
    change(&put(&w, Table::Issues, START - DAY, mine), START);
    let listen = || {
        let ask = |r: &Read| Ok(query(&Ctx::new(&w.app, &w.owner), r, input(&w), START)?.into_inner());
        let (day, reads) = w.app.store.read_tracked(ask).unwrap();
        (day, reads.0)
    };
    let before = listen();
    assert_eq!(total(&before.0), 1);
    for at in [START - DAY, START] {
        let theirs = json!({"workspaceId":other,"creatorId":w.me,"title":"Theirs"});
        change(&put(&w, Table::Issues, at, theirs), START + 1);
    }
    change(&new_id(Table::Issues), START + 2);
    assert_eq!(listen(), before);
}

// A bot that fills 6,000 rows each night. Run with cargo test -p krnl-api --lib measure_a_bots_month -- --ignored --nocapture.
#[test]
#[ignore = "local SQLCipher timing"]
fn measure_a_bots_month() {
    let w = World::new("today-bot");
    let p = project(&w, "Studio");
    let db = w.put(Table::Databases, json!({"workspaceId":w.ws,"projectId":p}));
    w.app
        .store
        .write(|t| {
            t.conn().pragma_update(None, "cache_size", -196608)?;
            let mut rows = t.conn().prepare("insert into databaseRows (id,created,doc) values (?1,?2,?3)")?;
            let ids: Vec<_> = (0..6_000).map(|_| new_id(Table::DatabaseRows)).collect();
            for id in &ids {
                let row = json!({"workspaceId":w.ws,"databaseId":db,"title":"@someone","values":{"notes":"x".repeat(900)}});
                rows.execute((id, START - 60 * DAY, row.to_string()))?;
            }
            let mut changes = t.conn().prepare("insert into databaseChanges (id,created,doc) values (?1,?2,?3)")?;
            for i in 0..190_000 {
                let at = START - DAY * (1 + i / 6_000) + QUARTER * 95 + i % 6_000;
                let change = json!({"workspaceId":w.ws,"databaseId":db,"rowId":ids[(i % 6_000) as usize],"propertyId":"p1",
                    "before":{"number":i},"after":{"number":i + 1},"by":w.me,"at":at,"batchId":format!("b{}", i / 100)});
                changes.execute((new_id(Table::DatabaseChanges), at, change.to_string()))?;
            }
            Ok(())
        })
        .unwrap();
    for _ in 0..3 {
        let now = std::time::Instant::now();
        let month = month_for(&w, &w.owner, "2024-12", "UTC", START).unwrap();
        println!("{} days in {:.0} ms", month["days"].as_array().unwrap().len(), now.elapsed().as_secs_f64() * 1000.);
    }
}

// Run with cargo test -p krnl-api --lib measure_day -- --ignored --nocapture.
// Direct inserts avoid timing import, sync and notification work during setup.
#[test]
#[ignore = "local SQLCipher timing comparison"]
fn measure_day() {
    use std::time::Instant;
    let w = World::new("today-timing");
    let p = project(&w, "Studio");
    let actor = w.add_agent("Codex");
    let doc =
        put(&w, Table::Docs, START - DAY, json!({"workspaceId":w.ws,"projectId":p,"title":"Notes","createdBy":w.me}));
    let board = w.put(Table::Boards, json!({"workspaceId":w.ws,"projectId":p}));
    let db = w.put(Table::Databases, json!({"workspaceId":w.ws,"projectId":p}));
    let row = w.put(Table::DatabaseRows, json!({"workspaceId":w.ws,"databaseId":db}));
    let sources = [
        (Table::Issues, 20_000),
        (Table::Messages, 200_000),
        (Table::IssueActivity, 50_000),
        (Table::Runs, 10_000),
        (Table::DocRevisions, 10_000),
        (Table::BoardOps, 2_000),
        (Table::BoardComments, 2_000),
        (Table::DatabaseChanges, 2_000),
        (Table::DatabaseComments, 2_000),
    ];
    w.app
        .store
        .write(|t| {
            // Only the seeding transaction uses this writer. Reads use the normal pool.
            t.conn().pragma_update(None, "cache_size", -196608)?;
            let mut ids = Vec::new();
            for (table, n) in sources {
                let sql = format!("insert into {} (id,created,doc) values (?1,?2,?3)", table.name());
                let mut stmt = t.conn().prepare(&sql)?;
                for i in 0..n {
                    let id = new_id(table);
                    let at = START - DAY * (i % 365) + QUARTER * (i % 96);
                    let data = match table {
                        Table::Issues => {
                            ids.push(id.clone());
                            json!({"workspaceId":w.ws,"projectId":p,"number":i+1,
                            "title":"Retina exports","creatorId":w.me,"status":"done"})
                        }
                        Table::IssueActivity => json!({"issueId":ids[i as usize%ids.len()],
                        "authorId":actor,"kind":"change","body":"moved it from Todo to Done"}),
                        Table::Messages => {
                            let mut m = json!({"workspaceId":w.ws,"channelId":w.general,
                            "body":"Updated the brief","authorId":w.me,"kind":"note"});
                            if i % 10 == 0 {
                                m["editedAt"] = json!(at + 1);
                            }
                            m
                        }
                        Table::DocRevisions => json!({"workspaceId":w.ws,"docId":doc,
                        "revision":i,"createdBy":w.me,"createdAt":at,"kind":"edit"}),
                        Table::Runs => json!({"workspaceId":w.ws,"projectId":p,"agentId":actor,
                        "status":"done","endedAt":at}),
                        Table::BoardOps => json!({"boardId":board,"by":w.me}),
                        Table::BoardComments => json!({"workspaceId":w.ws,"boardId":board,"by":w.me}),
                        _ => json!({"workspaceId":w.ws,"databaseId":db,"rowId":row,"by":w.me}),
                    };
                    stmt.execute((&id, at, data.to_string()))?;
                }
            }
            Ok(())
        })
        .unwrap();
    let measure = |n: usize| {
        let expected = read(&w, &w.owner);
        let mut times = Vec::new();
        for _ in 0..n {
            let now = Instant::now();
            let day = read(&w, &w.owner);
            times.push(now.elapsed().as_secs_f64() * 1000.);
            assert_eq!(day, expected);
        }
        times.sort_by(f64::total_cmp);
        println!(
            "{} events, {n} calls: median {:.2} ms, p95 {:.2} ms",
            total(&expected),
            times[n / 2],
            times[n * 95 / 100]
        );
        expected
    };
    println!("With the day indexes");
    let indexed = measure(100);
    assert_eq!(total(&indexed), 1_122);
    let december = compare_month(&w, &w.owner, "2024-12", "UTC", START);
    let mut times = Vec::new();
    for _ in 0..100 {
        let now = Instant::now();
        let month = month_for(&w, &w.owner, "2024-12", "UTC", START).unwrap();
        times.push(now.elapsed().as_secs_f64() * 1000.);
        assert_eq!(month, december);
    }
    times.sort_by(f64::total_cmp);
    let events: u64 = december["days"]
        .as_array()
        .unwrap()
        .iter()
        .flat_map(|d| d["counts"].as_array().unwrap())
        .map(|v| v.as_u64().unwrap())
        .sum();
    println!("December, {events} events, 100 calls: median {:.2} ms, p95 {:.2} ms", times[50], times[95]);
    w.app
        .store
        .write(|t| {
            for name in [
                "activity",
                "runs",
                "message_edits",
                "revisions",
                "board_ops",
                "board_comments",
                "table_changes",
                "comments",
            ] {
                t.conn().execute_batch(&format!("drop index today_{name}"))?;
            }
            Ok(())
        })
        .unwrap();
    println!("Without the day indexes");
    assert_eq!(indexed, measure(20));
}

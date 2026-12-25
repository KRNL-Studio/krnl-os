//! The library's list: every kind together and in order, a page at a time without gaps, and only what the reader may
//! open.

use krnl_core::Table;
use krnl_store::test_support::{decoded, statements};
use krnl_store::Read;
use serde_json::{json, Value};

use crate::functions::fields;
use crate::functions::world::World;
use crate::rpc::Ctx;
use crate::Identity;

struct Shelf {
    w: World,
    project: String,
    /// Closed to everyone but the owner.
    private: String,
    sam: Identity,
}

fn shelf(name: &str) -> Shelf {
    let w = World::new(name);
    let id = |v: Value| v.as_str().unwrap().to_owned();
    let project = id(w.ok(&w.owner, "projects:create", json!({ "workspaceId": w.ws, "name": "Research" })));
    let (sam, _) = w.join("sam");
    let private = id(w.ok(&w.owner, "folders:create", json!({ "projectId": project, "name": "Private" })));
    w.ok(&w.owner, "folders:setAccess", json!({ "folderId": private, "members": [] }));
    Shelf { w, project, private, sam }
}

impl Shelf {
    /// A page that changed at `at`, made in the order they are put.
    fn page(&self, title: &str, at: f64, more: Value) -> String {
        let mut row = json!({ "workspaceId": self.w.ws, "projectId": self.project, "title": title, "markdown": "",
            "createdBy": self.w.me, "updatedBy": self.w.me, "updatedAt": at, "archived": false });
        for (k, v) in more.as_object().unwrap() {
            row[k] = v.clone();
        }
        self.w.put(Table::Docs, row)
    }

    fn canvas(&self, name: &str, at: f64, more: Value) -> String {
        let board = json!({ "id": "b", "name": name, "cards": [
            { "id": "c1", "x": 10, "y": 20, "width": { "mode": "fixed", "value": 300 }, "components": [{ "text": "Start" }] },
        ] });
        let mut row = json!({ "workspaceId": self.w.ws, "projectId": self.project, "name": name,
            "board": board.to_string(), "createdBy": self.w.me, "updatedBy": self.w.me, "updatedAt": at,
            "snapshotAt": at, "theme": "paper", "archived": false });
        for (k, v) in more.as_object().unwrap() {
            row[k] = v.clone();
        }
        self.w.put(Table::Boards, row)
    }

    fn app(&self, title: &str, at: f64, cover: Option<Value>) -> String {
        let mut spec = json!({ "specVersion": 1, "root": { "type": "stack", "id": "root", "children": [] } });
        if let Some(cover) = cover {
            spec["cover"] = cover;
        }
        self.w.put(
            Table::UiPages,
            json!({ "workspaceId": self.w.ws, "projectId": self.project, "title": title, "slug": title.to_lowercase(),
                "specVersion": 1, "version": 1, "archived": false, "createdBy": self.w.me, "updatedBy": self.w.me,
                "createdAt": at, "updatedAt": at, "spec": spec }),
        )
    }

    fn file(&self, page: &str, name: &str, kind: &str) -> String {
        self.w.put(
            Table::DocMedia,
            json!({ "docId": page, "workspaceId": self.w.ws, "storageId": krnl_core::new_id(Table::Storage),
                "createdBy": self.w.me, "name": name, "size": 12, "contentType": kind }),
        )
    }

    fn list(&self, who: &Identity, more: Value) -> Value {
        let mut a = json!({ "workspaceId": self.w.ws, "projectId": self.project,
            "paginationOpts": { "numItems": 50, "cursor": null } });
        for (k, v) in more.as_object().unwrap() {
            a[k] = v.clone();
        }
        self.w.ok(who, "library:page", a)
    }

    fn titles(&self, who: &Identity, more: Value) -> Vec<String> {
        titles(&self.list(who, more))
    }
}

fn titles(got: &Value) -> Vec<String> {
    got["page"].as_array().unwrap().iter().map(|r| r["title"].as_str().unwrap().to_owned()).collect()
}

/// Later than anything the store stamps by itself, so a test's own times decide the order.
const LATER: f64 = 4_000_000_000_000.0;

#[test]
fn every_kind_is_one_list_newest_first_with_what_a_picture_of_it_shows() {
    let s = shelf("library-kinds");
    let plan = s.page(
        "Plan",
        LATER + 1.0,
        json!({ "icon": "📌", "docType": "brief", "blocks": [
            { "type": "heading", "content": [{ "type": "text", "text": "Goals" }] },
            { "type": "paragraph", "content": [] },
            { "type": "paragraph", "content": [{ "type": "text", "text": "Ship " },
                { "type": "link", "content": [{ "type": "text", "text": "it" }] }] },
            { "type": "bulletListItem", "content": [{ "type": "text", "text": "One" }],
              "children": [{ "type": "image", "props": {} }] },
        ] }),
    );
    s.canvas("Map", LATER + 3.0, json!({}));
    let cover = json!({ "colour": "#1f8a5b", "drawing": "coin", "says": [{ "say": "All paid" }] });
    s.app("Spend", LATER + 2.0, Some(cover.clone()));
    let table = s.w.ok(
        &s.w.owner,
        "databases:create",
        json!({ "workspaceId": s.w.ws, "projectId": s.project, "name": "Testers", "properties": [
            { "id": "p_name", "name": "Name", "type": "title" }, { "id": "p_age", "name": "Age", "type": "number" }] }),
    );
    for (name, age) in [("Maya", 20), ("Sam", 40)] {
        s.w.ok(
            &s.w.owner,
            "databases:rowsAdd",
            json!({ "databaseId": table, "rows": [{ "p_name": name, "p_age": age }] }),
        );
    }
    s.file(&plan, "Budget.pdf", "application/pdf");
    s.file(&plan, "Screenshot.png", "image/png");

    let got = s.list(&s.w.owner, json!({ "pictures": true }));
    let rows = got["page"].as_array().unwrap();
    let kinds: Vec<_> = rows.iter().map(|r| (r["kind"].as_str().unwrap(), r["title"].as_str().unwrap())).collect();
    // The file and the table were made just now; the rest say they changed later.
    assert_eq!(
        kinds,
        [("canvas", "Map"), ("app", "Spend"), ("page", "Plan"), ("file", "Budget.pdf"), ("table", "Testers")]
    );
    assert_eq!(rows[0]["shape"], json!([[10, 20, 300, 180, 5]]));
    assert_eq!(rows[0]["count"], 1);
    assert_eq!((&rows[1]["cover"], &rows[1]["version"], rows[1].get("shape")), (&cover, &json!(1), None));
    assert_eq!(rows[2]["shape"], json!([["h", 5], ["p", 7], ["l", 3], ["i", 1]]));
    assert_eq!(
        (&rows[2]["icon"], &rows[2]["docType"], &rows[2]["status"]),
        (&json!("📌"), &json!("brief"), &json!("draft"))
    );
    assert_eq!(rows[2]["by"], json!({ "id": s.w.me, "name": rows[2]["by"]["name"], "kind": "human" }));
    assert_eq!(rows[3]["page"], json!({ "id": plan, "title": "Plan" }));
    assert_eq!(rows[4]["count"], 2);
    assert_eq!(rows[4]["shape"], json!({ "of": "bars", "rows": [[4, 0.5], [3, 1.0]] }));
    assert_eq!((&got["isDone"], &got["continueCursor"]), (&json!(true), &json!("")));

    // Without pictures the same rows say nothing of their content.
    let bare = s.list(&s.w.owner, json!({}));
    assert!(bare["page"].as_array().unwrap().iter().all(|r| r.get("shape").is_none() && r.get("cover").is_none()));
    // An app from before covers is listed without one.
    s.app("Older", LATER + 9.0, None);
    let older = s.list(&s.w.owner, json!({ "pictures": true, "kinds": ["app"] }));
    assert_eq!((&older["page"][0]["title"], older["page"][0].get("cover")), (&json!("Older"), None));
    // Across the workspace the same things are there, each with its project.
    let everywhere = s.w.ok(
        &s.w.owner,
        "library:page",
        json!({ "workspaceId": s.w.ws, "paginationOpts": { "numItems": 50, "cursor": null } }),
    );
    let found = titles(&everywhere);
    assert!(["Map", "Spend", "Plan", "Budget.pdf", "Testers"].iter().all(|t| found.contains(&(*t).to_owned())));
}

#[test]
fn markdown_pages_have_a_picture_too() {
    let s = shelf("library-markdown");
    s.page(
        "Notes",
        LATER,
        json!({ "markdown": "# Title\n\nWords here\n\n1. First\n- Second\n```\ncode\n```\n> Quote\n---" }),
    );
    let got = s.list(&s.w.owner, json!({ "pictures": true, "kinds": ["page"] }));
    assert_eq!(got["page"][0]["shape"], json!([["h", 5], ["p", 10], ["l", 8], ["l", 6], ["c", 4], ["q", 5], ["d", 1]]));
}

#[test]
fn pages_of_the_list_join_up_while_things_change() {
    let s = shelf("library-paging");
    let ids: Vec<String> = (0..7).map(|n| s.page(&format!("P{n}"), LATER - f64::from(n), json!({}))).collect();
    let page = |cursor: Value, end: Option<Value>| {
        let mut opts = json!({ "numItems": 3, "cursor": cursor });
        if let Some(end) = end {
            opts["endCursor"] = end;
        }
        s.list(&s.w.owner, json!({ "kinds": ["page"], "paginationOpts": opts }))
    };
    let first = page(Value::Null, None);
    assert_eq!(titles(&first), ["P0", "P1", "P2"]);
    let end = first["continueCursor"].clone();
    let second = page(end.clone(), None);
    assert_eq!(titles(&second), ["P3", "P4", "P5"]);
    assert_eq!((&first["isDone"], &second["isDone"]), (&json!(false), &json!(false)));
    let third = page(second["continueCursor"].clone(), None);
    assert_eq!((titles(&third), &third["isDone"]), (vec!["P6".to_owned()], &json!(true)));

    // Someone edits a page further down: it goes to the top, and nothing falls between the pages already read.
    s.w.patch(Table::Docs, &ids[4], json!({ "updatedAt": LATER + 1.0 }));
    let grown = page(Value::Null, Some(end.clone()));
    assert_eq!(titles(&grown), ["P4", "P0", "P1", "P2"]);
    assert_eq!(grown["continueCursor"], end);
    let rest = page(end.clone(), Some(second["continueCursor"].clone()));
    assert_eq!(titles(&rest), ["P3", "P5"]);

    // A cursor belongs to one order.
    let mixed = json!({ "workspaceId": s.w.ws, "projectId": s.project, "sort": "name",
        "paginationOpts": { "numItems": 3, "cursor": end } });
    assert!(s.w.refused(&s.w.owner, "library:page", mixed).contains("cursor"));
}

#[test]
fn the_reader_picks_the_order() {
    let s = shelf("library-sort");
    s.page("banana", LATER + 2.0, json!({}));
    s.page("Cherry", LATER + 3.0, json!({}));
    s.canvas("apple", LATER + 1.0, json!({}));
    assert_eq!(s.titles(&s.w.owner, json!({})), ["Cherry", "banana", "apple"]);
    assert_eq!(s.titles(&s.w.owner, json!({ "sort": "made" })), ["apple", "Cherry", "banana"]);
    assert_eq!(s.titles(&s.w.owner, json!({ "sort": "name" })), ["apple", "banana", "Cherry"]);
}

#[test]
fn a_closed_folder_hides_everything_filed_in_it() {
    let s = shelf("library-private");
    let secret = s.page("Secret", LATER, json!({ "folderId": s.private }));
    // A page under it is filed where it is, and so is a file on it.
    s.page("Under secret", LATER, json!({ "parentId": secret }));
    s.file(&secret, "Secret.pdf", "application/pdf");
    s.canvas("Secret map", LATER, json!({ "folderId": s.private }));
    let open = s.page("Open", LATER, json!({}));
    s.page("Under open", LATER, json!({ "parentId": open }));

    let mut seen = s.titles(&s.sam, json!({}));
    seen.sort();
    assert_eq!(seen, ["Open", "Under open"]);
    assert_eq!(s.titles(&s.w.owner, json!({})).len(), 6);
    // The folder itself, and what is filed nowhere.
    assert_eq!(s.titles(&s.sam, json!({ "folderId": s.private })), Vec::<String>::new());
    let mut inside = s.titles(&s.w.owner, json!({ "folderId": s.private }));
    inside.sort();
    assert_eq!(inside, ["Secret", "Secret map", "Secret.pdf", "Under secret"]);
    assert_eq!(s.titles(&s.w.owner, json!({ "folderId": null })).len(), 2);
    let under = s.list(&s.sam, json!({}));
    let under = under["page"].as_array().unwrap().iter().find(|r| r["title"] == "Under open").unwrap();
    assert_eq!(under["page"], json!({ "id": open, "title": "Open" }));

    // Nobody outside the workspace is told anything.
    let stranger = crate::functions::world::person("stranger");
    s.w.ok(&stranger, "users:ensure", json!({}));
    assert_eq!(s.titles(&stranger, json!({})), Vec::<String>::new());
}

#[test]
fn filters_leave_out_what_was_not_asked_for() {
    let s = shelf("library-filters");
    let note = s.page("Note", LATER + 5.0, json!({}));
    s.page("Brief", LATER + 4.0, json!({ "docType": "brief", "status": "in_review" }));
    s.page("Old", LATER + 3.0, json!({ "archived": true }));
    s.canvas("Old map", LATER + 2.0, json!({ "archived": true }));
    s.canvas("Map", LATER + 1.0, json!({}));
    s.file(&note, "Shot.png", "image/png");
    // The page behind a database row is read in its table.
    s.page("Row page", LATER, json!({ "databaseRowId": krnl_core::new_id(Table::DatabaseRows) }));

    let owner = &s.w.owner;
    assert_eq!(s.titles(owner, json!({})), ["Note", "Brief", "Map"]);
    assert_eq!(s.titles(owner, json!({ "kinds": ["canvas"] })), ["Map"]);
    // Asked for by name, a picture is a file.
    assert_eq!(s.titles(owner, json!({ "kinds": ["file"] })), ["Shot.png"]);
    assert_eq!(s.titles(owner, json!({ "docType": "brief" })), ["Brief"]);
    assert_eq!(s.titles(owner, json!({ "docType": "note" })), ["Note"]);
    assert_eq!(s.titles(owner, json!({ "status": "in_review" })), ["Brief"]);
    assert_eq!(s.titles(owner, json!({ "archived": true })), ["Old", "Old map"]);
}

#[test]
fn a_decision_is_listed_only_when_something_is_asked_for() {
    let s = shelf("library-decisions");
    s.page("Note", LATER + 3.0, json!({}));
    s.page("Three plans", LATER + 2.0, json!({ "docType": "decision", "status": "in_review" }));
    s.page("Five plans", LATER + 1.0, json!({ "docType": "decision", "archived": true }));
    s.page("Filed", LATER, json!({ "docType": "decision", "folderId": s.private }));

    let owner = &s.w.owner;
    assert_eq!(s.titles(owner, json!({})), ["Note"]);
    assert_eq!(s.titles(owner, json!({ "folderId": null })), ["Note"]);
    for (asked, found) in [
        (json!({ "kinds": ["page"] }), vec!["Note", "Three plans", "Filed"]),
        (json!({ "docType": "decision" }), vec!["Three plans", "Filed"]),
        (json!({ "status": "in_review" }), vec!["Three plans"]),
        (json!({ "archived": true }), vec!["Five plans"]),
        (json!({ "folderIds": [s.private] }), vec!["Filed"]),
        (json!({ "folderId": s.private }), vec!["Filed"]),
    ] {
        assert_eq!(s.titles(owner, asked), found);
    }
}

#[test]
fn a_long_library_is_read_a_page_at_a_time() {
    let s = shelf("library-long");
    for n in 0..60 {
        // Only the last few match, so the first call stops at its budget and says there is more.
        let kind = if n < 5 { "brief" } else { "note" };
        s.page(&format!("P{n}"), LATER + f64::from(n), json!({ "docType": kind }));
    }
    let first = s.list(&s.w.owner, json!({ "docType": "brief" }));
    assert_eq!((titles(&first).len(), &first["isDone"]), (0, &json!(false)));
    let rest = s.list(
        &s.w.owner,
        json!({ "docType": "brief", "paginationOpts": { "numItems": 50, "cursor": first["continueCursor"] } }),
    );
    assert_eq!(
        (titles(&rest), &rest["isDone"]),
        (vec!["P4".into(), "P3".into(), "P2".into(), "P1".into(), "P0".into()], &json!(true))
    );
}

/// The cursor of an answer, and all of the answer as text, to look for a name in.
fn told(got: &Value) -> (Value, String) {
    (got["continueCursor"].clone(), got.to_string())
}

#[test]
fn a_cursor_never_names_a_page_the_reader_may_not_open() {
    let s = shelf("library-cursor");
    let hidden: Vec<String> = (0..super::ROWS_READ + 10)
        .map(|n| s.page(&format!("Bonus plan {n:03}"), LATER, json!({ "folderId": s.private })))
        .collect();
    for title in ["Agenda", "Zebra crossing", "Zoo"] {
        s.page(title, LATER, json!({}));
    }
    let page = |cursor: Value, end: Option<&Value>| {
        let mut opts = json!({ "numItems": 2, "cursor": cursor });
        if let Some(end) = end {
            opts["endCursor"] = end.clone();
        }
        s.list(&s.sam, json!({ "sort": "name", "paginationOpts": opts }))
    };

    // One page to read, then more closed ones than a call reads. The call stops among them, and says so without a name.
    let first = page(Value::Null, None);
    let (stopped, all) = told(&first);
    assert_eq!((titles(&first), &first["isDone"]), (vec!["Agenda".to_owned()], &json!(false)));
    assert!(!all.to_lowercase().contains("bonus"), "{all}");

    // The next call goes on from there and reaches what they can see.
    let second = page(stopped.clone(), None);
    assert_eq!(
        (titles(&second), &second["isDone"]),
        (vec!["Zebra crossing".to_owned(), "Zoo".to_owned()], &json!(true))
    );

    // Nothing shown at all by a call: still no name.
    let none = s.list(&s.sam, json!({ "sort": "name", "folderId": s.private }));
    let (_, all) = told(&none);
    assert_eq!((titles(&none).len(), &none["isDone"]), (0, &json!(false)));
    assert!(!all.to_lowercase().contains("bonus"), "{all}");

    // The closed page the call stopped at gets another name, or goes. The list goes on from the last page shown, so it
    // neither starts again nor leaves out what would now be behind it.
    let at = hidden.iter().find(|id| stopped.as_str().unwrap().contains(id.as_str())).unwrap();
    s.w.patch(Table::Docs, at, json!({ "title": "Zz" }));
    let again = page(stopped.clone(), None);
    let (next, all) = told(&again);
    assert_eq!((titles(&again).len(), &again["isDone"]), (0, &json!(false)));
    assert!(!all.to_lowercase().contains("bonus"), "{all}");
    let rest = page(next.clone(), None);
    assert_eq!((titles(&rest), &rest["isDone"]), (vec!["Zebra crossing".to_owned(), "Zoo".to_owned()], &json!(false)));
    // The page before keeps its end, and the two still join up.
    assert_eq!(titles(&page(Value::Null, Some(&stopped))), ["Agenda"]);
    assert_eq!(titles(&page(stopped, Some(&next))), Vec::<String>::new());
}

/// The statements a list ran, the bytes of rows it read, and what it answered.
fn work(s: &Shelf, more: Value) -> (Vec<String>, usize, Value) {
    let mut a =
        json!({ "workspaceId": s.w.ws, "projectId": s.project, "paginationOpts": { "numItems": 50, "cursor": null } });
    a.as_object_mut().unwrap().extend(fields(more));
    let ctx = Ctx::new(&s.w.app, &s.w.owner);
    let ask = |r: &Read| super::page(&ctx, r, a.clone()).unwrap().into_inner();
    let ran = statements(&s.w.app.store, |r| {
        ask(r);
        Ok(())
    });
    let (got, read) = decoded(|| s.w.app.store.read(|r| Ok(ask(r))).unwrap());
    (ran.unwrap(), read, got)
}

/// Every screen asks for the library. A table's row says who last changed it, and once read 64 changes for that, twice.
#[test]
fn a_table_costs_the_same_however_much_it_holds_and_however_often_it_changed() {
    let s = shelf("library-table-work");
    let database = s.w.ok(
        &s.w.owner,
        "databases:create",
        json!({ "workspaceId": s.w.ws, "projectId": s.project, "name": "Testers", "properties": [
            { "id": "p_name", "name": "Name", "type": "title" }] }),
    );
    let add = |names: std::ops::Range<usize>, archived: bool| {
        for n in names {
            let values = json!({ "p_name": format!("Tester number {n:03}") });
            s.w.put(
                Table::DatabaseRows,
                json!({ "workspaceId": s.w.ws, "databaseId": database, "values": values, "archived": archived }),
            );
            s.w.put(
                Table::DatabaseChanges,
                json!({ "workspaceId": s.w.ws, "databaseId": database, "at": LATER + n as f64, "by": s.w.me,
                        "before": "x".repeat(500) }),
            );
        }
    };
    let pictures = json!({ "pictures": true });
    add(0..6, false);
    let (few, short, _) = work(&s, pictures.clone());
    add(6..70, false);
    let (many, long, got) = work(&s, pictures.clone());
    assert_eq!(few, many);
    assert!(long < short + 100, "{long} bytes for a long table, {short} for a short one");
    assert_eq!(got["page"][0]["editedAt"], LATER + 69.0);
    assert_eq!(got["page"][0]["shape"]["rows"], json!(vec![json!([17, 0]); 6]));
}

/// A table that begins with archived rows is drawn from the first ones that are not.
#[test]
fn a_picture_of_a_table_passes_over_its_archived_rows() {
    let s = shelf("library-table-archived");
    let database = s.w.ok(
        &s.w.owner,
        "databases:create",
        json!({ "workspaceId": s.w.ws, "projectId": s.project, "name": "Testers", "properties": [
            { "id": "p_name", "name": "Name", "type": "title" }] }),
    );
    let row = |name: String, archived: bool| {
        s.w.put(
            Table::DatabaseRows,
            json!({ "workspaceId": s.w.ws, "databaseId": database, "values": { "p_name": name }, "archived": archived }),
        );
    };
    let lengths = || {
        let got = s.list(&s.w.owner, json!({ "pictures": true }));
        let rows = got["page"][0]["shape"]["rows"].as_array().unwrap().clone();
        rows.iter().map(|row| row[0].as_u64().unwrap()).collect::<Vec<_>>()
    };
    row("a".into(), false);
    (0..75).for_each(|_| row("gone".into(), true));
    assert_eq!(lengths(), [1]);
    (2..12).for_each(|n| row("a".repeat(n), false));
    assert_eq!(lengths(), [1, 2, 3, 4, 5, 6]);
}

/// Every screen counts what waits for a review, and once opened each page of the workspace to find it.
#[test]
fn a_status_is_found_without_opening_the_pages_of_another() {
    let s = shelf("library-status-work");
    s.page("Ready", LATER, json!({ "status": "in_review" }));
    let waiting = json!({ "status": "in_review" });
    let (few, _, _) = work(&s, waiting.clone());
    for n in 0..60 {
        s.page(&format!("Draft {n}"), LATER + 1.0, if n % 2 == 0 { json!({}) } else { json!({ "status": "draft" }) });
    }
    let (many, _, got) = work(&s, waiting);
    assert_eq!(few, many);
    // The 60 drafts are more than one call reads (`ROWS_READ`), and the page is still found at once.
    assert_eq!((titles(&got), &got["isDone"]), (vec!["Ready".to_owned()], &json!(true)));
    assert_eq!(s.titles(&s.w.owner, json!({ "status": "draft" })).len(), 50);
}

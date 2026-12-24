//! What an issue key, a project key or an item to file finds for someone who sees one project of several: a project
//! or issue they cannot see is answered as one that is not there.

use krnl_core::{AppError, AppResult, Table};
use serde_json::{json, Value};

use crate::access::Perms;
use crate::functions::delete_forever::tests::Fx;

const HERS: &str = "claude@pad";
const HIS: &str = "codex@mac";

/// Vale, which Priya sees, and Skunkworks, which only its owner Rohan does, each with an issue. And a key for an AI
/// of each of them.
struct Two {
    x: Fx,
    skunkworks: String,
    /// Skunkworks's key, and its issue's id.
    key: String,
    hidden: String,
    /// Vale's issue: its key and its id.
    seen: (String, String),
    priyas: String,
    rohans: String,
}

impl Two {
    fn new(name: &str) -> Two {
        let x = Fx::new(name);
        let skunkworks = x.w.project(&x.s, "Skunkworks");
        let made = |project: &str, title: &str| x.w.issue(&x.s, json!({ "projectId": project, "title": title }));
        let (seen, hidden) = (made(&x.vale, "Fit the door"), made(&skunkworks, "Paint it black"));
        let text = |v: &Value| v.as_str().unwrap().to_owned();
        let key = text(&hidden["key"]).split_once('-').unwrap().0.to_owned();
        let (_, rohans) = x.w.key(&x.s, "MacBook");
        let (id, priyas) = x.w.key(&x.s, "ThinkPad");
        x.w.patch(Table::ApiKeys, &id, json!({ "createdBy": x.priya_id }));
        x.w.ok(&rohans, HIS, "checkin", json!({}));
        x.w.ok(&priyas, HERS, "checkin", json!({}));
        x.w.set_access(&x.priya_id, None, json!(Perms::NONE));
        x.w.set_access(&x.priya_id, Some(&x.vale), json!(Perms::ALL_EDIT));
        Two {
            skunkworks,
            key,
            hidden: text(&hidden["id"]),
            seen: (text(&seen["key"]), text(&seen["id"])),
            priyas,
            rohans,
            x,
        }
    }

    /// A call by Priya's AI, and by Rohan's.
    fn hers(&self, action: &str, a: Value) -> AppResult<Value> {
        self.x.w.call(&self.priyas, HERS, action, a)
    }

    fn his(&self, action: &str, a: Value) -> AppResult<Value> {
        self.x.w.call(&self.rohans, HIS, action, a)
    }
}

fn refusal(r: AppResult<Value>) -> String {
    match r {
        Err(AppError::App { message, .. }) => message,
        other => panic!("expected a refusal, got {other:?}"),
    }
}

#[test]
fn a_key_several_projects_share_is_looked_up_in_the_projects_the_caller_sees() {
    let t = Two::new("names-shared");
    let (key, issue) = &t.seen;
    let vale = key.split_once('-').unwrap().0;
    // Older workspaces can hold two projects with one key.
    t.x.w.patch(Table::Projects, &t.skunkworks, json!({ "key": vale }));

    assert_eq!(t.hers("issue", json!({ "id": key })).unwrap()["title"], "Fit the door");
    let resolve = json!({ "workspaceId": t.x.s.ws, "key": key });
    assert_eq!(t.x.ok(&t.x.priya, "keys:resolveIssue", resolve.clone()), json!(issue));

    // Whoever sees both is asked which, and one who sees two of three hears of those two.
    let both = refusal(t.his("issue", json!({ "id": key })));
    assert!(both.contains("more than one project: Vale, Skunkworks. "), "{both}");
    assert!(t.x.no(&t.x.rohan, "keys:resolveIssue", resolve).contains("Vale, Skunkworks"));
    let wren = t.x.w.project(&t.x.s, "Wren");
    t.x.w.patch(Table::Projects, &wren, json!({ "key": vale }));
    t.x.w.set_access(&t.x.priya_id, Some(&wren), json!(Perms::VIEW));
    let two = refusal(t.hers("issue", json!({ "id": key })));
    assert!(two.contains("more than one project: Vale, Wren. "), "{two}");

    // Whoever sees none of them is told what they are told of a key nobody has.
    for p in [&t.x.vale, &wren] {
        t.x.w.set_access(&t.x.priya_id, Some(p), json!(Perms::NONE));
    }
    let none = refusal(t.hers("issue", json!({ "id": key })));
    assert_eq!(none, refusal(t.hers("issue", json!({ "id": "NONE-1" }))).replace("NONE-1", key));
}

#[test]
fn the_key_of_an_issue_the_caller_cannot_see_is_answered_as_a_key_nobody_has() {
    let t = Two::new("names-hidden-key");
    let [there, absent] = [1, 99].map(|n| format!("{}-{n}", t.key));
    type Args = fn(&str) -> Value;
    let calls: [(&str, Args); 5] = [
        ("issue", |k| json!({ "id": k })),
        ("file", |k| json!({ "items": [{ "kind": "issue", "id": k }], "folder": "" })),
        ("file", |k| json!({ "items": [{ "kind": "issue", "id": k }], "folder": "Research" })),
        ("delete_forever", |k| json!({ "kind": "issue", "id": k, "confirm": k })),
        ("delete_forever", |k| json!({ "targets": [{ "kind": "issue", "id": k }], "confirm": "1" })),
    ];
    for (action, args) in calls {
        let answer = |key: &str| match t.hers(action, args(key)) {
            Ok(v) => v.to_string(),
            Err(e) => e.to_string(),
        };
        let hidden = answer(&there);
        assert_eq!(hidden, answer(&absent).replace(&absent, &there), "{action}");
        assert!(!hidden.contains(&t.hidden) && !hidden.contains("Skunkworks"), "{action}: {hidden}");
    }
    // Whoever sees the issue finds it by the same key.
    assert_eq!(t.his("issue", json!({ "id": there })).unwrap()["title"], "Paint it black");
    let filed = t.his("file", json!({ "items": [{ "kind": "issue", "id": there }], "folder": "" })).unwrap();
    assert_eq!(filed["filed"], 1);

    // Moved to a project she sees, it is still found by the key it had.
    t.x.w.ui("issueBulk:move", json!({ "issueIds": [t.hidden], "projectId": t.x.vale }));
    assert_eq!(t.hers("issue", json!({ "id": there })).unwrap()["title"], "Paint it black");
}

#[test]
fn several_things_are_filed_in_the_project_of_the_first_only_when_the_caller_sees_it() {
    let t = Two::new("names-file");
    let (x, ws) = (&t.x, &t.x.s.ws);
    let of = |project: &str| {
        let made = |path: &str, name: &str| {
            let mut a = json!({ "workspaceId": ws, "projectId": project });
            a[name] = json!("Colours");
            x.made(&x.rohan, path, a)
        };
        [
            ("doc", made("docs:create", "title")),
            ("board", made("boards:create", "name")),
            ("database", made("databases:create", "name")),
            ("channel", made("channels:create", "name")),
        ]
    };
    let file = |kind: &str, id: &str| json!({ "items": [{ "kind": kind, "id": id }], "folder": "Research" });
    let no_project = "Name the project the folder is in";
    let mut hidden = of(&t.skunkworks).to_vec();
    hidden.push(("issue", t.hidden.clone()));
    for (kind, id) in &hidden {
        assert_eq!(refusal(t.hers("file", file(kind, id))), no_project, "{kind}");
        assert!(refusal(t.his("file", file(kind, id))).starts_with("No folder \"Research\" in Skunkworks."), "{kind}");
    }
    let mut seen = of(&x.vale).to_vec();
    seen.push(("issue", t.seen.1.clone()));
    for (kind, id) in &seen {
        assert!(refusal(t.hers("file", file(kind, id))).starts_with("No folder \"Research\" in Vale."), "{kind}");
    }
    // An owner sees every project of their workspace, and none of another.
    let other = x.w.ui("workspaces:create", json!({ "name": "Other" }));
    let page = x.made(&x.rohan, "projects:create", json!({ "workspaceId": other, "name": "Elsewhere" }));
    let page = x.made(&x.rohan, "docs:create", json!({ "workspaceId": other, "projectId": page, "title": "Away" }));
    assert_eq!(refusal(t.his("file", file("doc", &page))), no_project);
}

#[test]
fn a_key_that_is_taken_names_its_project_only_to_someone_who_sees_that_project() {
    let t = Two::new("names-taken");
    let (x, key) = (&t.x, &t.key);
    let update = json!({ "projectId": x.vale, "key": key });
    let taken = |by: &str| format!("{key} is already the key of {by}. Pick another key.");
    let had = |by: &str| {
        format!("{key} was the key of {by}, and its old issue keys still name its issues. Pick another key.")
    };
    let said = |who| match x.call(who, "projects:update", update.clone()) {
        Err(AppError::App { code: "conflict", message }) => message,
        other => panic!("expected a conflict, got {other:?}"),
    };
    let tool = json!({ "project": "Vale", "key": key });
    for words in [&taken as &dyn Fn(&str) -> String, &had] {
        assert_eq!(said(&x.priya), words("another project"));
        assert_eq!(refusal(t.hers("project_update", tool.clone())), words("another project"));
        assert_eq!(said(&x.rohan), words("Skunkworks"));
        assert_eq!(refusal(t.his("project_update", tool.clone())), words("Skunkworks"));
        // From here on it is a key Skunkworks used to have.
        x.ok(&x.rohan, "projects:update", json!({ "projectId": t.skunkworks, "key": "BLACK" }));
    }
}

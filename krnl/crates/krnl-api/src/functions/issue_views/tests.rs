//! hub/convex/issueViews.test.ts (KOB-20), test for test: saved views are private to the person who
//! made them. Another member of the same workspace, a guest and someone from outside can neither
//! read nor change one.

use krnl_core::{AppError, Table};
use serde_json::{json, Value};

use super::VIEWS_MAX;
use crate::functions::world::{person, World};
use crate::Identity;

struct Studio {
    w: World,
    owner: Identity,
    res: String,
    other: String,
    priya: Identity,
    outsider: Identity,
}

/// As the test file's `world()`: Rohan with two projects, Priya in by a workspace code, and Mallory
/// in a workspace of her own.
fn world(name: &str) -> Studio {
    let w = World::new(name);
    let owner = w.owner.clone();
    let project = |name: &str| w.ok(&owner, "projects:create", json!({ "workspaceId": w.ws, "name": name }));
    let res = project("ResumeGuru").as_str().unwrap().to_owned();
    let other = project("Vale").as_str().unwrap().to_owned();
    let (priya, _) = w.join("priya");
    let outsider = person("mallory");
    w.ok(&outsider, "users:ensure", json!({}));
    w.ok(&outsider, "workspaces:create", json!({ "name": "Elsewhere" }));
    Studio { w, owner, res, other, priya, outsider }
}

fn empty_view() -> Value {
    json!({ "q": "", "who": "all", "folder": "all", "pins": false, "stale": false, "labels": [],
            "priorities": [], "statuses": [], "sort": null })
}

/// `{ ...EMPTY_VIEW, ...v }`.
fn as_view(v: Value) -> Value {
    let mut out = empty_view();
    for (k, x) in v.as_object().unwrap() {
        out[k] = x.clone();
    }
    out
}

fn seo_high() -> Value {
    as_view(json!({ "labels": ["seo"], "priorities": [2], "statuses": ["backlog", "todo", "in_progress", "in_review"],
                    "sort": { "by": "priority", "dir": "desc" } }))
}

impl Studio {
    fn save(&self, who: &Identity, project: &str, name: &str, view: Value) -> Value {
        self.w.ok(who, "issueViews:save", json!({ "projectId": project, "name": name, "view": view }))
    }

    fn list(&self, who: &Identity, project: &str) -> Vec<Value> {
        self.w.ok(who, "issueViews:list", json!({ "projectId": project })).as_array().unwrap().clone()
    }

    fn names(&self, who: &Identity, project: &str) -> Vec<String> {
        self.list(who, project).iter().map(|v| v["name"].as_str().unwrap().to_owned()).collect()
    }

    /// The code a call is refused with (today's `e.data.code`).
    fn refused(&self, who: &Identity, path: &str, a: Value) -> &'static str {
        match self.w.call(who, path, a) {
            Err(AppError::App { code, .. }) => code,
            other => panic!("{path} was not refused with a code: {other:?}"),
        }
    }
}

fn id(v: &Value) -> String {
    v["id"].as_str().unwrap().to_owned()
}

#[test]
fn a_saved_view_comes_back_as_it_was_saved_after_a_reload() {
    let s = world("comes-back");
    let saved = s.save(&s.owner, &s.res, "SEO, high, open", seo_high());
    assert_eq!(saved["replaced"], json!(false));
    assert_eq!(
        s.list(&s.owner, &s.res),
        vec![json!({ "_id": id(&saved), "name": "SEO, high, open", "view": seo_high() })]
    );
}

#[test]
fn a_view_is_stored_in_its_one_plain_form_whatever_was_sent() {
    let s = world("plain");
    let sent = as_view(
        json!({ "labels": ["SEO", "design", "seo"], "priorities": [4, 2, 2, 9], "statuses": ["done", "todo"] }),
    );
    s.save(&s.owner, &s.res, "  Mixed   case ", sent);
    let views = s.list(&s.owner, &s.res);
    assert_eq!(views[0]["name"], json!("Mixed case"));
    assert_eq!(
        views[0]["view"],
        as_view(json!({ "labels": ["design", "seo"], "priorities": [2, 4], "statuses": ["todo", "done"] }))
    );
}

#[test]
fn views_are_listed_by_name_and_belong_to_one_project() {
    let s = world("by-name");
    for name in ["Zeta", "alpha", "Beta 10", "Beta 2"] {
        s.save(&s.owner, &s.res, name, seo_high());
    }
    assert_eq!(s.names(&s.owner, &s.res), ["alpha", "Beta 2", "Beta 10", "Zeta"]);
    assert_eq!(s.list(&s.owner, &s.other), Vec::<Value>::new());
}

#[test]
fn saving_under_a_name_already_used_replaces_that_view_and_keeps_its_place() {
    let s = world("replace");
    let first = s.save(&s.owner, &s.res, "Mine", seo_high());
    let again = s.save(&s.owner, &s.res, "MINE", as_view(json!({ "pins": true })));
    assert_eq!(again, json!({ "id": id(&first), "replaced": true }));
    assert_eq!(
        s.list(&s.owner, &s.res),
        vec![json!({ "_id": id(&first), "name": "MINE", "view": as_view(json!({ "pins": true })) })]
    );
}

#[test]
fn a_view_needs_a_name_and_something_to_save() {
    let s = world("needs");
    let save = |name: &str, view: Value| json!({ "projectId": s.res, "name": name, "view": view });
    assert_eq!(s.refused(&s.owner, "issueViews:save", save("   ", seo_high())), "bad_request");
    assert_eq!(s.refused(&s.owner, "issueViews:save", save(&"x".repeat(61), seo_high())), "bad_request");
    assert_eq!(s.refused(&s.owner, "issueViews:save", save("Nothing", empty_view())), "bad_request");
    // A sort alone is enough.
    s.save(&s.owner, &s.res, "By title", as_view(json!({ "sort": { "by": "title", "dir": "asc" } })));
    assert_eq!(s.list(&s.owner, &s.res).len(), 1);
}

#[test]
fn one_person_keeps_at_most_50_views_in_a_project_and_deleting_one_makes_room() {
    let s = world("fifty");
    assert_eq!(VIEWS_MAX, 50);
    for n in 0..VIEWS_MAX {
        s.save(&s.owner, &s.res, &format!("View {n}"), as_view(json!({ "labels": [format!("l{n}")] })));
    }
    let too_many = json!({ "projectId": s.res, "name": "One too many", "view": seo_high() });
    assert_eq!(s.refused(&s.owner, "issueViews:save", too_many), "bad_request");
    // Replacing one by name is still allowed.
    assert_eq!(s.save(&s.owner, &s.res, "View 3", seo_high())["replaced"], json!(true));
    let first = s.list(&s.owner, &s.res)[0]["_id"].clone();
    s.w.ok(&s.owner, "issueViews:remove", json!({ "viewId": first }));
    s.save(&s.owner, &s.res, "One too many", seo_high());
    assert_eq!(s.list(&s.owner, &s.res).len(), VIEWS_MAX);
}

#[test]
fn a_view_can_be_renamed_but_not_to_a_name_another_of_mine_has() {
    let s = world("rename");
    let a = id(&s.save(&s.owner, &s.res, "First", seo_high()));
    s.save(&s.owner, &s.res, "Second", seo_high());
    s.w.ok(&s.owner, "issueViews:rename", json!({ "viewId": a, "name": "  Renamed " }));
    assert_eq!(s.names(&s.owner, &s.res), ["Renamed", "Second"]);
    assert_eq!(s.refused(&s.owner, "issueViews:rename", json!({ "viewId": a, "name": "second" })), "conflict");
    assert_eq!(s.refused(&s.owner, "issueViews:rename", json!({ "viewId": a, "name": " " })), "bad_request");
    // Its own name, in another case, is fine.
    s.w.ok(&s.owner, "issueViews:rename", json!({ "viewId": a, "name": "RENAMED" }));
    assert_eq!(s.names(&s.owner, &s.res), ["RENAMED", "Second"]);
}

#[test]
fn a_view_can_be_deleted() {
    let s = world("delete");
    let a = id(&s.save(&s.owner, &s.res, "Gone soon", seo_high()));
    s.w.ok(&s.owner, "issueViews:remove", json!({ "viewId": a }));
    assert_eq!(s.list(&s.owner, &s.res), Vec::<Value>::new());
    assert_eq!(s.refused(&s.owner, "issueViews:remove", json!({ "viewId": a })), "not_found");
}

#[test]
fn another_member_of_the_workspace_cannot_read_rename_or_delete_someones_view() {
    let s = world("another-member");
    let mine = id(&s.save(&s.owner, &s.res, "Private", seo_high()));
    assert_eq!(s.list(&s.priya, &s.res), Vec::<Value>::new());
    assert_eq!(s.refused(&s.priya, "issueViews:rename", json!({ "viewId": mine, "name": "Mine now" })), "forbidden");
    assert_eq!(s.refused(&s.priya, "issueViews:remove", json!({ "viewId": mine })), "forbidden");
    // Saving under the same name makes her own view; it does not touch his.
    let hers = s.save(&s.priya, &s.res, "Private", as_view(json!({ "pins": true })));
    assert_eq!(hers["replaced"], json!(false));
    assert_ne!(id(&hers), mine);
    assert_eq!(s.list(&s.owner, &s.res), vec![json!({ "_id": mine, "name": "Private", "view": seo_high() })]);
    assert_eq!(
        s.list(&s.priya, &s.res),
        vec![json!({ "_id": id(&hers), "name": "Private", "view": as_view(json!({ "pins": true })) })]
    );
}

#[test]
fn even_an_admin_or_the_workspace_owner_cannot_see_a_members_views() {
    let s = world("owner");
    s.save(&s.priya, &s.res, "Priya only", seo_high());
    assert_eq!(s.list(&s.owner, &s.res), Vec::<Value>::new());
    let hers = s.list(&s.priya, &s.res)[0]["_id"].clone();
    assert_eq!(s.refused(&s.owner, "issueViews:remove", json!({ "viewId": hers })), "forbidden");
    assert_eq!(s.refused(&s.owner, "issueViews:rename", json!({ "viewId": hers, "name": "Taken" })), "forbidden");
}

#[test]
fn someone_from_another_workspace_can_do_nothing_with_a_project_or_its_views() {
    let s = world("outsider");
    let mine = id(&s.save(&s.owner, &s.res, "Private", seo_high()));
    assert_eq!(s.list(&s.outsider, &s.res), Vec::<Value>::new());
    let sneaky = json!({ "projectId": s.res, "name": "Sneaky", "view": seo_high() });
    assert_eq!(s.refused(&s.outsider, "issueViews:save", sneaky), "forbidden");
    assert_eq!(s.refused(&s.outsider, "issueViews:rename", json!({ "viewId": mine, "name": "Sneaky" })), "forbidden");
    assert_eq!(s.refused(&s.outsider, "issueViews:remove", json!({ "viewId": mine })), "forbidden");
    assert_eq!(s.list(&s.owner, &s.res), vec![json!({ "_id": mine, "name": "Private", "view": seo_high() })]);
}

/// Someone with no account here: the desktop app's own person always has one, so this is a caller
/// the store has never seen, which is how a signed-out call reaches a function.
#[test]
fn someone_signed_out_can_do_nothing_with_them_either() {
    let s = world("signed-out");
    let mine = id(&s.save(&s.owner, &s.res, "Private", seo_high()));
    let nobody = person("nobody");
    assert_eq!(s.list(&nobody, &s.res), Vec::<Value>::new());
    let sneaky = json!({ "projectId": s.res, "name": "Sneaky", "view": seo_high() });
    assert_eq!(s.refused(&nobody, "issueViews:save", sneaky), "forbidden");
    assert_eq!(s.refused(&nobody, "issueViews:remove", json!({ "viewId": mine })), "forbidden");
}

/// A guest let in by a code for one project with these perms, as rooms.ts `enter` makes one.
fn guest(s: &Studio, letters: &str, perms: Value) -> Identity {
    let who = person(letters);
    let user = s.w.put(Table::Users, json!({ "tokenIdentifier": who.token_identifier, "name": who.name }));
    let member = s.w.put(
        Table::Members,
        json!({ "workspaceId": s.w.ws, "kind": "human", "userId": user, "name": who.name, "role": "guest" }),
    );
    s.w.put(Table::Grants, json!({ "workspaceId": s.w.ws, "memberId": member, "projectId": s.res, "perms": perms }));
    who
}

#[test]
fn a_guest_who_may_only_view_issues_can_keep_views_of_their_own_one_who_may_not_see_issues_cannot() {
    let s = world("guests");
    let view_only = json!({ "chat": "view", "issues": "view", "docs": "view", "boards": "view", "agents": "none" });
    let mut no_issues = view_only.clone();
    no_issues["issues"] = json!("none");
    let reader = guest(&s, "reader", view_only);
    let saved = id(&s.save(&reader, &s.res, "Mine", seo_high()));
    assert_eq!(s.list(&reader, &s.res).iter().map(|v| v["_id"].clone()).collect::<Vec<_>>(), [json!(saved)]);

    let blind = guest(&s, "blind", no_issues);
    assert_eq!(s.list(&blind, &s.res), Vec::<Value>::new());
    let nope = json!({ "projectId": s.res, "name": "Nope", "view": seo_high() });
    assert_eq!(s.refused(&blind, "issueViews:save", nope), "forbidden");
}

#[test]
fn a_view_cannot_be_made_for_a_project_that_is_gone() {
    let s = world("gone");
    s.w.app.store.write(|w| w.delete(Table::Projects, &s.other)).unwrap();
    let late = json!({ "projectId": s.other, "name": "Late", "view": seo_high() });
    assert_eq!(s.refused(&s.owner, "issueViews:save", late), "not_found");
    assert_eq!(s.list(&s.owner, &s.other), Vec::<Value>::new());
}

/// Not in today's tests: the arguments are what the validators take, before anything is read.
#[test]
fn the_arguments_are_what_the_validators_take() {
    let s = world("args");
    let call = |path: &str, a: Value| s.w.call(&s.owner, path, a);
    for (path, a) in [
        ("issueViews:list", json!({ "projectId": s.w.ws })),
        ("issueViews:list", json!({ "projectId": s.res, "more": 1 })),
        ("issueViews:save", json!({ "projectId": s.res, "name": "x" })),
        ("issueViews:save", json!({ "projectId": s.res, "name": 7, "view": seo_high() })),
        ("issueViews:save", json!({ "projectId": s.res, "name": "x", "view": as_view(json!({ "who": "them" })) })),
        ("issueViews:rename", json!({ "viewId": s.res, "name": "x" })),
        ("issueViews:remove", json!({ "viewId": s.res })),
    ] {
        assert!(matches!(call(path, a.clone()), Err(AppError::BadArgs(_))), "{path} {a}");
    }
}

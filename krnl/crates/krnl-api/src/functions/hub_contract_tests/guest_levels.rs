//! What a guest gets from every public function at each level a project can be shared at, on a server
//! someone runs themselves and on KRNL Cloud.
//!
//! guest_levels.json says from which level each function gives this guest something, or that it never
//! does. A new function has no line there, so this fails until someone decides. Whatever the level, no reply may
//! hold anything from a restricted folder in the shared project or from another project, and every call
//! about that folder is refused.
use super::isolation::{cases, check_in, empty_answer, finish_bulk, fixture, on_cloud, BRIEF, PRIVATE, SEALED};
use crate::functions::{find, paths, world::World, Run};
use crate::rpc::Ctx;
use krnl_core::{AppError, AppResult, Table};
use krnl_store::{Read, Write};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};

/// In everything the guest must never hear about, with the word the searches look for.
const HIDDEN: &str = "OffLimits findme";
const LEVELS: [&str; 3] = ["view", "comment", "edit"];

/// What someone who may only look can still change: their own account, About me, look, history, saved filters and
/// membership, which forms tell them of answers, and a bulk change that checks each issue as it runs. A
/// row's page is made when somebody first opens it.
const OWN: [&str; 17] = [
    "aboutMe:change",
    "aboutMe:clearHistory",
    "aboutMe:setMode",
    "aboutMe:share",
    "appearance:save",
    "appearance:setPersonal",
    "databaseForms:watch",
    "databases:ensurePage",
    "history:clear",
    "historyWeb:ingestMine",
    "issueBulk:start",
    "issueViews:save",
    "members:leave",
    "users:acceptTerms",
    "users:rename",
    "workspaces:create",
    "workspaces:visit",
];

type Ids = BTreeMap<&'static str, Value>;

/// One of each thing a project holds, in a place the guest is not let into. `shown` is what the shared
/// project holds, which these point at.
fn hide(w: &World, project: &Value, folder: &Value, shown: &Ids) -> Ids {
    let owner = |path, args| w.ok(&w.owner, path, args);
    let new = |mut args: Value| {
        args["workspaceId"] = json!(w.ws);
        args["projectId"] = project.clone();
        args["folderId"] = folder.clone();
        args
    };
    let mut ids = Ids::from([("folders", folder.clone())]);
    let issue = owner("issues:create", json!({"projectId":project,"title":HIDDEN,"description":HIDDEN}))["id"].clone();
    owner("folders:file", json!({"folderId":folder,"kind":"issue","id":issue}));
    owner("issues:comment", json!({"issueId":issue,"body":HIDDEN}));
    owner("reviews:add", json!({"issueId":issue,"verdict":"changes","findings":[{"text":HIDDEN,"blocking":true}]}));
    let doc = owner("docs:create", new(json!({"title":HIDDEN})));
    for job in crate::scheduler::run_due(&w.app, crate::functions::now_ms() + 1.0).unwrap().actions {
        job.join().unwrap();
    }
    let markdown = format!("{HIDDEN} [notes](/docs/{})", shown["docs"].as_str().unwrap());
    owner("docs:write", json!({"docId":doc,"expectedRevision":1,"markdown":markdown}));
    let board = owner("boards:create", new(json!({"name":HIDDEN})));
    // The shared database gets the other end of the relation, named after this one.
    let name = format!("{HIDDEN} {}", folder.as_str().unwrap());
    let properties = json!([
        {"id":"title","name":"Title","type":"title"},
        {"id":"status","name":"Status","type":"select","settings":{"options":[{"id":"new","name":HIDDEN,"color":"blue"}]}},
        {"id":"rel","name":HIDDEN,"type":"relation","settings":{"relation":{"databaseId":shown["databases"]}}}
    ]);
    let db = owner("databases:create", new(json!({"name":name,"properties":properties})));
    let rows = json!([{"title":HIDDEN,"status":"new","rel":[shown["databaseRows"]]}]);
    let row = owner("databases:rowsAdd", json!({"databaseId":db,"rows":rows}))["ids"][0].clone();
    owner("databasePages:comment", json!({"databaseId":db,"rowId":row,"body":HIDDEN}));
    owner("databaseTemplates:save", json!({"databaseId":db,"name":HIDDEN,"values":{"title":HIDDEN}}));
    let field = json!([{"required":true,"propertyId":"title","label":HIDDEN,"help":""}]);
    let form = json!({"databaseId":db,"name":HIDDEN,"fields":field,"defaults":{},"thankYou":HIDDEN});
    ids.insert("databaseForms", owner("databaseForms:save", form));
    for (table, on, id) in [
        (Table::Reviews, "issueId", &issue),
        (Table::DatabaseComments, "databaseId", &db),
        (Table::DatabaseTemplates, "databaseId", &db),
        (Table::DatabaseViews, "databaseId", &db),
    ] {
        let found = w.app.store.read(|r| r.first(table, &[(on, id.clone())])).unwrap().unwrap();
        ids.insert(table.name(), found["_id"].clone());
    }
    let file = json!({"path":"off.png","size":3,"contentType":"image/png","grant":{"owner":w.me,"workspace":w.ws}});
    let file = w.put(Table::Storage, file);
    w.put(
        Table::DocMedia,
        json!({"workspaceId":w.ws,"docId":doc,"storageId":file,"createdBy":w.me,"name":HIDDEN,"contentType":"image/png","size":3}),
    );
    w.put(Table::BoardMedia, json!({"boardId":board,"storageId":file,"name":HIDDEN}));
    let comment = json!({"workspaceId":w.ws,"boardId":board,"cardId":"findme","body":HIDDEN,"by":w.me});
    ids.insert("boardComments", json!(w.put(Table::BoardComments, comment)));
    let run = json!({"workspaceId":w.ws,"agentId":shown["named"],"requestedBy":w.me,"prompt":HIDDEN,"status":"queued",
        "deviceKeyId":shown["apiKeys"],"issueId":issue,"expiresAt":crate::functions::now_ms()+3_600_000.0});
    ids.insert("runs", json!(w.put(Table::Runs, run)));
    ids.extend([
        ("_storage", json!(file)),
        ("issues", issue),
        ("docs", doc),
        ("boards", board),
        ("databases", db),
        ("databaseRows", row),
    ]);
    ids
}

/// Point the shared project's own content at what is hidden, and tell the guest about it.
fn link(w: &World, shown: &Ids, hidden: &Ids, guest: &Value) {
    let owner = |path, args| w.ok(&w.owner, path, args);
    let id = |ids: &Ids, table: &str| ids[table].as_str().unwrap().to_owned();
    let row = |table: Table| w.app.store.read(|r| r.get(table, &id(shown, table.name()))).unwrap().unwrap();
    let revision = row(Table::Docs)["revision"].clone();
    let markdown = format!("{PRIVATE} findme [plan](/docs/{})", id(hidden, "docs"));
    owner("docs:write", json!({"docId":shown["docs"],"expectedRevision":revision,"markdown":markdown}));
    // The shared issue waits for a hidden one, and each has the other's kind of child.
    let child = json!({"projectId":shown["projects"],"title":"Child","parentId":shown["issues"]});
    let child = owner("issues:create", child)["id"].clone();
    w.patch(Table::Issues, child.as_str().unwrap(), json!({"parentId":hidden["issues"]}));
    w.patch(Table::Issues, &id(hidden, "issues"), json!({"parentId":shown["issues"]}));
    let mut queue = row(Table::Issues)["workQueue"].clone();
    queue["dependsOn"].as_array_mut().unwrap().push(hidden["issues"].clone());
    w.patch(Table::Issues, &id(shown, "issues"), json!({"workQueue":queue}));
    // The shared database relates to a hidden one and counts its rows.
    let mut properties = row(Table::Databases)["properties"].clone();
    let n = properties.as_array().unwrap().len();
    properties.as_array_mut().unwrap().extend([
        json!({"id":format!("rel{n}"),"name":format!("Linked {n}"),"type":"relation","settings":{"relation":{"databaseId":hidden["databases"]}}}),
        json!({"id":format!("sum{n}"),"name":format!("Sum {n}"),"type":"rollup","settings":{"rollup":{"relationId":format!("rel{n}"),"operation":"count"}}}),
    ]);
    owner("databases:properties", json!({"databaseId":shown["databases"],"properties":properties}));
    let values = json!({format!("rel{n}"):[hidden["databaseRows"]]});
    let edit = json!([{"rowId":shown["databaseRows"],"values":values}]);
    owner("databases:rowsUpdate", json!({"databaseId":shown["databases"],"edits":edit}));
    for (field, table) in [("issueId", "issues"), ("docId", "docs"), ("boardId", "boards"), ("runId", "runs")] {
        let mut notice = json!({"workspaceId":w.ws,"recipientId":guest,"kind":"mention","title":HIDDEN,"preview":HIDDEN,"actorId":w.me});
        notice[field] = hidden[table].clone();
        w.put(Table::Notifications, notice);
    }
    let shown =
        json!({"workspaceId":w.ws,"recipientId":guest,"kind":"mention","title":PRIVATE,"issueId":shown["issues"]});
    w.put(Table::Notifications, shown);
}

/// Every row that says something hidden, or that hangs off a row that does.
fn hidden_rows(r: &Read, off: &[&Ids]) -> anyhow::Result<BTreeMap<String, String>> {
    let named: BTreeSet<&str> = off.iter().flat_map(|ids| ids.values()).filter_map(Value::as_str).collect();
    let mut rows = BTreeMap::new();
    for table in Table::ALL {
        let mut q = r.conn().prepare(&format!("select id, doc from {}", table.name()))?;
        for row in q.query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))? {
            let (id, doc) = row?;
            if named.contains(id.as_str()) || doc.contains("OffLimits") {
                rows.insert(id, doc);
            }
        }
    }
    Ok(rows)
}

/// A call by the guest. A change is undone once `look` has seen what it did.
fn attempt(
    w: &World,
    who: &crate::Identity,
    path: &str,
    args: Value,
    look: impl FnOnce(&Write, &AppResult<Value>) -> anyhow::Result<()>,
) -> AppResult<Value> {
    let Some(Run::Mutation(f)) = find(path, "mutation") else { return w.call(who, path, args) };
    let ctx = Ctx::new(&w.app, who);
    let mut result = None;
    let _: anyhow::Result<()> = w.app.store.write(|tx| {
        let value = f(&ctx, tx, args);
        look(tx, &value).unwrap();
        result = Some(value);
        anyhow::bail!("undo the guest's change")
    });
    result.expect("the guest's change ran")
}

/// Whether a call got past the access checks and gave something. With real rows named, an error that is
/// not about access comes after them.
fn gave(path: &str, result: &AppResult<Value>) -> bool {
    match result {
        Err(AppError::App { code: "forbidden" | "unauthorized" | "not_found", .. } | AppError::Unauthenticated) => {
            false
        }
        Err(AppError::Internal(e)) => e.to_string() != "Canvas not available",
        Err(_) => true,
        Ok(v) if find(path, "query").is_some() => {
            !empty_answer(path, v)
                && v.get("page").is_none_or(|p| p != &json!([]))
                && !matches!(path, "deleteForever:whatGoesMany" if v["items"] == json!([]))
        }
        // A batch leaves out what the caller may not change.
        Ok(v) => match v.get("skipped") {
            Some(Value::Array(rows)) => rows.is_empty(),
            Some(n) => n == 0,
            None => path != "inbox:restoreDone" || v != false,
        },
    }
}

/// Let a page of one hold every match, so nothing hidden stays on the next page.
fn whole_pages(v: &mut Value) {
    match v {
        Value::Object(o) => {
            if let Some(n) = o.get_mut("numItems") {
                *n = json!(100);
            }
            o.values_mut().for_each(whole_pages);
        }
        Value::Array(a) => a.iter_mut().for_each(whole_pages),
        _ => (),
    }
}

/// Every function, called by a guest of one project at `level`: which of them gave something.
fn walk(level: &str, cloud: bool) -> BTreeMap<&'static str, bool> {
    let mut w = World::new(&format!("guest-{level}-{cloud}"));
    let (people, ids) = fixture(&w);
    let owner = |path, args| w.ok(&w.owner, path, args);
    let other = owner("projects:create", json!({"workspaceId":w.ws,"name":HIDDEN}));
    let bot = check_in(&w, &w.owner, &w.ws, &other, "bot-OffLimits");
    let outside = owner("folders:create", json!({"projectId":other,"name":HIDDEN}));
    let outside = hide(&w, &other, &outside, &ids);
    let shut = owner("folders:create", json!({"projectId":ids["projects"],"name":HIDDEN}));
    owner("folders:setAccess", json!({"folderId":shut,"members":[]}));
    let shut = hide(&w, &ids["projects"], &shut, &ids);
    for off in [&outside, &shut] {
        link(&w, &ids, off, &people.guest_id);
    }
    if cloud {
        on_cloud(&mut w.app);
    }
    let projects = json!([{"projectId":ids["projects"],"level":level}]);
    w.ok(&w.owner, "sharing:setProjects", json!({"memberId":people.guest_id,"projects":projects}));

    let off = [&outside, &shut];
    let before = w.app.store.read(|r| hidden_rows(r, &off)).unwrap();
    // The shared page, issues and database name these themselves: a link is only an id, and opens nothing.
    let linked = off.iter().flat_map(|ids| ["docs", "issues", "databases", "databaseRows"].map(|t| &ids[t]));
    let open: BTreeSet<&str> = linked.chain(ids.values()).filter_map(Value::as_str).collect();
    let private: Vec<&String> = before.keys().filter(|id| !open.contains(id.as_str())).collect();
    let routes = w.app.outbound.route(crate::outbound::Routes::new());
    let mut leaks = vec![];
    let mut clean = |path: &str, args: &str, result: &AppResult<Value>| {
        let text = match result {
            Ok(v) => v.to_string(),
            Err(e) => e.to_result().to_string(),
        };
        let named = private.iter().any(|id| text.contains(id.as_str()) && !args.contains(id.as_str()));
        let token = [&bot].into_iter().chain(&people.devices).any(|d| text.contains(&d.token));
        if named || token || text.contains(SEALED) || text.contains(BRIEF) || text.to_lowercase().contains("offlimits")
        {
            leaks.push(format!("{path} told a guest something hidden: {text}"));
        }
        assert!(routes.seen().is_empty(), "{path} made a network request");
    };

    let mut calls = cases(&ids);
    let mut shut_ids = ids.clone();
    shut_ids.extend(shut.clone());
    let mut shut_calls = cases(&shut_ids);
    whole_pages(&mut calls);
    whole_pages(&mut shut_calls);
    // The page in the shared project is in no folder.
    for path in ["knowledge:page", "library:page"] {
        for filter in ["folderId", "folderIds"] {
            calls[path].as_object_mut().unwrap().remove(filter);
        }
    }
    // Changes are undone, and actions are not, so those come last.
    let mut order: Vec<_> = paths().collect();
    order.sort_by_key(|p| find(p, "action").is_some());
    let (mut got, mut reached) = (BTreeMap::new(), vec![]);
    for path in order {
        if path.starts_with("agentLive:") || path.starts_with("schedulerTest:") {
            continue;
        }
        let args = calls.get(path).unwrap_or_else(|| panic!("Add arguments for {path} to isolation.json"));
        let mut same = args.clone();
        // What is remembered of an earlier step is not what is tested.
        if shut_calls[path] != *args && !matches!(path, "inbox:snooze" | "inbox:restoreDone") {
            same = shut_calls[path].clone();
        }
        if same != *args {
            let said = same.to_string();
            let mut queued = false;
            let result = attempt(&w, &people.guest, path, same, |tx, value| {
                if let ("issueBulk:start", Ok(job)) = (path, value) {
                    finish_bulk(&w, tx, job, &people.guest_id);
                    queued = true;
                }
                assert!(before == hidden_rows(tx, &off)?, "{level} {path} changed something hidden");
                Ok(())
            });
            clean(path, &said, &result);
            reached.extend(
                (!queued && gave(path, &result)).then(|| format!("{path} reached a restricted folder: {result:?}")),
            );
        }
        let result = attempt(&w, &people.guest, path, args.clone(), |tx, _| {
            assert!(
                level != "view" || OWN.contains(&path) || tx.writes().0.is_empty(),
                "View let a guest change {path}"
            );
            Ok(())
        });
        clean(path, &args.to_string(), &result);
        got.insert(path, gave(path, &result));
    }
    assert!(
        before == w.app.store.read(|r| hidden_rows(r, &off)).unwrap(),
        "{level}: an action changed something hidden"
    );
    leaks.extend(reached);
    assert!(leaks.is_empty(), "{level}, on Cloud {cloud}:\n{}", leaks.join("\n"));
    got
}

#[test]
fn a_guest_gets_what_each_level_says_from_every_function_and_nothing_hidden() {
    let table: Value = serde_json::from_str(include_str!("guest_levels.json")).unwrap();
    let mut said = BTreeMap::new();
    for (word, modules) in table.as_object().unwrap() {
        for (module, names) in modules.as_object().unwrap() {
            for name in names.as_str().unwrap().split(' ') {
                let twice = said.insert((format!("{module}:{name}"), word == "notOnCloud"), word.as_str());
                assert!(twice.is_none(), "{module}:{name} is in guest_levels.json twice");
            }
        }
    }
    let runs: Vec<_> = std::thread::scope(|s| {
        let runs = [false, true].into_iter().flat_map(|cloud| (0..3).map(move |n| (cloud, n)));
        let runs: Vec<_> = runs.map(|(cloud, n)| (cloud, n, s.spawn(move || walk(LEVELS[n], cloud)))).collect();
        runs.into_iter().map(|(cloud, n, run)| (cloud, n, run.join().unwrap())).collect()
    });
    let mut wrong = vec![];
    let known: BTreeSet<String> = runs[0].2.keys().map(|p| p.to_string()).collect();
    wrong.extend(said.keys().filter(|(p, _)| !known.contains(p)).map(|(p, _)| format!("{p} does not exist")));
    for (cloud, n, got) in &runs {
        for (path, gave) in got {
            let Some(word) = said.get(&(path.to_string(), false)) else {
                wrong.push(format!("{path} is not in guest_levels.json, and gave={gave} at {}", LEVELS[*n]));
                continue;
            };
            let from = LEVELS.iter().position(|l| l == word).unwrap_or(LEVELS.len());
            let should = *n >= from && !(*cloud && said.contains_key(&(path.to_string(), true)));
            if *gave != should {
                let on = if *cloud { "on Cloud" } else { "self-hosted" };
                wrong.push(format!("{path} gave={gave} to a guest at {} {on}, and the table says {word}", LEVELS[*n]));
            }
        }
    }
    assert!(wrong.is_empty(), "{}", wrong.join("\n"));
}

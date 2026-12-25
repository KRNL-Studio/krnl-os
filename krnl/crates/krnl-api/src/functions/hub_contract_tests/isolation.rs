//! Exercise the public registry with a second workspace and a guest of one project.
//! The arguments name rows that exist, so a validation error cannot stand in for an access check.
use crate::functions::{
    find, paths,
    world::{person, World},
};
use crate::Identity;
use krnl_core::{AppError, Table};
use krnl_store::{Read, Write};
use serde_json::{json, Value};
use std::collections::BTreeMap;

pub(super) const PRIVATE: &str = "PrivateFindme";
pub(super) const SEALED: &str = "SealedFixture";
/// What an agent is told to do or says it is doing. No guest reads it.
pub(super) const BRIEF: &str = "PrivateInstructions";

// A live subscription is authenticated by the device, independently of the browser identity.
// Give all three agents the same CLI session name and different work to find.
pub(super) struct Device {
    name: &'static str,
    pub token: String,
    key: Value,
    member: Value,
    message: Value,
    notice: String,
    cancelled: String,
}

pub(super) fn check_in(w: &World, who: &Identity, workspace: &str, project: &Value, name: &'static str) -> Device {
    use crate::functions::agent_dispatch::{dispatch, sha256_hex, Dispatch, Reply, Session};

    let key = w.ok(who, "keys:create", json!({"workspaceId":workspace,"label":name}));
    let token = key["key"].as_str().unwrap().to_owned();
    let key = key["id"].clone();
    let call = Dispatch {
        token_hash: &sha256_hex(&token),
        agent: name,
        action: "checkin",
        args: &json!({"doing":BRIEF}),
        arg_keys: vec!["doing".to_owned()],
        grant_token_hash: None,
        session: Some(Session { cli: "claude".into(), id: "workspace-session".into(), cwd: Some(PRIVATE.into()) }),
    };
    assert!(matches!(dispatch(&w.app, &call), Reply::Result(_)), "checkin failed for {name}");
    let (agent, grant, session) = w
        .app
        .store
        .read(|r| {
            let agent = r.first(Table::Members, &[("workspaceId", json!(workspace)), ("name", json!(name))])?.unwrap();
            let grant = r.first(Table::Grants, &[("memberId", agent["_id"].clone())])?.unwrap();
            let session = r.first(Table::LiveSessions, &[("agentId", agent["_id"].clone())])?.unwrap();
            Ok((agent, grant, session))
        })
        .unwrap();
    let member = agent["_id"].clone();
    let owner = &agent["agent"]["createdBy"];
    w.patch(Table::Grants, grant["_id"].as_str().unwrap(), json!({"projectId":project}));
    let channel = w.ok(who, "channels:create", json!({"workspaceId":workspace,"projectId":project,"name":"updates"}));
    let message = w.ok(who, "messages:send", json!({"channelId":channel,"body":name}));
    let notice = w.put(
        Table::Notifications,
        json!({
            "workspaceId":workspace,"recipientId":member,"actorId":owner,"sessionId":session["_id"],
            "kind":"mention","title":name,"messageId":message
        }),
    );
    let cancelled = w.put(
        Table::Runs,
        json!({
            "workspaceId":workspace,"agentId":member,"requestedBy":owner,"deviceKeyId":key,
            "status":"cancelled","prompt":name
        }),
    );
    Device { name, token, key, member, message, notice, cancelled }
}

pub(super) struct People {
    outsider: Identity,
    pub guest: Identity,
    pub guest_id: Value,
    guest_user: Value,
    shared: Value,
    pub devices: [Device; 3],
}

pub(super) fn fixture(w: &World) -> (People, BTreeMap<&'static str, Value>) {
    let mut ids = BTreeMap::new();
    w.app.set_mcp_origin("http://127.0.0.1:5173");
    w.put(
        Table::McpClients,
        json!({"clientId":"fixture","name":"Fixture","createdAt":crate::functions::now_ms(),
        "redirectUris":["http://127.0.0.1:40001/callback"]}),
    );
    // Reach the access checks even for the hosted GitHub actions. There is no network.
    w.app.outbound.set_env(&[
        ("GITHUB_APP_ID", "1"),
        ("GITHUB_APP_SLUG", "fixture"),
        ("GITHUB_APP_PRIVATE_KEY", "fixture"),
        ("GITHUB_WEBHOOK_SECRET", "fixture"),
        ("GITHUB_APP_CLIENT_ID", "fixture"),
        ("GITHUB_APP_CLIENT_SECRET", "fixture"),
    ]);
    let owner = |path, args| w.ok(&w.owner, path, args);
    let outsider = person("other");
    w.ok(&outsider, "users:ensure", json!({}));
    let other = w.ok(&outsider, "workspaces:create", json!({"name":"Other"}));
    let external = w.ok(&outsider, "projects:create", json!({"workspaceId":other,"name":"Elsewhere"}));
    let guest = person("guest");
    let guest_user = w.ok(&guest, "users:ensure", json!({}));
    let project = owner("projects:create", json!({"workspaceId":w.ws,"name":PRIVATE}));
    let shown = owner("projects:create", json!({"workspaceId":w.ws,"name":"Shared"}));
    let perms = json!({"chat":"edit","issues":"edit","docs":"edit","boards":"edit","agents":"view"});
    let code = owner("rooms:createCode", json!({"workspaceId":w.ws,"projectId":shown,"perms":perms}));
    let joined = w.ok(&guest, "rooms:enter", json!({"code":code["display"]}));
    assert_eq!(joined["ok"], true);
    let guest_id = w.ok(&guest, "workspaces:get", json!({"workspaceId":w.ws}))["me"]["_id"].clone();
    let outside = check_in(w, &outsider, other.as_str().unwrap(), &external, "other-bot");
    let visible = check_in(w, &w.owner, &w.ws, &shown, "visible-bot");
    let hidden = check_in(w, &w.owner, &w.ws, &project, "hidden-PrivateFindme");
    w.patch(
        Table::Members,
        visible.member.as_str().unwrap(),
        json!({
            "agent":{"runtime":"local","createdBy":w.me,"keyId":visible.key,"instructions":BRIEF}
        }),
    );
    let wide_key = owner("keys:create", json!({"workspaceId":w.ws,"label":"wide-PrivateFindme"}))["id"].clone();
    let wide = w.put(
        Table::Members,
        json!({"workspaceId":w.ws,"kind":"agent","role":"member","name":"wide-PrivateFindme",
        "agent":{"runtime":"local","createdBy":w.me,"keyId":wide_key}}),
    );
    w.put(Table::Grants, json!({"workspaceId":w.ws,"memberId":wide,"perms":perms}));
    ids.extend([
        ("visibleKey", visible.key.clone()),
        ("visibleAgent", visible.member.clone()),
        ("wideKey", wide_key),
        ("wideAgent", json!(wide)),
        ("apiKeys", hidden.key.clone()),
        ("members", hidden.member.clone()),
        ("privateNotice", json!(hidden.notice)),
        ("privateRun", json!(hidden.cancelled)),
        ("privateMessage", hidden.message.clone()),
    ]);
    let people = People { outsider, guest, guest_id, guest_user, shared: shown, devices: [outside, visible, hidden] };
    let named = owner("agents:createAgent", json!({"workspaceId":w.ws,"name":"restricted","hostId":ids["members"]}));
    ids.insert("named", named);
    let channel = owner(
        "channels:create",
        json!({"workspaceId":w.ws,"projectId":project,"name":"privatefindme","topic":PRIVATE}),
    );
    let message = owner("messages:send", json!({"channelId":channel,"body":PRIVATE}));
    let reply = owner("messages:send", json!({"channelId":channel,"parentId":message,"body":PRIVATE}));
    let issue =
        owner("issues:create", json!({"projectId":project,"title":PRIVATE,"description":PRIVATE,"assigneeId":w.me}))
            ["id"]
            .clone();
    owner("issues:update", json!({"issueId":issue,"description":"Revised PrivateFindme"}));
    owner("issues:comment", json!({"issueId":issue,"body":PRIVATE}));
    owner("issues:create", json!({"projectId":project,"title":PRIVATE,"parentId":issue}));
    owner("issues:create", json!({"projectId":project,"title":"Alternative PrivateFindme"}));
    owner("reviews:add", json!({"issueId":issue,"verdict":"changes","findings":[{"text":PRIVATE,"blocking":true}]}));
    let doc = owner("docs:create", json!({"workspaceId":w.ws,"projectId":project,"title":PRIVATE}));
    for job in crate::scheduler::run_due(&w.app, crate::functions::now_ms() + 1.0).unwrap().actions {
        job.join().unwrap();
    }
    owner("docs:write", json!({"docId":doc,"expectedRevision":1,"markdown":PRIVATE}));
    let board = owner("boards:create", json!({"workspaceId":w.ws,"projectId":project,"name":PRIVATE}));
    let old = owner("boards:create", json!({"workspaceId":w.ws,"projectId":project,"name":"Archived PrivateFindme"}));
    owner("boards:update", json!({"boardId":old,"archived":true}));
    let folder = owner("folders:create", json!({"projectId":project,"name":PRIVATE}));
    let db = owner(
        "databases:create",
        json!({"workspaceId":w.ws,"projectId":project,"name":PRIVATE,
        "properties":[{"id":"title","name":"Title","type":"title"},{"id":"status","name":"Status","type":"select","settings":{"options":[{"id":"new","name":"New","color":"blue"}]}}]}),
    );
    owner("databases:rowsAdd", json!({"databaseId":db,"rows":[{"title":PRIVATE,"status":"new"}]}));
    let row = owner("databases:view", json!({"databaseId":db,"request":{}}))["rows"][0]["_id"].clone();
    owner("databasePages:comment", json!({"databaseId":db,"rowId":row,"body":PRIVATE}));
    owner("databases:saveView", json!({"databaseId":db,"name":PRIVATE,"type":"table","config":{}}));
    owner("databaseTemplates:save", json!({"databaseId":db,"name":PRIVATE,"values":{"title":PRIVATE}}));
    let link = |id: &str| {
        json!({"origin":"https://changes.krnl.studio","productId":id,"name":PRIVATE,
        "slug":"private","credential":SEALED,"tokenId":SEALED,"workspaceId":SEALED})
    };
    w.patch(Table::Projects, project.as_str().unwrap(), json!({"whatChanged":[link("first"),link("second")]}));
    w.put(Table::WhatsTrueLinks,json!({"workspaceId":w.ws,"projectId":project,"origin":"https://true.krnl.studio",
        "credential":SEALED,"tokenId":SEALED,"productId":"guide","name":PRIVATE,"slug":"guide","remoteWorkspaceId":SEALED}));
    ids.extend([
        ("workspaces", json!(w.ws)),
        ("projects", project.clone()),
        ("channels", channel),
        ("issues", issue.clone()),
        ("messages", message),
        ("privateReply", reply),
        ("docs", doc),
        ("boards", board.clone()),
        ("folders", folder),
        ("databases", db.clone()),
        ("databaseRows", row),
    ]);
    for table in [Table::Reviews, Table::DatabaseComments, Table::DatabaseTemplates, Table::DatabaseViews] {
        let found = w.app.store.read(|r| r.first(table, &[])).unwrap().unwrap();
        ids.insert(table.name(), found["_id"].clone());
    }
    ids.insert(
        "roomCodes",
        owner("rooms:createCode", json!({"workspaceId":w.ws,"projectId":project,"perms":perms}))["id"].clone(),
    );
    ids.insert(
        "sites",
        owner("devmode:saveSite", json!({"projectId":project,"name":PRIVATE,"origins":["https://a.example.com"]})),
    );
    // Use the same writers as the UI for jobs and rows with their own access rules.
    ids.insert("databaseForms", owner("databaseForms:save",json!({
        "databaseId":db,"name":PRIVATE,"fields":[{"required":true,"propertyId":"title","label":PRIVATE,"help":""}],
        "defaults":{},"thankYou":PRIVATE
    })));
    ids.insert(
        "databaseImports",
        owner(
            "databaseImports:start",
            json!({
                "databaseId":db,"batchId":"import-private","total":1,"columns":["title"],"newProperties":[]
            }),
        ),
    );
    ids.insert("issueBulkJobs", owner("issueBulk:start", json!({"workspaceId":w.ws,"issueIds":[issue],"priority":2})));
    owner(
        "issueViews:save",
        json!({"projectId":project,"name":PRIVATE,"view":{
            "q":PRIVATE,"who":"all","folder":"all","pins":false,"labels":[],"priorities":[2],
            "statuses":["todo"],"sort":{"by":"title","dir":"asc"}
        }}),
    );
    ids.insert("issueViews", owner("issueViews:list", json!({"projectId":project}))[0]["_id"].clone());
    ids.insert(
        "pairings",
        owner("keys:startPairing", json!({"workspaceId":w.ws,"label":PRIVATE}))["pairingId"].clone(),
    );
    let user = owner("users:me", json!({}))["_id"].clone();
    // Shared with the workspace, which lets its members read the page and not its guests.
    owner("aboutMe:change", json!({"change":"add","text":PRIVATE}));
    owner("aboutMe:share", json!({"workspaceId":w.ws,"shared":true}));
    let change = w.app.store.read(|r| r.first(Table::AboutChanges, &[])).unwrap().unwrap()["_id"].clone();
    ids.insert("aboutChanges", change);
    // A theme on offer, over a picture.
    let picture = &serde_json::from_str::<Value>(include_str!("isolation.json")).unwrap()["appearance:addPicture"];
    let picture = owner("appearance:addPicture", json!({"workspaceId":w.ws,"data":picture["data"]}));
    ids.insert("themePictures", picture["file"].clone());
    let mut theme = theme();
    theme["name"] = json!(PRIVATE);
    theme["own"] =
        json!({"picture":{"file":picture["file"],"hash":picture["hash"],"way":"dots","strength":50,"blur":0}});
    owner("appearance:offer", json!({"workspaceId":w.ws,"value":theme}));
    ids.insert("owner", json!(w.me));
    ids.insert(
        "decision",
        owner("decisions:create", json!({"workspaceId":w.ws,"projectId":project,"what":PRIVATE,"why":PRIVATE})),
    );
    let now = crate::functions::now_ms();
    w.patch(Table::Issues,issue.as_str().unwrap(),json!({"workQueue":{
        "dependsOn":[],"reviewerId":w.me,"budgetMinutes":30,"maxAttempts":2,"attempts":0,"revision":1,"state":"queued"
    }}));
    w.put(
        Table::Members,
        json!({"workspaceId":w.ws,"kind":"agent","name":"Archived PrivateFindme","role":"member",
        "agent":{"runtime":"local","createdBy":w.me,"keyId":ids["apiKeys"]},"archivedAt":now,"archivedBy":w.me}),
    );
    w.put(
        Table::Notifications,
        json!({"workspaceId":w.ws,"recipientId":w.me,"kind":"mention","title":PRIVATE,
        "issueId":issue,"snoozedUntil":now+3_600_000.0}),
    );
    let stored = || {
        w.put(
            Table::Storage,
            json!({"path":"file.png","size":3,"contentType":"image/png",
        "grant":{"owner":w.me,"workspace":w.ws}}),
        )
    };
    let storage = stored();
    w.put(
        Table::DocMedia,
        json!({"workspaceId":w.ws,"docId":ids["docs"],"storageId":storage,
        "createdBy":w.me,"name":PRIVATE,"contentType":"image/png","size":3}),
    );
    ids.insert("_storage", json!(storage));
    w.put(Table::BoardMedia, json!({"boardId":board,"storageId":stored(),"name":PRIVATE}));
    w.put(Table::BoardOps, json!({"boardId":board,"hid":"h1","by":w.me,"label":PRIVATE,"op":"{}","inv":"{}"}));
    let session = w.put(
        Table::HistorySessions,
        json!({"userId":user,"source":"claude","sourceId":"private",
        "project":PRIVATE,"title":PRIVATE,"startedAt":1,"endedAt":2,"messageCount":1,"searchText":PRIVATE}),
    );
    w.put(
        Table::HistoryMessages,
        json!({"userId":user,"sessionId":session,"seq":0,"role":"user","at":1,
        "text":PRIVATE,"project":PRIVATE,"source":"claude"}),
    );
    ids.insert("historySessions", json!(session));
    let mut put = |table: Table, row| {
        ids.insert(table.name(), json!(w.put(table, row)));
    };
    put(
        Table::Handoffs,
        json!({"workspaceId":w.ws,"memberId":w.me,"projectId":project,"doing":PRIVATE,"state":PRIVATE,"next":PRIVATE,"links":[]}),
    );
    put(Table::BoardComments, json!({"workspaceId":w.ws,"boardId":board,"cardId":"findme","body":PRIVATE,"by":w.me}));
    put(
        Table::GithubRepos,
        json!({"workspaceId":w.ws,"projectId":project,"installationId":1,"repoId":1,
        "fullName":"a/PrivateFindme","defaultBranch":"main","private":true,"automation":false,"addedBy":w.me}),
    );
    put(
        Table::GithubStrays,
        json!({"workspaceId":w.ws,"projectId":project,"installationId":1,"repoId":2,
        "repo":"a/PrivateFindme","number":2,"url":"https://github.com/a/b/pull/2","key":"A-1","at":1}),
    );
    put(
        Table::GithubProposals,
        json!({"workspaceId":w.ws,"projectId":project,"issueId":issue,"repoId":1,
        "repo":"a/b","number":3,"url":"https://github.com/a/b/pull/3","title":PRIVATE,"mergedAt":1}),
    );
    put(
        Table::McpGrants,
        json!({"workspaceId":w.ws,"memberId":w.me,"userId":user,"clientId":"fixture",
        "scope":"write","resource":"http://127.0.0.1:5173/api/mcp","createdAt":now}),
    );
    put(
        Table::Notifications,
        json!({"workspaceId":w.ws,"recipientId":w.me,"kind":"mention","title":PRIVATE,"issueId":issue}),
    );
    for table in [Table::UiPages, Table::UiWidgets] {
        put(
            table,
            json!({"workspaceId":w.ws,"projectId":project,"title":PRIVATE,"slug":"private",
            "description":PRIVATE,"specVersion":1,"version":1,"manifest":{},"archived":false,
            "createdBy":w.me,"updatedBy":w.me,"createdAt":1,"updatedAt":1,"htmlBundle":PRIVATE,"spec":{}}),
        );
    }
    let run = w.put(
        Table::Runs,
        json!({"workspaceId":w.ws,"agentId":ids["named"],"requestedBy":w.me,
        "prompt":PRIVATE,"status":"queued","deviceKeyId":ids["apiKeys"],"issueId":issue,"expiresAt":now+3_600_000.0,
        "instructions":BRIEF,"instructionsBy":w.me,"tail":PRIVATE}),
    );
    ids.insert("runs", json!(run));
    let request = w.put(
        Table::RunRequests,
        json!({"workspaceId":w.ws,"agentId":ids["named"],
        "ownerId":w.me,"askerId":ids["members"],"prompt":PRIVATE,"deviceKeyId":ids["apiKeys"],
        "issueId":issue,"expiresAt":now+3_600_000.0}),
    );
    ids.insert("runRequests", json!(request));
    let approval = w.put(
        Table::RunRequests,
        json!({"workspaceId":w.ws,"connectionId":ids["mcpGrants"],"ownerId":w.me,"owner":"Rohan","askerId":w.me,
        "asker":PRIVATE,"route":"person","action":"delete_forever","args":{"id":PRIVATE},"group":"delete","digest":"d",
        "state":"waiting","named":[{"id":issue}],"expiresAt":now+3_600_000.0}),
    );
    ids.insert("approvals", json!(approval));
    (people, ids)
}

fn theme() -> Value {
    serde_json::from_str(include_str!("../../../../../../hub/tests/fixtures/theme-v2.json")).unwrap()
}

/// The arguments of every call, about the rows in `ids`.
pub(super) fn cases(ids: &BTreeMap<&str, Value>) -> Value {
    let mut cases: Value = serde_json::from_str(include_str!("isolation.json")).unwrap();
    let now = crate::functions::now_ms();
    let today = jiff::Timestamp::from_millisecond(now as i64).unwrap().to_zoned(jiff::tz::TimeZone::UTC).date();
    cases["today:day"]["date"] = json!(today.to_string());
    cases["today:month"]["month"] = json!(&today.to_string()[..7]);
    cases["appearance:save"]["value"] = theme();
    cases["appearance:offer"]["value"] = theme();
    cases["inbox:restoreDone"]["at"] = json!(now);
    cases["inbox:snooze"]["until"] = json!(now + 3_600_000.0);
    substitute(&mut cases, ids);
    cases
}

/// Make this the core of a KRNL Cloud workspace.
pub(crate) fn on_cloud(app: &mut std::sync::Arc<crate::App>) {
    let id = uuid::Uuid::from_u128(42);
    std::sync::Arc::get_mut(app).unwrap().set_provisioned_workspace(Some(id));
    app.store
        .write(|tx| {
            tx.conn().execute("INSERT INTO meta VALUES ('cloud_workspace_id', ?1)", [id.to_string()])?;
            Ok(())
        })
        .unwrap();
}

fn substitute(value: &mut Value, ids: &BTreeMap<&str, Value>) {
    match value {
        Value::String(s) if s.starts_with('$') => *value = ids[&s[1..]].clone(),
        Value::Object(m) => m.values_mut().for_each(|v| substitute(v, ids)),
        Value::Array(a) => a.iter_mut().for_each(|v| substitute(v, ids)),
        _ => (),
    }
}

// These still run for both people and must never disclose another person's data.
fn personal_or_public(path: &str) -> bool {
    match path {
        // Account, terms and the caller's own workspaces.
        "accountDeletion:preview"
        | "accountDeletion:cancel"
        | "accountDeletion:schedule"
        | "appearance:list"
        | "appearance:library"
        | "appearance:save"
        | "appearance:remove"
        | "appearance:setPersonal"
        | "users:ensure"
        | "users:me"
        | "users:rename"
        | "users:acceptTerms"
        | "workspaces:mine"
        | "workspaces:create"
        | "spaces:list" => true,
        // The caller's own About me page.
        "aboutMe:get"
        | "aboutMe:history"
        | "aboutMe:change"
        | "aboutMe:undo"
        | "aboutMe:decide"
        | "aboutMe:setMode"
        | "aboutMe:clearHistory" => true,
        // A person's downloads and history, including sessions that have no workspace.
        "exports:personalPlan"
        | "exports:personalPage"
        | "history:watcher"
        | "history:clear"
        | "history:map"
        | "history:mapItems"
        | "history:search"
        | "history:list"
        | "history:messages"
        | "history:projects"
        | "history:facets"
        | "historyWeb:mapItemsAll"
        | "historyWeb:ingestMine"
        | "historyWeb:importedCounts" => true,
        // Server capabilities and connection requests for the current user.
        "attachments:limits" | "devmode:signing" | "mcpOAuth:inspect" | "mcpOAuth:list" => true,
        // The unit test registry adds scheduler fixtures with no tenant input.
        "schedulerTest:echo" | "schedulerTest:later" | "schedulerTest:laterThenFail" => true,
        _ => false,
    }
}

// These return the shared part of the workspace. The markers and ids below still
// check every field for the hidden project, its agents and the visible agent's brief.
fn guest_read(path: &str, v: &Value, w: &World, people: &People) -> bool {
    let bot = &people.devices[1];
    let access = |v: &Value| {
        v == &json!({
            "allowed":false, "limit":20, "remaining":0, "used":0, "usageCapped":false,
            "canRequest":true,"reason":"Requests on visible-bot wait for Rohan to send them."
        })
    };
    match path {
        "today:month" => v["days"].is_array(),
        "today:day" => v["moments"].as_array().is_some_and(|rows| rows.iter().all(|m| m["projectId"] == people.shared)),
        "appearance:get" => v == &json!({"workspace":null,"personal":null,"canSave":true}),
        "workspaces:get" => {
            v["me"]["_id"] == people.guest_id
                && v["me"]["role"] == "guest"
                && v["projects"].as_array().is_some_and(|p| p.len() == 1 && p[0]["project"]["_id"] == people.shared)
                && v["folders"] == json!([])
                && v["channels"]
                    .as_array()
                    .is_some_and(|rows| !rows.is_empty() && rows.iter().all(|c| c["projectId"] == people.shared))
        }
        "members:list" => v.as_array().is_some_and(|rows| {
            rows.len() == 3
                && rows.iter().all(|row| {
                    let m = &row["member"];
                    row["grants"] == json!([])
                        && row.get("email").is_none()
                        && row.get("workspaceKey").is_none()
                        && match m["kind"].as_str() {
                            Some("human") => m["_id"] == w.me || m["_id"] == people.guest_id,
                            Some("agent") => {
                                m["_id"] == bot.member
                                    && m["name"] == bot.name
                                    && m["agent"] == json!({"runtime":"local","createdBy":w.me})
                                    && row["status"]["doing"] == ""
                                    && row["status"].get("device").is_none()
                            }
                            _ => false,
                        }
                })
        }),
        "members:mentionable" => {
            v == &json!([
                {"id":w.me,"name":"Rohan","kind":"human"},
                {"id":people.guest_id,"name":"Guest","kind":"human"},
                {"id":bot.member,"name":bot.name,"kind":"agent"}
            ])
        }
        "presence:room" if w.app.provisioned_workspace.is_some() => v.is_null(),
        "presence:room" => {
            v["memberId"] == people.guest_id
                && v["topic"].is_string()
                && v["pass"].is_string()
                && v["key"].is_object()
                && v.as_object().is_some_and(|o| o.len() == 4)
        }
        "runLimits:availability" => {
            access(&v[0]["access"])
                && v == &json!([{"agentId":bot.member,"runner":false,"level":"chat","access":v[0]["access"]}])
        }
        // Only this list names the visible device. Its policy and usage by other people stay private.
        "runLimits:devices" => {
            access(&v[0]["access"])
                && v == &json!([{
                    "keyId":bot.key,"label":bot.name,"ownerId":w.me,"ownerName":"Rohan","usage":[],"access":v[0]["access"]
                }])
        }
        "brief:read" => {
            v["text"].as_str().is_some_and(|t| t.starts_with("# Brief for Guest\n") && t.contains("Projects: Shared"))
        }
        "templates:list" => v == &Value::Array(crate::functions::ui_templates::latest_built_in()),
        "templates:preview" => Some(v) == crate::functions::ui_templates::preview_of("health").as_ref(),
        "deleteForever:whatGoesMany" => v == &json!({"items":[],"goes":[],"files":0,"more":false}),
        "knowledge:page" | "knowledge:search" | "library:page" => v["page"] == json!([]) && v["isDone"] == true,
        _ => empty_answer(path, v),
    }
}

pub(super) fn empty_answer(path: &str, v: &Value) -> bool {
    let expected = match path {
        "messages:list" | "messages:threads" | "github:changelog" | "issues:activity" | "library:page" => {
            json!({"page":[],"isDone":true,"continueCursor":""})
        }
        "devmode:sites" => json!({"sites":[],"canManage":false}),
        "devmode:issuePins" => json!({"pins":[],"shots":[]}),
        "inbox:badgeCounts" => json!({"unreadOther":0,"waiting":0}),
        "inbox:unreadCount" | "inbox:waitingCount" => json!(0),
        "runLimits:releaseHolds" => json!({"cursor":null,"runs":[]}),
        "workQueue:list" => json!({"rows":[],"truncated":false}),
        "boards:media" => json!({}),
        // A database the guest cannot reach reads as none, and so does its answer.
        "uiData:ask" => return v["answers"] == json!([null]) && v["labels"] == json!({}),
        "decisions:list" => json!({"decisions":[],"more":false}),
        _ => return v.is_null() || v.as_array().is_some_and(Vec::is_empty),
    };
    v == &expected
}

// Batch actions skip the one hidden target. The guest may change their own membership and
// inbox, and may queue a bulk job. Its worker checks each issue when it runs.
fn guest_change(path: &str, value: &Value) -> bool {
    let skipped = || value["skipped"].as_array().is_some_and(|s| s.len() == 1);
    match path {
        "archive:setMany" | "folders:fileMany" | "runs:cancelMany" => value["done"] == 0 && skipped(),
        "deleteForever:removeMany" => value["done"] == 0 && value["going"] == 0 && skipped(),
        "messages:removeMany" => value["deleted"] == 0 && skipped(),
        "issueBulk:update" => value["updated"] == 0 && skipped(),
        "issueBulk:undo" => value["restored"] == 0 && skipped(),
        "issueBulk:start" => value.as_str().is_some_and(|id| krnl_core::id::is_id_of(id, Table::IssueBulkJobs)),
        "inbox:markManyDone" => value.is_number(),
        "inbox:restoreDone" => value == false,
        "inbox:snooze" | "inbox:reopenMany" => value == 0,
        "inbox:markManyRead" | "inbox:unsnooze" | "members:leave" | "workspaces:visit" => value.is_null(),
        // The guest shares their own page.
        "aboutMe:share" => value.is_null(),
        _ => false,
    }
}

// Run the three scheduled steps of a single-piece update in this transaction. The
// owner's job is also pending, so only take work scheduled for the guest's job.
pub(super) fn finish_bulk(w: &World, tx: &Write, id: &Value, guest: &Value) {
    let Some(crate::functions::Job::Mutation(work)) = crate::functions::job("issueBulk:work") else {
        panic!("missing bulk worker");
    };
    for phase in ["change", "tell", "seen"] {
        let row = tx.get(Table::IssueBulkJobs, id.as_str().unwrap()).unwrap().unwrap();
        assert_eq!(row["by"], *guest);
        assert_eq!(row["phase"], phase);
        let pending = tx
            .first(Table::ScheduledFunctions, &[("name", json!("issueBulk:work")), ("args", json!([{"jobId":id}]))])
            .unwrap()
            .unwrap();
        assert_eq!(pending["state"]["kind"], "pending");
        tx.delete(Table::ScheduledFunctions, pending["_id"].as_str().unwrap()).unwrap();
        work(&w.app, tx, pending["args"][0].clone()).unwrap();
    }
    let row = tx.get(Table::IssueBulkJobs, id.as_str().unwrap()).unwrap().unwrap();
    assert_eq!(row["phase"], "done");
    assert_eq!(row["processed"], 1);
    assert_eq!(row["skipped"], 1);
    assert_eq!(row["updated"], 0);
}

type Snapshot = BTreeMap<String, (Table, String)>;

// Compare inside the transaction. Only a guest's own account, membership, grants and new
// bulk job can change here. All inbox ids in these calls belong to the owner.
fn check_guest(
    path: &str,
    before: &Snapshot,
    mut after: Snapshot,
    people: &People,
    result: &krnl_core::AppResult<Value>,
) {
    let guest = &people.guest_id;
    for (id, (table, doc)) in before {
        let changed = after.remove(id);
        if changed.as_ref().is_some_and(|(_, d)| d == doc) {
            continue;
        }
        let mut old: Value = serde_json::from_str(doc).unwrap();
        let new = changed.map(|(_, d)| serde_json::from_str::<Value>(&d).unwrap());
        let allowed = match (path, table) {
            ("users:acceptTerms", Table::Users) if people.guest_user == *id => {
                let new = new.unwrap();
                old["terms"] = json!({"version":1,"at":new["terms"]["at"]});
                new["terms"]["at"].is_number() && new == old
            }
            ("users:rename", Table::Users) if people.guest_user == *id => {
                old["name"] = json!("findme");
                new == Some(old)
            }
            ("users:rename", Table::Members) if guest == id => {
                old["name"] = json!("findme");
                new == Some(old)
            }
            ("workspaces:create", Table::Users) if people.guest_user == *id => {
                old["lastWorkspaceId"] = result.as_ref().unwrap().clone();
                new == Some(old)
            }
            ("members:leave", Table::Members) if guest == id => {
                old["removed"] = json!(true);
                new == Some(old)
            }
            ("members:leave", Table::Grants) => old["memberId"] == *guest && new.is_none(),
            _ => false,
        };
        assert!(allowed, "{path} changed a protected row in {table:?}");
    }
    for (id, (table, doc)) in after {
        let row: Value = serde_json::from_str(&doc).unwrap();
        let allowed = match (path, table, result) {
            ("issueBulk:start", Table::IssueBulkJobs, Ok(job)) => *job == id && row["by"] == *guest,
            ("issueBulk:start", Table::IssueBulkPieces, Ok(job)) => row["jobId"] == *job,
            (_, Table::AboutPages | Table::AboutChanges, Ok(_)) => row["userId"] == people.guest_user,
            _ => false,
        };
        assert!(allowed, "{path} added a protected row in {table:?}");
    }
}

// Roll back only after checking the effects, so leaving does not affect later calls.
fn guest_call(
    w: &World,
    people: &People,
    path: &str,
    args: Value,
    ids: &BTreeMap<&str, Value>,
    before: &Snapshot,
) -> krnl_core::AppResult<Value> {
    let Some(crate::functions::Run::Mutation(f)) = find(path, "mutation") else {
        return w.call(&people.guest, path, args);
    };
    let ctx = crate::rpc::Ctx::new(&w.app, &people.guest);
    let mut result = None;
    let _: anyhow::Result<()> = w.app.store.write(|tx| {
        let value = f(&ctx, tx, args);
        if path == "issueBulk:start" {
            finish_bulk(w, tx, value.as_ref().expect("the guest can queue a job"), &people.guest_id);
        }
        check_guest(path, before, snapshot(w, tx, ids, &people.guest_user)?, people, &value);
        result = Some(value);
        anyhow::bail!("roll back guest mutation")
    });
    result.expect("guest transaction")
}

// Capture both the workspace's rows and rows such as issue activity which only name their parent.
fn snapshot(w: &World, r: &Read, ids: &BTreeMap<&str, Value>, guest_user: &Value) -> anyhow::Result<Snapshot> {
    let mut rows = BTreeMap::new();
    for table in Table::ALL {
        let sql = format!("select id,doc from {}", table.name());
        let mut q = r.conn().prepare(&sql)?;
        for item in q.query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))? {
            let (id, doc) = item?;
            if id == w.ws
                || guest_user == &id
                || ids.values().any(|v| v == &id)
                || doc.contains(&w.ws)
                || doc.contains(&w.me)
                || ids.values().any(|v| doc.contains(v.as_str().unwrap()))
            {
                rows.insert(id, (table, doc));
            }
        }
    }
    Ok(rows)
}

#[test]
fn public_rpc_isolation() {
    check_isolation(false);
}

#[test]
fn cloud_guest_rpc_isolation() {
    check_isolation(true);
}

fn check_isolation(cloud: bool) {
    let mut w = World::new("isolation");
    let (people, ids) = fixture(&w);
    if cloud {
        on_cloud(&mut w.app);
        // An old workspace-wide grant must never make the private project visible.
        w.put(
            Table::Grants,
            json!({"workspaceId":w.ws,"memberId":people.guest_id,"perms":crate::access::Perms::ALL_EDIT}),
        );
        for source in [json!({"issueId":ids["issues"]}), json!({})] {
            let mut notice = json!({"workspaceId":w.ws,"recipientId":people.guest_id,"kind":"mention","title":PRIVATE});
            notice.as_object_mut().unwrap().extend(source.as_object().unwrap().clone());
            w.put(Table::Notifications, notice);
        }
    }
    let routes = w.app.outbound.route(crate::outbound::Routes::new());
    let mut cases = cases(&ids);
    let before = w.app.store.read(|r| snapshot(&w, r, &ids, &people.guest_user)).unwrap();
    assert!(before.contains_key(ids["notifications"].as_str().unwrap()));
    let mut failures = vec![];
    for path in paths() {
        let args = cases.as_object_mut().unwrap().remove(path).unwrap_or_else(|| panic!("Add arguments for {path}"));
        let query = find(path, "query").is_some();
        let supplied = args.to_string();
        let live = path.starts_with("agentLive:");
        if live {
            let mut invalid = args.clone();
            invalid["token"] = json!("invalid");
            invalid["agent"] = json!(people.devices[2].name);
            assert!(matches!(w.call(&w.owner, path, invalid), Err(AppError::App { code: "unauthorized", .. })));
        }
        for ((role, who), device) in [("outsider", &people.outsider), ("guest", &people.guest), ("owner", &w.owner)]
            .into_iter()
            .zip(&people.devices)
        {
            if role == "owner" && !query {
                continue;
            }
            let mut input = args.clone();
            if live {
                input["agent"] = json!(device.name);
                input["token"] = json!(device.token);
            }
            let result = if role == "guest" {
                guest_call(&w, &people, path, input, &ids, &before)
            } else {
                w.call(who, path, input)
            };
            let text = match &result {
                Ok(v) => v.to_string(),
                Err(e) => e.to_result().to_string(),
            };
            assert!(!text.contains(SEALED), "{role} {path} returned a sealed link");
            assert!(routes.seen().is_empty(), "{role} {path} made a network request");
            assert!(people.devices.iter().all(|d| !text.contains(&d.token)), "{role} {path} returned a device token");
            if role != "owner" {
                assert!(
                    !text.contains(BRIEF) && !text.to_lowercase().contains(&PRIVATE.to_lowercase()),
                    "{role} {path} revealed restricted data"
                );
                for (name, id) in &ids {
                    let id = id.as_str().unwrap();
                    if role == "guest"
                        && (matches!(*name, "workspaces" | "owner")
                            || (*name == "visibleKey" && path == "runLimits:devices")
                            || (*name == "visibleAgent"
                                && matches!(path, "members:list" | "members:mentionable" | "runLimits:availability")))
                    {
                        continue;
                    }
                    if !supplied.contains(id) && text.contains(id) {
                        failures.push(format!("{role} {path} revealed an id from {name}"));
                    }
                }
            }
            if live {
                let value = result.expect("a checked-in device must be authenticated");
                let ok = match path {
                    "agentLive:feed" => {
                        let messages = value.as_array().unwrap();
                        messages.iter().any(|m| m["id"] == device.message)
                            && messages.iter().all(|m| {
                                m["id"] == device.message
                                    || (role == "owner" && [&ids["messages"], &ids["privateReply"]].contains(&&m["id"]))
                            })
                    }
                    "agentLive:runnerWatch" => {
                        value["cancelled"] == json!([device.cancelled])
                            && (value["queued"] == json!([])
                                || (role == "owner"
                                    && value["queued"][0]["id"] == ids["runs"]
                                    && value["queued"].as_array().unwrap().len() == 1))
                    }
                    "agentLive:sessionPush" => {
                        value.as_array().unwrap().len() == 1
                            && value[0]["id"] == device.notice
                            && value[0]["messageId"] == device.message
                    }
                    _ => false,
                };
                assert!(ok, "{role} {path} must return just this device's work");
                continue;
            }
            match (role, path) {
                ("owner", "members:list") => assert!(text.contains(BRIEF) && text.contains("hidden-PrivateFindme")),
                ("guest", "members:list") => assert!(text.contains("visible-bot")),
                (
                    "owner",
                    "workspaces:get" | "whatChanged:status" | "whatsTrue:status" | "issues:get" | "docs:get"
                    | "messages:list" | "messages:threads" | "boards:load" | "aboutMe:get" | "aboutMe:ofMember"
                    | "aboutMe:history" | "decisions:list" | "brief:read" | "runs:output",
                ) => assert!(text.contains(PRIVATE), "missing owner control for {path}"),
                ("owner", "issueBulk:job") => assert!(result.as_ref().is_ok_and(|v| v["total"] == 1)),
                _ => (),
            }
            match result {
                Err(AppError::BadArgs(_)) => failures.push(format!("{role} {path} rejected the fixture")),
                _ if role == "owner" => (),
                Err(AppError::App { code: "forbidden" | "unauthorized", .. }) => (),
                Err(AppError::Unauthenticated) => (),
                Err(AppError::Internal(e))
                    if path == "linkPreview:fetchPreview" && e.to_string() == "Canvas not available" => {}
                _ if personal_or_public(path) => (),
                // A made-up code opens nothing. The caller cannot revoke another person's grant.
                Ok(v) if path == "rooms:enter" && v["ok"] == false => (),
                Ok(v)
                    if path == "mcpOAuth:revokeMany"
                        && v["done"] == 0
                        && v["skipped"].as_array().is_some_and(|s| s.len() == 1) => {}
                // A missing row and a hidden one are indistinguishable to a guest.
                Err(AppError::App { code: "not_found", .. }) if role == "guest" => (),
                Ok(v) if role == "guest" && guest_change(path, &v) => (),
                Ok(v) if query && role == "guest" && guest_read(path, &v, &w, &people) => (),
                Ok(v) if query && role == "outsider" && empty_answer(path, &v) => (),
                Ok(_) => failures.push(format!("{role} {path} succeeded")),
                Err(e) => failures.push(format!("{role} {path} failed before checking access: {e}")),
            }
        }
    }
    assert!(cases.as_object().unwrap().is_empty(), "stale RPC fixtures");
    let after = w.app.store.read(|r| snapshot(&w, r, &ids, &people.guest_user)).unwrap();
    assert!(before == after, "a call changed the protected workspace");
    assert!(failures.is_empty(), "{}", failures.join("\n"));
}

//! KOB-181: a real gzip import (krnl-import) into a store, then the registered `files:moveIn` job. The
//! hosted app has no move-in, so there is no TypeScript test to port: these check that an attachment
//! that moved in reads, exports and goes as one stored here does (u12 step 7).

use std::collections::BTreeMap;
use std::io::Write as _;
use std::sync::Arc;

use axum::body::{to_bytes, Body};
use axum::http::{header, Request, StatusCode};
use base64::{engine::general_purpose::STANDARD, Engine};
use krnl_core::{new_id, Table};
use krnl_store::rusqlite::params;
use krnl_store::{Op, Store};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tower::ServiceExt;

use crate::functions::agent_dispatch::{dispatch, Dispatch, Reply};
use crate::functions::purge::{purge, Options, Root, RootKind};
use crate::functions::{self as f, now_ms, world::World};
use crate::{storage, App, Identity};

const CREATED: f64 = 1_793_927_223_346.5;

/// A workspace imported from a gzip export with eight files: 0 a board image, 1 and 4 to 7 page
/// attachments (4 empty, 5 one whole chunk, 6 just over one, 7 a row with no digest, workspace or
/// type of its own), 2 an issue screenshot, and 3 claimed by nothing.
struct Fixture {
    w: World,
    board: String,
    doc: String,
    issue: String,
    project: String,
    files: Vec<String>,
    media: Vec<Option<String>>,
    bytes: Vec<Vec<u8>>,
    _cleanup: Cleanup,
}

struct Cleanup(std::path::PathBuf);

impl Drop for Cleanup {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn row(t: Table, id: &str, doc: Value) -> Value {
    json!({"kind":"row","table":t.name(),"id":id,"creationTime":CREATED,"doc":doc})
}

fn mime(i: usize) -> &'static str {
    if matches!(i, 0 | 2) {
        "image/png"
    } else {
        "application/octet-stream"
    }
}

fn fixture() -> Fixture {
    let dir = std::env::temp_dir().join(format!("krnl-promotion-{}", new_id(Table::Users)));
    std::fs::create_dir_all(&dir).unwrap();
    let store = Store::open(&dir.join("krnl.db"), &[71; 32]).unwrap();
    let (ws, user, me, project, board, doc, issue) = (
        new_id(Table::Workspaces),
        new_id(Table::Users),
        new_id(Table::Members),
        new_id(Table::Projects),
        new_id(Table::Boards),
        new_id(Table::Docs),
        new_id(Table::Issues),
    );
    let image = STANDARD
        .decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC")
        .unwrap();
    let bytes = vec![
        image.clone(),
        b"document attachment".to_vec(),
        image,
        b"unclaimed".to_vec(),
        vec![],
        vec![17; storage::ATTACHMENT_CHUNK_BYTES],
        vec![29; storage::ATTACHMENT_CHUNK_BYTES + 31],
        b"legacy digest".to_vec(),
    ];
    let files: Vec<_> = bytes.iter().map(|_| new_id(Table::Storage)).collect();
    let mut media = vec![None; files.len()];
    let mut lines = vec![
        row(Table::Workspaces, &ws, json!({"name":"Promotion","color":"blue","createdBy":user})),
        row(Table::Users, &user, json!({"name":"Owner","email":"promotion@example.test"})),
        row(Table::Members, &me, json!({"workspaceId":ws,"userId":user,"role":"owner","kind":"human","name":"Owner"})),
        row(
            Table::Projects,
            &project,
            json!({"workspaceId":ws,"name":"Project","key":"PRO","nextIssueNumber":2,"color":"blue","status":"active","order":0}),
        ),
        row(
            Table::Boards,
            &board,
            json!({"workspaceId":ws,"projectId":project,"name":"Board","theme":"opaque","board":"opaque board","snapshotAt":0,"createdBy":me,"updatedBy":me,"updatedAt":0,"archived":false}),
        ),
        row(
            Table::Docs,
            &doc,
            json!({"workspaceId":ws,"projectId":project,"title":"Page","markdown":"","createdBy":me,"updatedBy":me,"updatedAt":0,"archived":false}),
        ),
        row(
            Table::Issues,
            &issue,
            json!({"workspaceId":ws,"projectId":project,"number":1,"title":"Issue","labels":[],"status":"todo","priority":0,"creatorId":me,"rank":0}),
        ),
    ];
    for (i, (id, bytes)) in files.iter().zip(&bytes).enumerate() {
        let hash = STANDARD.encode(Sha256::digest(bytes));
        let mut meta = json!({"workspaceId":ws,"path":format!("export-{i}"),"key":format!("export-{i}"),"store":"r2","size":bytes.len(),"sha256":hash,"contentType":mime(i),"owner":me});
        if i == 7 {
            meta.as_object_mut().unwrap().remove("sha256");
            meta.as_object_mut().unwrap().remove("workspaceId");
            meta.as_object_mut().unwrap().remove("contentType");
        }
        if i == 4 {
            meta["sha256"] = json!("");
        }
        lines.push(row(Table::Storage, id, meta));
        if i != 3 {
            let table = match i {
                0 => Table::BoardMedia,
                2 => Table::IssueMedia,
                _ => Table::DocMedia,
            };
            let mid = new_id(table);
            media[i] = Some(mid.clone());
            let claim = match i {
                0 => json!({"boardId":board,"name":"historic image.png","storageId":id}),
                2 => {
                    json!({"workspaceId":ws,"issueId":issue,"storageId":id,"createdBy":me,"name":"shot.png","contentType":mime(i),"size":bytes.len(),"role":"element"})
                }
                _ => {
                    json!({"workspaceId":ws,"docId":doc,"storageId":id,"createdBy":me,"name":format!("document {i}.bin"),"contentType":"application/octet-stream","size":bytes.len(),"removedAt":123.5})
                }
            };
            lines.push(row(table, &mid, claim));
        }
        lines.push(json!({"kind":"file","id":id,"size":bytes.len(),"sha256":hash,"contentType":mime(i)}));
        for (n, part) in bytes.chunks(64 * 1024).enumerate() {
            lines.push(json!({"kind":"bytes","id":id,"at":n*64*1024,"data":STANDARD.encode(part)}));
        }
    }
    let mut counts = BTreeMap::<String, u64>::new();
    for l in &lines {
        if l["kind"] == "row" {
            *counts.entry(l["table"].as_str().unwrap().into()).or_default() += 1;
        }
    }
    let header = json!({"kind":"header","format":"krnl-os-workspace","version":1,"exportedAt":"2026-11-06T01:07:28.299Z","workspace":{"id":ws,"name":"Promotion"},"tables":counts.keys().collect::<Vec<_>>()});
    lines.insert(0, header);
    lines.push(json!({"kind":"footer","rows":counts,"files":files.len(),"bytes":bytes.iter().map(Vec::len).sum::<usize>(),"notReached":{},"missingFiles":[],"census":[]}));
    let path = dir.join("synthetic.jsonl.gz");
    let mut gz = flate2::write::GzEncoder::new(std::fs::File::create(&path).unwrap(), flate2::Compression::fast());
    for l in lines {
        writeln!(gz, "{l}").unwrap();
    }
    gz.finish().unwrap();
    let report = krnl_import::import(&store, &path, "promotion@example.test").unwrap();
    assert_eq!(report.files, 8);
    assert_eq!(report.tables["_storage"].kept, 8);
    assert_eq!(report.tables["_storage"].in_store, 0);
    for t in ["docMedia", "boardMedia", "issueMedia"] {
        assert_eq!(report.tables[t].in_store, 0);
    }
    let owner = Identity {
        token_identifier: format!("local|{}", store.device()),
        name: "Owner".into(),
        email: "promotion@example.test".into(),
    };
    let app = Arc::new(App::new(store, owner.clone(), None));
    let w = World { app, owner, ws, me, general: String::new() };
    Fixture { w, _cleanup: Cleanup(dir), board, doc, issue, project, files, media, bytes }
}

/// The job, run as the five-minute runs start it, once more than there are files.
fn promote(fx: &Fixture) {
    promote_in(&fx.w, fx.files.len() + 1);
}

fn promote_in(world: &World, runs: usize) {
    for _ in 0..runs {
        if let Some(f::Job::Mutation(job)) = f::job("files:moveIn") {
            world.app.store.write(|w| job(&world.app, w, json!({})).map_err(anyhow::Error::from)).unwrap();
        }
    }
}

/// A GET of a link the app minted, through the app's router.
async fn get(app: &Arc<App>, url: &str, range: Option<&str>) -> (StatusCode, Vec<u8>) {
    let uri = url.strip_prefix("http://127.0.0.1:0").unwrap_or(url);
    let mut req =
        Request::builder().uri(uri).header(header::HOST, format!("127.0.0.1:{}", app.port.get().copied().unwrap_or(0)));
    if let Some(range) = range {
        req = req.header(header::RANGE, range);
    }
    let response = crate::router(app.clone()).oneshot(req.body(Body::empty()).unwrap()).await.unwrap();
    (response.status(), to_bytes(response.into_body(), usize::MAX).await.unwrap().to_vec())
}

/// Every kept row: id, table, fields, creation time.
fn kept_rows(fx: &Fixture) -> Vec<(String, String, String, f64)> {
    fx.w.app
        .store
        .read(|r| {
            let mut s = r.conn().prepare("select id, tbl, doc, created from importedRows order by id")?;
            let rows = s.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))?;
            Ok(rows.collect::<Result<Vec<_>, _>>()?)
        })
        .unwrap()
}

fn kept_files(fx: &Fixture) -> i64 {
    fx.w.app.store.read(|r| Ok(r.conn().query_row("select count(*) from importedFiles", [], |r| r.get(0))?)).unwrap()
}

/// Everything the job could touch, to see that a run changed nothing.
fn raw_state(fx: &Fixture) -> Vec<Vec<Vec<krnl_store::rusqlite::types::Value>>> {
    fx.w.app
        .store
        .read(|r| {
            [
                "select * from importedFiles order by id",
                "select * from importedRows order by id",
                "select * from _storage order by id",
                "select * from docMedia order by id",
                "select * from boardMedia order by id",
                "select * from issueMedia order by id",
                "select * from fileChunks order by id, n",
                "select * from ops order by seq",
                "select * from _scheduled_functions order by id",
            ]
            .iter()
            .map(|sql| {
                let mut s = r.conn().prepare(sql)?;
                let cols = s.column_count();
                let rows = s.query_map([], |r| (0..cols).map(|i| r.get(i)).collect::<Result<Vec<_>, _>>())?;
                Ok(rows.collect::<Result<Vec<_>, _>>()?)
            })
            .collect()
        })
        .unwrap()
}

fn put_kept(fx: &Fixture, table: Table, id: &str, doc: Value) {
    fx.w.app
        .store
        .write(|w| {
            w.conn().execute(
                "insert into importedRows (id, tbl, created, doc, workspaceId) values (?1, ?2, ?3, ?4, ?5)",
                params![id, table.name(), CREATED, doc.to_string(), fx.w.ws],
            )?;
            Ok(())
        })
        .unwrap();
}

fn stored(fx: &Fixture, id: &str) -> Option<krnl_store::Doc> {
    fx.w.app.store.read(|r| r.get(Table::Storage, id)).unwrap()
}

fn export_page(fx: &Fixture, table: &str, cursor: Option<&str>) -> Value {
    fx.w.ok(&fx.w.owner, "exports:page", json!({ "workspaceId": fx.w.ws, "table": table, "cursor": cursor }))
}

/// Every page of an export of `table`: its rows and attachments.
fn export_all(fx: &Fixture, table: &str) -> (Vec<Value>, Vec<Value>) {
    let (mut rows, mut attachments, mut cursor) = (Vec::new(), Vec::new(), None::<String>);
    for _ in 0..200 {
        let p = export_page(fx, table, cursor.as_deref());
        rows.extend(p["rows"].as_array().unwrap().clone());
        attachments.extend(p["attachments"].as_array().unwrap().clone());
        cursor = p["cursor"].as_str().map(str::to_owned);
        if cursor.is_none() {
            return (rows, attachments);
        }
    }
    panic!("the export of {table} did not end");
}

#[tokio::test]
async fn actual_import_to_registered_job_and_public_app_bytes() {
    let fx = fixture();
    assert!(fx.w.ok(&fx.w.owner, "filesAccess:read", json!({"storageId":fx.files[1]})).is_null());
    assert_eq!(fx.w.ok(&fx.w.owner, "boards:media", json!({"boardId":fx.board})), json!({}));
    promote(&fx);
    let read = fx.w.ok(&fx.w.owner, "filesAccess:read", json!({"storageId":fx.files[1]}));
    assert!(
        read["url"].is_string(),
        "imported attachment still has no public byte URL after scheduled move-in: {read}"
    );
    let got = get(&fx.w.app, read["url"].as_str().unwrap(), None).await;
    assert_eq!(got, (StatusCode::OK, fx.bytes[1].clone()));
}

#[test]
fn a_kept_board_claim_uses_the_import_workspace_stamp() {
    let fx = fixture();
    let foreign = fx.w.put(
        Table::Boards,
        json!({
            "workspaceId": new_id(Table::Workspaces), "name": "Foreign board",
        }),
    );
    let claim = fx.media[0].as_deref().unwrap();
    fx.w.app
        .store
        .write(|w| {
            w.conn().execute(
                "update importedRows set doc = json_set(doc, '$.boardId', ?2) where id = ?1",
                params![claim, foreign],
            )?;
            Ok(())
        })
        .unwrap();
    promote(&fx);
    assert!(stored(&fx, &fx.files[0]).is_none());
    assert!(kept_rows(&fx).iter().any(|(id, ..)| id == claim));
    assert!(stored(&fx, &fx.files[1]).is_some());
}

#[tokio::test]
async fn every_file_moves_in_with_its_ids_times_and_claims_and_a_second_run_changes_nothing() {
    let fx = fixture();
    let before = kept_rows(&fx);
    assert!(f::PERIODIC.contains(&"files:moveIn"));
    for kind in ["query", "mutation", "action"] {
        assert!(f::find("files:moveIn", kind).is_none());
    }
    // Through the scheduler, as a run that hands on to the next would.
    fx.w.app
        .store
        .write(|w| crate::scheduler::run_after(w, 0.0, "files:moveIn", json!({})).map_err(anyhow::Error::from))
        .unwrap();
    for _ in 0..3 {
        crate::scheduler::run_due(&fx.w.app, now_ms() + 1000.0).unwrap();
    }
    for (i, id) in fx.files.iter().enumerate() {
        let meta = stored(&fx, id).unwrap_or_else(|| panic!("file {i} did not move in"));
        assert_eq!(meta["_creationTime"], json!(CREATED));
        // Filled from the kept bytes only where the row had none: file 7's workspace, digest and type,
        // file 4's empty digest.
        assert_eq!(meta["workspaceId"], json!(fx.w.ws));
        assert_eq!(meta["sha256"], json!(STANDARD.encode(Sha256::digest(&fx.bytes[i]))));
        assert_eq!(meta["contentType"], mime(i));
        // As exported.
        assert_eq!(meta["owner"], json!(fx.w.me));
        assert_eq!(meta["size"], json!(fx.bytes[i].len()));
        // Stored here now, under a path made from its id.
        assert_eq!(meta["store"], "postgres");
        assert_eq!(meta["path"], meta["key"]);
        assert_eq!(meta["path"], json!(format!("imported-{id}")));
        let key = meta["key"].as_str().unwrap().to_owned();
        let (count, max): (i64, i64) =
            fx.w.app
                .store
                .read(|r| {
                    Ok(r.conn().query_row(
                        "select count(*), coalesce(max(length(bytes)), 0) from fileChunks where id = ?1",
                        [&key],
                        |r| Ok((r.get(0)?, r.get(1)?)),
                    )?)
                })
                .unwrap();
        assert_eq!(count, fx.bytes[i].len().div_ceil(storage::ATTACHMENT_CHUNK_BYTES).max(1) as i64, "file {i}");
        assert!(max <= storage::ATTACHMENT_CHUNK_BYTES as i64);
        if let Some(mid) = &fx.media[i] {
            let old = before.iter().find(|row| &row.0 == mid).unwrap();
            let table = Table::ALL.into_iter().find(|t| t.name() == old.1).unwrap();
            let mut claim = fx.w.app.store.read(|r| r.get(table, mid)).unwrap().unwrap();
            assert_eq!(claim.remove("_creationTime"), Some(json!(old.3)));
            assert_eq!(claim.remove("_id"), Some(json!(mid)));
            assert_eq!(Value::Object(claim), serde_json::from_str::<Value>(&old.2).unwrap());
        }
        let read = fx.w.ok(&fx.w.owner, "filesAccess:read", json!({"storageId":id}));
        if i == 3 {
            // Nothing claims it, so nothing reads it (TS: filesAccess.ts:50).
            assert!(read.is_null());
            let url =
                fx.w.app
                    .store
                    .read(|r| storage::get_url(&fx.w.app, r, id, Some(&storage::context_for(&fx.w.owner))))
                    .unwrap()
                    .unwrap();
            assert_eq!(get(&fx.w.app, &url, None).await.0, StatusCode::FORBIDDEN);
        } else {
            let got = get(&fx.w.app, read["url"].as_str().unwrap(), None).await;
            assert_eq!(got, (StatusCode::OK, fx.bytes[i].clone()), "file {i}");
        }
    }
    assert!(kept_rows(&fx).is_empty());
    assert_eq!(kept_files(&fx), 0);
    let board = fx.w.ok(&fx.w.owner, "boards:media", json!({"boardId":fx.board}));
    assert_eq!(
        get(&fx.w.app, board["historic image.png"].as_str().unwrap(), None).await,
        (StatusCode::OK, fx.bytes[0].clone())
    );
    // A range across the chunk boundary.
    let read = fx.w.ok(&fx.w.owner, "filesAccess:read", json!({"storageId":fx.files[6]}));
    let range = format!("bytes={}-{}", storage::ATTACHMENT_CHUNK_BYTES - 3, storage::ATTACHMENT_CHUNK_BYTES + 3);
    assert_eq!(
        get(&fx.w.app, read["url"].as_str().unwrap(), Some(&range)).await,
        (StatusCode::PARTIAL_CONTENT, vec![29; 7])
    );
    let stable = raw_state(&fx);
    promote(&fx);
    assert_eq!(raw_state(&fx), stable);
}

#[tokio::test]
async fn an_agent_reads_a_moved_in_file_with_its_device_key_while_its_folder_lets_it_in() {
    let fx = fixture();
    promote(&fx);
    let key_hash = hex::encode(Sha256::digest(b"promotion-device"));
    let all_edit = crate::access::Perms::ALL_EDIT;
    let key = fx.w.put(
        Table::ApiKeys,
        json!({"workspaceId":fx.w.ws,"label":"Device","tokenHash":key_hash,"perms":all_edit,"createdBy":fx.w.me,"revoked":false}),
    );
    let agent = fx.w.put(
        Table::Members,
        json!({"workspaceId":fx.w.ws,"kind":"agent","name":"promotion@test","role":"member","agent":{"runtime":"local","createdBy":fx.w.me,"keyId":key}}),
    );
    fx.w.put(Table::Grants, json!({"workspaceId":fx.w.ws,"memberId":agent,"perms":all_edit}));
    let folder =
        fx.w.put(Table::Folders, json!({"workspaceId":fx.w.ws,"projectId":fx.project,"name":"Private","order":0}));
    fx.w.patch(Table::Docs, &fx.doc, json!({"folderId":folder}));
    let folder_access = |members: Value| {
        fx.w.ok(&fx.w.owner, "folders:setAccess", json!({"folderId":folder,"members":members}));
    };
    folder_access(json!([fx.w.me, agent]));
    let args = json!({"storageId":fx.files[1]});
    let read = dispatch(
        &fx.w.app,
        &Dispatch {
            token_hash: &key_hash,
            agent: "promotion@test",
            action: "file_read",
            arg_keys: vec!["storageId".into()],
            args: &args,
            grant_token_hash: None,
            session: None,
        },
    );
    let url = match read {
        Reply::Result(v) => v["url"].as_str().unwrap().to_owned(),
        other => panic!("{other:?}"),
    };
    assert_eq!(get(&fx.w.app, &url, None).await, (StatusCode::OK, fx.bytes[1].clone()));
    folder_access(json!([fx.w.me]));
    assert_eq!(get(&fx.w.app, &url, None).await.0, StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn export_links_are_null_before_the_move_and_give_the_bytes_after_it() {
    let fx = fixture();
    let tables = ["docMedia", "boardMedia", "issueMedia"];
    let before: Vec<_> = tables.iter().map(|t| export_all(&fx, t)).collect();
    let links = fx.w.ok(&fx.w.owner, "exports:fileLinks", json!({"workspaceId":fx.w.ws,"storageIds":fx.files}));
    assert!(links.as_array().unwrap().iter().all(|l| l["url"].is_null()));
    promote(&fx);
    for (n, t) in tables.iter().enumerate() {
        assert_eq!(export_all(&fx, t), before[n], "{t}");
    }
    let links = fx.w.ok(&fx.w.owner, "exports:fileLinks", json!({"workspaceId":fx.w.ws,"storageIds":fx.files}));
    for (i, link) in links.as_array().unwrap().iter().enumerate() {
        if i == 3 {
            // Claimed by nothing, so no export links it.
            assert!(link["url"].is_null());
            continue;
        }
        let got = get(&fx.w.app, link["url"].as_str().unwrap(), None).await;
        assert_eq!(got, (StatusCode::OK, fx.bytes[i].clone()), "file {i}");
    }
}

#[test]
fn an_export_resumes_across_a_move_without_repeating_or_skipping_a_claim() {
    let fx = fixture();
    // Kept claims of files the export reported missing: they have no kept file, and stay kept.
    for i in 0..205 {
        let doc = json!({"boardId":fx.board,"name":format!("missing-{i}"),"storageId":new_id(Table::Storage)});
        put_kept(&fx, Table::BoardMedia, &new_id(Table::BoardMedia), doc);
    }
    let (all, _) = export_all(&fx, "boardMedia");
    let first = export_page(&fx, "boardMedia", None);
    assert!(first["cursor"].is_string());
    promote(&fx);
    let mut resumed = first["rows"].as_array().unwrap().clone();
    let mut cursor = first["cursor"].as_str().map(str::to_owned);
    while let Some(c) = cursor {
        let p = export_page(&fx, "boardMedia", Some(&c));
        resumed.extend(p["rows"].as_array().unwrap().clone());
        cursor = p["cursor"].as_str().map(str::to_owned);
    }
    assert_eq!(resumed, all);
    let unique: std::collections::BTreeSet<_> = resumed.iter().map(|r| r["_id"].as_str().unwrap()).collect();
    assert_eq!(unique.len(), 206);
}

#[test]
fn a_purge_before_or_after_the_move_never_brings_a_file_back() {
    for live in [false, true] {
        for kind in ["doc", "board", "issue", "project", "workspace"] {
            let fx = fixture();
            if live {
                promote(&fx);
            }
            let (id, confirm) = match kind {
                "doc" => (&fx.doc, "Page"),
                "board" => (&fx.board, "Board"),
                "issue" => (&fx.issue, "PRO-1"),
                "project" => (&fx.project, "Project"),
                _ => (&fx.w.ws, "Promotion"),
            };
            if kind == "project" {
                fx.w.patch(Table::Projects, id, json!({"status":"archived"}));
            }
            let result = if kind == "workspace" {
                let root = Root { kind: RootKind::Workspace, id: id.clone() };
                fx.w.app
                    .store
                    .write(|w| purge(w, &root, Options::default()).map(|p| p.to_json()).map_err(anyhow::Error::from))
                    .map_err(crate::rpc::app_error)
            } else {
                let target = json!({"target":{"kind":kind,"id":id},"confirm":confirm});
                fx.w.call(&fx.w.owner, "deleteForever:remove", target)
            };
            assert!(result.is_ok(), "{live} {kind}: {result:?}");
            for _ in 0..5 {
                crate::scheduler::run_due(&fx.w.app, now_ms() + 60_000.0).unwrap();
            }
            promote(&fx);
            for (i, file) in fx.files.iter().enumerate() {
                let gone = match kind {
                    "doc" => matches!(i, 1 | 4 | 5 | 6 | 7),
                    "board" => i == 0,
                    "issue" => i == 2,
                    "project" => i != 3,
                    _ => true,
                };
                let staged: i64 =
                    fx.w.app
                        .store
                        .read(|r| {
                            Ok(r.conn()
                                .query_row("select count(*) from importedFiles where id = ?1", [file], |r| r.get(0))?)
                        })
                        .unwrap();
                assert_eq!(stored(&fx, file).is_none() && staged == 0, gone, "{live} {kind} file {i}");
            }
        }
    }
}

#[test]
fn a_claim_whose_page_is_gone_keeps_its_file_kept_while_the_next_file_moves() {
    let fx = fixture();
    // The page itself is gone, without the purge that would take its kept claims with it.
    fx.w.app.store.write(|w| w.delete(Table::Docs, &fx.doc).map(|_| ())).unwrap();
    promote(&fx);
    for (i, file) in fx.files.iter().enumerate() {
        let on_the_page = matches!(i, 1 | 4 | 5 | 6 | 7);
        assert_eq!(stored(&fx, file).is_none(), on_the_page, "file {i}");
        let kept = kept_rows(&fx);
        assert_eq!(kept.iter().any(|(id, ..)| id == file), on_the_page, "file {i}");
        assert_eq!(kept.iter().any(|(id, ..)| Some(id) == fx.media[i].as_ref()), on_the_page, "claim {i}");
    }
    assert_eq!(kept_files(&fx), 5);
}

#[test]
fn a_board_image_added_again_after_the_import_is_dropped_as_add_media_drops_it() {
    let fx = fixture();
    let again = new_id(Table::Storage);
    fx.w.put(Table::BoardMedia, json!({"boardId":fx.board,"name":"historic image.png","storageId":again}));
    promote(&fx);
    // TS: boards.ts:330. The board keeps the image it has, and the kept one goes with its file.
    let rows = fx.w.app.store.read(|r| r.count(Table::BoardMedia, &[("boardId", json!(fx.board))])).unwrap();
    assert_eq!(rows, 1);
    assert!(stored(&fx, &fx.files[0]).is_none());
    let kept = kept_rows(&fx);
    assert!(!kept.iter().any(|(id, ..)| id == &fx.files[0] || Some(id) == fx.media[0].as_ref()));
    assert_eq!(kept_files(&fx), 0);
    // Every other file moved in.
    assert!(fx.files[1..].iter().all(|file| stored(&fx, file).is_some()));
}

#[test]
fn a_file_with_two_claims_moves_in_with_both_and_goes_with_the_last() {
    let fx = fixture();
    let file = &fx.files[1];
    let second = new_id(Table::IssueMedia);
    let claim = json!({"workspaceId":fx.w.ws,"issueId":fx.issue,"storageId":file,"createdBy":fx.w.me,"name":"copy.bin","contentType":"application/octet-stream","size":fx.bytes[1].len(),"role":"page"});
    put_kept(&fx, Table::IssueMedia, &second, claim);
    promote(&fx);
    let first = fx.media[1].as_ref().unwrap();
    let here = |table: Table, id: &str| fx.w.app.store.read(|r| r.get(table, id)).unwrap().is_some();
    assert!(stored(&fx, file).is_some() && here(Table::DocMedia, first) && here(Table::IssueMedia, &second));
    assert!(kept_rows(&fx).is_empty());
    // Two claims, so nothing reads it, as today (TS: filesAccess.ts:50).
    assert!(fx.w.ok(&fx.w.owner, "filesAccess:read", json!({"storageId":file})).is_null());

    // Purging the issue takes its claim; the page's still holds the file (TS: lib/purge.ts:612).
    let target = json!({"target":{"kind":"issue","id":fx.issue},"confirm":"PRO-1"});
    fx.w.ok(&fx.w.owner, "deleteForever:remove", target);
    for _ in 0..5 {
        crate::scheduler::run_due(&fx.w.app, now_ms() + 60_000.0).unwrap();
    }
    assert!(!here(Table::IssueMedia, &second) && here(Table::DocMedia, first));
    // TS: filesAccess.ts and lib/purge.ts. Losing a claim cannot grant read access.
    assert_eq!(stored(&fx, file).unwrap()["ambiguousClaims"], true);
    assert!(fx.w.ok(&fx.w.owner, "filesAccess:read", json!({"storageId":file})).is_null());

    // Taking it off the page, its one claim left, takes its bytes too (TS: filesAccess.ts:272). The
    // exported claim was taken off the page in the list before; here it is shown in the list again.
    fx.w.patch(Table::DocMedia, first, json!({"removedAt":null}));
    let key = stored(&fx, file).unwrap()["key"].as_str().unwrap().to_owned();
    fx.w.ok(&fx.w.owner, "filesAccess:detach", json!({"docId":fx.doc,"storageId":file}));
    assert!(!here(Table::DocMedia, first) && stored(&fx, file).is_none());
    let chunks: i64 =
        fx.w.app
            .store
            .read(|r| Ok(r.conn().query_row("select count(*) from fileChunks where id = ?1", [&key], |r| r.get(0))?))
            .unwrap();
    assert_eq!(chunks, 0);
}

/// The same export imported into a store of its own, as a second device would import it.
fn import_again(fx: &Fixture) -> (World, Cleanup) {
    let dir = std::env::temp_dir().join(format!("krnl-promotion-{}", new_id(Table::Users)));
    std::fs::create_dir_all(&dir).unwrap();
    let store = Store::open(&dir.join("krnl.db"), &[73; 32]).unwrap();
    krnl_import::import(&store, &fx._cleanup.0.join("synthetic.jsonl.gz"), "promotion@example.test").unwrap();
    let owner = Identity {
        token_identifier: format!("local|{}", store.device()),
        name: "Owner".into(),
        email: "promotion@example.test".into(),
    };
    let app = Arc::new(App::new(store, owner.clone(), None));
    (World { app, owner, ws: fx.w.ws.clone(), me: fx.w.me.clone(), general: String::new() }, Cleanup(dir))
}

/// The chunks under `key`, joined.
fn bytes_at(w: &World, key: &str) -> Vec<u8> {
    w.app
        .store
        .read(|r| {
            let mut s = r.conn().prepare("select bytes from fileChunks where id = ?1 order by n")?;
            let parts = s.query_map([key], |r| r.get::<_, Vec<u8>>(0))?;
            Ok(parts.collect::<Result<Vec<_>, _>>()?.concat())
        })
        .unwrap()
}

fn key_of(w: &World, id: &str) -> String {
    let row = w.app.store.read(|r| r.get(Table::Storage, id)).unwrap().unwrap();
    row["key"].as_str().unwrap().to_owned()
}

/// Jobs still to run `files:moveIn`, with their arguments.
fn pending_moves(fx: &Fixture) -> Vec<Value> {
    let docs: Vec<String> =
        fx.w.app
            .store
            .read(|r| {
                let mut s = r.conn().prepare("select doc from _scheduled_functions order by id")?;
                let docs = s.query_map([], |r| r.get(0))?;
                Ok(docs.collect::<Result<Vec<_>, _>>()?)
            })
            .unwrap();
    docs.iter()
        .map(|d| serde_json::from_str::<Value>(d).unwrap())
        .filter(|d| d["name"] == "files:moveIn" && d["state"]["kind"] == "pending")
        .map(|d| d["args"][0].clone())
        .collect()
}

#[test]
fn two_devices_that_import_the_same_export_move_each_file_in_under_the_same_path() {
    let fx = fixture();
    let (other, _other_dir) = import_again(&fx);
    promote(&fx);
    promote_in(&other, fx.files.len() + 1);
    for (i, id) in fx.files.iter().enumerate() {
        let here = stored(&fx, id).unwrap();
        let there = other.app.store.read(|r| r.get(Table::Storage, id)).unwrap().unwrap();
        assert_eq!(here["path"], json!(format!("imported-{id}")), "file {i}");
        assert_eq!((&here["path"], &here["key"]), (&there["path"], &there["key"]), "file {i}");
        assert_eq!(bytes_at(&other, &key_of(&other, id)), fx.bytes[i], "file {i}");
    }
}

#[tokio::test]
async fn a_file_moved_in_elsewhere_that_arrives_by_sync_first_gets_the_kept_bytes_here() {
    let fx = fixture();
    let (other, _other_dir) = import_again(&fx);
    promote_in(&other, fx.files.len() + 1);
    // The other device's moved-in files and claims reach this one before it runs the job.
    let ids: Vec<&String> = fx.files.iter().chain(fx.media.iter().flatten()).collect();
    let ops: Vec<Op> = other
        .app
        .store
        .read(|r| {
            let mut s = r.conn().prepare("select hlc, tbl, id, field, value from ops order by seq")?;
            let rows = s.query_map([], |r| {
                let value: Option<String> = r.get(4)?;
                Ok(Op {
                    hlc: r.get(0)?,
                    table: r.get(1)?,
                    id: r.get(2)?,
                    field: r.get(3)?,
                    value: value.map(|v| serde_json::from_str(&v).unwrap()),
                })
            })?;
            Ok(rows.collect::<Result<Vec<_>, _>>()?)
        })
        .unwrap()
        .into_iter()
        .filter(|op| ids.contains(&&op.id))
        .collect();
    let (delayed, ready): (Vec<_>, Vec<_>) = ops.into_iter().partition(|op| Some(&op.id) == fx.media[1].as_ref());
    fx.w.app.store.write(|w| w.apply(&ready)).unwrap();
    assert!(fx.files.iter().all(|id| stored(&fx, id).is_some()));
    assert_eq!(bytes_at(&fx.w, &key_of(&fx.w, &fx.files[1])), Vec::<u8>::new());
    assert_eq!(kept_files(&fx), 8);

    promote(&fx);
    assert_eq!(kept_files(&fx), 0);
    let mut expected = vec![fx.files[1].clone(), fx.media[1].clone().unwrap()];
    expected.sort();
    let kept: Vec<_> = kept_rows(&fx).into_iter().map(|r| r.0).collect();
    assert_eq!(kept, expected);
    fx.w.app
        .store
        .write(|w| {
            w.conn().execute(
                "update _storage set local_arrival = ?1 where id = ?2",
                params![now_ms() - storage::ORPHAN_AFTER_MS as f64 - 1_000.0, fx.files[1]],
            )?;
            Ok(())
        })
        .unwrap();
    crate::scheduler::run_periodic(&fx.w.app);
    assert!(stored(&fx, &fx.files[1]).is_some());

    fx.w.app.store.write(|w| w.apply(&delayed)).unwrap();
    promote(&fx);
    assert!(kept_rows(&fx).is_empty());
    assert_eq!(kept_files(&fx), 0);
    for (i, id) in fx.files.iter().enumerate() {
        assert_eq!(bytes_at(&fx.w, &key_of(&fx.w, id)), fx.bytes[i], "file {i}");
    }
    let read = fx.w.ok(&fx.w.owner, "filesAccess:read", json!({"storageId":fx.files[1]}));
    assert_eq!(get(&fx.w.app, read["url"].as_str().unwrap(), None).await, (StatusCode::OK, fx.bytes[1].clone()));
    // Counted once: as a stored file, no longer as a kept one.
    let sizes = fx.w.app.store.read(|r| storage::stored_files_in(r, &fx.w.ws, 100.0)).unwrap();
    assert_eq!(sizes.iter().map(|s| s.size).sum::<u64>(), fx.bytes.iter().map(|b| b.len() as u64).sum::<u64>());
}

#[test]
fn a_kept_row_without_a_size_moves_in_with_the_size_of_its_kept_bytes() {
    let fx = fixture();
    let sql = "update importedRows set doc = json_remove(doc, '$.size') where id = ?1";
    fx.w.app.store.write(|w| Ok(w.conn().execute(sql, [&fx.files[1]])?)).unwrap();
    promote(&fx);
    assert_eq!(stored(&fx, &fx.files[1]).unwrap()["size"], json!(fx.bytes[1].len()));
    let sizes = fx.w.app.store.read(|r| storage::stored_files_in(r, &fx.w.ws, 100.0)).unwrap();
    let size = sizes.iter().find(|s| s.id == fx.files[1]).unwrap().size;
    assert_eq!(size, fx.bytes[1].len() as u64);
}

#[test]
fn a_run_hands_on_after_twenty_files_and_the_next_starts_after_the_last_it_looked_at() {
    let fx = fixture();
    // 25 more files on the page: 33 in all.
    for i in 0..25 {
        let (id, bytes) = (new_id(Table::Storage), format!("extra {i}"));
        let hash = STANDARD.encode(Sha256::digest(&bytes));
        let meta = json!({"workspaceId":fx.w.ws,"path":format!("extra-{i}"),"key":format!("extra-{i}"),"store":"r2","size":bytes.len(),"sha256":hash,"contentType":"text/plain"});
        put_kept(&fx, Table::Storage, &id, meta);
        let sql = "insert into importedFiles (id, workspaceId, contentType, size, sha256, content) values (?1, ?2, 'text/plain', ?3, ?4, ?5)";
        let size = bytes.len() as i64;
        fx.w.app
            .store
            .write(|w| Ok(w.conn().execute(sql, params![id, fx.w.ws, size, hash, bytes.as_bytes()])?))
            .unwrap();
        let claim = json!({"workspaceId":fx.w.ws,"docId":fx.doc,"storageId":id,"createdBy":fx.w.me,"name":format!("extra {i}.txt"),"contentType":"text/plain","size":bytes.len()});
        put_kept(&fx, Table::DocMedia, &new_id(Table::DocMedia), claim);
    }
    let mut ids: Vec<String> = kept_rows(&fx).into_iter().filter(|r| r.1 == "_storage").map(|r| r.0).collect();
    ids.sort();
    assert_eq!(ids.len(), 33);
    // One run, as the five-minute runs start it: twenty files, then the next run after the twentieth.
    if let Some(f::Job::Mutation(job)) = f::job("files:moveIn") {
        fx.w.app.store.write(|w| job(&fx.w.app, w, json!({})).map_err(anyhow::Error::from)).unwrap();
    }
    let moved: Vec<bool> = ids.iter().map(|id| stored(&fx, id).is_some()).collect();
    assert_eq!(moved, [vec![true; 20], vec![false; 13]].concat());
    assert_eq!(pending_moves(&fx), [json!({ "after": ids[19] })]);
    crate::scheduler::run_due(&fx.w.app, now_ms() + 1000.0).unwrap();
    assert!(ids.iter().all(|id| stored(&fx, id).is_some()));
    assert!(kept_rows(&fx).is_empty());
    assert_eq!(pending_moves(&fx), Vec::<Value>::new());
}

#[test]
fn a_kept_file_whose_bytes_are_not_here_stays_kept_while_the_others_move() {
    let fx = fixture();
    let sql = "delete from importedFiles where id = ?1";
    fx.w.app.store.write(|w| Ok(w.conn().execute(sql, [&fx.files[1]])?)).unwrap();
    promote(&fx);
    assert!(stored(&fx, &fx.files[1]).is_none());
    let kept: Vec<String> = kept_rows(&fx).into_iter().map(|r| r.0).collect();
    let mut expected = vec![fx.files[1].clone(), fx.media[1].clone().unwrap()];
    expected.sort();
    assert_eq!(kept, expected);
    assert!(fx.files.iter().enumerate().all(|(i, id)| i == 1 || stored(&fx, id).is_some()));
}

#[test]
fn a_kept_copy_of_a_file_moved_in_here_already_stays_kept_and_changes_nothing() {
    let fx = fixture();
    promote(&fx);
    // The file kept again, its bytes beside it, after this device moved it in with its own bytes.
    let (id, bytes) = (&fx.files[1], &fx.bytes[1]);
    let hash = STANDARD.encode(Sha256::digest(bytes));
    put_kept(
        &fx,
        Table::Storage,
        id,
        json!({"workspaceId":fx.w.ws,"path":"export-1","key":"export-1","store":"r2","size":bytes.len(),"sha256":hash}),
    );
    let sql = "insert into importedFiles (id, workspaceId, contentType, size, sha256, content) values (?1, ?2, null, ?3, ?4, ?5)";
    fx.w.app
        .store
        .write(|w| Ok(w.conn().execute(sql, params![id, fx.w.ws, bytes.len() as i64, hash, bytes])?))
        .unwrap();
    let before = raw_state(&fx);
    promote(&fx);
    assert_eq!(raw_state(&fx), before);
}

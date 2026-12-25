use std::io::Write as _;
use std::path::PathBuf;

use base64::Engine as _;
use krnl_core::new_id;
use krnl_store::rusqlite;
use krnl_store::test_support::{test_dir, TempDir};
use serde_json::json;

use super::*;

ctor::declarative::ctor! {
    #[ctor(unsafe)]
    fn configure_sqlite_for_unit_tests() {
        // SAFETY: This runs before the harness starts any tests. Separate fixtures need
        // no shared allocation count, which takes a lock on every SQLite allocation.
        unsafe { krnl_store::test_support::disable_sqlite_memory_accounting() };
    }
}

const KEY: [u8; 32] = [7; 32];
const EXPORTED: &str = "2026-11-06T01:07:28.299Z";

/// A folder of its own for one test, gone afterwards.
struct Temp(TempDir);

impl Temp {
    fn new(name: &str) -> Self {
        Temp(test_dir(&format!("krnl-import-{name}-")))
    }
    fn store(&self) -> Store {
        Store::open_for_test(&self.0.path().join("krnl.db"), &KEY).unwrap()
    }
    /// The lines as an export file: gzipped JSON Lines.
    fn file(&self, lines: &[Value]) -> PathBuf {
        let path = self.0.path().join(format!("export-{}.jsonl.gz", rand_suffix()));
        let mut gz = flate2::write::GzEncoder::new(File::create(&path).unwrap(), flate2::Compression::fast());
        for line in lines {
            writeln!(gz, "{line}").unwrap();
        }
        gz.finish().unwrap();
        path
    }
}

fn rand_suffix() -> String {
    new_id(Table::Users)
}

fn b64(bytes: &[u8]) -> String {
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

/// A small workspace as the export writes one: something of each kind of row the import places
/// differently, and a file in two chunks.
struct Sample {
    ws: String,
    me: String,
    bea: String,
    project: String,
    issue: String,
    ended_run: String,
    open_run: String,
    key: String,
    repo: String,
    file: String,
    lines: Vec<Value>,
}

/// Line numbers in `Sample::lines`.
const WORKSPACE: usize = 1;
const ME_MEMBER: usize = 3;
const BEA_MEMBER: usize = 4;
const PROJECT: usize = 5;
const ISSUE: usize = 6;
const ENDED_RUN: usize = 7;
const REPO_ROW: usize = 9;
const ME_USER: usize = 10;
const BEA_USER: usize = 11;
const STORAGE: usize = 12;
const FILE_LINE: usize = 13;

/// An id of a table the core has not ported, as the hosted app makes them: unique, and not one the
/// core can read the table of.
fn other_id(table: &str) -> String {
    krnl_core::id::new_id_numbered(row_schema::snapshot()["numbers"][table].as_u64().unwrap() as u32)
}

fn permissions() -> Value {
    json!({ "chat": "edit", "issues": "edit", "docs": "edit", "boards": "edit", "agents": "edit" })
}

fn database_doc(s: &Sample, name: &str) -> Value {
    json!({ "workspaceId": s.ws, "name": name, "description": "", "properties": [],
        "rowCount": 0, "nextSequence": 1, "createdBy": member_of(s, ME_MEMBER), "archived": false })
}

fn database_row_doc(s: &Sample, database: &str, values: Value) -> Value {
    json!({ "workspaceId": s.ws, "databaseId": database, "values": values, "order": 0,
        "createdBy": member_of(s, ME_MEMBER), "editedBy": member_of(s, ME_MEMBER), "editedAt": 0,
        "archived": false, "sequence": 1, "searchText": "" })
}

fn feed_doc(s: &Sample, repo: &str) -> Value {
    json!({ "workspaceId": s.ws, "projectId": s.project, "githubRepoId": repo,
        "productId": "product", "repoId": 1, "mode": "pulls", "addedBy": member_of(s, ME_MEMBER) })
}

fn row(table: &str, id: &str, created: f64, doc: Value) -> Value {
    json!({ "kind": "row", "table": table, "id": id, "creationTime": created, "doc": doc })
}

fn sample() -> Sample {
    sample_of(new_id(Table::Users), new_id(Table::Users))
}

/// A sample whose two people have these ids: two workspaces can share a person.
fn sample_of(me: String, bea: String) -> Sample {
    let ws = new_id(Table::Workspaces);
    let (project, issue) = (new_id(Table::Projects), new_id(Table::Issues));
    let (ended_run, open_run, key) = (new_id(Table::Runs), new_id(Table::Runs), new_id(Table::ApiKeys));
    let (repo, file) = (other_id("githubRepos"), other_id("_storage"));
    let (owner, member) = (new_id(Table::Members), new_id(Table::Members));
    let bytes = b"hello";
    let digest = b64(&Sha256::digest(bytes));
    let tables = ["workspaces", "apiKeys", "members", "projects", "issues", "runs", "githubRepos", "users", "_storage"];
    let lines = vec![
        json!({ "kind": "header", "format": FORMAT, "version": 1, "schemaDigest": row_schema::snapshot()["digest"], "exportedAt": EXPORTED, "workspace": { "id": ws, "name": "Verify" }, "tables": tables }),
        row("workspaces", &ws, 1793927223251.0, json!({ "name": "Verify", "color": "blue", "createdBy": me })),
        row(
            "apiKeys",
            &key,
            1793927223300.0,
            json!({ "workspaceId": ws, "label": "mac", "perms": permissions(), "createdBy": owner, "revoked": false }),
        ),
        row(
            "members",
            &owner,
            1793927223346.0,
            json!({ "workspaceId": ws, "userId": me, "role": "owner", "kind": "human", "name": "Verify Owner" }),
        ),
        row(
            "members",
            &member,
            1793927223347.5,
            json!({ "workspaceId": ws, "userId": bea, "role": "member", "kind": "human", "name": "Bea" }),
        ),
        row(
            "projects",
            &project,
            1793927223400.0,
            json!({ "workspaceId": ws, "name": "Launch", "key": "LAU", "nextIssueNumber": 4, "color": "blue", "status": "active", "order": 0 }),
        ),
        row(
            "issues",
            &issue,
            1793927223797.0,
            json!({ "workspaceId": ws, "projectId": project, "number": 3, "title": "Venue", "labels": [], "status": "todo", "priority": 0, "creatorId": owner, "rank": 0 }),
        ),
        row(
            "runs",
            &ended_run,
            1793927224000.0,
            json!({ "workspaceId": ws, "status": "done", "endedAt": 1793927225000.0_f64, "agentId": owner, "requestedBy": owner, "prompt": "Book", "expiresAt": 1793927300000.0_f64 }),
        ),
        row(
            "runs",
            &open_run,
            1793927224100.0,
            json!({ "workspaceId": ws, "status": "queued", "agentId": owner, "requestedBy": owner, "prompt": "Book", "expiresAt": 1793927300000.0_f64 }),
        ),
        row(
            "githubRepos",
            &repo,
            1793927224200.0,
            json!({ "workspaceId": ws, "projectId": project, "installationId": 1, "repoId": 1, "fullName": "krnl/krnl-os", "defaultBranch": "main", "private": true, "automation": true, "addedBy": owner }),
        ),
        row("users", &me, 1793927223250.0, json!({ "name": "Verify Owner", "email": "Verify@Atlas.test" })),
        row("users", &bea, 1793927223260.0, json!({ "name": "Bea", "email": "bea@atlas.test" })),
        row(
            "_storage",
            &file,
            1793927237840.0,
            json!({ "path": "p", "store": "postgres", "size": 5, "sha256": digest, "workspaceId": ws }),
        ),
        json!({ "kind": "file", "id": file, "size": 5, "sha256": digest, "contentType": "text/plain" }),
        json!({ "kind": "bytes", "id": file, "at": 0, "data": b64(&bytes[..3]) }),
        json!({ "kind": "bytes", "id": file, "at": 3, "data": b64(&bytes[3..]) }),
    ];
    let mut s = Sample { ws, me, bea, project, issue, ended_run, open_run, key, repo, file, lines };
    s.lines.push(footer(&s.lines));
    s
}

impl Sample {
    /// These lines changed, with the footer counted again.
    fn edited(&self, f: impl FnOnce(&mut Vec<Value>)) -> Vec<Value> {
        let mut lines = self.lines.clone();
        lines.pop();
        f(&mut lines);
        let f = footer(&lines);
        lines.push(f);
        lines
    }
}

/// The footer the export would write for these lines.
fn footer(lines: &[Value]) -> Value {
    let mut rows = BTreeMap::<String, u64>::new();
    let (mut files, mut bytes) = (0, 0);
    for l in lines {
        match l["kind"].as_str() {
            Some("row") => *rows.entry(l["table"].as_str().unwrap().to_owned()).or_default() += 1,
            Some("file") => {
                files += 1;
                bytes += l["size"].as_u64().unwrap();
            }
            _ => {}
        }
    }
    json!({ "kind": "footer", "rows": rows, "files": files, "bytes": bytes, "notReached": {}, "missingFiles": [], "census": [] })
}

fn count(in_file: u64, in_store: u64, kept: u64) -> Count {
    Count { in_file, in_store, kept }
}

fn sql_count(store: &Store, sql: &str) -> i64 {
    store.read(|r| Ok(r.conn().query_row(sql, [], |row| row.get(0))?)).unwrap()
}

fn sql_value<T: rusqlite::types::FromSql>(store: &Store, sql: &str) -> T {
    store.read(|r| Ok(r.conn().query_row(sql, [], |row| row.get(0))?)).unwrap()
}

fn ops(store: &Store) -> usize {
    sql_count(store, "select count(*) from ops").try_into().unwrap()
}

#[test]
fn a_hosted_store_imports_without_legacy_ops_and_refuses_a_removed_workspace_again() {
    let t = Temp::new("compact-history");
    let fixture = sample();
    let file = t.file(&fixture.lines);
    let path = t.0.path().join("krnl.db");
    let store = Store::open_for_serving(krnl_store::DbLock::take(&path).unwrap(), &path, &KEY, true).unwrap();
    import(&store, &file, "verify@atlas.test").unwrap();
    assert_eq!(ops(&store), 0);
    store
        .write(|w| {
            assert_eq!(w.get(Table::Issues, &fixture.issue)?.unwrap()["title"], "Venue");
            // Remove every materialised or held row so the history alone has to refuse replay.
            for table in Table::ALL {
                w.conn().execute(&format!("delete from {}", table.name()), [])?;
            }
            w.conn().execute_batch("delete from importedRows; delete from importedFiles;")?;
            Ok(())
        })
        .unwrap();
    let error = import(&store, &file, "verify@atlas.test").unwrap_err();
    assert!(format!("{error:#}").contains("a workspace moves in once"));
    assert_eq!(ops(&store), 0);

    // Once brought back locally, the workspace can still accept a validated archive.
    // Ordinary opens resume writing the v1 log without reopening the old journal to sync.
    drop(store);
    let local = Store::open(&path, &KEY).unwrap();
    let next = sample();
    import(&local, &t.file(&next.lines), "verify@atlas.test").unwrap();
    assert!(ops(&local) > 0);
    assert!(local.ops_since(0, 10).unwrap_err().to_string().contains("legacy journal is incomplete"));
}

fn binding_row(store: &Store, token: &str) -> krnl_store::Doc {
    store.read(|r| Ok(r.first(Table::DeviceSignIns, &[("tokenIdentifier", json!(token))])?.unwrap())).unwrap()
}

fn earlier_account(store: &Store, token: &str) -> String {
    store
        .write(|w| {
            let user = w.insert(
                Table::Users,
                json!({ "tokenIdentifier": token, "name": "rohan" }).as_object().unwrap().clone(),
            )?;
            sign_in::bind(w, token, &user, Via::Ensure)?;
            Ok(user)
        })
        .unwrap()
}

/// A row that came here by sync from another device, field by field.
fn arrived_by_sync(store: &Store, table: Table, id: &str, fields: Value) {
    let from = Hlc { millis: 1_793_927_000_000, counter: 0, device: 42 };
    let mut ops = vec![Op {
        hlc: from.encode(),
        table: table.number(),
        id: id.to_owned(),
        field: "_creationTime".to_owned(),
        value: Some(json!(1793927000000.0)),
    }];
    for (n, (field, value)) in fields.as_object().unwrap().iter().enumerate() {
        ops.push(Op {
            hlc: Hlc { counter: n as u32 + 1, ..from }.encode(),
            table: table.number(),
            id: id.to_owned(),
            field: field.clone(),
            value: Some(value.clone()),
        });
    }
    store.write(|w| w.apply(&ops)).unwrap();
}

fn millis_now() -> u64 {
    u64::try_from(SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_millis()).unwrap()
}

/// A member's id in a sample, by its line.
fn member_of(s: &Sample, line: usize) -> String {
    s.lines[line]["id"].as_str().unwrap().to_owned()
}

#[test]
fn a_carried_member_without_name_is_refused_without_being_rewritten() {
    let t = Temp::new("nameless-member");
    let s = sample();
    let store = t.store();
    let lines = s.edited(|l| {
        l[BEA_MEMBER]["doc"].as_object_mut().unwrap().remove("name");
    });
    let error = format!("{:#}", import(&store, &t.file(&lines), "verify@atlas.test").unwrap_err());
    assert!(error.contains("doc.name: expected required field"), "{error}");
    assert!(store.read(|r| r.get(Table::Members, &member_of(&s, BEA_MEMBER))).unwrap().is_none());
    for table in ["workspaces", "users", "members", "importedRows", "importedFiles", "ops", "deviceSignIns"] {
        assert_eq!(sql_count(&store, &format!("select count(*) from {table}")), 0);
    }
}

#[test]
fn a_workspace_moves_in_with_every_row_accounted_for() {
    let t = Temp::new("moves-in");
    let s = sample();
    let store = t.store();
    let report = import(&store, &t.file(&s.lines), "verify@atlas.test").unwrap();

    let want: BTreeMap<String, Count> = [
        ("_storage", count(1, 0, 1)),
        ("apiKeys", count(1, 0, 1)),
        ("githubRepos", count(1, 1, 0)),
        ("issues", count(1, 1, 0)),
        ("members", count(2, 2, 0)),
        ("projects", count(1, 1, 0)),
        ("runs", count(2, 1, 1)),
        ("users", count(2, 2, 0)),
        ("workspaces", count(1, 1, 0)),
    ]
    .into_iter()
    .map(|(t, c)| (t.to_owned(), c))
    .collect();
    assert_eq!(report.tables, want);
    assert_eq!((report.files, report.bytes, report.rows()), (1, 5, 12));
    assert_eq!((report.me.as_str(), report.replaced.as_deref()), (s.me.as_str(), None));

    store
        .read(|r| {
            // Its own id, creation time to the fraction, and fields.
            let member = r.first(Table::Members, &[("userId", json!(s.bea))])?.unwrap();
            assert_eq!(member["_creationTime"], json!(1793927223347.5));
            let ws = r.get(Table::Workspaces, &s.ws)?.unwrap();
            assert_eq!((ws["name"].as_str(), ws["_creationTime"].as_f64()), (Some("Verify"), Some(1793927223251.0)));
            // This device's person is now the one with that email; the others say nothing of signing in.
            let me = r.get(Table::Users, &s.me)?.unwrap();
            assert!(me.get("tokenIdentifier").is_none());
            assert_eq!(
                sign_in::bound_user(r, &format!("local|{}", store.device()))?,
                Binding::Bound { user_id: me["_id"].as_str().unwrap().into(), via: Via::Import }
            );
            assert!(r.get(Table::Users, &s.bea)?.unwrap().get("tokenIdentifier").is_none());
            assert!(r.get(Table::Runs, &s.ended_run)?.is_some());
            // Kept aside as they came, not in the core's tables.
            assert!(r.get(Table::Runs, &s.open_run)?.is_none());
            assert!(r.get(Table::ApiKeys, &s.key)?.is_none());
            let kept: String = r.conn().query_row(
                "select group_concat(tbl || ' ' || id, ', ') from (select * from importedRows order by tbl, id)",
                [],
                |row| row.get(0),
            )?;
            let mut want =
                [format!("_storage {}", s.file), format!("apiKeys {}", s.key), format!("runs {}", s.open_run)];
            want.sort();
            assert_eq!(kept, want.join(", "));
            // A repository is in its table, as it came.
            let mut repo = r.get(Table::GithubRepos, &s.repo)?.unwrap();
            assert_eq!(repo.remove("_creationTime"), Some(json!(1793927224200_i64)));
            repo.remove("_id");
            assert_eq!(Value::Object(repo), s.lines[REPO_ROW]["doc"]);
            let (content, sha): (Vec<u8>, String) =
                r.conn().query_row("select content, sha256 from importedFiles where id = ?1", [&s.file], |row| {
                    Ok((row.get(0)?, row.get(1)?))
                })?;
            assert_eq!((content.as_slice(), sha), (&b"hello"[..], b64(&Sha256::digest(b"hello"))));
            Ok(())
        })
        .unwrap();
    // Sync sends what came in: the rows' fields are in the change log.
    assert!(ops(&store) > 0);
    // A new issue in the project never takes a number already used.
    let next = store.write(|w| w.next_issue_number(&s.project)).unwrap();
    assert!(next >= 4, "next issue number {next}");
}

#[test]
fn a_workspace_moves_in_once() {
    let t = Temp::new("once");
    let s = sample();
    let store = t.store();
    let file = t.file(&s.lines);
    import(&store, &file, "verify@atlas.test").unwrap();
    store
        .write(|w| w.patch(Table::Issues, &s.issue, json!({ "title": "Venue (booked)" }).as_object().unwrap().clone()))
        .unwrap();
    let logged = ops(&store);
    // The same file again, and a newer export of the workspace: neither undoes what changed here.
    let newer = s.edited(|l| {
        l[0]["exportedAt"] = json!("2026-11-06T02:00:00.000Z");
        l[ISSUE]["doc"]["title"] = json!("Venue (renamed in the hosted app)");
    });
    for again in [file, t.file(&newer)] {
        let e = import(&store, &again, "verify@atlas.test").unwrap_err();
        assert!(format!("{e:#}").contains("has been in this database before: a workspace moves in once"), "{e:#}");
    }
    assert_eq!(ops(&store), logged, "a refused import logged changes");
    let title = store.read(|r| Ok(r.get(Table::Issues, &s.issue)?.unwrap()["title"].clone())).unwrap();
    assert_eq!(title, json!("Venue (booked)"));
}

#[test]
fn another_workspaces_rows_are_out_of_reach() {
    let t = Temp::new("reach");
    let a = sample();
    let store = t.store();
    import(&store, &t.file(&a.lines), "verify@atlas.test").unwrap();
    let before = (ops(&store), sql_count(&store, "select count(*) from importedRows"));
    let b = sample();
    let cases: Vec<(&str, Vec<Value>, &str)> = vec![
        (
            "an issue of A's, renamed",
            b.edited(|l| l[ISSUE]["id"] = json!(a.issue)),
            "is in this database already: an import only adds rows",
        ),
        (
            "an issue in A's project",
            b.edited(|l| l[ISSUE]["doc"]["projectId"] = json!(a.project)),
            "which is in this database already and not in the file",
        ),
        (
            "a run of A's, named deep in a field",
            b.edited(|l| l[ISSUE]["doc"]["links"] = json!([{ "runs": [a.ended_run] }])),
            "which is in this database already and not in the file",
        ),
        (
            "an issue that moved out of A's project",
            b.edited(|l| {
                l[0]["tables"].as_array_mut().unwrap().push(json!("issueMoves"));
                l.push(row(
                    "issueMoves",
                    &new_id(Table::IssueMoves),
                    1793927225000.0,
                    json!({ "workspaceId": b.ws, "projectId": a.project, "number": 4, "issueId": b.issue }),
                ));
            }),
            "which is in this database already and not in the file",
        ),
        ("A's repository", b.edited(|l| l[REPO_ROW]["id"] = json!(a.repo)), "is in this database already"),
        (
            "a project saying it is A's",
            b.edited(|l| l[PROJECT]["doc"]["workspaceId"] = json!(a.ws)),
            "is not of workspace",
        ),
        (
            "a repository saying it is A's",
            b.edited(|l| l[REPO_ROW]["doc"]["workspaceId"] = json!(a.ws)),
            "is not of workspace",
        ),
        (
            "a mention of A's member",
            b.edited(|l| {
                l[ISSUE]["doc"]["title"] = json!(format!("Ask <@{}> about the venue", member_of(&a, BEA_MEMBER)))
            }),
            "which is in this database already and not in the file",
        ),
        ("A itself, under B's rows", b.edited(|l| l[WORKSPACE]["id"] = json!(a.ws)), "a second workspace"),
        ("A's export again", a.lines.clone(), "a workspace moves in once"),
    ];
    for (what, lines, says) in cases {
        let e = import(&store, &t.file(&lines), "verify@atlas.test").expect_err(what);
        assert!(format!("{e:#}").contains(says), "{what}: {e:#}");
        assert_eq!((ops(&store), sql_count(&store, "select count(*) from importedRows")), before, "{what}");
    }
    let issue = store.read(|r| Ok(r.get(Table::Issues, &a.issue)?.unwrap())).unwrap();
    assert_eq!((issue["title"].as_str(), issue["workspaceId"].as_str()), (Some("Venue"), Some(a.ws.as_str())));
}

#[test]
fn a_person_in_two_workspaces_keeps_one_account() {
    let t = Temp::new("two");
    let a = sample();
    let store = t.store();
    import(&store, &t.file(&a.lines), "verify@atlas.test").unwrap();
    let token = format!("local|{}", store.device());
    let first_binding = binding_row(&store, &token);
    // Workspace B has the same two people. The file says Bea is someone else now: her row stays.
    let b = sample_of(a.me.clone(), a.bea.clone());
    let lines = b.edited(|l| l[BEA_USER]["doc"]["name"] = json!("Bea from B"));
    let report = import(&store, &t.file(&lines), "verify@atlas.test").unwrap();
    assert_eq!((report.me.as_str(), report.people_here, report.tables["users"]), (a.me.as_str(), 2, count(2, 2, 0)));
    store
        .read(|r| {
            assert_eq!(r.get(Table::Users, &a.bea)?.unwrap()["name"], json!("Bea"));
            let me = r.get(Table::Users, &a.me)?.unwrap();
            assert!(me.get("tokenIdentifier").is_none());
            assert_eq!(
                sign_in::bound_user(r, &format!("local|{}", store.device()))?,
                Binding::Bound { user_id: me["_id"].as_str().unwrap().into(), via: Via::Import }
            );
            Ok(())
        })
        .unwrap();
    assert_eq!(sql_count(&store, "select count(*) from users"), 2);
    assert_eq!(sql_count(&store, "select count(*) from workspaces"), 2);
    assert_eq!(sql_count(&store, "select count(*) from deviceSignIns"), 1);
    assert_eq!(binding_row(&store, &token), first_binding, "the second workspace changed the binding");
    // A person here already is the same person: their email says so.
    let c = sample_of(new_id(Table::Users), a.bea.clone());
    let lines = c.edited(|l| l[BEA_USER]["doc"]["email"] = json!("not-bea@atlas.test"));
    let e = import(&store, &t.file(&lines), "verify@atlas.test").unwrap_err();
    assert!(format!("{e:#}").contains("is in this database already, with another email"), "{e:#}");
}

#[test]
fn two_devices_importing_one_file_write_the_same_changes() {
    let s = sample();
    let (one, two, three) = (Temp::new("dev-1"), Temp::new("dev-2"), Temp::new("dev-3"));
    let file = one.file(&s.lines);
    let copy = two.0.path().join("copy.jsonl.gz");
    std::fs::copy(&file, &copy).unwrap();
    // The same workspace and export time, one field different.
    let other = three.file(&s.edited(|l| l[ISSUE]["doc"]["title"] = json!("Venue!")));
    let mut changes = Vec::new();
    for (t, file) in [(&one, &file), (&two, &copy), (&three, &other)] {
        let store = t.store();
        import(&store, file, "verify@atlas.test").unwrap();
        let rows = store.ops_since(0, 10_000).unwrap().0;
        // The sign-in is local, so every logged change came from the file.
        assert!(!rows.iter().any(|o| o.field == "tokenIdentifier"));
        changes.push(rows.into_iter().map(|o| (o.hlc, o.id, o.field, o.value)).collect::<Vec<_>>());
    }
    assert_eq!(changes[0], changes[1]);
    let device = |c: &Vec<(String, String, String, Option<Value>)>| c[0].0.rsplit('-').next().unwrap().to_owned();
    assert_ne!(device(&changes[0]), device(&changes[2]), "two different files share clock readings");
}

/// Each of these files is wrong in one way, and leaves the database as it was.
#[test]
fn a_file_that_does_not_add_up_changes_nothing() {
    let s = sample();
    let n = s.lines.len();
    let edit = |f: &dyn Fn(&mut Vec<Value>)| {
        let mut lines = s.lines.clone();
        f(&mut lines);
        lines
    };
    let cases: Vec<(&str, Vec<Value>, &str)> = vec![
        ("footer count", edit(&|l| l[n - 1]["rows"]["issues"] = json!(2)), "the footer counts 2 rows of issues"),
        (
            "cut short",
            edit(&|l| {
                l.pop();
            }),
            "cut short",
        ),
        ("bytes changed", edit(&|l| l[n - 2]["data"] = json!(b64(b"LO"))), "not the ones exported"),
        (
            "bytes missing",
            edit(&|l| {
                l.remove(n - 2);
            }),
            "has 3 bytes of its 5",
        ),
        (
            "a row twice",
            s.edited(|l| {
                let again = l[ISSUE].clone();
                l.insert(ISSUE + 1, again);
            }),
            "is in the file twice",
        ),
        (
            "a row from no time",
            s.edited(|l| l[ISSUE]["creationTime"] = json!(-1.0)),
            "not a time it could have been made",
        ),
        ("a stranger", s.lines.clone(), "no one in the export has the email"),
        (
            "not a member",
            s.edited(|l| {
                l.remove(BEA_MEMBER);
            }),
            "is not a member of Verify",
        ),
        ("removed from it", edit(&|l| l[ME_MEMBER]["doc"]["removed"] = json!(true)), "was removed from Verify"),
        (
            "a room's code",
            s.edited(|l| {
                l[0]["tables"].as_array_mut().unwrap().push(json!("roomCodes"));
                l.push(row(
                    "roomCodes",
                    &other_id("roomCodes"),
                    1793927224400.0,
                    json!({ "workspaceId": s.ws, "code": "4821" }),
                ));
            }),
            "has code, which an export never carries",
        ),
        (
            "a sign-in in the file",
            edit(&|l| l[ME_USER]["doc"]["tokenIdentifier"] = json!("local|0000")),
            "has tokenIdentifier, which an export never carries",
        ),
        (
            "more of a person than the export carries",
            edit(&|l| l[ME_USER]["doc"]["previousTokenIdentifier"] = json!("x")),
            "has previousTokenIdentifier, which an export never carries",
        ),
        (
            "a run's claim",
            edit(&|l| l[ENDED_RUN]["doc"]["claimNonceHash"] = json!("x")),
            "has claimNonceHash, which an export never carries",
        ),
        (
            "a field the header says was removed",
            edit(&|l| {
                l[0]["removed"] = json!([{ "table": "githubRepos", "fields": ["secret"] }]);
                l[REPO_ROW]["doc"]["secret"] = json!("x");
            }),
            "has secret, which an export never carries",
        ),
        (
            "no row of its workspace",
            s.edited(|l| {
                l.remove(WORKSPACE);
            }),
            "holds no row of workspace",
        ),
        (
            "from the future",
            edit(&|l| l[0]["exportedAt"] = json!("2099-01-01T00:00:00.000Z")),
            "not a time it could have been made",
        ),
        (
            "from the past",
            edit(&|l| l[0]["exportedAt"] = json!("2020-01-01T00:00:00.000Z")),
            "not a time it could have been made",
        ),
        ("another format", edit(&|l| l[0]["format"] = json!("something-else")), "not a KRNL OS workspace export"),
        ("a later version", edit(&|l| l[0]["version"] = json!(2)), "this app reads version 1"),
    ];
    for (what, lines, says) in cases {
        let t = Temp::new("bad");
        let store = t.store();
        let email = if what == "a stranger" {
            "nobody@atlas.test"
        } else if what == "not a member" {
            "bea@atlas.test"
        } else {
            "verify@atlas.test"
        };
        let e = import(&store, &t.file(&lines), email).expect_err(what);
        assert!(format!("{e:#}").contains(says), "{what}: {e:#}");
        for table in ["workspaces", "users", "importedRows", "importedFiles", "ops"] {
            assert_eq!(sql_count(&store, &format!("select count(*) from {table}")), 0, "{what}: {table} was written");
        }
    }
}

#[test]
fn work_that_had_not_ended_is_kept_aside() {
    let t = Temp::new("not-ended");
    let s = sample();
    let store = t.store();
    // A run with an end time that says it is still running, and an issue whose queued job controls it.
    let job = json!({ "dependsOn": [], "reviewerId": member_of(&s, BEA_MEMBER), "budgetMinutes": 30, "maxAttempts": 1, "attempts": 0, "revision": 1, "state": "queued" });
    // And a scheduled job, which an export never carries: here it would run again.
    let scheduled = new_id(Table::ScheduledFunctions);
    let lines = s.edited(|l| {
        l[ENDED_RUN]["doc"]["status"] = json!("running");
        l[ISSUE]["doc"]["workQueue"] = job.clone();
        l[0]["tables"].as_array_mut().unwrap().push(json!("_scheduled_functions"));
        let fields =
            json!({ "name": "runs:claim", "args": [{ "runId": s.ended_run }], "scheduledTime": 1793927300000.0_f64 });
        l.push(row("_scheduled_functions", &scheduled, 1793927224500.0, fields));
    });
    let report = import(&store, &t.file(&lines), "verify@atlas.test").unwrap();
    assert_eq!(
        (report.tables["runs"], report.tables["issues"], report.queue_jobs),
        (count(2, 0, 2), count(1, 1, 0), 1)
    );
    assert_eq!(report.tables["_scheduled_functions"], count(1, 0, 1));
    assert_eq!(sql_count(&store, "select count(*) from _scheduled_functions"), 0);
    store
        .read(|r| {
            assert!(r.get(Table::Runs, &s.ended_run)?.is_none());
            let issue = r.get(Table::Issues, &s.issue)?.unwrap();
            assert_eq!((issue["title"].as_str(), issue.get("workQueue")), (Some("Venue"), None));
            let kept: String = r.conn().query_row(
                "select doc from importedRows where id = ?1 and tbl = ?2",
                [&s.issue, QUEUE_JOBS],
                |row| row.get(0),
            )?;
            assert_eq!(serde_json::from_str::<Value>(&kept)?, json!({ "workQueue": job }));
            Ok(())
        })
        .unwrap();
    // A job that has ended stays on its issue.
    let t = Temp::new("ended-job");
    let store = t.store();
    let accepted = json!({ "dependsOn": [], "reviewerId": member_of(&s, BEA_MEMBER), "budgetMinutes": 30, "maxAttempts": 1, "attempts": 1, "revision": 1, "state": "accepted" });
    let lines = s.edited(|l| l[ISSUE]["doc"]["workQueue"] = accepted.clone());
    assert_eq!(import(&store, &t.file(&lines), "verify@atlas.test").unwrap().queue_jobs, 0);
    let issue = store.read(|r| Ok(r.get(Table::Issues, &s.issue)?.unwrap())).unwrap();
    assert_eq!(issue["workQueue"], accepted);
}

#[test]
fn a_file_with_no_recorded_sha256_moves_in() {
    let t = Temp::new("no-sha");
    let s = sample();
    let store = t.store();
    let lines = s.edited(|l| {
        l[STORAGE]["doc"]["sha256"] = json!("");
        l[FILE_LINE].as_object_mut().unwrap().remove("sha256");
    });
    assert_eq!(import(&store, &t.file(&lines), "verify@atlas.test").unwrap().files, 1);
    let sha: String = store
        .read(|r| {
            Ok(r.conn().query_row("select sha256 from importedFiles where id = ?1", [&s.file], |row| row.get(0))?)
        })
        .unwrap();
    assert_eq!(sha, b64(&Sha256::digest(b"hello")));
}

#[test]
fn a_person_who_signs_in_on_another_device_is_refused() {
    let t = Temp::new("kob-18");
    let s = sample();
    let store = t.store();
    // Their account came here by sync from the device they sign in on.
    let fields = json!({ "email": "verify@atlas.test", "tokenIdentifier": "local|someone-elses-device" });
    arrived_by_sync(&store, Table::Users, &s.me, fields);
    let e = import(&store, &t.file(&s.lines), "verify@atlas.test").unwrap_err();
    assert!(format!("{e:#}").contains("this device does not sign in as them"), "{e:#}");
    assert_eq!(sql_count(&store, "select count(*) from workspaces"), 0);
}

#[test]
fn an_unused_earlier_account_stays_when_its_binding_moves() {
    let t = Temp::new("earlier");
    let s = sample();
    let store = t.store();
    let token = format!("local|{}", store.device());
    let earlier = earlier_account(&store, &token);
    let before = binding_row(&store, &token);
    let person = store.read(|r| r.get(Table::Users, &earlier)).unwrap();
    let earlier_ops: Vec<_> = store.ops_since(0, 1000).unwrap().0.into_iter().filter(|o| o.id == earlier).collect();
    let report = import(&store, &t.file(&s.lines), "verify@atlas.test").unwrap();
    assert_eq!(report.replaced.as_deref(), Some(earlier.as_str()));
    store
        .read(|r| {
            assert_eq!(r.get(Table::Users, &earlier)?, person);
            assert_eq!(sign_in::bound_user(r, &token)?, Binding::Bound { user_id: s.me.clone(), via: Via::Import });
            assert!(r.get(Table::Users, &s.me)?.unwrap().get("tokenIdentifier").is_none());
            Ok(())
        })
        .unwrap();
    let after = binding_row(&store, &token);
    assert_eq!(sql_count(&store, "select count(*) from deviceSignIns"), 1);
    assert_ne!(after["_id"], before["_id"]);
    assert!(after["_creationTime"].as_f64().unwrap() > before["_creationTime"].as_f64().unwrap());
    let after_ops: Vec<_> = store.ops_since(0, 1000).unwrap().0.into_iter().filter(|o| o.id == earlier).collect();
    assert_eq!(after_ops, earlier_ops);
    assert!(report.to_string().contains("the account was kept"));
}

#[test]
fn a_synced_person_carrying_this_devices_token_cannot_take_the_binding() {
    for ensured in [false, true] {
        let t = Temp::new("synced-token");
        let s = sample();
        let store = t.store();
        let token = format!("local|{}", store.device());
        let earlier = ensured.then(|| earlier_account(&store, &token));
        arrived_by_sync(
            &store,
            Table::Users,
            &s.me,
            json!({ "email": "verify@atlas.test", "name": "From sync", "tokenIdentifier": token }),
        );
        let before = store.ops_since(0, 1000).unwrap();
        let binding = store.read(|r| sign_in::bound_user(r, &token)).unwrap();
        let person = store.read(|r| r.get(Table::Users, &s.me)).unwrap();
        let error = import(&store, &t.file(&s.lines), "verify@atlas.test").unwrap_err();
        assert!(format!("{error:#}").contains("this device does not sign in as them"), "{error:#}");
        assert_eq!(store.ops_since(0, 1000).unwrap(), before);
        assert_eq!(store.read(|r| sign_in::bound_user(r, &token)).unwrap(), binding);
        assert_eq!(store.read(|r| r.get(Table::Users, &s.me)).unwrap(), person);
        for table in ["workspaces", "importedRows", "importedFiles"] {
            assert_eq!(sql_count(&store, &format!("select count(*) from {table}")), 0);
        }
        assert_eq!(sql_count(&store, "select count(*) from users"), if ensured { 2 } else { 1 });
        if let Some(earlier) = earlier {
            assert!(store.read(|r| r.get(Table::Users, &earlier)).unwrap().is_some());
        }
    }
}

#[test]
fn a_person_bound_by_an_earlier_import_or_sync_cannot_be_replaced() {
    for via in [Via::Import, Via::Sync] {
        let t = Temp::new("bound-elsewhere");
        let s = sample();
        let store = t.store();
        let token = format!("local|{}", store.device());
        store
            .write(|w| {
                let user = w.insert(Table::Users, json!({ "name": "Earlier person" }).as_object().unwrap().clone())?;
                sign_in::bind(w, &token, &user, via)
            })
            .unwrap();
        let before = binding_row(&store, &token);
        let logged = ops(&store);
        let error = import(&store, &t.file(&s.lines), "verify@atlas.test").unwrap_err();
        assert!(
            format!("{error:#}").contains("this device already signs in as another person from an earlier import"),
            "{error:#}"
        );
        assert!(format!("{error:#}").contains("krnl-desktop --db NEW.db --import FILE --as EMAIL"), "{error:#}");
        assert_eq!(binding_row(&store, &token), before);
        assert_eq!(ops(&store), logged);
        assert_eq!(sql_count(&store, "select count(*) from workspaces"), 0);
        assert_eq!(sql_count(&store, "select count(*) from importedRows"), 0);
    }
}

#[test]
fn an_export_can_never_supply_a_device_sign_in_binding() {
    let s = sample();
    for with_row in [false, true] {
        let t = Temp::new("binding-in-file");
        let store = t.store();
        let token = format!("local|{}", store.device());
        let fields = json!({ "tokenIdentifier": token, "userId": s.bea, "via": "import" });
        let lines = s.edited(|l| {
            l[0]["tables"].as_array_mut().unwrap().push(json!("deviceSignIns"));
            if with_row {
                l.push(row("deviceSignIns", &new_id(Table::DeviceSignIns), 1793927224500.0, fields.clone()));
            }
        });
        let error = import(&store, &t.file(&lines), "verify@atlas.test").unwrap_err();
        assert!(
            format!("{error:#}").contains("deviceSignIns is a device-local table, which an export never carries"),
            "{error:#}"
        );
        // The row mapper refuses it too, before it could enter importedRows.
        assert!(place("deviceSignIns", fields.as_object().unwrap()).is_err());
        for table in ["deviceSignIns", "importedRows", "importedFiles", "users", "workspaces", "ops"] {
            assert_eq!(sql_count(&store, &format!("select count(*) from {table}")), 0);
        }
        assert_eq!(store.read(|r| sign_in::bound_user(r, &token)).unwrap(), Binding::Unbound);
    }
}

#[test]
fn a_second_workspace_keeps_the_binding_adopted_from_a_legacy_import() {
    let t = Temp::new("legacy-import");
    let a = sample();
    let store = t.store();
    let token = format!("local|{}", store.device());
    // A database from before bindings: its first import kept the exported person, then patched
    // their tokenIdentifier locally. The upgrade adopts that local change once, via "import": the
    // row came from elsewhere, so a sync join may never take its place.
    store
        .write(|w| {
            w.conn()
                .execute_batch("drop table deviceSignIns; delete from migrations where name like 'deviceSignIns/%';")?;
            Ok(())
        })
        .unwrap();
    arrived_by_sync(&store, Table::Users, &a.me, json!({ "email": "verify@atlas.test", "name": "Verify Owner" }));
    store
        .write(|w| {
            w.patch(Table::Users, &a.me, json!({ "tokenIdentifier": token }).as_object().unwrap().clone())?;
            let doc = json!({ "name": "First workspace" });
            w.conn().execute(
                "insert into workspaces (id, created, doc) values (?1, ?2, ?3)",
                params![a.ws, 1793927223251.0, doc.to_string()],
            )?;
            Ok(())
        })
        .unwrap();
    let before = store.read(|r| r.get(Table::Users, &a.me)).unwrap();
    drop(store);
    let store = t.store();
    let adopted = binding_row(&store, &token);
    assert_eq!(
        store.read(|r| sign_in::bound_user(r, &token)).unwrap(),
        Binding::Bound { user_id: a.me.clone(), via: Via::Import }
    );
    let b = sample_of(a.me.clone(), a.bea.clone());
    let report = import(&store, &t.file(&b.lines), "verify@atlas.test").unwrap();
    assert_eq!(report.me, a.me);
    assert_eq!(report.people_here, 1);
    assert_eq!(report.replaced, None);
    store
        .read(|r| {
            assert_eq!(r.get(Table::Users, &a.me)?, before);
            assert_eq!(sign_in::bound_user(r, &token)?, Binding::Bound { user_id: a.me, via: Via::Import });
            assert_eq!(r.count(Table::DeviceSignIns, &[])?, 1);
            assert_eq!(r.count(Table::Workspaces, &[])?, 2);
            Ok(())
        })
        .unwrap();
    assert_eq!(binding_row(&store, &token), adopted);
}

#[test]
fn an_unbound_users_token_is_not_an_earlier_account() {
    let t = Temp::new("legacy-earlier");
    let s = sample();
    let store = t.store();
    let token = format!("local|{}", store.device());
    let earlier = store
        .write(|w| {
            w.insert(Table::Users, json!({ "tokenIdentifier": token, "name": "rohan" }).as_object().unwrap().clone())
        })
        .unwrap();
    assert_eq!(store.read(|r| sign_in::bound_user(r, &token)).unwrap(), Binding::Unbound);
    let report = import(&store, &t.file(&s.lines), "verify@atlas.test").unwrap();
    assert_eq!(report.replaced, None);
    store
        .read(|r| {
            assert!(r.get(Table::Users, &earlier)?.is_some());
            assert_eq!(sign_in::bound_user(r, &token)?, Binding::Bound { user_id: s.me, via: Via::Import });
            Ok(())
        })
        .unwrap();
}

#[test]
fn an_account_already_in_use_stops_the_import() {
    let t = Temp::new("in-use");
    let s = sample();
    let store = t.store();
    let token = format!("local|{}", store.device());
    let earlier = earlier_account(&store, &token);
    let before = binding_row(&store, &token);
    store
        .write(|w| {
            w.insert(Table::Workspaces, json!({ "name": "Mine", "ownerId": earlier }).as_object().unwrap().clone())
        })
        .unwrap();
    let e = import(&store, &t.file(&s.lines), "verify@atlas.test").unwrap_err();
    assert!(format!("{e:#}").contains("already has an account of its own, and 1 workspaces name it"), "{e:#}");
    assert_eq!(sql_count(&store, "select count(*) from workspaces"), 1);
    assert_eq!(sql_count(&store, "select count(*) from importedRows"), 0);
    assert_eq!(binding_row(&store, &token), before);
}

#[test]
fn a_row_kept_aside_that_names_the_earlier_account_stops_the_import() {
    let t = Temp::new("kept-names");
    let s = sample();
    let store = t.store();
    let token = format!("local|{}", store.device());
    let earlier = earlier_account(&store, &token);
    let lines = s.edited(|l| {
        l[0]["tables"].as_array_mut().unwrap().push(json!("legacyOwner"));
        l.push(row(
            "legacyOwner",
            &other_id("githubLinks"),
            1793927224500.0,
            json!({ "workspaceId": s.ws, "ownerId": earlier }),
        ));
    });
    let e = import(&store, &t.file(&lines), "verify@atlas.test").unwrap_err();
    assert!(format!("{e:#}").contains("1 importedRows name it"), "{e:#}");
    assert_eq!(sql_count(&store, "select count(*) from importedRows"), 0);
    assert_eq!(sql_count(&store, "select count(*) from users"), 1);
}

#[test]
fn times_are_read_as_javascript_writes_them() {
    assert_eq!(millis_of("1970-01-01T00:00:00.000Z"), Some(0));
    assert_eq!(millis_of(EXPORTED), Some(1_793_927_248_299));
    assert_eq!(millis_of("2000-02-29T23:59:59.999Z"), Some(951_868_799_999));
    for good in ["1970-01-01T00:00:00.000Z", EXPORTED, "2000-02-29T23:59:59.999Z", "2099-12-31T23:59:59.999Z"] {
        assert_eq!(iso_of(millis_of(good).unwrap()), good);
    }
    for bad in ["2026-11-06T01:07:28Z", "2026-13-06T01:07:28.299Z", "2026-11-06 01:07:28.299Z", "x"] {
        assert_eq!(millis_of(bad), None, "{bad}");
    }
}

#[test]
fn an_account_here_that_this_device_does_not_sign_in_as_is_never_taken() {
    let t = Temp::new("unbound");
    let s = sample();
    let store = t.store();
    // The same person came here by sync, from a workspace of theirs this device has, signing in on no
    // device: an email in a file is no reason for this device to become them.
    arrived_by_sync(&store, Table::Users, &s.me, json!({ "email": "verify@atlas.test", "name": "Verify Owner" }));
    let before = ops(&store);
    let e = import(&store, &t.file(&s.lines), "verify@atlas.test").unwrap_err();
    assert!(format!("{e:#}").contains("this device does not sign in as them"), "{e:#}");
    assert_eq!((sql_count(&store, "select count(*) from workspaces"), ops(&store)), (0, before));
    let me = store.read(|r| Ok(r.get(Table::Users, &s.me)?.unwrap())).unwrap();
    assert!(me.get("tokenIdentifier").is_none());
}

#[test]
fn a_workspace_partly_here_by_sync_is_refused() {
    let s = sample();
    // A project of the workspace synced here, and one synced here and deleted since: either way the
    // workspace has been here, and moving it in again could undo what changed.
    for deleted in [false, true] {
        let t = Temp::new("partly");
        let store = t.store();
        store
            .write(|w| {
                let fields = json!({ "workspaceId": s.ws, "name": "Synced", "key": "SYN" });
                let project = w.insert(Table::Projects, fields.as_object().unwrap().clone())?;
                if deleted {
                    w.delete(Table::Projects, &project)?;
                }
                Ok(())
            })
            .unwrap();
        let before = ops(&store);
        let e = import(&store, &t.file(&s.lines), "verify@atlas.test").unwrap_err();
        assert!(format!("{e:#}").contains("has been in this database before"), "deleted {deleted}: {e:#}");
        assert_eq!((sql_count(&store, "select count(*) from workspaces"), ops(&store)), (0, before));
    }
}

#[test]
fn a_link_out_of_the_file_that_lets_someone_in_stops_the_import() {
    let s = sample();
    let with_grant = |grant: Value, at: usize| {
        s.edited(|l| {
            l[0]["tables"].as_array_mut().unwrap().push(json!("grants"));
            l.insert(at, grant);
        })
    };
    let grant = |member: &str| {
        let fields = json!({ "workspaceId": s.ws, "memberId": member, "projectId": s.project, "perms": permissions() });
        row("grants", &new_id(Table::Grants), 1793927224300.0, fields)
    };
    // Rows the hosted app had deleted, or that another device has: here they could let someone into
    // this workspace, or put its rows into another.
    let stranger = new_id(Table::Members);
    let cases: Vec<(&str, Vec<Value>)> = vec![
        ("a grant to a member it does not hold", with_grant(grant(&stranger), ISSUE)),
        (
            "an issue in a project it does not hold",
            s.edited(|l| l[ISSUE]["doc"]["projectId"] = json!(new_id(Table::Projects))),
        ),
        (
            "a key kept aside by an ordinary import still needs its projects",
            s.edited(|l| {
                l[2]["doc"]["scope"] = json!({"projects": [new_id(Table::Projects)], "level": "read", "expiresAt": 1});
            }),
        ),
        (
            "a mention of a member it does not hold",
            s.edited(|l| l[ISSUE]["doc"]["title"] = json!(format!("Ask <@{stranger}> about the venue"))),
        ),
    ];
    for (what, lines) in cases {
        let t = Temp::new("links");
        let store = t.store();
        let e = import(&store, &t.file(&lines), "verify@atlas.test").expect_err(what);
        assert!(format!("{e:#}").contains("which is not in the export of Verify"), "{what}: {e:#}");
        assert_eq!(ops(&store), 0, "{what}");
    }
    // The same links to rows it holds, before them in the file, move in; and a link to a person or a
    // run the hosted app no longer had lets no one in: a person's id in a field typed as one, a run's
    // in a text.
    let bea = member_of(&s, BEA_MEMBER);
    let lines = s.edited(|l| {
        l[0]["tables"].as_array_mut().unwrap().push(json!("grants"));
        l[WORKSPACE]["doc"]["createdBy"] = json!(new_id(Table::Users));
        l[ISSUE]["doc"]["title"] = json!(format!("Ask <@{bea}> about the venue"));
        l[ISSUE]["doc"]["assigneeId"] = json!(bea);
        l[ISSUE]["doc"]["ticks"] = json!([{ "text": new_id(Table::Runs), "by": bea, "at": 0 }]);
        l.insert(WORKSPACE + 1, grant(&bea));
    });
    let t = Temp::new("links-ok");
    let report = import(&t.store(), &t.file(&lines), "verify@atlas.test").unwrap();
    assert_eq!(report.tables["grants"], count(1, 1, 0));
}

#[test]
fn a_row_whose_parent_is_not_in_the_file_stops_the_import() {
    let s = sample();
    let bea = member_of(&s, BEA_MEMBER);
    let with = |rows: Vec<Value>| {
        s.edited(|l| {
            let tables = l[0]["tables"].as_array_mut().unwrap();
            tables.extend(
                ["issueDescriptions", "issueActivity", "releaseFeeds", "channels", "messages"].map(|t| json!(t)),
            );
            l.extend(rows);
        })
    };
    let description = |issue: &str| {
        let fields = json!({ "issueId": issue, "revision": 1, "description": "Book it", "authorId": bea });
        row("issueDescriptions", &new_id(Table::IssueDescriptions), 1793927224400.0, fields)
    };
    let activity = |fields: Value| row("issueActivity", &new_id(Table::IssueActivity), 1793927224450.0, fields);
    let feed = |fields: Value| row("releaseFeeds", &other_id("releaseFeeds"), 1793927224460.0, fields);
    let channel = new_id(Table::Channels);
    let in_channel = row("channels", &channel, 1793927224470.0, json!({ "workspaceId": s.ws, "name": "general" }));
    let reply = |root: &str| {
        let fields = json!({ "workspaceId": s.ws, "channelId": channel, "parentId": root, "body": "Booked", "authorId": bea, "kind": "note", "mentions": [] });
        row("messages", &new_id(Table::Messages), 1793927224480.0, fields)
    };
    // Another workspace's issue, which this device does not have yet: by sync, these rows would
    // land on it.
    let elsewhere = new_id(Table::Issues);
    let cases: Vec<(&str, Vec<Value>, &str)> = vec![
        (
            "a description of an issue it does not hold",
            with(vec![description(&elsewhere)]),
            "which is not in the export of Verify",
        ),
        (
            "a comment on an issue it does not hold",
            with(vec![activity(json!({ "issueId": elsewhere, "authorId": bea, "kind": "comment", "body": "Booked" }))]),
            "which is not in the export of Verify",
        ),
        (
            "a comment on no issue",
            with(vec![activity(json!({ "authorId": bea, "kind": "comment", "body": "Booked" }))]),
            "names no workspace and no parent",
        ),
        (
            "a feed of a repository it does not hold",
            with(vec![feed(feed_doc(&s, &new_id(Table::GithubRepos)))]),
            "which is not in the export of Verify",
        ),
        ("a feed of no workspace", with(vec![feed(json!({ "seq": 1 }))]), "is not of workspace"),
        (
            "a run of an issue it does not hold",
            s.edited(|l| l[ENDED_RUN]["doc"]["issueId"] = json!(elsewhere)),
            "which is not in the export of Verify",
        ),
        (
            "a reply to a thread it does not hold",
            with(vec![in_channel.clone(), reply(&new_id(Table::Messages))]),
            "which is not in the export of Verify",
        ),
        (
            "a sub-issue of an issue it does not hold",
            s.edited(|l| l[ISSUE]["doc"]["parentId"] = json!(elsewhere)),
            "which is not in the export of Verify",
        ),
        (
            "a comment whose issue is a project",
            with(vec![activity(json!({ "issueId": s.project, "kind": "change", "body": "Moved" }))]),
            "doc.issueId: expected an ID for issues",
        ),
        (
            "a description whose issue is not an id",
            with(vec![row(
                "issueDescriptions",
                &new_id(Table::IssueDescriptions),
                1793927224400.0,
                json!({ "issueId": 7, "revision": 1, "description": "Book it", "authorId": bea }),
            )]),
            "its issueId is not an id",
        ),
    ];
    // A core table an export never carries: a doc's live edits, or someone's inbox.
    for table in ["docUpdates", "notifications"] {
        let lines = s.edited(|l| l[0]["tables"].as_array_mut().unwrap().push(json!(table)));
        let t = Temp::new("not-carried");
        let e = import(&t.store(), &t.file(&lines), "verify@atlas.test").expect_err(table);
        assert!(format!("{e:#}").contains("is a table a workspace export never carries"), "{table}: {e:#}");
    }
    for (what, lines, says) in cases {
        let t = Temp::new("parents");
        let store = t.store();
        let e = import(&store, &t.file(&lines), "verify@atlas.test").expect_err(what);
        assert!(format!("{e:#}").contains(says), "{what}: {e:#}");
        assert_eq!((ops(&store), sql_count(&store, "select count(*) from importedRows")), (0, 0), "{what}");
    }
    // The same rows of the file's own issue, repository and thread move in, wherever their parent is in the file.
    let root = new_id(Table::Messages);
    let lines = with(vec![
        description(&s.issue),
        activity(json!({ "issueId": s.issue, "authorId": bea, "kind": "comment", "body": "Booked" })),
        feed(feed_doc(&s, &s.repo)),
        reply(&root),
        in_channel.clone(),
        row(
            "messages",
            &root,
            1793927224475.0,
            json!({ "workspaceId": s.ws, "channelId": channel, "body": "Venue?", "authorId": bea, "kind": "note", "mentions": [] }),
        ),
    ]);
    let t = Temp::new("parents-ok");
    let report = import(&t.store(), &t.file(&lines), "verify@atlas.test").unwrap();
    assert_eq!(
        ["issueDescriptions", "issueActivity", "releaseFeeds", "messages"].map(|t| report.tables[t]),
        [count(1, 1, 0), count(1, 1, 0), count(1, 1, 0), count(2, 2, 0)]
    );
    let early = s.edited(|l| {
        l[0]["tables"].as_array_mut().unwrap().push(json!("issueActivity"));
        l.insert(WORKSPACE + 1, activity(json!({ "issueId": s.issue, "kind": "change", "body": "Filed" })));
    });
    let t = Temp::new("parents-early");
    assert_eq!(
        import(&t.store(), &t.file(&early), "verify@atlas.test").unwrap().tables["issueActivity"],
        count(1, 1, 0)
    );
}

#[test]
fn a_person_here_already_leaves_the_other_rows_readings_as_they_are() {
    let s = sample();
    // Bea's row comes before most of the others.
    let lines = s.edited(|l| {
        let bea = l.remove(BEA_USER);
        l.insert(WORKSPACE + 1, bea);
    });
    let (one, two) = (Temp::new("seq-1"), Temp::new("seq-2"));
    let file = one.file(&lines);
    let mut changes = Vec::new();
    for (t, bea_here) in [(&one, false), (&two, true)] {
        let store = t.store();
        if bea_here {
            // Bea came here by sync, from a workspace of hers this file is not.
            arrived_by_sync(&store, Table::Users, &s.bea, json!({ "email": "bea@atlas.test", "name": "Bea" }));
        }
        let report = import(&store, &file, "verify@atlas.test").unwrap();
        assert_eq!(report.people_here, u64::from(bea_here));
        let all = store.ops_since(0, 10_000).unwrap().0;
        let rows = all.into_iter().filter(|o| o.id != s.bea);
        changes.push(rows.map(|o| (o.hlc, o.id, o.field, o.value)).collect::<Vec<_>>());
    }
    assert!(!changes[0].is_empty());
    assert_eq!(changes[0], changes[1]);
}

#[test]
fn an_export_from_a_clock_running_fast_never_moves_this_clock_ahead() {
    let s = sample();
    let now = millis_now();
    let ahead = now + 2 * 60 * 1000;
    let lines = s.edited(|l| l[0]["exportedAt"] = json!(iso_of(ahead)));
    let t = Temp::new("fast");
    let store = t.store();
    // Refused, then taken: neither stamps what this device does next with the export's time.
    import(&store, &t.file(&lines), "nobody@atlas.test").unwrap_err();
    import(&store, &t.file(&lines), "verify@atlas.test").unwrap();
    store
        .write(|w| w.patch(Table::Issues, &s.issue, json!({ "title": "Venue (booked)" }).as_object().unwrap().clone()))
        .unwrap();
    let readings = store.ops_since(0, 10_000).unwrap().0;
    let latest = readings.iter().map(|o| o.hlc[..13].parse::<u64>().unwrap()).max().unwrap();
    assert!(latest < ahead, "a reading at {latest}, the export's time {ahead}");
}

/// KOB-426: a database moves in with its rows, views, history, comments and local relation edges.
/// Shared rows use the change log. The previous clock round deadline is cleared.
#[test]
fn a_database_moves_in_with_its_rows_views_history_comments_and_relation_edges() {
    let t = Temp::new("databases");
    let s = sample();
    let store = t.store();
    let (db, view) = (new_id(Table::Databases), new_id(Table::DatabaseViews));
    let (acme, lead) = (new_id(Table::DatabaseRows), new_id(Table::DatabaseRows));
    let (change, comment, edge) =
        (new_id(Table::DatabaseChanges), new_id(Table::DatabaseComments), new_id(Table::DatabaseRelationEdges));
    let me = member_of(&s, ME_MEMBER);
    let properties = json!([
        { "id": "title", "name": "Name", "type": "title" },
        { "id": "company", "name": "Company", "type": "relation", "settings": { "relation": { "databaseId": db, "twoWay": false } } },
    ]);
    let lines = s.edited(|l| {
        let tables = l[0]["tables"].as_array_mut().unwrap();
        for table in [
            "databases",
            "databaseRows",
            "databaseViews",
            "databaseChanges",
            "databaseComments",
            "databaseRelationEdges",
        ] {
            tables.push(json!(table));
        }
        l.extend([
            row(
                "databases",
                &db,
                1793927225000.0,
                json!({ "workspaceId": s.ws, "projectId": s.project, "name": "Leads",
                "description": "", "archived": false, "properties": properties, "rowCount": 2, "nextSequence": 3, "timeRefreshAt": 1793927300000.0_f64,
                "createdBy": me }),
            ),
            row(
                "databaseViews",
                &view,
                1793927225001.0,
                json!({ "workspaceId": s.ws, "databaseId": db, "name": "Table",
                "type": "table", "config": {}, "order": 0, "createdBy": me }),
            ),
            row(
                "databaseRows",
                &acme,
                1793927225002.0,
                json!({ "workspaceId": s.ws, "databaseId": db, "sequence": 1,
                "order": 1024, "archived": false, "values": { "title": "Acme" }, "searchText": "acme",
                "createdBy": me, "editedBy": me, "editedAt": 1793927225002.0_f64 }),
            ),
            row(
                "databaseRows",
                &lead,
                1793927225003.0,
                json!({ "workspaceId": s.ws, "databaseId": db, "sequence": 2,
                "order": 2048, "archived": false, "values": { "title": "Lead", "company": [acme] }, "searchText": "lead",
                "createdBy": me, "editedBy": me, "editedAt": 1793927225003.0_f64 }),
            ),
            row(
                "databaseChanges",
                &change,
                1793927225004.0,
                json!({ "workspaceId": s.ws, "databaseId": db,
                "rowId": lead, "propertyId": "__created", "kind": "created", "before": null, "after": null, "by": me,
                "at": 1793927225004.0_f64, "batchId": "b1", "undoDatabaseId": db }),
            ),
            row(
                "databaseComments",
                &comment,
                1793927225005.0,
                json!({ "workspaceId": s.ws, "databaseId": db,
                "rowId": lead, "body": "Call them", "by": me }),
            ),
            row(
                "databaseRelationEdges",
                &edge,
                1793927225006.0,
                json!({ "sourceId": lead, "propertyId": "company",
                "targetId": acme, "databaseId": db }),
            ),
        ]);
    });
    let before = ops(&store);
    let report = import(&store, &t.file(&lines), "verify@atlas.test").unwrap();
    for table in ["databases", "databaseViews", "databaseChanges", "databaseComments", "databaseRelationEdges"] {
        assert_eq!(report.tables[table], count(1, 1, 0), "{table}");
    }
    assert_eq!(report.tables["databaseRows"], count(2, 2, 0));
    assert!(ops(&store) > before);
    store
        .read(|r| {
            let database = r.get(Table::Databases, &db)?.unwrap();
            assert_eq!((database["name"].as_str(), database.get("timeRefreshAt")), (Some("Leads"), None));
            assert_eq!(database["_creationTime"], json!(1793927225000_i64));
            let lead_row = r.get(Table::DatabaseRows, &lead)?.unwrap();
            assert_eq!(lead_row["values"], json!({ "title": "Lead", "company": [acme] }));
            assert!(r.get(Table::DatabaseViews, &view)?.is_some());
            assert!(r.get(Table::DatabaseChanges, &change)?.is_some());
            assert!(r.get(Table::DatabaseComments, &comment)?.is_some());
            assert_eq!(r.get(Table::DatabaseRelationEdges, &edge)?.unwrap()["targetId"], json!(acme));
            let logged: i64 =
                r.conn().query_row("select count(*) from ops where id in (?1, ?2)", [&db, &lead], |row| row.get(0))?;
            assert!(logged > 10, "{logged}");
            let edge_logged: i64 =
                r.conn().query_row("select count(*) from ops where id = ?1", [&edge], |row| row.get(0))?;
            assert_eq!(edge_logged, 0);
            // Of the database tables nothing is kept aside but the note that the clock round is to start again.
            let kept: Vec<String> = r
                .conn()
                .prepare("select tbl || ' ' || id from importedRows where tbl like 'database%'")?
                .query_map([], |row| row.get(0))?
                .collect::<Result<_, _>>()?;
            assert_eq!(kept, [format!("{TIME_REFRESH} {db}")]);
            Ok(())
        })
        .unwrap();
    // A row's page is among the file's rows: the page goes with its row, never on its own.
    let t = Temp::new("databases-page");
    let store = t.store();
    let page = new_id(Table::Docs);
    let no_page = s.edited(|l| {
        l[0]["tables"].as_array_mut().unwrap().extend([json!("databases"), json!("databaseRows")]);
        l.extend([
            row("databases", &db, 1793927225000.0, database_doc(&s, "Leads")),
            row("databaseRows", &acme, 1793927225002.0, {
                let mut doc = database_row_doc(&s, &db, json!({}));
                doc["pageId"] = json!(page);
                doc
            }),
        ]);
    });
    let error = format!("{:#}", import(&store, &t.file(&no_page), "verify@atlas.test").unwrap_err());
    assert!(error.contains(&format!("points at {page}, which is not in the export of Verify")), "{error}");
    // A row of a database that is not in the file stops the import.
    let t = Temp::new("databases-orphan");
    let store = t.store();
    let orphan = s.edited(|l| {
        l[0]["tables"].as_array_mut().unwrap().push(json!("databaseRows"));
        l.push(row(
            "databaseRows",
            &new_id(Table::DatabaseRows),
            1793927225002.0,
            database_row_doc(&s, &new_id(Table::Databases), json!({ "title": "Lost" })),
        ));
    });
    let error = format!("{:#}", import(&store, &t.file(&orphan), "verify@atlas.test").unwrap_err());
    assert!(error.contains("which is not in the export of Verify"), "{error}");
    // A bulk edit waiting to be confirmed lapses on its own: an export never carries one.
    let t = Temp::new("databases-confirmations");
    let store = t.store();
    let confirmation = s.edited(|l| {
        l[0]["tables"].as_array_mut().unwrap().push(json!("databaseConfirmations"));
        l.push(row(
            "databaseConfirmations",
            &new_id(Table::DatabaseConfirmations),
            1793927225002.0,
            json!({ "workspaceId": s.ws }),
        ));
    });
    let error = format!("{:#}", import(&store, &t.file(&confirmation), "verify@atlas.test").unwrap_err());
    assert!(error.contains("is a table a workspace export never carries"), "{error}");
}

/// An export's templates land in their table, as databaseViews do, rather than waiting in importedRows.
#[test]
fn database_templates_import_into_their_table_not_imported_rows() {
    let t = Temp::new("database-templates");
    let s = sample();
    let store = t.store();
    let database = new_id(Table::Databases);
    let template = new_id(Table::DatabaseTemplates);
    let lines = s.edited(|l| {
        l[0]["tables"].as_array_mut().unwrap().extend([json!("databases"), json!("databaseTemplates")]);
        l.extend([
            row(
                "databases",
                &database,
                1793927225000.0,
                json!({
                    "workspaceId":s.ws,"projectId":s.project,"name":"Leads","description":"",
                    "properties":[{"id":"title","name":"Name","type":"title"}],
                    "rowCount":0,"nextSequence":1,"createdBy":member_of(&s, ME_MEMBER),"archived":false
                }),
            ),
            row(
                "databaseTemplates",
                &template,
                1793927225001.0,
                json!({
                    "workspaceId":s.ws,"databaseId":database,"name":"Inbound","values":{"title":"Preset"},"order":0
                }),
            ),
        ]);
    });
    let report = import(&store, &t.file(&lines), "verify@atlas.test").unwrap();
    assert_eq!(report.tables["databaseTemplates"], count(1, 1, 0));
    store
        .read(|r| {
            let imported = r.get(Table::DatabaseTemplates, &template)?.unwrap();
            assert_eq!(imported["databaseId"], json!(database));
            assert_eq!(imported["values"], json!({"title":"Preset"}));
            let kept: i64 =
                r.conn().query_row("select count(*) from importedRows where id = ?1", [&template], |r| r.get(0))?;
            assert_eq!(kept, 0);
            Ok(())
        })
        .unwrap();
}

#[test]
fn a_carried_database_template_without_values_is_refused_without_being_rewritten() {
    let t = Temp::new("template-without-values");
    let s = sample();
    let store = t.store();
    let database = new_id(Table::Databases);
    let template = new_id(Table::DatabaseTemplates);
    let lines = s.edited(|lines| {
        lines[0]["tables"].as_array_mut().unwrap().extend([json!("databases"), json!("databaseTemplates")]);
        lines.extend([
            row("databases", &database, 1793927225000.0, json!({"workspaceId":s.ws,"projectId":s.project,"name":"Leads","description":"","properties":[{"id":"title","name":"Name","type":"title"}],"rowCount":0,"nextSequence":1,"createdBy":member_of(&s, ME_MEMBER),"archived":false})),
            row("databaseTemplates", &template, 1793927225001.0, json!({"workspaceId":s.ws,"databaseId":database,"name":"Carried","values":{},"order":0})),
        ]);
    });
    let mut lines = lines;
    lines.iter_mut().find(|l| l["id"] == template).unwrap()["doc"].as_object_mut().unwrap().remove("values");
    let error = format!("{:#}", import(&store, &t.file(&lines), "verify@atlas.test").unwrap_err());
    assert!(error.contains("doc.values: expected required field"), "{error}");
    assert!(store.read(|r| r.get(Table::DatabaseTemplates, &template)).unwrap().is_none());
    for table in ["databaseTemplates", "databases", "importedRows", "importedFiles", "ops", "deviceSignIns"] {
        assert_eq!(sql_count(&store, &format!("select count(*) from {table}")), 0);
    }
}

/// A board and its operations land in their tables. Its media waits beside the file it claims, as a page's
/// does, until both move into storage together (KOB-181).
#[test]
fn a_board_moves_in_with_its_ops_and_its_media_waits_beside_its_file() {
    let t = Temp::new("boards");
    let s = sample();
    let store = t.store();
    let me = member_of(&s, ME_MEMBER);
    let (board, op, media) = (new_id(Table::Boards), new_id(Table::BoardOps), new_id(Table::BoardMedia));
    let lines = s.edited(|l| {
        l[0]["tables"].as_array_mut().unwrap().extend([json!("boards"), json!("boardOps"), json!("boardMedia")]);
        l.extend([
            row(
                "boards",
                &board,
                1793927225000.0,
                json!({
                    "workspaceId": s.ws, "projectId": s.project, "name": "Launch map", "theme": "light",
                    "board": "{}", "snapshotAt": 0, "createdBy": me, "updatedBy": me,
                    "updatedAt": 1793927225000.0, "archived": false
                }),
            ),
            row(
                "boardOps",
                &op,
                1793927225001.0,
                json!({ "boardId": board, "hid": "h1", "by": me, "label": "Add a card", "op": "{}", "inv": "{}" }),
            ),
            row(
                "boardMedia",
                &media,
                1793927225002.0,
                json!({ "boardId": board, "name": "abc.png", "storageId": s.file }),
            ),
        ]);
    });
    let report = import(&store, &t.file(&lines), "verify@atlas.test").unwrap();
    assert_eq!(
        ["boards", "boardOps", "boardMedia"].map(|t| report.tables[t]),
        [count(1, 1, 0), count(1, 1, 0), count(1, 0, 1)]
    );
    store
        .read(|r| {
            assert_eq!(r.get(Table::Boards, &board)?.unwrap()["name"], json!("Launch map"));
            assert_eq!(r.get(Table::BoardOps, &op)?.unwrap()["boardId"], json!(board));
            assert!(r.get(Table::BoardMedia, &media)?.is_none());
            Ok(())
        })
        .unwrap();
}

/// A board's comment threads land in their table with the board, a reply beside the comment it answers. A
/// reply must answer a thread in the file, on its own board, that is not itself a reply: removing a thread
/// removes every reply naming it, so one naming another board's thread would go with it. Each such file is
/// refused whole, as a row whose parent is not in the file is (`needed`), and changes nothing.
#[test]
fn a_boards_comments_move_in_with_it_and_a_reply_answers_a_thread_on_its_own_board() {
    let s = sample();
    let me = member_of(&s, ME_MEMBER);
    let (board, other) = (new_id(Table::Boards), new_id(Table::Boards));
    let (start, reply, elsewhere) =
        (new_id(Table::BoardComments), new_id(Table::BoardComments), new_id(Table::BoardComments));
    let board_row = |id: &str| {
        row(
            "boards",
            id,
            1793927225000.0,
            json!({
                "workspaceId": s.ws, "name": "Launch map", "theme": "paper", "board": "{}", "snapshotAt": 0,
                "createdBy": me, "updatedBy": me, "updatedAt": 1793927225000.0, "archived": false
            }),
        )
    };
    let comment = |id: &str, on: &str, thread: Option<&str>, at: f64| {
        let mut doc = json!({ "workspaceId": s.ws, "boardId": on, "cardId": "c1", "body": "Words", "by": me });
        if let Some(thread) = thread {
            doc["threadId"] = json!(thread);
        }
        row("boardComments", id, at, doc)
    };
    let with = |rows: Vec<Value>| {
        s.edited(|l| {
            l[0]["tables"].as_array_mut().unwrap().extend([json!("boards"), json!("boardComments")]);
            l.extend([board_row(&board), board_row(&other)]);
            l.extend(rows);
        })
    };

    let t = Temp::new("board-comments");
    let store = t.store();
    let lines = with(vec![
        comment(&start, &board, None, 1793927225001.0),
        comment(&reply, &board, Some(&start), 1793927225002.0),
    ]);
    let report = import(&store, &t.file(&lines), "verify@atlas.test").unwrap();
    assert_eq!(report.tables["boardComments"], count(2, 2, 0));
    store
        .read(|r| {
            assert_eq!(r.get(Table::BoardComments, &reply)?.unwrap()["threadId"], json!(start));
            Ok(())
        })
        .unwrap();

    let cases = [
        (
            "a reply whose thread is not in the file",
            with(vec![comment(&reply, &board, Some(&start), 1793927225002.0)]),
            "which is not in the export of",
        ),
        (
            "a reply naming a thread on another board",
            with(vec![
                comment(&start, &board, None, 1793927225001.0),
                comment(&elsewhere, &other, Some(&start), 1793927225002.0),
            ]),
            "which is not a thread on its canvas",
        ),
        (
            "a reply naming a reply",
            with(vec![
                comment(&start, &board, None, 1793927225001.0),
                comment(&reply, &board, Some(&start), 1793927225002.0),
                comment(&elsewhere, &board, Some(&reply), 1793927225003.0),
            ]),
            "which is not a thread on its canvas",
        ),
        (
            "a reply naming a board as its thread",
            with(vec![comment(&reply, &board, Some(&other), 1793927225002.0)]),
            "doc.threadId: expected an ID for boardComments",
        ),
    ];
    for (what, lines, says) in cases {
        let t = Temp::new("board-comment-threads");
        let store = t.store();
        let e = import(&store, &t.file(&lines), "verify@atlas.test").unwrap_err();
        assert!(format!("{e:#}").contains(says), "{what}: {e:#}");
        assert_eq!((ops(&store), sql_count(&store, "select count(*) from importedRows")), (0, 0), "{what}");
    }
}

/// Every core table the hosted app's cascade map exports with a workspace (`workspaceRows` or `sharedRows`,
/// TS: hub/convex/lib/purge.ts:69-73) is carried, and no other is, besides the people and stored files the
/// export's header adds (export.mts:230) and scheduled jobs, which are kept aside. A table ported without
/// its line in `carried` made every export holding one fail to import (issueMoves, docMedia, boards).
#[test]
fn carried_follows_the_cascade_maps_export_rules() {
    let map = include_str!("fixtures/export-rules.txt");
    let mut rules = HashMap::new();
    let mut table = None;
    for line in map.lines() {
        if let Some(rest) = line.strip_prefix("  ").filter(|l| !l.starts_with(' ')) {
            if let Some((name, _)) = rest.split_once(": {") {
                table = Some(name.trim_matches('\'').to_owned());
            }
        }
        if let (Some(name), Some((_, rule))) = (&table, line.split_once("export: ")) {
            rules.entry(name.clone()).or_insert_with(|| rule.split('(').next().unwrap().to_owned());
        }
    }
    assert!(rules.len() > 60, "read {} tables from export-rules.txt", rules.len());
    let mut unported: Vec<_> = rules
        .iter()
        .filter(|(_, rule)| matches!(rule.as_str(), "workspaceRows" | "sharedRows"))
        .map(|(name, _)| name)
        .filter(|name| !Table::ALL.iter().any(|table| table.name() == name.as_str()))
        .collect();
    unported.sort_unstable();
    assert!(unported.is_empty(), "carried tables without native tables: {unported:?}");
    let header = [Table::Users, Table::Storage, Table::ScheduledFunctions];
    let wrong: Vec<String> = Table::ALL
        .into_iter()
        .filter(|t| !t.is_local())
        .filter(|t| {
            let exported = matches!(rules.get(t.name()).map(String::as_str), Some("workspaceRows" | "sharedRows"));
            carried(*t) != (exported || header.contains(t))
        })
        .map(|t| format!("{} ({})", t.name(), rules.get(t.name()).map_or("not in the map", String::as_str)))
        .collect();
    assert!(wrong.is_empty(), "carried disagrees with the cascade map for {wrong:?}");
}

/// An issue's old keys, its review rounds and a project's working rules land in their tables.
#[test]
fn issue_moves_reviews_and_working_rules_import_into_their_tables() {
    let t = Temp::new("carried-tables");
    let s = sample();
    let store = t.store();
    let me = member_of(&s, ME_MEMBER);
    let (moved, review, rules) = (new_id(Table::IssueMoves), new_id(Table::Reviews), new_id(Table::WorkingRules));
    // kob-400: the project an issue moved out of may have been deleted since, and is then in no export.
    let (from_deleted, deleted) = (new_id(Table::IssueMoves), new_id(Table::Projects));
    let lines = s.edited(|l| {
        l[0]["tables"].as_array_mut().unwrap().extend([json!("issueMoves"), json!("reviews"), json!("workingRules")]);
        l.extend([
            row(
                "issueMoves",
                &from_deleted,
                1793927224000.0,
                json!({ "workspaceId": s.ws, "projectId": deleted, "number": 9, "issueId": s.issue, "key": "GONE-9" }),
            ),
            row(
                "issueMoves",
                &moved,
                1793927225000.0,
                json!({ "workspaceId": s.ws, "projectId": s.project, "number": 4, "issueId": s.issue, "key": "OLD-4" }),
            ),
            row(
                "reviews",
                &review,
                1793927225001.0,
                json!({
                    "workspaceId": s.ws, "issueId": s.issue, "round": 1, "reviewer": "Terra", "verdict": "approve",
                    "findings": [], "by": me, "at": 1793927225001.0
                }),
            ),
            row(
                "workingRules",
                &rules,
                1793927225002.0,
                json!({
                    "workspaceId": s.ws, "projectId": s.project, "text": "Small PRs", "revision": 1,
                    "updatedBy": me, "updatedAt": 1793927225002.0
                }),
            ),
        ]);
    });
    let report = import(&store, &t.file(&lines), "verify@atlas.test").unwrap();
    assert_eq!(report.tables["issueMoves"], count(2, 2, 0));
    for table in ["reviews", "workingRules"] {
        assert_eq!(report.tables[table], count(1, 1, 0), "{table}");
    }
    store
        .read(|r| {
            assert_eq!(r.get(Table::IssueMoves, &moved)?.unwrap()["key"], json!("OLD-4"));
            assert_eq!(r.get(Table::IssueMoves, &from_deleted)?.unwrap()["projectId"], json!(deleted));
            assert_eq!(r.get(Table::Reviews, &review)?.unwrap()["reviewer"], json!("Terra"));
            assert_eq!(r.get(Table::WorkingRules, &rules)?.unwrap()["text"], json!("Small PRs"));
            Ok(())
        })
        .unwrap();
}

/// A dev mode site and its pin land in their tables. An issue's screenshot waits beside its file, as a page's does,
/// and a browser's connection to a site, which only holds a token's hash, is never in an export.
#[test]
fn sites_and_pins_import_and_issue_screenshots_wait_beside_their_files() {
    let t = Temp::new("dev-mode-tables");
    let s = sample();
    let store = t.store();
    let me = member_of(&s, ME_MEMBER);
    let (site, pin, shot) = (new_id(Table::Sites), new_id(Table::Pins), new_id(Table::IssueMedia));
    let lines = s.edited(|l| {
        l[0]["tables"].as_array_mut().unwrap().extend([json!("sites"), json!("pins"), json!("issueMedia")]);
        l.extend([
            row(
                "sites",
                &site,
                1793927225000.0,
                json!({
                    "workspaceId": s.ws, "projectId": s.project, "name": "App", "origins": ["https://app.example.com"],
                    "createdBy": me
                }),
            ),
            row(
                "pins",
                &pin,
                1793927225001.0,
                json!({
                    "workspaceId": s.ws, "projectId": s.project, "siteId": site, "issueId": s.issue, "createdBy": me,
                    "origin": "https://app.example.com", "route": "/", "url": "https://app.example.com/",
                    "target": { "tag": "button", "css": [], "rect": { "x": 0, "y": 0, "w": 1, "h": 1 }, "point": { "x": 0, "y": 0 } },
                    "page": { "title": "", "viewport": { "w": 1, "h": 1, "dpr": 1 }, "scrollY": 0, "userAgent": "" },
                    "evidence": { "console": [], "network": [], "steps": [] }
                }),
            ),
            row(
                "issueMedia",
                &shot,
                1793927225002.0,
                json!({
                    "workspaceId": s.ws, "issueId": s.issue, "storageId": s.file, "createdBy": me, "name": "lau-3-page.png",
                    "contentType": "image/png", "size": 5, "role": "page"
                }),
            ),
        ]);
    });
    let report = import(&store, &t.file(&lines), "verify@atlas.test").unwrap();
    assert_eq!(report.tables["sites"], count(1, 1, 0));
    assert_eq!(report.tables["pins"], count(1, 1, 0));
    assert_eq!(report.tables["issueMedia"], count(1, 0, 1));
    store
        .read(|r| {
            assert_eq!(r.get(Table::Sites, &site)?.unwrap()["name"], json!("App"));
            assert_eq!(r.get(Table::Pins, &pin)?.unwrap()["siteId"], json!(site));
            assert!(r.get(Table::IssueMedia, &shot)?.is_none());
            Ok(())
        })
        .unwrap();

    let t = Temp::new("dev-mode-connections");
    let connection = new_id(Table::SiteConnections);
    let lines = s.edited(|l| {
        l[0]["tables"].as_array_mut().unwrap().push(json!("siteConnections"));
        l.push(row(
            "siteConnections",
            &connection,
            1793927225003.0,
            json!({ "workspaceId": s.ws, "siteId": site, "memberId": me, "origin": "https://app.example.com", "expiresAt": 1 }),
        ));
    });
    let refused = format!("{:#}", import(&t.store(), &t.file(&lines), "verify@atlas.test").unwrap_err());
    assert!(refused.contains("siteConnections is a table a workspace export never carries"), "{refused}");
}

/// A core table says it names a workspace (`in_workspace`) exactly when the hosted schema gives its rows a
/// `workspaceId` (TS: hub/convex/schema.ts). Import refuses a row of such a table without one, and live reads
/// pin to it, so a table ported with the wrong answer could not move in (boardOps).
#[test]
fn in_workspace_follows_the_hosted_schema() {
    let named: HashMap<String, bool> = serde_json::from_str(include_str!("fixtures/workspace-fields.json")).unwrap();
    assert!(named.len() > 70, "read {} tables from workspace-fields.json", named.len());
    let wrong: Vec<&str> = Table::ALL
        .into_iter()
        .filter(|t| named.get(t.name()).is_some_and(|has| *has != t.in_workspace()))
        .map(Table::name)
        .collect();
    assert!(wrong.is_empty(), "in_workspace disagrees with workspace-fields.json for {wrong:?}");
}

/// A form lands in its table with its own actor. One whose actor is a person, of another workspace, named
/// for another form or shared with another form is refused, so deleting it can never mark a person removed.
#[test]
fn a_form_moves_in_only_with_an_actor_of_its_own() {
    let s = sample();
    let database = new_id(Table::Databases);
    let me = member_of(&s, ME_MEMBER);
    let actor = |id: &str, name: &str| {
        row(
            "members",
            id,
            1793927225002.0,
            json!({ "workspaceId": s.ws, "name": name, "kind": "agent", "role": "member" }),
        )
    };
    let form = |id: &str, name: &str, actor: &str| {
        row(
            "databaseForms",
            id,
            1793927225003.0,
            json!({
                "workspaceId": s.ws, "databaseId": database, "name": name, "fields": [], "defaults": {},
                "thankYou": "Thanks", "enabled": true, "actorId": actor, "publishedBy": me
            }),
        )
    };
    let with = |rows: Vec<Value>| {
        s.edited(|l| {
            l[0]["tables"].as_array_mut().unwrap().extend([json!("databases"), json!("databaseForms")]);
            l.push(row(
                "databases",
                &database,
                1793927225000.0,
                json!({
                    "workspaceId":s.ws,"projectId":s.project,"name":"Leads","description":"",
                    "properties":[{"id":"title","name":"Name","type":"title"}],
                    "rowCount":0,"nextSequence":1,"createdBy":me,"archived":false
                }),
            ));
            l.extend(rows);
        })
    };
    let (own, other) = (new_id(Table::Members), new_id(Table::Members));
    let (contact, newsletter) = (new_id(Table::DatabaseForms), new_id(Table::DatabaseForms));
    let refused = |rows: Vec<Value>| {
        let t = Temp::new("form-actor-refused");
        format!("{:#}", import(&t.store(), &t.file(&with(rows)), "verify@atlas.test").unwrap_err())
    };
    let e = refused(vec![form(&contact, "Contact", &me)]);
    assert!(e.contains(&format!("databaseForms {contact}: its actor {me} is not an agent")), "{e}");
    let elsewhere = new_id(Table::Members);
    let e = refused(vec![form(&contact, "Contact", &elsewhere)]);
    assert!(e.contains(&format!("points at {elsewhere}, which is not in the export")), "{e}");
    let e = refused(vec![actor(&own, "Form: Newsletter"), form(&contact, "Contact", &own)]);
    assert!(e.contains(&format!("databaseForms {contact}: its actor {own} is not named Form: Contact")), "{e}");
    let e = refused(vec![
        actor(&own, "Form: Contact"),
        form(&contact, "Contact", &own),
        form(&newsletter, "Contact", &own),
    ]);
    assert!(e.contains(&format!("is the actor of databaseForms {contact} too")), "{e}");
    let mut stranger = actor(&own, "Form: Contact");
    stranger["doc"]["workspaceId"] = json!(new_id(Table::Workspaces));
    let e = refused(vec![stranger, form(&contact, "Contact", &own)]);
    assert!(e.contains("is not of workspace"), "{e}");

    let t = Temp::new("form-actor");
    let store = t.store();
    let lines = with(vec![
        actor(&own, "Form: Contact"),
        actor(&other, "Form: Newsletter"),
        form(&contact, "Contact", &own),
        form(&newsletter, "Newsletter", &other),
    ]);
    let report = import(&store, &t.file(&lines), "verify@atlas.test").unwrap();
    assert_eq!(report.tables["databaseForms"], count(2, 2, 0));
    let stored = store.read(|r| r.get(Table::DatabaseForms, &contact)).unwrap().unwrap();
    assert_eq!(stored["actorId"], json!(own));
}

// TS: purge.ts:507-511 leftOut: registrations have no workspace/person parent. Recognising the
// native table must reject new exported registrations without promoting or deleting old opaque rows.
#[test]
fn mcp_clients_are_excluded_and_existing_opaque_registrations_stay_inert() {
    assert!(!carried(Table::McpClients));
    assert!(table_of("mcpClients").unwrap_err().to_string().contains("a workspace export never carries"));
    assert!(place("mcpClients", json!({ "clientId": "exported" }).as_object().unwrap()).is_err());
    let t = Temp::new("mcp-clients-excluded");
    let s = sample();
    let container = new_id(Table::Workspaces);
    let client = new_id(Table::McpClients);
    let opaque = json!({ "clientId": "opaque", "name": "Stored only", "redirectUris": [], "createdAt": 7 }).to_string();
    let store = t.store();
    store
        .write(|w| {
            w.conn().execute(
                "insert into importedRows (id,tbl,created,doc,workspaceId) values (?1,'mcpClients',8,?2,?3)",
                (&client, &opaque, &container),
            )?;
            Ok(())
        })
        .unwrap();
    for with_row in [false, true] {
        let lines = s.edited(|l| {
            l[0]["tables"].as_array_mut().unwrap().push(json!("mcpClients"));
            if with_row {
                l.push(row(
                    "mcpClients",
                    &new_id(Table::McpClients),
                    9.0,
                    json!({ "clientId": "exported", "name": "Never activate", "redirectUris": [], "createdAt": 9 }),
                ));
            }
        });
        let err = import(&store, &t.file(&lines), "verify@atlas.test").unwrap_err();
        assert!(format!("{err:#}").contains("a table a workspace export never carries"), "{err:#}");
        assert_eq!(ops(&store), 0);
        assert_eq!(store.read(|r| r.count(Table::McpClients, &[])).unwrap(), 0);
    }
    import(&store, &t.file(&s.lines), "verify@atlas.test").unwrap();
    drop(store);
    let reopened = t.store();
    assert_eq!(reopened.read(|r| r.count(Table::McpClients, &[])).unwrap(), 0);
    let kept: (String, f64, String) = reopened
        .read(|r| {
            Ok(r.conn().query_row(
                "select doc,created,workspaceId from importedRows where id=?1 and tbl='mcpClients'",
                [&client],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )?)
        })
        .unwrap();
    assert_eq!(kept, (opaque, 8.0, container));
}

/// A database import's job and its chunks are the device's own work, never a workspace's rows.
#[test]
fn database_imports_never_come_from_an_export() {
    for table in [Table::DatabaseImports, Table::DatabaseImportChunks] {
        assert!(!carried(table));
        assert!(table.is_local());
        assert!(table_of(table.name()).unwrap_err().to_string().contains("device-local"));
        assert!(place(table.name(), &Map::new()).is_err());
    }
}

/// Complete synthetic moving-in rows, explicitly shaped from the official descriptors. Negative
/// tests edit these completed controls; the importer never supplies missing fields.
fn complete_sample() -> Sample {
    let mut s = sample();
    let snapshot = row_schema::snapshot();
    let tables = snapshot["tables"].as_object().unwrap();
    let mut ids: BTreeMap<String, String> = tables.keys().map(|t| (t.clone(), other_id(t))).collect();
    for l in &s.lines {
        if let (Some(table), Some(id)) = (l["table"].as_str(), l["id"].as_str()) {
            ids.insert(table.to_owned(), id.to_owned());
        }
    }
    let id = |t: &str| ids[t].clone();
    let me = member_of(&s, ME_MEMBER);
    let actor = new_id(Table::Members);
    let mut extra = Vec::new();
    for table in tables.keys().filter(|t| !s.lines.iter().any(|l| l["table"] == t.as_str())) {
        let doc = match table.as_str() {
            "boards" => {
                json!({ "workspaceId": s.ws, "name": "Map", "theme": "unparsed", "board": "opaque board \\u0000", "snapshotAt": 0, "createdBy": me, "updatedBy": me, "updatedAt": 0, "archived": false })
            }
            "boardOps" => {
                json!({ "boardId": id("boards"), "hid": "h", "by": me, "label": "Op", "op": "unparsed", "inv": "also unparsed" })
            }
            "boardComments" => {
                json!({ "workspaceId": s.ws, "boardId": id("boards"), "cardId": "c", "body": "Comment", "by": me })
            }
            "boardMedia" => json!({ "boardId": id("boards"), "name": "image.png", "storageId": s.file }),
            "channels" => json!({ "workspaceId": s.ws, "name": "general" }),
            "changelogEntries" => {
                json!({ "workspaceId": s.ws, "projectId": s.project, "repoId": 1, "repo": "krnl/krnl-os", "releaseId": 2, "tag": "v1", "name": "Release", "notes": "", "url": "https://example.test", "prerelease": false, "publishedAt": 0, "issueIds": [s.issue] })
            }
            "databaseChanges" => {
                json!({ "workspaceId": s.ws, "databaseId": id("databases"), "rowId": id("databaseRows"), "propertyId": "title", "before": null, "after": {"encoded": [{"$integer":"/////////38="}, {"$bytes":"AP8R"}, {"$float":"AAAAAAAAAIA="}]}, "by": me, "at": {"$float":"AAAAAAAA8H8="}, "batchId": "b" })
            }
            "databaseComments" => {
                json!({ "workspaceId": s.ws, "databaseId": id("databases"), "rowId": id("databaseRows"), "body": "Comment", "by": me })
            }
            "databaseForms" => {
                json!({ "workspaceId": s.ws, "databaseId": id("databases"), "name": "Contact", "fields": [{"propertyId":"title","label":"Name","help":"","required":true}], "defaults": {"$bytes":"AP8R"}, "thankYou": "Thanks", "enabled": true, "actorId": actor })
            }
            "databaseRelationEdges" => {
                json!({ "sourceId": id("databaseRows"), "propertyId": "relation", "targetId": id("databaseRows"), "databaseId": id("databases") })
            }
            "databaseRows" => database_row_doc(&s, &id("databases"), json!({"title":"Row"})),
            "databaseTemplates" => {
                json!({ "workspaceId": s.ws, "databaseId": id("databases"), "name": "Template", "values": null, "order": 0 })
            }
            "databaseViews" => {
                json!({ "workspaceId": s.ws, "databaseId": id("databases"), "name": "Table", "type": "table", "config": {}, "order": 0 })
            }
            "databases" => {
                let mut doc = database_doc(&s, "Records");
                doc["properties"] = json!([{ "id": "title", "name": "Name", "type": "title" }]);
                doc["timeRefreshAt"] = json!(123);
                doc
            }
            "docs" => {
                json!({ "workspaceId": s.ws, "title": "Page \\u0000", "markdown": "Text", "createdBy": me, "updatedBy": me, "updatedAt": 0, "archived": false, "sourceId": "source", "blocks": {"nested":[{"$float":"AAAAAAAA+H8="}]} })
            }
            "docRevisions" => {
                json!({ "workspaceId": s.ws, "docId": id("docs"), "revision": 1, "createdBy": me, "createdAt": 0 })
            }
            "docLinks" => json!({ "workspaceId": s.ws, "fromId": id("docs"), "toId": id("docs") }),
            "docMedia" => {
                json!({ "workspaceId": s.ws, "docId": id("docs"), "storageId": s.file, "createdBy": me, "name": "file", "contentType": "text/plain", "size": 5 })
            }
            "folders" => json!({ "workspaceId": s.ws, "projectId": s.project, "name": "Folder", "order": 0 }),
            "githubInstallations" => {
                json!({ "workspaceId": s.ws, "installationId": 1, "account": "krnl", "accountType": "Organisation", "addedBy": me })
            }
            "githubLinks" => {
                json!({ "workspaceId": s.ws, "projectId": s.project, "issueId": s.issue, "repoId": 1, "repo": "krnl/krnl-os", "kind": "pull", "title": "PR", "url": "https://example.test", "at": 0 })
            }
            "grants" => json!({ "workspaceId": s.ws, "memberId": me, "perms": permissions() }),
            "issueActivity" => json!({ "issueId": s.issue, "kind": "comment", "body": "Comment" }),
            "issueDescriptions" => {
                json!({ "issueId": s.issue, "revision": 1, "description": "Description", "authorId": me })
            }
            "issueMedia" => {
                json!({ "workspaceId": s.ws, "issueId": s.issue, "storageId": s.file, "createdBy": me, "name": "page.png", "contentType": "image/png", "size": 5, "role": "page" })
            }
            "issueMoves" => json!({ "workspaceId": s.ws, "projectId": s.project, "number": 2, "issueId": s.issue }),
            "messages" => {
                json!({ "workspaceId": s.ws, "channelId": id("channels"), "authorId": me, "body": "Note", "kind": "note", "mentions": [me] })
            }
            "pins" => {
                json!({ "workspaceId": s.ws, "projectId": s.project, "siteId": id("sites"), "issueId": s.issue, "createdBy": me, "origin": "https://example.test", "route": "/", "url": "https://example.test/", "target": { "tag": "button", "css": [], "rect": {"x":0,"y":0,"w":1,"h":1}, "point": {"x":0,"y":0}}, "page": { "title": "Page", "viewport": {"w":1,"h":1,"dpr":1}, "scrollY":0,"userAgent":"test"}, "evidence": {"console":[],"network":[],"steps":[]} })
            }
            "prosemirrorSync/snapshots" => json!({ "id": id("docs"), "version": 1, "content": "unparsed" }),
            "prosemirrorSync/deltas" => {
                json!({ "id": id("docs"), "version": 2, "clientId": {"$float":"AAAAAAAAAIA="}, "steps": ["unparsed"] })
            }
            "releaseFeeds" => feed_doc(&s, &s.repo),
            "retiredKeys" => json!({ "workspaceId": s.ws, "projectId": s.project, "key": "OLD" }),
            "reviews" => {
                json!({ "workspaceId": s.ws, "issueId": s.issue, "round": 1, "reviewer": "Terra", "verdict": "approve", "findings": [], "by": me, "at": 0 })
            }
            "roomCodes" => {
                json!({ "workspaceId": s.ws, "role": "member", "perms": permissions(), "createdBy": me, "uses": 0, "revoked": false })
            }
            "sites" => {
                json!({ "workspaceId": s.ws, "projectId": s.project, "name": "App", "origins": ["https://example.test"], "createdBy": me })
            }
            "whatsTrueLinks" => {
                json!({ "workspaceId": s.ws, "projectId": s.project, "origin": "https://example.test", "productId": "product", "name": "Facts", "slug": "facts", "enabledBy": me })
            }
            "workingRules" => {
                json!({ "workspaceId": s.ws, "text": "Rules", "revision": 1, "updatedBy": me, "updatedAt": 0 })
            }
            "_scheduled_functions" => json!({ "name": "inert", "args": [], "scheduledTime": 0 }),
            _ => panic!("missing explicit fixture for {table}"),
        };
        extra.push(row(table, &id(table), 1793927225000.5, doc));
    }
    extra.push(row(
        "members",
        &actor,
        1793927225000.5,
        json!({"workspaceId":s.ws,"kind":"agent","name":"Form: Contact","role":"member"}),
    ));
    s.lines = s.edited(|l| {
        l[0]["tables"] = json!(tables.keys().collect::<Vec<_>>());
        l.extend(extra);
    });
    s
}

#[test]
fn schema_complete_positive_export_preserves_all_destinations_and_values() {
    let t = Temp::new("schema-complete");
    let s = complete_sample();
    if let Ok(out) = std::env::var("KRNL_IMPORT_SCHEMA_CONTROL_OUT") {
        std::fs::write(out, serde_json::to_vec_pretty(&s.lines).unwrap()).unwrap();
    }
    let store = t.store();
    let report = import(&store, &t.file(&s.lines), "verify@atlas.test").unwrap();
    assert_eq!(report.tables.len(), 47);
    assert_eq!((report.rows(), report.files, report.bytes), (51, 1, 5));
    store
        .read(|r| {
            for line in s.lines.iter().filter(|l| l["kind"] == "row") {
                let (table, id) = (line["table"].as_str().unwrap(), line["id"].as_str().unwrap());
                let mut expected = line["doc"].clone();
                if table == "databases" {
                    expected.as_object_mut().unwrap().remove("timeRefreshAt");
                }
                match place(table, expected.as_object().unwrap())? {
                    Place::Store(t) => {
                        let mut doc = r.get(t, id)?.unwrap();
                        assert_eq!(doc.remove("_creationTime").unwrap().as_f64(), line["creationTime"].as_f64());
                        doc.remove("_id");
                        assert_eq!(Value::Object(doc), expected, "{table}");
                    }
                    Place::Kept => {
                        let (doc, created): (String, f64) = r.conn().query_row(
                            "select doc,created from importedRows where tbl=?1 and id=?2",
                            [table, id],
                            |r| Ok((r.get(0)?, r.get(1)?)),
                        )?;
                        assert_eq!(serde_json::from_str::<Value>(&doc)?, expected, "{table}");
                        assert_eq!(Some(created), line["creationTime"].as_f64());
                    }
                }
            }
            let bytes: Vec<u8> =
                r.conn().query_row("select content from importedFiles where id=?1", [&s.file], |r| r.get(0))?;
            assert_eq!(bytes, b"hello");
            assert_eq!(
                sign_in::bound_user(r, &format!("local|{}", store.device()))?,
                Binding::Bound { user_id: s.me.clone(), via: Via::Import }
            );
            Ok(())
        })
        .unwrap();
    let logged = store.ops_since(0, 10000).unwrap().0;
    let change = s.lines.iter().find(|l| l["table"] == "databaseChanges").unwrap();
    for field in ["before", "after", "at"] {
        assert!(logged.iter().any(|o| o.id == change["id"].as_str().unwrap()
            && o.field == field
            && o.value.as_ref() == Some(&change["doc"][field])));
    }
}

#[test]
fn schema_required_fields_and_representative_types_refuse_completed_controls() {
    let s = complete_sample();
    let snapshot = row_schema::snapshot();
    let t = Temp::new("schema-required");
    let store = t.store();
    let mut deletions = 0;
    let mut types = 0;
    for (table, info) in snapshot["tables"].as_object().unwrap() {
        let Some(fields) = info["documentType"]["value"].as_object() else { continue };
        let at = s.lines.iter().position(|l| l["table"] == table.as_str()).unwrap();
        let mut typed = false;
        for (field, definition) in fields {
            if definition["optional"] == true || never_carried(table, field) {
                continue;
            }
            let lines = s.edited(|l| {
                l[at]["doc"].as_object_mut().unwrap().remove(field);
            });
            let e = import(&store, &t.file(&lines), "verify@atlas.test").unwrap_err();
            let text = format!("{e:#}");
            assert!(text.contains(table), "{table}.{field}: {text}");
            // Ownership and simple parent errors deliberately keep their earlier precedence.
            assert!(
                text.contains(&format!("doc.{field}"))
                    || text.contains("is not of workspace")
                    || text.contains("names no workspace and no parent"),
                "{table}.{field}: {text}"
            );
            assert_eq!(ops(&store), 0);
            deletions += 1;
            if !typed && definition["fieldType"]["type"] != "any" && field != "workspaceId" {
                let wrong = if definition["fieldType"]["type"] == "id" {
                    json!(other_id(if definition["fieldType"]["tableName"] == "users" { "members" } else { "users" }))
                } else {
                    json!({"wrong":true})
                };
                let lines = s.edited(|l| {
                    l[at]["doc"][field] = wrong;
                });
                let e = format!("{:#}", import(&store, &t.file(&lines), "verify@atlas.test").unwrap_err());
                assert!(e.contains(&format!("doc.{field}")), "{table}.{field}: {e}");
                types += 1;
                typed = true;
            }
        }
    }
    assert!(deletions > 250, "{deletions}");
    assert_eq!(types, 45);
    println!("required deletions={deletions}, representative typed tables={types}");
}

#[test]
fn schema_fixed_omissions_and_header_cannot_change_requirements() {
    let s = complete_sample();
    let snapshot = row_schema::snapshot();
    let t = Temp::new("schema-omissions");
    let store = t.store();
    for (table, info) in snapshot["tables"].as_object().unwrap() {
        for field in info["omitted"].as_array().unwrap().iter().map(|v| v.as_str().unwrap()) {
            let lines = s.edited(|l| {
                l[0].as_object_mut().unwrap().remove("removed");
                l.iter_mut().find(|l| l["table"] == table.as_str()).unwrap()["doc"][field] =
                    json!("forbidden synthetic field");
            });
            let e = format!("{:#}", import(&store, &t.file(&lines), "verify@atlas.test").unwrap_err());
            assert!(e.contains(&format!("has {field}, which an export never carries")), "{table}: {e}");
        }
    }
    for (table, field) in [("docs", "title"), ("grants", "perms")] {
        let lines = s.edited(|l| {
            l[0]["removed"] = json!([{ "table": table, "fields": [field] }]);
            l.iter_mut().find(|l| l["table"] == table).unwrap()["doc"].as_object_mut().unwrap().remove(field);
        });
        let e = format!("{:#}", import(&store, &t.file(&lines), "verify@atlas.test").unwrap_err());
        assert!(e.contains(&format!("doc.{field}")), "{e}");
    }
    assert_eq!(ops(&store), 0);
}

#[test]
fn schema_nested_optional_any_and_encoded_controls() {
    let s = complete_sample();
    let t = Temp::new("schema-nested");
    let store = t.store();
    for level in ["chat", "issues", "docs", "boards", "agents"] {
        let lines = s.edited(|l| {
            l.iter_mut().find(|l| l["table"] == "grants").unwrap()["doc"]["perms"]
                .as_object_mut()
                .unwrap()
                .remove(level);
        });
        let e = format!("{:#}", import(&store, &t.file(&lines), "verify@atlas.test").unwrap_err());
        assert!(e.contains(&format!("doc.perms.{level}")), "{e}");
    }
    let cases = [
        ("grants", "perms", json!({"chat":"edit","issues":"edit","docs":"edit","boards":"edit"}), "doc.perms.agents"),
        (
            "grants",
            "perms",
            json!({"chat":"admin","issues":"edit","docs":"edit","boards":"edit","agents":"edit"}),
            "doc.perms.chat",
        ),
        ("databases", "properties", json!([{"id":"x","name":"X","type":"invented"}]), "doc.properties[0].type"),
        (
            "databaseForms",
            "fields",
            json!([{"propertyId":"title","label":"Name","help":"","required":"yes"}]),
            "doc.fields[0].required",
        ),
        ("messages", "mentions", json!([s.me]), "doc.mentions[0]"),
        ("docs", "tags", json!([7]), "doc.tags[0]"),
        ("docs", "sourceId", Value::Null, "doc.sourceId"),
        ("docs", "title", json!({"$integer":"AQAAAAAAAAA="}), "doc.title"),
        ("docs", "blocks", json!({"nested":[{"$float":"AA=="}]}), "doc.blocks.nested[0]"),
        (
            "pins",
            "target",
            json!({"tag":"button","css":[],"rect":{"x":0,"y":0,"w":1,"h":1,"extra":0},"point":{"x":0,"y":0}}),
            "doc.target.rect.extra",
        ),
        ("runs", "endedAt", json!("yesterday"), "doc.endedAt"),
        // A row kept aside as it came is checked all the same.
        ("apiKeys", "label", json!(7), "doc.label"),
        (
            "issues",
            "workQueue",
            json!({"dependsOn":[],"reviewerId":member_of(&s,ME_MEMBER),"budgetMinutes":30,"maxAttempts":1,"attempts":0,"revision":1,"state":"queued","extra":true}),
            "doc.workQueue.extra",
        ),
    ];
    for (table, field, value, path) in cases {
        let lines = s.edited(|l| {
            l.iter_mut().find(|l| l["table"] == table).unwrap()["doc"][field] = value;
        });
        let e = format!("{:#}", import(&store, &t.file(&lines), "verify@atlas.test").unwrap_err());
        assert!(e.contains(path), "{table}.{field}: {e}");
        assert_eq!(ops(&store), 0);
    }
    let conversion =
        json!({"propertyId":"title","batchId":"b","cursor":null,"target":{"id":"title","name":"Title","type":"text"}});
    let invalid = s.edited(|l| {
        let db = &mut l.iter_mut().find(|l| l["table"] == "databases").unwrap()["doc"];
        db["conversion"] = conversion.clone();
        db["conversion"]["cursor"] = json!(false);
    });
    let e = format!("{:#}", import(&store, &t.file(&invalid), "verify@atlas.test").unwrap_err());
    assert!(e.contains("doc.conversion.cursor"), "{e}");
    for cursor in [json!(null), json!("next")] {
        let t = Temp::new("schema-nullable");
        let lines = s.edited(|l| {
            let db = &mut l.iter_mut().find(|l| l["table"] == "databases").unwrap()["doc"];
            db["conversion"] = conversion.clone();
            db["conversion"]["cursor"] = cursor;
        });
        import(&t.store(), &t.file(&lines), "verify@atlas.test").unwrap();
    }
    for value in [json!(null), json!({}), json!(4), json!([false,"text",{"$bytes":"AP8R"}])] {
        let t = Temp::new("schema-any");
        let lines = s.edited(|l| {
            l.iter_mut().find(|l| l["table"] == "databaseTemplates").unwrap()["doc"]["values"] = value.clone();
        });
        let store = t.store();
        import(&store, &t.file(&lines), "verify@atlas.test").unwrap();
        let id = lines.iter().find(|l| l["table"] == "databaseTemplates").unwrap()["id"].as_str().unwrap();
        assert_eq!(store.read(|r| Ok(r.get(Table::DatabaseTemplates, id)?.unwrap()["values"].clone())).unwrap(), value);
    }
}

#[test]
fn schema_envelope_numbers_and_typed_references_are_checked_before_placement() {
    let s = complete_sample();
    let t = Temp::new("schema-ids");
    let store = t.store();
    for table in [
        "issues",
        "apiKeys",
        "githubRepos",
        "_storage",
        "_scheduled_functions",
        "prosemirrorSync/snapshots",
        "prosemirrorSync/deltas",
    ] {
        for bad in [new_id(Table::Users), "not-an-id".to_owned()] {
            let lines = s.edited(|l| {
                l.iter_mut().find(|l| l["table"] == table).unwrap()["id"] = json!(bad);
            });
            let e = format!("{:#}", import(&store, &t.file(&lines), "verify@atlas.test").unwrap_err());
            assert!(e.contains("envelope.id: expected an ID for"), "{table}: {e}");
        }
    }
    // A typed historical non-parent reference only needs its table number, not a current target.
    let dangling = new_id(Table::Runs);
    let lines = s.edited(|l| {
        l[ENDED_RUN]["doc"]["afterRunId"] = json!(dangling);
    });
    import(&store, &t.file(&lines), "verify@atlas.test").unwrap();
}

/// Each key the hosted app reads with `.unique()`, which throws on a second row, is refused twice in one
/// file, even when the second is a removed member, and admitted once the key differs.
// TS: lib/access.ts:87 memberOf, :353,359 grantedPerms; workingRules.ts:39 rulesOf; knowledge.ts:1159;
// docs.ts:348; databases.ts:289; boards.ts:329; github.ts:204; releaseFeeds.ts:122 (each a `.unique()`).
#[test]
fn schema_unique_identities_refuse_duplicates_and_admit_different_keys() {
    let s = complete_sample();
    let tables = [
        "members",
        "grants",
        "workingRules",
        "docs",
        "docRevisions",
        "docMedia",
        "boardMedia",
        "githubInstallations",
        "releaseFeeds",
    ];
    let refused = Temp::new("schema-identities");
    let store = refused.store();
    for table in tables {
        let original = if table == "members" {
            s.lines[BEA_MEMBER].clone()
        } else {
            s.lines.iter().find(|l| l["table"] == table).unwrap().clone()
        };
        let mut duplicate = original.clone();
        duplicate["id"] = json!(other_id(table));
        if table == "members" {
            duplicate["doc"]["removed"] = json!(true);
        }
        let lines = s.edited(|l| l.push(duplicate.clone()));
        let e = format!("{:#}", import(&store, &refused.file(&lines), "verify@atlas.test").unwrap_err());
        assert!(e.contains(&format!("{table} ")) && e.contains("repeats identity"), "{table}: {e}");
        assert_eq!(ops(&store), 0);
        let second_board = other_id("boards");
        let second_repo = other_id("githubRepos");
        let mut support = Vec::new();
        match table {
            "members" => {
                duplicate["doc"].as_object_mut().unwrap().remove("userId");
                duplicate["doc"]["kind"] = json!("agent");
            }
            "grants" | "workingRules" => duplicate["doc"]["projectId"] = json!(s.project),
            "docs" => duplicate["doc"]["sourceId"] = json!("different source"),
            "docRevisions" => duplicate["doc"]["revision"] = json!(2),
            "docMedia" => duplicate["doc"]["storageId"] = json!(other_id("_storage")),
            "boardMedia" => {
                let mut board = s.lines.iter().find(|l| l["table"] == "boards").unwrap().clone();
                board["id"] = json!(second_board);
                support.push(board);
                duplicate["doc"]["boardId"] = json!(second_board);
            }
            "githubInstallations" => duplicate["doc"]["installationId"] = json!(2),
            "releaseFeeds" => {
                let mut repo = s.lines[REPO_ROW].clone();
                repo["id"] = json!(second_repo);
                repo["doc"]["repoId"] = json!(2);
                support.push(repo);
                duplicate["doc"]["githubRepoId"] = json!(second_repo);
            }
            _ => unreachable!(),
        }
        let positive = Temp::new("schema-identity-scope");
        let lines = s.edited(|l| {
            l.extend(support);
            l.push(duplicate);
        });
        import(&positive.store(), &positive.file(&lines), "verify@atlas.test")
            .unwrap_or_else(|e| panic!("{table}: {e:#}"));
    }
}

/// Keys the hosted app reads with `.first()` or `.take()` may repeat in a file, as they may there, and
/// so may rows without the key (an agent member has no person, a page made in the app no source). Numbers
/// in a key compare as JSONB does: 1, 1.0 and 1e3 are integers, and two large integers stay two.
// TS: boards.ts:251 and whatsTrue.ts:46 (.first()), lib/databaseRelations.ts:183-186 (.take(201)),
// lib/issueKeys.ts:10,15 (.first()), github.ts:70-74 (a project's repositories, .take()), github.ts:1152-1156
// (a release's changelog entries, takeVisible 50); hub/server/engine/sql.ts:172-183 compare.
#[test]
fn schema_identity_exceptions_and_numeric_jsonb_equivalence() {
    let s = complete_sample();
    let lines = s.edited(|l| {
        for table in [
            "members",
            "docs",
            "docLinks",
            "projects",
            "reviews",
            "roomCodes",
            "apiKeys",
            "databaseRows",
            "grants",
            "users",
            "boardOps",
            "githubRepos",
            "whatsTrueLinks",
            "databaseRelationEdges",
            "changelogEntries",
            "issues",
            "issueMoves",
        ] {
            let mut duplicate = l.iter().find(|l| l["table"] == table).unwrap().clone();
            duplicate["id"] = json!(other_id(table));
            match table {
                "members" => {
                    duplicate["doc"].as_object_mut().unwrap().remove("userId");
                    duplicate["doc"]["kind"] = json!("agent");
                }
                "docs" => {
                    duplicate["doc"].as_object_mut().unwrap().remove("sourceId");
                    l.iter_mut().find(|l| l["table"] == "docs").unwrap()["doc"]
                        .as_object_mut()
                        .unwrap()
                        .remove("sourceId");
                }
                "grants" => {
                    duplicate["doc"]["memberId"] = json!(member_of(&s, BEA_MEMBER));
                    duplicate["doc"]["projectId"] = json!(s.project);
                    l.iter_mut().find(|l| l["table"] == "grants").unwrap()["doc"]["projectId"] = json!(s.project);
                }
                "users" => {
                    duplicate["doc"] = l[BEA_USER]["doc"].clone();
                }
                _ => {}
            }
            l.push(duplicate);
        }
    });
    let t = Temp::new("schema-exceptions");
    import(&t.store(), &t.file(&lines), "verify@atlas.test").unwrap();
    let refused = Temp::new("schema-numeric-equal");
    let store = refused.store();
    for (one, two) in
        [(json!(1), json!(1.0)), (json!(1000), serde_json::from_str("1e3").unwrap()), (json!(0), json!(-0.0))]
    {
        let lines = s.edited(|l| {
            let original = l.iter_mut().find(|l| l["table"] == "githubInstallations").unwrap();
            original["doc"]["installationId"] = one;
            let mut duplicate = original.clone();
            duplicate["id"] = json!(other_id("githubInstallations"));
            duplicate["doc"]["installationId"] = two;
            l.push(duplicate);
        });
        let e = format!("{:#}", import(&store, &refused.file(&lines), "verify@atlas.test").unwrap_err());
        assert!(e.contains("repeats identity"), "{e}");
    }
    let lines = s.edited(|l| {
        let original = l.iter_mut().find(|l| l["table"] == "githubInstallations").unwrap();
        original["doc"]["installationId"] = json!(9007199254740992_u64);
        let mut duplicate = original.clone();
        duplicate["id"] = json!(other_id("githubInstallations"));
        duplicate["doc"]["installationId"] = json!(9007199254740993_u64);
        l.push(duplicate);
    });
    let t = Temp::new("schema-large-distinct");
    import(&t.store(), &t.file(&lines), "verify@atlas.test").unwrap();
}

#[test]
fn schema_unknown_rows_remain_opaque_and_inert() {
    let s = sample();
    let unknown = other_id("signIns");
    let raw = json!({"workspaceId":s.ws,"opaque":{"$notAnEncodedValue":true},"anything":null});
    let lines = s.edited(|l| {
        // An uncarried, non-native registry name also keeps the old opaque policy.
        l[0]["tables"].as_array_mut().unwrap().extend([json!("futureTable"), json!("signIns")]);
        l.push(row("futureTable", "opaque-row-id", 123.5, raw.clone()));
        l.push(row("signIns", &unknown, 124.5, raw.clone()));
    });
    let t = Temp::new("schema-opaque");
    let store = t.store();
    let report = import(&store, &t.file(&lines), "verify@atlas.test").unwrap();
    for (table, id) in [("futureTable", "opaque-row-id"), ("signIns", unknown.as_str())] {
        assert_eq!(report.tables[table], count(1, 0, 1));
        let text: String = store
            .read(|r| Ok(r.conn().query_row("select doc from importedRows where id=?1", [id], |r| r.get(0))?))
            .unwrap();
        assert_eq!(serde_json::from_str::<Value>(&text).unwrap(), raw);
    }
}

/// A row refused once the rest of the file is in (rows applied, rows kept aside, a file's bytes stored)
/// leaves none of it behind, and the file without that row then moves in.
#[test]
fn schema_late_refusal_leaves_nothing_staged() {
    let s = complete_sample();
    let t = Temp::new("schema-late-refusal");
    let store = t.store();
    let lines = s.edited(|l| {
        let mut late = l.iter().find(|l| l["table"] == "docs").unwrap().clone();
        late["id"] = json!(other_id("docs"));
        late["doc"].as_object_mut().unwrap().remove("title");
        late["doc"].as_object_mut().unwrap().remove("sourceId");
        l.push(late);
    });
    let e = format!("{:#}", import(&store, &t.file(&lines), "verify@atlas.test").unwrap_err());
    assert!(e.contains("doc.title: expected required field"), "{e}");
    for table in ["ops", "importedRows", "importedFiles", "deviceSignIns", "workspaces", "docs", "members"] {
        assert_eq!(sql_count(&store, &format!("select count(*) from {table}")), 0, "{table}");
    }
    assert_eq!(import(&store, &t.file(&s.lines), "verify@atlas.test").unwrap().rows(), 51);
}

/// A GitHub installation is connected to one workspace whichever it is, so one already here counts: in its
/// table, or kept aside by an import from before the core had it. Only its installationId is read, and that row
/// stays as it was. A page's claim on a file needs no such read, as the file itself must be new here: one an
/// earlier import brought stops the import.
// TS: github.ts:201-206 (by_installationId .unique(), "already connected to another workspace").
#[test]
fn schema_installations_count_earlier_imports_and_a_claimed_file_must_be_new() {
    let s = complete_sample();
    let t = Temp::new("schema-earlier-installation");
    let store = t.store();
    let id = other_id("githubInstallations");
    // Deliberately old, incomplete data: only the key is read, and the row is not checked again.
    let old = json!({ "installationId": 1, "legacy": true }).to_string();
    let (workspace, kept_ws) = (other_id("workspaces"), other_id("workspaces"));
    let here = store
        .write(|w| {
            w.conn().execute(
                "insert into importedRows (id,tbl,created,doc,workspaceId) values (?1,'githubInstallations',1,?2,?3)",
                params![id, old, kept_ws],
            )?;
            let fields = json!({ "workspaceId": workspace, "installationId": 3 }).as_object().unwrap().clone();
            w.insert(Table::GithubInstallations, fields)
        })
        .unwrap();
    let before = ops(&store);
    let e = format!("{:#}", import(&store, &t.file(&s.lines), "verify@atlas.test").unwrap_err());
    assert!(e.contains(&format!("repeats identity (installationId) of row {id}")), "{e}");
    assert_eq!(ops(&store), before);
    let numbered = |n: u64| {
        s.edited(|l| {
            l.iter_mut().find(|l| l["table"] == "githubInstallations").unwrap()["doc"]["installationId"] = json!(n);
        })
    };
    let e = format!("{:#}", import(&store, &t.file(&numbered(3)), "verify@atlas.test").unwrap_err());
    assert!(e.contains(&format!("repeats identity (installationId) of row {here}")), "{e}");
    import(&store, &t.file(&numbered(2)), "verify@atlas.test").unwrap();
    let kept: String = store
        .read(|r| Ok(r.conn().query_row("select doc from importedRows where id=?1", [&id], |r| r.get(0))?))
        .unwrap();
    assert_eq!(kept, old);

    let t = Temp::new("schema-claimed-file");
    let store = t.store();
    let file = other_id("_storage");
    store
        .write(|w| {
            let workspace = other_id("workspaces");
            w.conn().execute(
                "insert into importedRows (id,tbl,created,doc,workspaceId) values (?1,'_storage',1,'{}',?2)",
                params![file, workspace],
            )?;
            w.conn().execute(
                "insert into importedFiles (id,workspaceId,contentType,size,sha256,content) values (?1,?2,'text/plain',0,'',x'')",
                params![file, workspace],
            )?;
            Ok(())
        })
        .unwrap();
    let lines =
        s.edited(|l| l.iter_mut().find(|l| l["table"] == "docMedia").unwrap()["doc"]["storageId"] = json!(file));
    let e = format!("{:#}", import(&store, &t.file(&lines), "verify@atlas.test").unwrap_err());
    assert!(e.contains(&format!("points at {file}, which is in this database already")), "{e}");
    assert_eq!(ops(&store), 0);
}

/// An export names the validators its rows were made under. One made under others, by another version
/// of KRNL OS, is refused before any row is read. One that names none (from an older exporter) is
/// checked row by row, and a field this app does not know may then be one a newer hosted app added.
#[test]
fn an_export_made_under_other_validators_is_refused_before_any_row() {
    let s = complete_sample();
    let t = Temp::new("schema-digest");
    let store = t.store();
    let newer = "This export was made by a different version of KRNL OS than this app. Update the app, export \
                 again, and import again.";
    for digest in [json!("0".repeat(64)), Value::Null, json!(7)] {
        let lines = s.edited(|l| l[0]["schemaDigest"] = digest);
        let e = format!("{:#}", import(&store, &t.file(&lines), "verify@atlas.test").unwrap_err());
        assert!(e.contains("line 1 of ") && e.ends_with(newer), "{e}");
        for table in ["ops", "importedRows", "importedFiles", "deviceSignIns"] {
            assert_eq!(sql_count(&store, &format!("select count(*) from {table}")), 0, "{table}");
        }
    }
    // Under this app's validators, a field it does not know is a wrong row.
    let unknown = |l: &mut Vec<Value>| l[WORKSPACE]["doc"]["addedLater"] = json!(true);
    let e = format!("{:#}", import(&store, &t.file(&s.edited(unknown)), "verify@atlas.test").unwrap_err());
    assert!(e.ends_with(&format!("workspaces {}: doc.addedLater: expected no undeclared field", s.ws)), "{e}");
    let without = |l: &mut Vec<Value>| {
        l[0].as_object_mut().unwrap().remove("schemaDigest");
    };
    let older = s.edited(|l| {
        without(l);
        unknown(l);
    });
    let e = format!("{:#}", import(&store, &t.file(&older), "verify@atlas.test").unwrap_err());
    let may_be_newer = "The export may be newer than this app: update the app, export again, and import again.";
    assert!(e.contains("doc.addedLater: expected no undeclared field. ") && e.ends_with(may_be_newer), "{e}");
    // At any depth.
    let older = s.edited(|l| {
        without(l);
        let pin = l.iter_mut().find(|l| l["table"] == "pins").unwrap();
        pin["doc"]["target"]["rect"]["z"] = json!(0);
    });
    let e = format!("{:#}", import(&store, &t.file(&older), "verify@atlas.test").unwrap_err());
    assert!(e.contains("doc.target.rect.z: expected no undeclared field. ") && e.ends_with(may_be_newer), "{e}");
    // A field missing or of the wrong type is not one a newer app added.
    let older = s.edited(|l| {
        without(l);
        l[WORKSPACE]["doc"]["color"] = json!(7);
    });
    let e = format!("{:#}", import(&store, &t.file(&older), "verify@atlas.test").unwrap_err());
    assert!(e.ends_with("doc.color: expected string"), "{e}");
    assert_eq!(ops(&store), 0);
    // Rows this app reads move in, whichever exporter wrote them.
    import(&store, &t.file(&s.edited(without)), "verify@atlas.test").unwrap();
}

#[test]
fn an_export_from_before_github_import_source_still_imports() {
    let t = Temp::new("schema-before-import-source");
    let s = complete_sample();
    let lines = s.edited(|l| {
        l[0]["schemaDigest"] = json!("85e6fb68ad01d43faa937de3214b7fc6d2058f861d83378233f553beb51d022a");
    });
    let report = import(&t.store(), &t.file(&lines), "verify@atlas.test").unwrap();
    assert_eq!(report.tables["githubLinks"], count(1, 1, 0));
}

#[test]
fn an_export_from_before_outstanding_holds_still_imports_and_an_unknown_one_is_refused() {
    let t = Temp::new("schema-before-outstanding-hold");
    let s = complete_sample();
    let lines = s.edited(|l| {
        l[0]["schemaDigest"] = json!("12a009ff0345bb90cf236e802fedc15c07e6a35ad31ac07c9e8d5b774e36a601");
    });
    let report = import(&t.store(), &t.file(&lines), "verify@atlas.test").unwrap();
    assert_eq!(report.tables["githubLinks"], count(1, 1, 0));

    let t = Temp::new("schema-unknown-digest");
    let lines = s.edited(|l| {
        l[0]["schemaDigest"] = json!("12a009ff0345bb90cf236e802fedc15c07e6a35ad31ac07c9e8d5b774e36a602");
    });
    let refused = import(&t.store(), &t.file(&lines), "verify@atlas.test").unwrap_err();
    assert!(format!("{refused:#}").contains("different version of KRNL OS"), "{refused:#}");
}

/// JSON with each object's keys sorted, as krnl/tools/export/schema-digest.mts writes it.
fn canonical(v: &Value) -> String {
    match v {
        Value::Array(items) => format!("[{}]", items.iter().map(canonical).collect::<Vec<_>>().join(",")),
        Value::Object(fields) => {
            let mut keys: Vec<&String> = fields.keys().collect();
            keys.sort();
            let fields: Vec<String> =
                keys.into_iter().map(|k| format!("{}:{}", Value::from(k.as_str()), canonical(&fields[k]))).collect();
            format!("{{{}}}", fields.join(","))
        }
        other => other.to_string(),
    }
}

/// The frozen fixtures describe the last hosted export format. They agree with this importer:
/// those files are as hashed (also checked by Repo policy on every PR); the registry's numbers are the core's;
/// the omitted fields are `never_carried`'s; the digest is of the validators the importer checks rows with;
/// and the SDK's and engine's own answers (row_schema_cases.json) are this decoder's and validator's.
#[test]
fn schema_snapshot_sources_registry_projection_and_official_oracles_do_not_drift() {
    let snapshot = row_schema::snapshot();
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../..");
    for (path, digest) in snapshot["sources"].as_object().unwrap() {
        let actual = format!("{:x}", Sha256::digest(std::fs::read(root.join(path)).unwrap()));
        assert_eq!(digest.as_str(), Some(actual.as_str()), "{path}: the frozen import fixture changed");
    }
    for t in Table::ALL {
        if let Some(number) = snapshot["numbers"][t.name()].as_u64() {
            assert_eq!(u64::from(t.number()), number, "{}", t.name());
        }
    }
    assert_eq!(snapshot["numbers"].as_object().unwrap().len(), 85);
    let tables = snapshot["tables"].as_object().unwrap();
    assert_eq!(tables.len(), 47);
    let mut carried = Map::new();
    for (table, info) in tables {
        let mut descriptor = info["documentType"].clone();
        if let Some(fields) = descriptor.get_mut("value").and_then(Value::as_object_mut) {
            for field in fields.keys() {
                assert_eq!(
                    never_carried(table, field),
                    info["omitted"].as_array().unwrap().contains(&json!(field)),
                    "{table}.{field}"
                );
            }
            fields.retain(|field, _| !never_carried(table, field));
        } else {
            assert!(matches!(table.as_str(), "_storage" | "_scheduled_functions"));
        }
        // An export never carries a scheduled job (export.mts `CARRIED`).
        if table != "_scheduled_functions" {
            carried.insert(table.clone(), descriptor);
        }
    }
    let digest = format!("{:x}", Sha256::digest(canonical(&Value::Object(carried))));
    assert_eq!(snapshot["digest"].as_str(), Some(digest.as_str()));
    let cases: Value = serde_json::from_str(include_str!("row_schema_cases.json")).unwrap();
    let at = row_schema::Path::Root("value");
    for c in cases.as_array().unwrap() {
        let decoded = row_schema::encoded(&c["encoded"], &at).is_ok();
        assert_eq!(decoded, c["decoded"].as_bool().unwrap(), "SDK {}", c["name"]);
        let accepted = decoded && row_schema::check(&c["validator"], &c["encoded"], &at).is_ok();
        assert_eq!(accepted, c["accepted"].as_bool().unwrap(), "engine {}", c["name"]);
    }
    assert!(row_schema::check(&json!({"type":"unknown"}), &json!(null), &at).is_err());
}

/// Snapshot live rows, raw ops, sign-in bindings, kept sidecars and actual file bytes.
fn import_state(store: &Store) -> Vec<(String, Vec<Vec<rusqlite::types::Value>>)> {
    store
        .read(|r| {
            let mut out = Vec::new();
            for table in [
                "workspaces",
                "users",
                "members",
                "projects",
                "issues",
                "runs",
                "grants",
                "importedRows",
                "importedFiles",
                "deviceSignIns",
                "ops",
            ] {
                let mut stmt = r.conn().prepare(&format!("select * from {table} order by 1, 2"))?;
                let columns = stmt.column_count();
                let rows = stmt
                    .query_map([], |row| (0..columns).map(|i| row.get(i)).collect::<rusqlite::Result<Vec<_>>>())?
                    .collect::<rusqlite::Result<Vec<_>>>()?;
                out.push((table.to_owned(), rows));
            }
            Ok(out)
        })
        .unwrap()
}

#[test]
fn nul_rows_refuse_hidden_foreign_grants_and_disguised_queue_work_with_full_rollback() {
    let t = Temp::new("nul-import-rollback");
    let store = t.store();
    let foreign = sample();
    import(&store, &t.file(&foreign.lines), "verify@atlas.test").unwrap();
    let foreign_member = member_of(&foreign, BEA_MEMBER);
    store
        .write(|w| {
            w.insert(
                Table::Grants,
                json!({"workspaceId":foreign.ws,"memberId":foreign_member,"perms":permissions()})
                    .as_object()
                    .unwrap()
                    .clone(),
            )
        })
        .unwrap();
    let before = import_state(&store);
    let s = sample();
    let staged_grant = new_id(Table::Grants);
    let issue = new_id(Table::Issues);
    let job = json!({"dependsOn":[],"reviewerId":member_of(&s,BEA_MEMBER),"budgetMinutes":30,
        "maxAttempts":1,"attempts":0,"revision":1,"state":"queued"});
    let mut hidden = foreign_member.clone();
    hidden.insert(5, '\0');
    let mut disguised = s.lines[ISSUE]["doc"].clone();
    disguised["workQueue"] = job.clone();
    disguised["workQueue"]["state"] = json!("que\u{0}ued");
    let cases = [
        row(
            "grants",
            &new_id(Table::Grants),
            1793927224500.0,
            json!({"workspaceId":s.ws,"memberId":hidden,"perms":permissions()}),
        ),
        row("issues", &issue, 1793927224500.0, disguised),
        row("issues", &issue, 1793927224500.0, json!({"workspaceId":s.ws,"meta":[{"k\u{0}ey":"x"}]})),
    ];
    for bad in cases {
        let lines = s.edited(|l| {
            l[0]["tables"].as_array_mut().unwrap().push(json!("grants"));
            l[ISSUE]["doc"]["workQueue"] = job.clone();
            l.push(row(
                "grants",
                &staged_grant,
                1793927224400.0,
                json!({"workspaceId":s.ws,"memberId":member_of(&s, BEA_MEMBER),"perms":permissions()}),
            ));
            // Last row, after live rows, a grant, ops, kept rows and file bytes.
            l.push(bad.clone());
        });
        // Prove these rows/bytes/ops were staged. Bindings are written only in finish, which is
        // not reached here; the snapshot checks only that existing bindings remain unchanged.
        let error = store
            .write(|w| {
                let mut run = Run::new(w, "test|staged".into(), "verify@atlas.test", 87, millis_now());
                for line in &lines[..lines.len() - 2] {
                    run.take(line.clone())?;
                }
                run.end_file()?;
                assert!(w.get(Table::Grants, &staged_grant)?.is_some());
                assert_eq!(w.get(Table::Issues, &s.issue)?.unwrap().get("workQueue"), None);
                let kept: String = w.conn().query_row(
                    "select doc from importedRows where id=?1 and tbl=?2",
                    [&s.issue, QUEUE_JOBS],
                    |r| r.get(0),
                )?;
                assert_eq!(serde_json::from_str::<Value>(&kept)?, json!({"workQueue":job}));
                let bytes: Vec<u8> =
                    w.conn().query_row("select content from importedFiles where id=?1", [&s.file], |r| r.get(0))?;
                assert_eq!(bytes, b"hello");
                assert!(w.moved_in_already(&s.issue)?);
                run.take(bad.clone())
            })
            .unwrap_err();
        assert!(error.to_string().contains("U+0000"), "{error:#}");
        assert_eq!(import_state(&store), before);
        let error = import(&store, &t.file(&lines), "verify@atlas.test").unwrap_err();
        assert!(format!("{error:#}").contains("U+0000"), "{error:#}");
        assert_eq!(import_state(&store), before, "no live, grant, queue, sidecar, byte or log leakage");
    }
}

#[test]
fn import_refuses_explicit_null_grants_and_preserves_literal_escape_text_and_binary_nuls() {
    let t = Temp::new("import-shape");
    let store = t.store();
    let s = sample();
    let grant = new_id(Table::Grants);
    let shape = json!({"workspaceId":s.ws,"memberId":member_of(&s,BEA_MEMBER),"perms":permissions()});
    let bytes = b"a\0b\0c";
    let digest = b64(&Sha256::digest(bytes));
    let lines = |grant_fields| {
        s.edited(|l| {
            l[0]["tables"].as_array_mut().unwrap().push(json!("grants"));
            l[ISSUE]["doc"]["title"] = json!(r"literal \u0000");
            l[REPO_ROW]["doc"]["fullName"] = json!(r"krnl/literal\u0000");
            l[STORAGE]["doc"]["sha256"] = json!(digest);
            l[FILE_LINE]["sha256"] = json!(digest);
            l[FILE_LINE + 1]["data"] = json!(b64(&bytes[..3]));
            l[FILE_LINE + 2]["data"] = json!(b64(&bytes[3..]));
            l.push(row("grants", &grant, 1793927224500.0, grant_fields));
        })
    };
    // TS: hub/convex/schema.ts:510 grants.projectId is an optional ID.
    let mut malformed = shape.clone();
    malformed["projectId"] = Value::Null;
    let error = import(&store, &t.file(&lines(malformed)), "verify@atlas.test").unwrap_err();
    assert!(format!("{error:#}").contains("doc.projectId: expected an ID for projects"), "{error:#}");
    import(&store, &t.file(&lines(shape.clone())), "verify@atlas.test").unwrap();
    store
        .read(|r| {
            let mut got = r.get(Table::Grants, &grant)?.unwrap();
            got.remove("_id");
            got.remove("_creationTime");
            assert_eq!(Value::Object(got), shape);
            assert_eq!(r.get(Table::Issues, &s.issue)?.unwrap().get("title"), Some(&json!(r"literal \u0000")));
            let content: Vec<u8> =
                r.conn().query_row("select content from importedFiles where id=?1", [&s.file], |r| r.get(0))?;
            assert_eq!(content, bytes);
            let repo = r.get(Table::GithubRepos, &s.repo)?.unwrap();
            assert_eq!(repo.get("fullName"), Some(&json!(r"krnl/literal\u0000")));
            Ok(())
        })
        .unwrap();
}

/// The hosted data can hold a row dated after the export was made (a clock that ran ahead). Refused,
/// the workspace could never move until that date; taken as it is, every row made here after would
/// sort as made in that future. Each such row moves in just after the export's own time instead, in
/// the order they were made.
#[test]
fn rows_dated_after_the_export_move_in_just_after_it_in_their_order() {
    let s = complete_sample();
    let exported = millis_of(EXPORTED).unwrap() as f64;
    let at = |l: &[Value], table: &str| l.iter().position(|l| l["table"] == table).unwrap();
    let lines = s.edited(|l| {
        // Bea's member comes after mine in the file but was made first.
        l[ME_MEMBER]["creationTime"] = json!(3_500_000_000_000.0);
        l[BEA_MEMBER]["creationTime"] = json!(3_000_000_000_000.0);
        // A little after the export, and a page (staged until the end of the import) years after it.
        l[ISSUE]["creationTime"] = json!(exported + 10_000.0);
        let docs = at(l, "docs");
        l[docs]["creationTime"] = json!(4_000_000_000_000.0);
        // A key, kept aside rather than landed in its table, between Bea and me.
        let key = at(l, "apiKeys");
        l[key]["creationTime"] = json!(3_200_000_000_000.0);
    });
    let docs = lines[at(&lines, "docs")]["id"].as_str().unwrap().to_owned();
    let t = Temp::new("future-rows");
    let store = t.store();
    let file = t.file(&lines);
    let report = import(&store, &file, "verify@atlas.test").unwrap();
    assert_eq!(report.future_dated, 5);
    assert!(report.to_string().contains("moved in just after its time, in their order: 5"), "{report}");
    let created = |table: Table, id: &str| -> f64 {
        store.read(|r| Ok(r.get(table, id)?.unwrap()["_creationTime"].as_f64().unwrap())).unwrap()
    };
    let (me, bea) = (member_of(&s, ME_MEMBER), member_of(&s, BEA_MEMBER));
    // In the order they were made, across tables: the issue, Bea, the key, me, the page.
    assert_eq!(created(Table::Issues, &s.issue), exported + FUTURE_STEP);
    assert_eq!(created(Table::Members, &bea), exported + 2.0 * FUTURE_STEP);
    let kept: f64 = sql_value(&store, &format!("select created from importedRows where id = '{}'", s.key));
    assert_eq!(kept, exported + 3.0 * FUTURE_STEP);
    assert_eq!(created(Table::Members, &me), exported + 4.0 * FUTURE_STEP);
    assert_eq!(created(Table::Docs, &docs), exported + 5.0 * FUTURE_STEP);
    // Rows made before the export keep their times to the fraction.
    assert_eq!(created(Table::Workspaces, &s.ws), 1793927223251.0);
    let order: Vec<String> = store
        .read(|r| {
            let mut q = r.conn().prepare("select id from members order by created, id")?;
            let ids = q.query_map([], |row| row.get(0))?.collect::<Result<Vec<String>, _>>()?;
            Ok(ids)
        })
        .unwrap();
    assert_eq!(&order[order.len() - 2..], [bea.clone(), me.clone()]);
    // No row of the file is left in the future, so none sets the floor of the times this database
    // gives out once it opens again (the largest it holds). Rows the import makes itself (this device's
    // sign-in) are of this computer's time.
    drop(store);
    let store = t.store();
    let file_ids: HashSet<&str> = lines.iter().filter_map(|l| l["id"].as_str()).collect();
    let latest = exported + 5.0 * FUTURE_STEP;
    for table in Table::ALL {
        let later: Vec<String> = store
            .read(|r| {
                let mut q = r.conn().prepare(&format!("select id from {} where created > ?1", table.name()))?;
                let ids = q.query_map([latest], |row| row.get(0))?.collect::<Result<Vec<String>, _>>()?;
                Ok(ids)
            })
            .unwrap();
        assert!(later.iter().all(|id| !file_ids.contains(id.as_str())), "{} {later:?}", table.name());
    }
    // Each clock reading the import stamped is its own.
    let hlcs: Vec<String> = store.ops_since(0, 100_000).unwrap().0.into_iter().map(|o| o.hlc).collect();
    assert_eq!(hlcs.iter().collect::<HashSet<_>>().len(), hlcs.len());
    // Each row held back lands with every field it would have had at its own time, in its table and in
    // the log of changes: the same file with no such row lands them the same, but for their times.
    let plain = Temp::new("future-rows-plain");
    let plain_store = plain.store();
    import(&plain_store, &plain.file(&s.lines), "verify@atlas.test").unwrap();
    let row = |store: &Store, table: Table, id: &str| {
        let mut doc = store.read(|r| Ok(r.get(table, id)?.unwrap())).unwrap();
        doc.remove("_creationTime");
        doc
    };
    let logged = |store: &Store, id: &str| {
        let ops = store.ops_since(0, 100_000).unwrap().0.into_iter();
        let mut fields: Vec<(String, String)> = ops
            .filter(|o| o.id == id && o.field != "_creationTime")
            .map(|o| (o.field, serde_json::to_string(&o.value).unwrap()))
            .collect();
        fields.sort();
        fields
    };
    for (table, id) in [(Table::Issues, &s.issue), (Table::Members, &bea), (Table::Members, &me), (Table::Docs, &docs)]
    {
        assert_eq!(row(&store, table, id), row(&plain_store, table, id), "{}", table.name());
        assert!(!logged(&store, id).is_empty(), "{}", table.name());
        assert_eq!(logged(&store, id), logged(&plain_store, id), "{}", table.name());
    }
    let kept_doc =
        |store: &Store| -> String { sql_value(store, &format!("select doc from importedRows where id = '{}'", s.key)) };
    assert_eq!(kept_doc(&store), kept_doc(&plain_store));

    // Every device that imports the file gives the same times.
    let other = Temp::new("future-rows-2");
    let again = other.store();
    let copy = other.0.path().join("copy.jsonl.gz");
    std::fs::copy(&file, &copy).unwrap();
    import(&again, &copy, "verify@atlas.test").unwrap();
    let stamps = |store: &Store| -> Vec<(String, String, Option<Value>)> {
        let rows = store.ops_since(0, 100_000).unwrap().0;
        rows.into_iter().filter(|o| o.field == "_creationTime").map(|o| (o.id, o.hlc, o.value)).collect()
    };
    assert!(stamps(&again)
        .iter()
        .any(|(id, _, value)| id == &bea && value == &Some(json!(exported + 2.0 * FUTURE_STEP))));
    assert_eq!(stamps(&store), stamps(&again));
}

fn hosted_sample() -> Sample {
    let mut s = sample();
    let actor = new_id(Table::Members);
    let db = new_id(Table::Databases);
    s.lines = s.edited(|lines| {
        lines[0]["hostedMove"] = json!(true);
        lines[0]["schemaDigest"] = row_schema::snapshot()["hostedDigest"].clone();
        lines[0]["tables"].as_array_mut().unwrap().extend([json!("databases"), json!("databaseForms")]);
        lines[2]["keyKind"] = json!("workspace");
        let key = &mut lines[2]["doc"];
        key["hint"] = json!("abcd");
        key["tokenHash"] = json!("a".repeat(64));
        key["scope"] = json!({"projects": [s.project], "level": "read", "expiresAt": 1});
        lines.push(row("databases", &db, 1.0, database_doc(&s, "Enquiries")));
        lines.push(row(
            "members",
            &actor,
            2.0,
            json!({
                "workspaceId": s.ws, "name": "Form: Contact", "kind": "agent", "role": "member"
            }),
        ));
        lines.push(row(
            "databaseForms",
            &new_id(Table::DatabaseForms),
            3.0,
            json!({
                "workspaceId": s.ws, "databaseId": db, "name": "Contact", "fields": [], "defaults": {},
                "thankYou": "Thanks", "enabled": true, "actorId": actor, "publishedBy": member_of(&s, ME_MEMBER),
                "tokenHash": "b".repeat(64)
            }),
        ));
    });
    s
}

#[test]
fn hosted_moves_require_a_fresh_database() {
    let s = hosted_sample();
    for table in [
        Table::Users,
        Table::Workspaces,
        Table::Members,
        Table::ApiKeys,
        Table::DatabaseForms,
        Table::Runs,
        Table::McpTokens,
        Table::SiteConnections,
    ] {
        let t = Temp::new("hosted-used");
        let store = t.store();
        store
            .write(|w| {
                let sql = format!("insert into {} (id, created, doc) values (?1, 1, ?2)", table.name());
                w.conn().execute(&sql, params![new_id(table), json!({"tokenHash": "c".repeat(64)}).to_string()])?;
                Ok(())
            })
            .unwrap();
        let err = import_hosted_move(&store, &t.file(&s.lines), "verify@atlas.test").unwrap_err();
        assert!(format!("{err:#}").contains("fresh database"), "{table:?}: {err:#}");
        assert_eq!(ops(&store), 0);
    }
}

#[test]
fn hosted_moves_leave_a_dead_page_link_as_it_was_written() {
    let (page, gone) = (new_id(Table::Docs), new_id(Table::Docs));
    let live = format!("https://os.krnl.studio/docs/{page}");
    let dead =
        [format!("https://os.krnl.studio/w/w/docs/{gone}"), format!("atlas://doc/{gone}"), "docs/setup.md".into()];
    let text = format!("[live]({live}) [deleted]({}) <{}> [typed]({})", dead[0], dead[1], dead[2]);
    let link = |url: &str| json!({"type":"link","href":url,"content":[]});
    let blocks = json!([{"type":"paragraph","content":[link(&live), link(&dead[0]), link(&dead[2])]}]);
    let s = hosted_sample();
    let with_page = |s: &Sample, parent: Option<&str>| {
        s.edited(|lines| {
            lines[0]["tables"].as_array_mut().unwrap().push(json!("docs"));
            let mut doc = json!({"workspaceId":s.ws,"title":"Page","markdown":text,"blocks":blocks,"updatedAt":0,
                "archived":false,"createdBy":member_of(s, ME_MEMBER),"updatedBy":member_of(s, ME_MEMBER)});
            if let Some(parent) = parent {
                doc["parentId"] = json!(parent);
            }
            lines.push(row("docs", &page, 1.0, doc));
        })
    };
    let t = Temp::new("hosted-dead-links");
    let store = t.store();
    // A page inside a page that is not there is damage, not a link somebody left behind.
    assert!(import_hosted_move(&store, &t.file(&with_page(&s, Some(&gone))), "verify@atlas.test").is_err());
    assert_eq!(ops(&store), 0);
    let report = import_hosted_move(&store, &t.file(&with_page(&s, None)), "verify@atlas.test").unwrap();
    assert_eq!(report.dead_links, 5);
    let doc = store.read(|r| r.get(Table::Docs, &page)).unwrap().unwrap();
    assert_eq!(doc["markdown"], text);
    assert_eq!(doc["blocks"], blocks);

    // Any other import can land beside other workspaces, so it still refuses.
    let plain = sample();
    let t = Temp::new("plain-dead-links");
    let err = import(&t.store(), &t.file(&with_page(&plain, None)), "verify@atlas.test").unwrap_err();
    assert!(format!("{err:#}").contains("Invalid docs reference"), "{err:#}");
}

#[test]
fn hosted_moves_require_the_exported_key_kind_to_match_its_scope() {
    let t = Temp::new("hosted-kind");
    let store = t.store();
    let s = hosted_sample();
    for lines in [
        s.edited(|l| {
            l[2]["doc"].as_object_mut().unwrap().remove("scope");
        }),
        s.edited(|l| {
            l[2].as_object_mut().unwrap().remove("keyKind");
        }),
        s.edited(|l| l[2]["keyKind"] = json!("device")),
    ] {
        let err = import_hosted_move(&store, &t.file(&lines), "verify@atlas.test").unwrap_err();
        assert!(format!("{err:#}").contains("key kind"), "{err:#}");
        assert_eq!(ops(&store), 0);
    }
}

#[test]
fn hosted_moves_keep_withheld_keys_aside_and_forms_unpublished() {
    let t = Temp::new("hosted-withheld");
    let store = t.store();
    let s = hosted_sample();
    let mut lines = s.edited(|l| {
        l[2]["withheld"] = json!(true);
        let form = l.last_mut().unwrap()["doc"].as_object_mut().unwrap();
        form.remove("publishedBy");
        form.remove("tokenHash");
        form.insert("enabled".into(), json!(false));
    });
    assert!(import_hosted_move(&store, &t.file(&lines), "verify@atlas.test").is_err());
    let key = lines[2]["doc"].as_object_mut().unwrap();
    key.remove("hint");
    key.remove("tokenHash");
    let report = import_hosted_move(&store, &t.file(&lines), "verify@atlas.test").unwrap();
    assert_eq!(report.tables["apiKeys"], count(1, 0, 1));
    assert_eq!(report.form_links, 0);
    assert_eq!(sql_count(&store, "select count(*) from apiKeys"), 0);
    assert_eq!(sql_count(&store, "select count(*) from databaseFormPublications"), 0);
}

#[test]
fn hosted_moves_refuse_a_form_actor_with_another_owner() {
    let t = Temp::new("hosted-actor");
    let store = t.store();
    let s = hosted_sample();
    let owner = member_of(&s, ME_MEMBER);
    for extra in [
        json!({"agent":{"runtime":"local", "createdBy":owner, "keyId":s.key}}),
        json!({"agent":{"runtime":"local", "createdBy":owner}}),
        json!({"userId":new_id(Table::Users)}),
        json!({"role":"owner"}),
        json!({"mergedInto":owner}),
    ] {
        let lines = s.edited(|l| {
            let actor = l.iter_mut().find(|r| r["doc"]["name"] == "Form: Contact").unwrap();
            actor["doc"].as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
        });
        let err = import_hosted_move(&store, &t.file(&lines), "verify@atlas.test").unwrap_err();
        assert!(format!("{err:#}").contains("dedicated form actor"), "{err:#}");
        assert_eq!(sql_count(&store, "select count(*) from databaseFormPublications"), 0);
    }
}

#[test]
fn hosted_credentials_require_both_the_operator_and_the_marked_file() {
    let t = Temp::new("hosted-opt-in");
    let store = t.store();
    let email = "verify@atlas.test";
    let s = hosted_sample();
    let err = import(&store, &t.file(&s.lines), email).unwrap_err();
    assert!(format!("{err:#}").contains("requires krnl-import --hosted-move"));
    let err = import_hosted_move(&store, &t.file(&sample().lines), email).unwrap_err();
    assert!(format!("{err:#}").contains("requires a hosted move export"));

    // A forged desktop header cannot admit either credential, even without a digest or removed list.
    let mut plain = s.edited(|lines| {
        lines[0].as_object_mut().unwrap().remove("hostedMove");
        lines[0].as_object_mut().unwrap().remove("schemaDigest");
    });
    for table in ["apiKeys", "databaseForms"] {
        let err = import(&store, &t.file(&plain), email).unwrap_err();
        assert!(format!("{err:#}").contains("which an export never carries"));
        let doc = plain.iter_mut().find(|l| l["table"] == table).unwrap()["doc"].as_object_mut().unwrap();
        doc.remove("tokenHash");
        doc.remove("hint");
    }
    let report = import(&store, &t.file(&plain), email).unwrap();
    assert_eq!(report.tables["apiKeys"], count(1, 0, 1));
    assert_eq!(report.tables["databaseForms"], count(1, 1, 0));
    assert_eq!(sql_count(&store, "select count(*) from databaseFormPublications"), 0);
}

#[test]
fn hosted_moves_preserve_expiry_keep_links_private_and_leave_open_runs_aside() {
    let t = Temp::new("hosted-links");
    let store = t.store();
    let s = hosted_sample();
    let report = import_hosted_move(&store, &t.file(&s.lines), "verify@atlas.test").unwrap();
    assert_eq!(report.tables["apiKeys"], count(1, 1, 0));
    assert_eq!(report.tables["runs"], count(2, 1, 1));
    assert_eq!(report.form_links, 1);
    let key = store.read(|r| r.get(Table::ApiKeys, &s.key)).unwrap().unwrap();
    assert_eq!(key["scope"]["expiresAt"], 1);
    assert_eq!(key["hint"], "abcd");
    assert_eq!(
        sql_count(
            &store,
            "select count(*) from databaseFormPublications where token is null and formId = publicationId"
        ),
        1
    );
    assert_eq!(sql_count(&store, "select count(*) from databaseForms where doc ->> '$.tokenHash' is not null"), 0);
    assert_eq!(sql_count(&store, "select count(*) from ops where tbl = 10131 and field = 'tokenHash'"), 0);
}

#[test]
fn hosted_moves_drop_deleted_projects_but_keep_the_key_scoped() {
    let t = Temp::new("hosted-scope");
    let store = t.store();
    let s = hosted_sample();
    let gone = new_id(Table::Projects);
    let empty = new_id(Table::ApiKeys);
    let lines = s.edited(|lines| {
        // The first key precedes its live project in the file.
        lines[2]["doc"]["scope"]["projects"] = json!([gone, s.project]);
        let mut key = lines[2].clone();
        key["id"] = json!(empty);
        key["doc"]["tokenHash"] = json!("c".repeat(64));
        key["doc"]["scope"]["projects"] = json!([gone]);
        lines.push(key);
    });
    let report = import_hosted_move(&store, &t.file(&lines), "verify@atlas.test").unwrap();
    assert_eq!(report.tables["apiKeys"], count(2, 2, 0));
    let scope = |id| store.read(|r| Ok(r.get(Table::ApiKeys, id)?.unwrap()["scope"].clone())).unwrap();
    assert_eq!(scope(&s.key), json!({"projects": [s.project], "level": "read", "expiresAt": 1}));
    assert_eq!(scope(&empty), json!({"projects": [], "level": "read", "expiresAt": 1}));
}

#[test]
fn hosted_moves_refuse_repeated_hashes_and_bad_credentials_atomically() {
    let t = Temp::new("hosted-refuse");
    let store = t.store();
    let s = hosted_sample();
    let refuse = |lines: Vec<Value>, why: &str| {
        let err = import_hosted_move(&store, &t.file(&lines), "verify@atlas.test").unwrap_err();
        let message = format!("{err:#}");
        assert!(message.contains(why));
        assert!(!message.contains(&"a".repeat(64)));
        assert_eq!(sql_count(&store, "select count(*) from apiKeys"), 0);
        assert_eq!(sql_count(&store, "select count(*) from databaseFormPublications"), 0);
    };
    for table in ["apiKeys", "databaseForms"] {
        refuse(
            s.edited(|l| {
                let mut copy = l.iter().find(|r| r["table"] == table).unwrap().clone();
                copy["id"] = json!(other_id(table));
                l.push(copy);
            }),
            "duplicate token hash",
        );
    }
    refuse(s.edited(|l| l[2]["doc"]["hint"] = json!(42)), "doc.hint");
    refuse(s.edited(|l| l[2]["doc"]["tokenHash"] = json!("bad")), "invalid token hash");
    refuse(s.edited(|l| l[2]["doc"]["createdBy"] = json!(new_id(Table::Members))), "not in the export");
    refuse(
        s.edited(|l| {
            let id = new_id(Table::Projects);
            l[2]["doc"]["scope"]["projects"] = json!([id]);
            l[0]["tables"].as_array_mut().unwrap().push(json!("futureTable"));
            l.push(row("futureTable", &id, 1.0, json!({"workspaceId": s.ws})));
        }),
        "a row of futureTable",
    );
    refuse(s.edited(|l| l.last_mut().unwrap()["doc"]["tokenHash"] = json!("a".repeat(64))), "duplicate token hash");
    refuse(s.edited(|l| l[ENDED_RUN]["doc"]["tokenHash"] = json!("a".repeat(64))), "never carries");
    refuse(s.edited(|l| l.last_mut().unwrap()["doc"]["token"] = json!("a".repeat(64))), "never carries");
    refuse(s.edited(|l| l.last_mut().unwrap()["doc"]["actorId"] = member_of(&s, ME_MEMBER).into()), "not an agent");
    let other = sample();
    arrived_by_sync(&store, Table::Projects, &other.project, other.lines[PROJECT]["doc"].clone());
    refuse(s.edited(|l| l[2]["doc"]["scope"]["projects"] = json!([s.project, other.project])), "fresh database");
}

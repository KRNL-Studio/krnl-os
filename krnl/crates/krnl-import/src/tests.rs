use std::io::Write as _;
use std::path::PathBuf;

use base64::Engine as _;
use krnl_core::new_id;
use serde_json::json;

use super::*;

const KEY: [u8; 32] = [7; 32];
const EXPORTED: &str = "2026-11-06T01:07:28.299Z";

/// A folder of its own for one test, gone afterwards.
struct Temp(PathBuf);

impl Temp {
    fn new(name: &str) -> Self {
        let dir = std::env::temp_dir().join(format!("krnl-import-{}-{name}-{}", std::process::id(), rand_suffix()));
        std::fs::create_dir_all(&dir).unwrap();
        Temp(dir)
    }
    fn store(&self) -> Store {
        Store::open(&self.0.join("krnl.db"), &KEY).unwrap()
    }
    /// The lines as an export file: gzipped JSON Lines.
    fn file(&self, lines: &[Value]) -> PathBuf {
        let path = self.0.join(format!("export-{}.jsonl.gz", rand_suffix()));
        let mut gz = flate2::write::GzEncoder::new(File::create(&path).unwrap(), flate2::Compression::fast());
        for line in lines {
            writeln!(gz, "{line}").unwrap();
        }
        gz.finish().unwrap();
        path
    }
}

impl Drop for Temp {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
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
    lines: Vec<Value>,
}

const BOARD: &str = "jd7board00000000000000000000000a";
const FILE: &str = "kg2file000000000000000000000000a";

fn sample() -> Sample {
    let (ws, me, bea) = (new_id(Table::Workspaces), new_id(Table::Users), new_id(Table::Users));
    let (project, issue) = (new_id(Table::Projects), new_id(Table::Issues));
    let (ended_run, open_run, key) = (new_id(Table::Runs), new_id(Table::Runs), new_id(Table::ApiKeys));
    let row = |table: &str, id: &str, created: f64, doc: Value| json!({ "kind": "row", "table": table, "id": id, "creationTime": created, "doc": doc });
    let bytes = b"hello";
    let digest = b64(&Sha256::digest(bytes));
    let tables = ["workspaces", "apiKeys", "members", "projects", "issues", "runs", "boards", "users", "_storage"];
    let lines = vec![
        json!({ "kind": "header", "format": FORMAT, "version": 1, "exportedAt": EXPORTED, "workspace": { "id": ws, "name": "Verify" }, "tables": tables }),
        row("workspaces", &ws, 1793927223251.0, json!({ "name": "Verify", "slug": "verify" })),
        row("apiKeys", &key, 1793927223300.0, json!({ "workspaceId": ws, "label": "mac" })),
        row(
            "members",
            &new_id(Table::Members),
            1793927223346.0,
            json!({ "workspaceId": ws, "userId": me, "role": "owner", "kind": "human" }),
        ),
        row(
            "members",
            &new_id(Table::Members),
            1793927223347.5,
            json!({ "workspaceId": ws, "userId": bea, "role": "member", "kind": "human" }),
        ),
        row(
            "projects",
            &project,
            1793927223400.0,
            json!({ "workspaceId": ws, "name": "Launch", "key": "LAU", "nextIssueNumber": 4 }),
        ),
        row(
            "issues",
            &issue,
            1793927223797.0,
            json!({ "workspaceId": ws, "projectId": project, "number": 3, "title": "Venue", "labels": [] }),
        ),
        row(
            "runs",
            &ended_run,
            1793927224000.0,
            json!({ "workspaceId": ws, "status": "done", "endedAt": 1793927225000.0_f64 }),
        ),
        row("runs", &open_run, 1793927224100.0, json!({ "workspaceId": ws, "status": "queued" })),
        row("boards", BOARD, 1793927224200.0, json!({ "workspaceId": ws, "name": "Launch map" })),
        row("users", &me, 1793927223250.0, json!({ "name": "Verify Owner", "email": "Verify@Atlas.test" })),
        row("users", &bea, 1793927223260.0, json!({ "name": "Bea", "email": "bea@atlas.test" })),
        row(
            "_storage",
            FILE,
            1793927237840.0,
            json!({ "path": "p", "store": "postgres", "size": 5, "sha256": digest, "workspaceId": ws }),
        ),
        json!({ "kind": "file", "id": FILE, "size": 5, "sha256": digest, "contentType": "text/plain" }),
        json!({ "kind": "bytes", "id": FILE, "at": 0, "data": b64(&bytes[..3]) }),
        json!({ "kind": "bytes", "id": FILE, "at": 3, "data": b64(&bytes[3..]) }),
    ];
    let mut s = Sample { ws, me, bea, project, issue, ended_run, open_run, key, lines };
    s.lines.push(footer(&s.lines));
    s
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

fn ops(store: &Store) -> usize {
    store.ops_since(0, 10_000_000).unwrap().0.len()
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
        ("boards", count(1, 0, 1)),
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
            assert_eq!(me["tokenIdentifier"], json!(format!("local|{}", store.device())));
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
            let mut want = vec![
                format!("_storage {FILE}"),
                format!("apiKeys {}", s.key),
                format!("boards {BOARD}"),
                format!("runs {}", s.open_run),
            ];
            want.sort();
            assert_eq!(kept, want.join(", "));
            let board: String =
                r.conn().query_row("select doc from importedRows where id = ?1", [BOARD], |row| row.get(0))?;
            assert_eq!(serde_json::from_str::<Value>(&board)?, json!({ "workspaceId": s.ws, "name": "Launch map" }));
            let (content, sha): (Vec<u8>, String) =
                r.conn().query_row("select content, sha256 from importedFiles where id = ?1", [FILE], |row| {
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
fn importing_the_same_file_again_changes_nothing() {
    let t = Temp::new("again");
    let s = sample();
    let store = t.store();
    let file = t.file(&s.lines);
    let first = import(&store, &file, "verify@atlas.test").unwrap();
    let logged = ops(&store);
    let second = import(&store, &file, "verify@atlas.test").unwrap();
    assert_eq!(first.tables, second.tables);
    assert_eq!(ops(&store), logged, "the second import logged changes");
    assert_eq!(sql_count(&store, "select count(*) from users"), 2);
}

#[test]
fn a_change_made_here_after_the_import_wins_over_importing_again() {
    let t = Temp::new("local-wins");
    let s = sample();
    let store = t.store();
    let file = t.file(&s.lines);
    import(&store, &file, "verify@atlas.test").unwrap();
    store
        .write(|w| w.patch(Table::Issues, &s.issue, json!({ "title": "Venue (booked)" }).as_object().unwrap().clone()))
        .unwrap();
    import(&store, &file, "verify@atlas.test").unwrap();
    let title = store.read(|r| Ok(r.get(Table::Issues, &s.issue)?.unwrap()["title"].clone())).unwrap();
    assert_eq!(title, json!("Venue (booked)"));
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
    let refit = |lines: &mut Vec<Value>| {
        lines.pop();
        let f = footer(lines);
        lines.push(f);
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
            edit(&|l| {
                let again = l[6].clone();
                l.insert(7, again);
                refit(l);
            }),
            "is in the file twice",
        ),
        ("a stranger", s.lines.clone(), "no one in the export has the email"),
        (
            "not a member",
            edit(&|l| {
                l.remove(4);
                refit(l);
            }),
            "is not a member of Verify",
        ),
        (
            "a sign-in in the file",
            edit(&|l| l[10]["doc"]["tokenIdentifier"] = json!("local|0000")),
            "says how it signs in",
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
fn an_account_the_app_made_first_gives_way_when_nothing_names_it() {
    let t = Temp::new("earlier");
    let s = sample();
    let store = t.store();
    let token = format!("local|{}", store.device());
    let earlier = store
        .write(|w| {
            w.insert(Table::Users, json!({ "tokenIdentifier": token, "name": "rohit" }).as_object().unwrap().clone())
        })
        .unwrap();
    let report = import(&store, &t.file(&s.lines), "verify@atlas.test").unwrap();
    assert_eq!(report.replaced.as_deref(), Some(earlier.as_str()));
    store
        .read(|r| {
            assert!(r.get(Table::Users, &earlier)?.is_none());
            let me = r.first(Table::Users, &[("tokenIdentifier", json!(token))])?.unwrap();
            assert_eq!(me["_id"], json!(s.me));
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
    store
        .write(|w| {
            let earlier = w.insert(
                Table::Users,
                json!({ "tokenIdentifier": token, "name": "rohit" }).as_object().unwrap().clone(),
            )?;
            w.insert(Table::Workspaces, json!({ "name": "Mine", "ownerId": earlier }).as_object().unwrap().clone())
        })
        .unwrap();
    let e = import(&store, &t.file(&s.lines), "verify@atlas.test").unwrap_err();
    assert!(format!("{e:#}").contains("already has an account of its own, and 1 workspaces name it"), "{e:#}");
    assert_eq!(sql_count(&store, "select count(*) from workspaces"), 1);
    assert_eq!(sql_count(&store, "select count(*) from importedRows"), 0);
}

#[test]
fn times_are_read_as_javascript_writes_them() {
    assert_eq!(millis_of("1970-01-01T00:00:00.000Z"), Some(0));
    assert_eq!(millis_of(EXPORTED), Some(1_793_927_248_299));
    assert_eq!(millis_of("2000-02-29T23:59:59.999Z"), Some(951_868_799_999));
    for bad in ["2026-11-06T01:07:28Z", "2026-13-06T01:07:28.299Z", "2026-11-06 01:07:28.299Z", "x"] {
        assert_eq!(millis_of(bad), None, "{bad}");
    }
}

//! The schema of a new database, made in one go from `fresh.sql`.
//!
//! SQLite reads the whole schema again after every `alter table`, and most migrations add columns. So running
//! them all on an empty file takes many times as long as making each table once, the way they leave it. The
//! file holds the schema of the migrations it names. A newer migration runs after it, as in any other
//! database, so adding one needs no new file. A database that exists never sees the file.
//!
//! The tests below write the file and hold it to the migrations.

use std::collections::HashSet;

use anyhow::{Context, Result};
use rusqlite::Connection;

const SQL: &str = include_str!("fresh.sql");

// Git may check text out with Windows line ends, which would go into the text of every trigger.
const _: () = {
    let mut i = 0;
    while SQL.as_bytes()[i] != b'\n' {
        assert!(SQL.as_bytes()[i] != b'\r', "schema/fresh.sql must be checked out with LF line ends");
        i += 1;
    }
};

/// A line of the file that names a migration it covers and the start of the SHA-256 of that migration's SQL.
const COVERS: &str = "-- covers ";

/// The rows the covered migrations leave in an empty database. A value that belongs to one database is made
/// here and is never in the file.
const ROWS: &str = "insert into storageCeilingGeneration values (0);
insert into productSealingKey values (1, randomblob(32));";

/// Each migration the file covers, with the hash of its SQL.
fn covers() -> impl Iterator<Item = (&'static str, &'static str)> {
    SQL.lines().filter_map(|line| line.strip_prefix(COVERS)?.split_once(' '))
}

/// Make the schema in the caller's transaction and record the migrations it covers, whose names it returns.
pub(crate) fn run(conn: &Connection) -> Result<HashSet<&'static str>> {
    conn.execute_batch(SQL).context("schema/fresh.sql")?;
    conn.execute_batch(ROWS).context("schema/fresh.sql: its rows")?;
    let mut record = conn.prepare("insert into migrations (name, at) values (?1, ?2)")?;
    covers()
        .map(|(name, _)| {
            record.execute((name, crate::now_ms())).with_context(|| format!("schema/fresh.sql: migration {name}"))?;
            Ok(name)
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use std::fmt::Write as _;
    use std::path::Path;

    use rusqlite::types::Value;
    use rusqlite::Transaction;
    use sha2::{Digest, Sha256};

    use super::super::{migrations, Migration};
    use super::*;
    use crate::{apply_migration, connect, migrate, temp_db, Store, NAMED};

    const WRITE: &str = "KRNL_WRITE_FRESH_SCHEMA";
    const HOW: &str = "To write schema/fresh.sql again, run in krnl/:
  KRNL_WRITE_FRESH_SCHEMA=1 cargo test -p krnl-store --lib the_file_is_what_its_migrations_make
then run the tests again without it. If a migration added a row, add the row to ROWS in schema/fresh.rs.";
    /// How many migrations may run after the file before it must be written again. Each one slows every new
    /// workspace, every restore and most tests a little.
    const NEWER: usize = 20;

    /// Every migration we ship. The tests' own table is always made after the file, as a newer migration is.
    fn shipped() -> Vec<&'static Migration> {
        migrations().filter(|m| !m.name.starts_with("search_test/")).collect()
    }

    fn hash(m: &Migration) -> String {
        hex::encode(&Sha256::digest(m.sql)[..8])
    }

    /// An empty database with the table of migrations, as `migrate` has it before the first one.
    fn empty(name: &str) -> (crate::test_support::TempDir, Connection) {
        let (dir, path) = temp_db(name);
        let conn = connect(&path, &[21; 32]).unwrap();
        conn.execute_batch("create table migrations (name text primary key, at real not null) without rowid").unwrap();
        (dir, conn)
    }

    /// The migrations one after another on an empty database, as every new database had them before the file.
    fn step_by_step<'a>(conn: &Connection, all: impl IntoIterator<Item = &'a Migration>) {
        let tx = conn.unchecked_transaction().unwrap();
        for m in all {
            apply_migration(&tx, m, false).unwrap();
        }
        tx.pragma_update(None, "user_version", NAMED).unwrap();
        tx.commit().unwrap();
    }

    type Object = (String, String, String, Option<String>);

    /// Every table, index, trigger and view, in the order SQLite reads them. The order can break a tie between
    /// two indexes, so it counts.
    fn objects(conn: &Connection) -> Vec<Object> {
        conn.prepare("select type, name, tbl_name, sql from sqlite_schema order by rowid")
            .unwrap()
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap()
    }

    /// The file as the migrations it is to cover make it.
    fn written(covered: &[&Migration]) -> String {
        let (_dir, conn) = empty("fresh-schema-written");
        step_by_step(&conn, covered.iter().copied());
        let mut out = String::from(
            "-- The schema of a new database, as the migrations below leave it. Written by a test: do not edit it.\n\
             -- schema/fresh.rs says what it is for and how to write it again.\n",
        );
        for m in covered {
            writeln!(out, "{COVERS}{} {}", m.name, hash(m)).unwrap();
        }
        for (_, name, _, sql) in objects(&conn) {
            // SQLite makes an index without SQL together with its table.
            let Some(sql) = sql.filter(|_| name != "migrations") else { continue };
            assert!(!name.starts_with("sqlite_"), "{name} cannot be made by a statement");
            writeln!(out, "{sql};").unwrap();
        }
        out
    }

    #[test]
    fn the_file_is_what_its_migrations_make() {
        let shipped = shipped();
        if std::env::var_os(WRITE).is_some() {
            let file = Path::new(env!("CARGO_MANIFEST_DIR")).join("src/schema/fresh.sql");
            std::fs::write(file, written(&shipped)).unwrap();
            return;
        }
        let covered: Vec<&Migration> = covers()
            .map(|(name, was)| {
                let m = shipped.iter().find(|m| m.name == name);
                let m = m.unwrap_or_else(|| {
                    panic!("schema/fresh.sql covers {name}, which is no longer a migration.\n{HOW}")
                });
                assert_eq!(
                    hash(m),
                    was,
                    "{name} has changed since schema/fresh.sql was written. Databases that exist have already run \
                     the old text, so this is most likely a job for a new migration.\n{HOW}"
                );
                *m
            })
            .collect();
        let want = written(&covered);
        let same = SQL.lines().zip(want.lines()).take_while(|(is, want)| is == want).count();
        assert!(SQL == want, "schema/fresh.sql is not what its migrations make, from line {}.\n{HOW}", same + 1);

        let newer: Vec<&str> =
            shipped.iter().map(|m| m.name).filter(|name| covers().all(|(covered, _)| covered != *name)).collect();
        assert!(newer.len() <= NEWER, "{} migrations are newer than schema/fresh.sql: {newer:?}.\n{HOW}", newer.len());
    }

    /// Every row of every table, but for the two values each database makes for itself.
    fn rows(conn: &Connection) -> Vec<(String, Vec<Vec<Value>>)> {
        let mut tables: Vec<String> =
            objects(conn).into_iter().filter(|(kind, ..)| kind == "table").map(|(_, name, ..)| name).collect();
        tables.sort();
        tables
            .into_iter()
            .map(|table| {
                let columns = match table.as_str() {
                    "migrations" => "name",
                    "productSealingKey" => "singleton, typeof(secret), length(secret)",
                    _ => "*",
                };
                let mut select = conn.prepare(&format!("select {columns} from \"{table}\" order by 1")).unwrap();
                let width = select.column_count();
                let rows = select.query_map([], |r| (0..width).map(|i| r.get(i)).collect()).unwrap();
                (table, rows.collect::<rusqlite::Result<_>>().unwrap())
            })
            .collect()
    }

    /// The database's own header, which holds each setting SQLite keeps in the file: page size, format,
    /// encoding, vacuum mode, cache size, user_version and application_id. The counts that follow from how many
    /// steps made the database are left out: changes, pages, free pages and the schema's version.
    fn header(conn: &Connection) -> Vec<u8> {
        let page: Vec<u8> = conn.query_row("select data from sqlite_dbpage where pgno = 1", [], |r| r.get(0)).unwrap();
        [&page[..24], &page[44..92], &page[96..100]].concat()
    }

    fn sealing_key(conn: &Connection) -> Vec<u8> {
        conn.query_row("select secret from productSealingKey", [], |r| r.get(0)).unwrap()
    }

    #[test]
    fn a_new_database_is_the_one_the_migrations_make() {
        let (_steps_dir, steps) = empty("fresh-schema-steps");
        step_by_step(&steps, migrations());
        // A new database has no search words to move, so it starts with the tables they would move to.
        crate::search::words::start_new(&steps).unwrap();
        let (_dir, path) = temp_db("fresh-schema");
        let conn = connect(&path, &[22; 32]).unwrap();
        let before = crate::now_ms();
        migrate(&conn).unwrap();
        let after = crate::now_ms();

        // A migration newer than the file comes after it, as it does in a database that upgrades.
        let sorted = |conn| {
            let mut all = objects(conn);
            all.sort();
            all
        };
        assert!(sorted(&steps) == sorted(&conn), "the two schemas differ");
        assert_eq!(rows(&steps), rows(&conn));
        assert_eq!(header(&steps), header(&conn));
        assert_eq!(header(&conn)[60 - 20..64 - 20], (NAMED as u32).to_be_bytes(), "user_version");

        // What belongs to one database is made for it.
        let times = "select min(at) >= ?1 and max(at) <= ?2 from migrations";
        assert!(conn.query_row(times, [before, after], |r| r.get::<_, bool>(0)).unwrap());
        let (_other_dir, other_path) = temp_db("fresh-schema-other");
        let other = connect(&other_path, &[22; 32]).unwrap();
        migrate(&other).unwrap();
        let keys = [&steps, &conn, &other].map(sealing_key);
        assert!(keys.iter().all(|key| key.len() == 32));
        assert!(keys[0] != keys[1] && keys[1] != keys[2] && keys[0] != keys[2]);
    }

    #[test]
    fn the_file_makes_its_objects_in_the_order_the_migrations_left_them() {
        let (_steps_dir, steps) = empty("fresh-schema-order-steps");
        step_by_step(&steps, shipped().into_iter().filter(|m| covers().any(|(name, _)| name == m.name)));
        let (_dir, conn) = empty("fresh-schema-order");
        run(&conn).unwrap();
        let (steps, made) = (objects(&steps), objects(&conn));
        let differs = steps.iter().zip(&made).position(|(a, b)| a != b);
        assert!(steps == made, "first difference: {:?}", differs.map(|i| (&steps[i].1, &made[i].1)));
    }

    /// What a killed process leaves: the files as they were when it stopped, with no commit.
    #[test]
    fn a_new_database_stopped_half_way_starts_clean() {
        let (dir, path) = temp_db("fresh-schema-stopped");
        let key = [23; 32];
        let conn = connect(&path, &key).unwrap();
        conn.execute_batch("create table migrations (name text primary key, at real not null) without rowid").unwrap();
        // A small cache sends pages to the log before the commit, as a full one does.
        conn.pragma_update(None, "cache_size", 10).unwrap();
        let committed = std::fs::metadata(dir.path().join("krnl.db-wal")).unwrap().len();
        let tx = Transaction::new_unchecked(&conn, rusqlite::TransactionBehavior::Immediate).unwrap();
        run(&tx).unwrap();
        let after = dir.path().join("after");
        std::fs::create_dir(&after).unwrap();
        for name in ["krnl.db", "krnl.db-wal"] {
            std::fs::copy(dir.path().join(name), after.join(name)).unwrap();
        }
        assert!(std::fs::metadata(after.join("krnl.db-wal")).unwrap().len() > committed, "nothing reached the log");
        drop(tx);

        let after = after.join("krnl.db");
        let left = connect(&after, &key).unwrap();
        assert_eq!(objects(&left).iter().map(|o| o.1.as_str()).collect::<Vec<_>>(), ["migrations"]);
        assert_eq!(left.query_row("select count(*) from migrations", [], |r| r.get::<_, i64>(0)).unwrap(), 0);
        drop(left);
        let store = Store::open(&after, &key).unwrap();
        let names: i64 =
            store.read(|r| Ok(r.conn().query_row("select count(*) from migrations", [], |r| r.get(0))?)).unwrap();
        assert_eq!(names as usize, migrations().count() + 1, "and the search words' own step");
    }
}

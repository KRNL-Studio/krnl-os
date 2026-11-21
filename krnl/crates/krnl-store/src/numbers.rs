//! Issue numbers without a central counter. Each device claims a block of numbers per project and
//! hands them out in order, so a device offline can still say LAU-42 and mean one issue. A device
//! that has used up its block claims the next free one, after the highest block it knows of.
//!
//! Native sync carries each block as its own project field and associates each issued number
//! with that block. The authority settles overlaps against admitted claims. The standalone
//! allocator and its legacy table keys keep their existing behavior.

use std::collections::{BTreeMap, BTreeSet};

use anyhow::{ensure, Context, Result};
use krnl_core::access::{Viewer, Visible};
use krnl_core::{Hlc, Table};
use rusqlite::OptionalExtension;
use serde_json::{json, Value};

use crate::{Doc, Index, Order, Read, Write};

/// How many numbers a device claims at a time. One device alone numbers 1, 2, 3 with no gaps.
pub const BLOCK: i64 = 64;

impl<'c> Write<'c> {
    /// The next issue number this device may give in `project`.
    pub fn next_issue_number(&self, project: &str) -> Result<i64> {
        self.allocate_issue_number(project).map(|(number, _)| number)
    }

    fn next_standalone_issue_number(&self, project: &str) -> Result<i64> {
        let device = self.store.device.clone();
        let floor = self.number_floor(project)?;
        loop {
            let open: Option<(i64, i64, i64)> = self
                .conn
                .prepare_cached("select first, last, used from number_blocks where project = ?1 and device = ?2 and used < last - first + 1 order by first limit 1")?
                .query_row([project, &device], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
                .optional()?;
            let (first, used) = match open {
                // Numbers of the block below the floor are skipped; a block wholly below it is used up.
                Some((first, last, used)) if first + used < floor => {
                    let skip_to = (floor - first).min(last - first + 1);
                    self.conn
                        .prepare_cached("update number_blocks set used = ?3 where project = ?1 and first = ?2")?
                        .execute(rusqlite::params![project, first, skip_to])?;
                    continue;
                }
                Some((first, _, used)) => (first, used),
                None => {
                    let top: Option<i64> = self
                        .conn
                        .prepare_cached("select max(last) from number_blocks where project = ?1")?
                        .query_row([project], |r| r.get(0))?;
                    let first = (top.unwrap_or(0) + 1).max(floor);
                    let hlc = self.tick().encode();
                    self.conn
                        .prepare_cached("insert into number_blocks (project, first, last, device, used, hlc) values (?1, ?2, ?3, ?4, 0, ?5)")?
                        .execute(rusqlite::params![project, first, first + BLOCK - 1, device, hlc])?;
                    (first, 0)
                }
            };
            self.conn
                .prepare_cached("update number_blocks set used = used + 1 where project = ?1 and first = ?2")?
                .execute(rusqlite::params![project, first])?;
            return Ok(first + used);
        }
    }

    /// The lowest number `project` may still give: past its `nextIssueNumber` and its issues' numbers.
    fn number_floor(&self, project: &str) -> Result<i64> {
        let next = self
            .read_untracked(Table::Projects, project)?
            .and_then(|p| p.get("nextIssueNumber").and_then(Value::as_f64))
            .unwrap_or(1.0);
        let highest: Option<f64> = self
            .conn
            .prepare_cached("select max(doc ->> '$.number') from issues where doc ->> '$.projectId' = ?1")?
            .query_row([project], |r| r.get(0))?;
        Ok((next.ceil() as i64).max(highest.map_or(0, |h| h.floor() as i64) + 1).max(1))
    }
}

const CLAIM: &str = "issueNumberBlockV2:";
const ASSIGNMENT: &str = "issueNumberClaimV2";
const MAX_NUMBER: i64 = (1 << 53) - 1;

#[derive(Debug)]
struct Claim<'a> {
    field: &'a str,
    first: i64,
    clock: Hlc,
}

impl Claim<'_> {
    fn last(&self) -> i64 {
        self.first + BLOCK - 1
    }
}

struct Claims<'a> {
    all: BTreeMap<&'a str, Claim<'a>>,
    winners: BTreeMap<i64, &'a str>,
}

impl<'a> Claims<'a> {
    fn read(project: &'a Doc) -> Self {
        let all: BTreeMap<_, _> = project
            .iter()
            .filter_map(|(field, value)| {
                let (device, stamp) = field.strip_prefix(CLAIM)?.split_once(':')?;
                if device.len() != 64 || !device.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)) {
                    return None;
                }
                let clock = Hlc::decode(stamp).filter(|clock| {
                    clock.encode() == stamp && clock.millis <= 9_999_999_999_999 && clock.counter <= 999_999
                })?;
                let first = issue_number(value)?;
                (first <= MAX_NUMBER - BLOCK + 1).then_some((field.as_str(), Claim { field, first, clock }))
            })
            .collect();
        let mut age: Vec<_> = all.values().collect();
        age.sort_by_key(|c| (c.clock, c.field));
        let mut winners: BTreeMap<i64, &str> = BTreeMap::new();
        for c in age {
            let overlaps = winners.range(..=c.last()).next_back().is_some_and(|(first, _)| first + BLOCK > c.first);
            if !overlaps {
                winners.insert(c.first, c.field);
            }
        }
        Self { all, winners }
    }

    fn wins(&self, claim: &Claim<'_>) -> bool {
        self.winners.get(&claim.first) == Some(&claim.field)
    }

    fn classify(&self, row: &Doc, project: &str, number: i64) -> Assignment {
        let claim = row.get(ASSIGNMENT);
        if let Some(claim) = claim.filter(|c| {
            c.get("project").and_then(Value::as_str) == Some(project)
                && c.get("number").and_then(issue_number) == Some(number)
        }) {
            let Some(c) = claim.get("block").and_then(Value::as_str).and_then(|f| self.all.get(f)) else {
                return Assignment::Waiting;
            };
            if !(c.first..=c.last()).contains(&number) {
                return Assignment::Waiting;
            }
            return if self.wins(c) { Assignment::Winner } else { Assignment::Loser };
        }
        // A baseline issue or an issue numbered by the legacy project move path.
        Assignment::Legacy
    }
}

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum Assignment {
    Legacy,
    Winner,
    Loser,
    Waiting,
}

fn issue_number(value: &Value) -> Option<i64> {
    let number = value.as_f64()?;
    ((1.0..=MAX_NUMBER as f64).contains(&number) && number.fract() == 0.0).then_some(number as i64)
}

impl Read<'_> {
    /// An ambiguous number resolves to the oldest claim before any caller filters by visibility.
    /// A lookup must never fall back to an accessible losing issue when the winner is restricted.
    pub fn shared_numbered_issue(&self, project: &Doc, number: i64) -> Result<Option<Doc>> {
        let Some(id) = project.get("_id").and_then(Value::as_str) else { return Ok(None) };
        let workspace = project.get("workspaceId");
        let claims = Claims::read(project);
        let mut winner = None;
        for issue in self.numbered_issues(id, Some(number))? {
            if issue.get("workspaceId") != workspace {
                continue;
            }
            match claims.classify(&issue, id, number) {
                Assignment::Legacy => return Ok(Some(issue)),
                Assignment::Winner if winner.is_none() => winner = Some(issue),
                _ => (),
            }
        }
        Ok(winner)
    }

    fn numbered_issues(&self, project: &str, number: Option<i64>) -> Result<Vec<Doc>> {
        let mut range = Index::get(Table::Issues, "by_projectId_and_number")?.eq("projectId", project);
        if let Some(number) = number {
            range = range.eq("number", json!(number));
        }
        let rows = self.walk(&range, Order::Asc, None)?;
        let viewer = Viewer { user_id: String::new(), memberships: Default::default() };
        Ok(rows
            .visible_take(&viewer, &|_: &Viewer, _: &Doc| true, usize::MAX)
            .into_iter()
            .map(Visible::into_inner)
            .collect())
    }
}

impl Write<'_> {
    /// Allocates a number and supplies the issue's shared placement-independent assignment field.
    pub fn allocate_issue_number(&self, project: &str) -> Result<(i64, Doc)> {
        let Some(device) = self.sync_capture_device_v2()? else {
            return Ok((self.next_standalone_issue_number(project)?, Doc::new()));
        };
        self.allocate_shared_number(project, device, false)
    }

    /// Allocate a new block for the first replacement in this settlement. Further replacements
    /// can use its remaining slots. Local cursors are separate from the replicated claims.
    pub fn replacement_issue_number(&self, project: &str, fresh_block: bool) -> Result<(i64, Doc)> {
        let device = self.sync_capture_device_v2()?.context("shared issue number settlement needs sync capture")?;
        self.allocate_shared_number(project, device, fresh_block)
    }

    fn allocate_shared_number(&self, project: &str, device: [u8; 32], fresh: bool) -> Result<(i64, Doc)> {
        let row = self.get(Table::Projects, project)?.context("issue number project is missing")?;
        let claims = Claims::read(&row);
        let key = row.get("key").and_then(Value::as_str);
        let device = hex::encode(device);
        let cursor = format!("v2:{project}");
        let floor = self.shared_number_floor(project)?;
        let open = if fresh {
            None
        } else {
            self.conn
                .prepare_cached(
                    "select first, used, hlc from number_blocks
                 where project = ?1 and device = ?2 and used < last - first + 1 order by first desc limit 1",
                )?
                .query_row((&cursor, &device), |r| {
                    Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?, r.get::<_, String>(2)?))
                })
                .optional()?
        };
        if let Some((first, used, clock)) = open {
            let field = format!("{CLAIM}{device}:{clock}");
            let number = (first + used).max(floor);
            if let Some(claim) = claims.all.get(field.as_str()).filter(|c| claims.wins(c) && c.first == first) {
                if number <= claim.last() {
                    self.conn
                        .prepare_cached("update number_blocks set used = ?3 where project = ?1 and first = ?2")?
                        .execute((&cursor, first, number - first + 1))?;
                    return Ok((number, assignment(project, number, &field, key)));
                }
            }
        }
        let local: Option<i64> = self
            .conn
            .prepare_cached("select max(last) from number_blocks where project = ?1")?
            .query_row([&cursor], |r| r.get(0))?;
        let top = claims.all.values().map(Claim::last).chain(local).max().unwrap_or(0);
        let first = (top + 1).max(floor);
        ensure!(first <= MAX_NUMBER - BLOCK + 1, "issue number blocks exhausted");
        let clock = self.tick().encode();
        let field = format!("{CLAIM}{device}:{clock}");
        self.conn
            .prepare_cached(
                "insert into number_blocks (project, first, last, device, used, hlc) values (?1, ?2, ?3, ?4, 1, ?5)",
            )?
            .execute((&cursor, first, first + BLOCK - 1, &device, clock))?;
        self.patch(Table::Projects, project, [(field.clone(), json!(first))].into_iter().collect())?;
        Ok((first, assignment(project, first, &field, key)))
    }

    fn shared_number_floor(&self, project: &str) -> Result<i64> {
        let moved: Option<f64> = self
            .conn
            .prepare_cached("select max(doc ->> '$.number') from issueMoves where doc ->> '$.projectId' = ?1")?
            .query_row([project], |r| r.get(0))?;
        Ok(self.number_floor(project)?.max(moved.map_or(0, |h| h.floor() as i64).saturating_add(1)))
    }

    /// Read the current project and issue assignments in the authority's writer snapshot.
    /// A claim that has not arrived yet cannot cause another issue to be renumbered.
    pub fn issue_numbers_to_settle(&self, project: &Doc) -> Result<Vec<(String, i64, Option<String>)>> {
        let id = project.get("_id").and_then(Value::as_str).context("project row ID is missing")?;
        let mut used = BTreeSet::new();
        let mut deferred = BTreeSet::new();
        let mut filed = Vec::new();
        let claims = Claims::read(project);
        for row in self.numbered_issues(id, None)? {
            if row.get("workspaceId") != project.get("workspaceId") {
                continue;
            }
            let Some(number) = row.get("number").and_then(issue_number) else { continue };
            let kind = claims.classify(&row, id, number);
            if kind == Assignment::Waiting {
                deferred.insert(number);
            } else {
                let issue = row.get("_id").and_then(Value::as_str).context("issue row ID is missing")?;
                let issued_key = (kind != Assignment::Legacy)
                    .then(|| row.get(ASSIGNMENT)?.get("key")?.as_str().map(str::to_ascii_uppercase))
                    .flatten()
                    .filter(|key| !key.is_empty() && key.bytes().all(|b| b.is_ascii_alphanumeric()));
                filed.push((kind, number, issue.to_owned(), issued_key));
            }
        }
        // Stable sort leaves equal classifications in creation and row-ID order.
        filed.sort_by_key(|(kind, number, _, _)| (*kind, *number));
        Ok(filed
            .into_iter()
            .filter_map(|(kind, number, id, issued_key)| {
                if deferred.contains(&number) {
                    return None;
                }
                (kind == Assignment::Loser || !used.insert(number)).then_some((id, number, issued_key))
            })
            .collect())
    }
}

fn assignment(project: &str, number: i64, block: &str, key: Option<&str>) -> Doc {
    [(ASSIGNMENT.to_owned(), json!({"project": project, "number": number, "block": block, "key": key}))]
        .into_iter()
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{temp_db, Store};

    fn obj(v: Value) -> serde_json::Map<String, Value> {
        v.as_object().unwrap().clone()
    }

    /// A project imported or synced with issues 1 to 7 and nextIssueNumber 8, and no blocks here.
    #[test]
    fn numbers_continue_after_the_ones_a_project_used() {
        let store = Store::open(&temp_db("numbers-floor"), &[9u8; 32]).unwrap();
        let project = store
            .write(|w| {
                let p = w.insert(Table::Projects, obj(json!({"key": "LAU", "nextIssueNumber": 8})))?;
                for n in 1..=7 {
                    w.insert(Table::Issues, obj(json!({"projectId": p, "number": n, "title": format!("Issue {n}")})))?;
                }
                Ok(p)
            })
            .unwrap();
        let got: Vec<i64> = store.write(|w| (0..3).map(|_| w.next_issue_number(&project)).collect()).unwrap();
        assert_eq!(got, vec![8, 9, 10]);

        // Sync then says numbers up to 99 were used elsewhere: this device's block (8 to 71) is skipped
        // past, so it gives 100 next and never 11.
        store.write(|w| w.patch(Table::Projects, &project, obj(json!({"nextIssueNumber": 100})))).unwrap();
        let got: Vec<i64> = store.write(|w| (0..2).map(|_| w.next_issue_number(&project)).collect()).unwrap();
        assert_eq!(got, vec![100, 101]);

        // An issue numbered past the project's counter (its patch has not arrived yet) is a floor too.
        store
            .write(|w| {
                w.insert(
                    Table::Issues,
                    obj(json!({"projectId": project, "number": 140, "title": "From another device"})),
                )
            })
            .unwrap();
        assert_eq!(store.write(|w| w.next_issue_number(&project)).unwrap(), 141);
    }

    #[test]
    fn one_device_numbers_without_gaps() {
        let store = Store::open(&temp_db("numbers"), &[9u8; 32]).unwrap();
        let got: Vec<i64> = store.write(|w| (0..130).map(|_| w.next_issue_number("p")).collect()).unwrap();
        assert_eq!(got, (1..=130).collect::<Vec<_>>());
        let other: i64 = store.write(|w| w.next_issue_number("q")).unwrap();
        assert_eq!(other, 1);
    }

    #[test]
    fn two_offline_blocks_converge_and_the_loser_stops_using_its_block() {
        use krnl_core::sync_types::{BatchProvenance, Feature, Place, Scope, TypedRowId};
        let a = Store::open(&temp_db("numbers-v2-a"), &[9; 32]).unwrap();
        let b_path = temp_db("numbers-v2-b");
        let b = Store::open(&b_path, &[9; 32]).unwrap();
        let (workspace, project) = a
            .write(|w| {
                w.enable_sync_capture_v2([1; 32])?;
                let workspace = w.insert(Table::Workspaces, Doc::new())?;
                let project = w.insert(Table::Projects, obj(json!({"key": "LAU", "workspaceId": workspace})))?;
                Ok((workspace, project))
            })
            .unwrap();
        b.write(|w| w.enable_sync_capture_v2([2; 32])).unwrap();
        let scope = Scope {
            workspace: TypedRowId::new(Table::Workspaces, workspace.clone()).unwrap(),
            place: Place::Workspace,
            feature: Feature::Issues,
            epoch: 1,
        };
        let sync = |from: &Store, to: &Store, start, author: u8| {
            let outbox = from.read(|r| r.sync_outbox_v2(start, 20)).unwrap();
            for (seq, rows) in outbox {
                let mut hash = [author; 32];
                hash[..8].copy_from_slice(&seq.to_le_bytes());
                let batch = BatchProvenance {
                    scope: scope.clone(),
                    author: [author; 32],
                    sequence: seq as u64,
                    batch_hash: hash,
                };
                let rows: Vec<_> = rows.into_iter().map(|r| r.mutation).collect();
                to.write(|w| w.apply_batch_v2(&batch, &rows)).unwrap();
            }
        };
        sync(&a, &b, 0, 1);
        let file = |store: &Store| {
            store
                .write(|w| {
                    let (number, mut claim) = w.allocate_issue_number(&project)?;
                    claim.extend(obj(json!({"workspaceId": workspace, "projectId": project, "number": number})));
                    Ok((number, w.insert(Table::Issues, claim)?))
                })
                .unwrap()
        };

        let (one, first) = file(&a);
        let clock = a.clock.lock().unwrap().now();
        b.clock.lock().unwrap().observe(Hlc { millis: clock.millis + 60_000, ..clock });
        let (also_one, second) = file(&b);
        let (two, third) = file(&b);
        assert_eq!([one, also_one, two], [1, 1, 2]);
        sync(&a, &b, 1, 1);
        sync(&b, &a, 0, 2);
        for store in [&a, &b] {
            store
                .write(|w| {
                    let p = w.get(Table::Projects, &project)?.unwrap();
                    let winner = w.shared_numbered_issue(&p, 1)?.unwrap();
                    assert_eq!(winner["_id"], first);
                    assert_eq!(
                        w.issue_numbers_to_settle(&p)?,
                        [(second.clone(), 1, Some("LAU".to_owned())), (third.clone(), 2, Some("LAU".to_owned()))]
                    );
                    Ok(())
                })
                .unwrap();
        }
        drop(b);
        let b = Store::open(&b_path, &[9; 32]).unwrap();
        assert_eq!(file(&b).0, 65);
        sync(&b, &a, 2, 2);
        a.write(|w| {
            let (number, _) = w.replacement_issue_number(&project, true)?;
            assert_eq!(number, 129);
            Ok(())
        })
        .unwrap();
    }
}

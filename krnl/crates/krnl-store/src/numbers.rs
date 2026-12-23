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
use krnl_core::sync_types::{Change, Field, TypedRowId};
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
                    let first = top.unwrap_or(0).saturating_add(1).max(floor);
                    ensure!(first <= MAX_NUMBER - BLOCK + 1, "issue number blocks exhausted");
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
        // An issue numbered past the largest JSON holds exactly (a bad import, a corrupt row) is left
        // out: no number given here can reach it, and counting it would refuse every new issue in the
        // project, where before the release build wrapped past it and carried on.
        let highest: Option<f64> = self
            .conn
            .prepare_cached(
                "select max(doc ->> '$.number') from issues where doc ->> '$.projectId' = ?1 and doc ->> '$.number' <= ?2",
            )?
            .query_row(rusqlite::params![project, MAX_NUMBER], |r| r.get(0))?;
        // A counter past that largest is read as it, so the floor stays in range and the allocator
        // refuses instead of overflowing.
        let within = |n: f64| n.clamp(0.0, MAX_NUMBER as f64) as i64;
        Ok(within(next.ceil()).max(highest.map_or(0, |h| within(h.floor()) + 1)).max(1))
    }
}

const CLAIM: &str = "issueNumberBlockV2:";
pub const ASSIGNMENT: &str = "issueNumberClaimV2";
pub const ISSUED: &str = "issueNumberIssuedV2";
pub const REDIRECT: &str = "issueNumberRedirectV2";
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

    fn classify(&self, claim: Option<&Value>, project: &str, number: i64) -> Assignment {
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

struct FiledNumber {
    id: String,
    number: i64,
    class: Assignment,
    assignment: Option<Value>,
    original: Option<Value>,
    issued: i64,
    issued_class: Assignment,
}

fn issue_number(value: &Value) -> Option<i64> {
    let number = value.as_f64()?;
    ((1.0..=MAX_NUMBER as f64).contains(&number) && number.fract() == 0.0).then_some(number as i64)
}

impl Read<'_> {
    /// Resolve the winner before any caller checks issue visibility. An unambiguous
    /// settled number can redirect. A competing or not-yet-admitted claim cannot redirect.
    pub fn shared_numbered_issue(&self, project: &Doc, number: i64) -> Result<Option<Doc>> {
        let Some(id) = project.get("_id").and_then(Value::as_str) else { return Ok(None) };
        let workspace = project.get("workspaceId");
        let claims = Claims::read(project);
        let mut waiting = false;
        let mut winner = None;
        for issue in self.numbered_issues(id, Some(number))? {
            if issue.get("workspaceId") != workspace {
                continue;
            }
            match claims.classify(issue.get(ASSIGNMENT), id, number) {
                Assignment::Legacy => return Ok(Some(issue)),
                Assignment::Winner if winner.is_none() => winner = Some(issue),
                Assignment::Waiting => waiting = true,
                _ => (),
            }
        }
        if winner.is_some() || waiting {
            return Ok(winner);
        }

        let mut redirect = None;
        let range =
            Index::get(Table::IssueMoves, "by_projectId_and_number")?.eq("projectId", id).eq("number", json!(number));
        let viewer = Viewer { user_id: String::new(), memberships: Default::default() };
        let moves = self.walk(&range, Order::Asc, None)?.visible_take(&viewer, &|_: &Viewer, _: &Doc| true, usize::MAX);
        for row in moves.into_iter().map(Visible::into_inner) {
            if row.get("workspaceId") != workspace {
                continue;
            }
            let Some(issue_id) = row.get("issueId").and_then(Value::as_str) else { continue };
            match claims.classify(row.get(ASSIGNMENT), id, number) {
                Assignment::Legacy | Assignment::Winner => {
                    return Ok(self
                        .get(Table::Issues, issue_id)?
                        .filter(|issue| issue.get("workspaceId") == workspace));
                }
                Assignment::Loser if row.get(REDIRECT) == Some(&Value::Bool(true)) && redirect.is_none() => {
                    redirect = Some(issue_id.to_owned());
                }
                Assignment::Waiting => waiting = true,
                _ => (),
            }
        }
        match redirect.filter(|_| !waiting) {
            Some(id) => Ok(self.get(Table::Issues, &id)?.filter(|issue| issue.get("workspaceId") == workspace)),
            None => Ok(None),
        }
    }

    /// Upgrade an assignment the previous settler replaced before it stored the issuance.
    /// Only operations since the last move into this project belong to this numbering episode.
    fn original_number_claim(
        &self,
        issue: &Doc,
        id: &str,
        project: &str,
        current: Option<&Value>,
    ) -> Result<Option<Value>> {
        if let Some(original) =
            issue.get(ISSUED).filter(|claim| claim.get("project").and_then(Value::as_str) == Some(project))
        {
            return Ok(Some(original.clone()));
        }
        if current.is_none() || !issue.keys().any(|key| key.starts_with("issueNumberAliasV2:")) {
            return Ok(current.cloned());
        }
        let history = self.eligible_operations_v2(&TypedRowId::new(Table::Issues, id.to_owned())?)?;
        let start = history.iter().filter(|entry| matches!(&entry.operation.change,
            Change::Set { field: Field::Column(field), value } if field == "projectId" && value.as_str() == Some(project)
        )).max_by_key(|entry| entry.operation.hlc);
        let Some(start) = start else { return Ok(current.cloned()) };
        let original = history
            .iter()
            .filter(|entry| {
                entry.origin == start.origin
                    && (entry.transaction == start.transaction || entry.operation.hlc >= start.operation.hlc)
            })
            .filter_map(|entry| match &entry.operation.change {
                Change::Set { field: Field::Column(field), value }
                    if field == ASSIGNMENT && value.get("project").and_then(Value::as_str) == Some(project) =>
                {
                    Some((entry.operation.hlc, value))
                }
                _ => None,
            })
            .min_by_key(|(clock, _)| *clock)
            .map(|(_, claim)| claim);
        Ok(original.or(current).cloned())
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
        // As in `number_floor`, a number past what JSON holds is left out rather than refusing every issue.
        let moved: Option<f64> = self
            .conn
            .prepare_cached(
                "select max(doc ->> '$.number') from issueMoves where doc ->> '$.projectId' = ?1 and doc ->> '$.number' <= ?2",
            )?
            .query_row(rusqlite::params![project, MAX_NUMBER], |r| r.get(0))?;
        Ok(self.number_floor(project)?.max(moved.map_or(0, |h| h.floor() as i64).saturating_add(1)))
    }

    /// Use the original assignment even after a losing number received a replacement.
    pub fn issue_numbers_to_settle(&self, project: &Doc) -> Result<Vec<NumberSettlement>> {
        let id = project.get("_id").and_then(Value::as_str).context("project row ID is missing")?;
        let claims = Claims::read(project);
        let mut filed = Vec::new();
        let mut counts = BTreeMap::<i64, usize>::new();
        let mut waiting = BTreeSet::new();
        for row in self.numbered_issues(id, None)? {
            if row.get("workspaceId") != project.get("workspaceId") {
                continue;
            }
            let Some(number) = row.get("number").and_then(issue_number) else { continue };
            let issue = row.get("_id").and_then(Value::as_str).context("issue row ID is missing")?.to_owned();
            let assignment = row
                .get(ASSIGNMENT)
                .filter(|claim| {
                    claim.get("project").and_then(Value::as_str) == Some(id)
                        && claim.get("number").and_then(issue_number) == Some(number)
                })
                .cloned();
            let kind = claims.classify(assignment.as_ref(), id, number);
            let original = self.original_number_claim(&row, &issue, id, assignment.as_ref())?;
            let issued_number =
                original.as_ref().and_then(|claim| claim.get("number")).and_then(issue_number).unwrap_or(number);
            let issued_kind = claims.classify(original.as_ref(), id, issued_number);
            *counts.entry(number).or_default() += 1;
            if kind == Assignment::Waiting || issued_kind == Assignment::Waiting {
                waiting.insert(number);
                waiting.insert(issued_number);
            }
            filed.push(FiledNumber {
                id: issue,
                number,
                class: kind,
                assignment,
                original,
                issued: issued_number,
                issued_class: issued_kind,
            });
        }

        // First choice is the oldest classified issue at its original number. In case of
        // malformed duplicate assignments to the same block, creation order breaks the tie.
        let mut preferred = BTreeMap::<i64, (Assignment, usize)>::new();
        let mut current = BTreeMap::<i64, (Assignment, usize)>::new();
        for (index, row) in filed.iter().enumerate() {
            for (owners, number, class) in
                [(&mut preferred, row.issued, row.issued_class), (&mut current, row.number, row.class)]
            {
                if class > Assignment::Winner {
                    continue;
                }
                let winner = owners.entry(number).or_insert((class, index));
                if class < winner.0 {
                    *winner = (class, index);
                }
            }
        }

        let mut changes = Vec::new();
        for (index, row) in filed.into_iter().enumerate() {
            if waiting.contains(&row.number) || waiting.contains(&row.issued) {
                continue;
            }
            let restore =
                row.issued != row.number && preferred.get(&row.issued).is_some_and(|winner| winner.1 == index);
            if !restore
                && row.class <= Assignment::Winner
                && current.get(&row.number).is_some_and(|winner| winner.1 == index)
                && preferred.get(&row.number).is_none_or(|winner| winner.1 == index)
            {
                continue;
            }
            let bare = counts[&row.number] == 1 && preferred.get(&row.number).is_none_or(|winner| winner.1 == index);
            changes.push(NumberSettlement {
                id: row.id,
                number: row.number,
                assignment: row.assignment,
                original: row.original,
                restore: restore.then_some(row.issued),
                bare,
            });
        }
        Ok(changes)
    }
}

#[derive(Debug)]
pub struct NumberSettlement {
    pub id: String,
    pub number: i64,
    pub assignment: Option<Value>,
    pub original: Option<Value>,
    pub restore: Option<i64>,
    pub bare: bool,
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
        let (_store_dir, store_path) = temp_db("numbers-floor");
        let store = Store::open_for_test(&store_path, &[9u8; 32]).unwrap();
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
    fn a_counter_past_what_json_holds_is_refused_not_overflowed() {
        let (_store_dir, store_path) = temp_db("numbers-huge");
        let store = Store::open_for_test(&store_path, &[9u8; 32]).unwrap();
        // A project whose counter came in far too large, as a bad import could leave it.
        for next in [json!(1e19), json!(2f64.powi(60)), json!(MAX_NUMBER)] {
            let project = store
                .write(|w| w.insert(Table::Projects, obj(json!({"key": "BIG", "nextIssueNumber": next}))))
                .unwrap();
            let got = store.write(|w| w.next_issue_number(&project));
            assert!(got.is_err(), "{next}: {got:?}");
        }
        // An issue numbered past it is left out: the project still numbers from its other issues.
        let project = store
            .write(|w| {
                let p = w.insert(Table::Projects, obj(json!({"key": "ODD"})))?;
                w.insert(Table::Issues, obj(json!({"projectId": p, "number": 1e19, "title": "Corrupt"})))?;
                w.insert(Table::Issues, obj(json!({"projectId": p, "number": 7, "title": "Fine"})))?;
                Ok(p)
            })
            .unwrap();
        assert_eq!(store.write(|w| w.next_issue_number(&project)).unwrap(), 8);
        // The last block that fits is still given out whole.
        let project = store
            .write(|w| w.insert(Table::Projects, obj(json!({"key": "TOP", "nextIssueNumber": MAX_NUMBER - BLOCK + 1}))))
            .unwrap();
        let got: Vec<i64> = store.write(|w| (0..BLOCK).map(|_| w.next_issue_number(&project)).collect()).unwrap();
        assert_eq!((got[0], got[got.len() - 1]), (MAX_NUMBER - BLOCK + 1, MAX_NUMBER));
        assert!(store.write(|w| w.next_issue_number(&project)).is_err());
    }

    #[test]
    fn one_device_numbers_without_gaps() {
        let (_store_dir, store_path) = temp_db("numbers");
        let store = Store::open_for_test(&store_path, &[9u8; 32]).unwrap();
        let got: Vec<i64> = store.write(|w| (0..130).map(|_| w.next_issue_number("p")).collect()).unwrap();
        assert_eq!(got, (1..=130).collect::<Vec<_>>());
        let other: i64 = store.write(|w| w.next_issue_number("q")).unwrap();
        assert_eq!(other, 1);
    }

    #[test]
    fn two_offline_blocks_converge_and_the_loser_stops_using_its_block() {
        use krnl_core::sync_types::{BatchProvenance, Feature, Place, Scope, TypedRowId};
        let (_a_dir, a_path) = temp_db("numbers-v2-a");
        let a = Store::open_for_test(&a_path, &[9; 32]).unwrap();
        let (_b_path_dir, b_path) = temp_db("numbers-v2-b");
        let b = Store::open_for_test(&b_path, &[9; 32]).unwrap();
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
                        w.issue_numbers_to_settle(&p)?
                            .into_iter()
                            .map(|row| (row.id, row.number, row.bare))
                            .collect::<Vec<_>>(),
                        [(second.clone(), 1, false), (third.clone(), 2, true)]
                    );
                    Ok(())
                })
                .unwrap();
        }
        drop(b);
        let b = Store::open_for_test(&b_path, &[9; 32]).unwrap();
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

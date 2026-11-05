//! One device's side of sync: its encrypted app database (krnl-store), its own sync database
//! (SQLCipher too, under a key derived from the device root) and its keys. Everything here is
//! transport-free: `hello`, `pack_for` and `receive` are the whole catch-up protocol, and the iroh
//! layer (`net`) only carries them.
//!
//! The sync database holds the membership log entries, the key records, the scope keys this person
//! can open, and the sealed batches for those scopes, which this device passes on to others.
//! (Until krnl-store has named migrations per module, sync keeps its tables in its own file.)

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use anyhow::{anyhow, Context, Result};
use krnl_store::rusqlite::{self, params, OptionalExtension};
use krnl_store::{Op, Store};
use serde::{Deserialize, Serialize};

use crate::crypto::{Domain, Hash32, KemPub};
use crate::invite::{invite_key, InviteLink};
use crate::keys::{load_or_create_root, DeviceId, DeviceKeys, KeyId, RecoveryWords, ScopeKey, UserKeys, UserSeeds};
use crate::log::{self, now_ms, Body, Cut, DeviceCard, Entry, Join, Role, SignedEntry, State, UserCard, WorkspaceId};
use crate::scope::Scope;
use crate::seal::{self, Batch, BatchHeader, Refusal, SignedKeyRecord};

pub struct Profile {
    pub dir: PathBuf,
    pub store: Store,
    pub device: DeviceKeys,
    db: Mutex<rusqlite::Connection>,
}

/// What a device says it has, at the start of a catch-up.
#[derive(Clone, Serialize, Deserialize, Debug)]
pub struct Hello {
    pub workspace: WorkspaceId,
    pub entries: Vec<Hash32>,
    pub keys: Vec<Hash32>,
    /// Per scope and author device, the highest batch number held with none missing below it.
    pub have: Vec<(Scope, DeviceId, u64)>,
}

/// What one device sends another that it lacks.
#[derive(Clone, Default, Serialize, Deserialize, Debug)]
pub struct Pack {
    pub entries: Vec<SignedEntry>,
    pub keys: Vec<SignedKeyRecord>,
    pub batches: Vec<Batch>,
}

/// What a member device hands a person it has just admitted: the log and the key records.
#[derive(Clone, Serialize, Deserialize, Debug)]
pub struct Welcome {
    pub entries: Vec<SignedEntry>,
    pub keys: Vec<SignedKeyRecord>,
}

#[derive(Clone, Default, Debug)]
pub struct Report {
    pub entries: usize,
    pub keys: usize,
    pub batches: usize,
    pub rows_changed: usize,
    pub refused: Vec<String>,
    pub not_yet: usize,
}

impl Profile {
    /// Open (or create) the profile in `dir`: `root.key`, `krnl.db`, `sync.db`.
    pub fn open(dir: &Path) -> Result<Profile> {
        std::fs::create_dir_all(dir)?;
        let device = DeviceKeys::from_root(load_or_create_root(&dir.join("root.key"))?);
        let store = Store::open(&dir.join("krnl.db"), &device.database_key())?;
        let db = rusqlite::Connection::open(dir.join("sync.db"))?;
        db.execute_batch(&format!("pragma key = \"x'{}'\";", hex::encode(device.sync_db_key())))?;
        db.execute_batch(
            "pragma journal_mode = wal;
             pragma synchronous = full;
             create table if not exists kv (k text primary key, v blob not null);
             create table if not exists entries (hash blob primary key, body blob not null);
             create table if not exists key_records (hash blob primary key, body blob not null);
             create table if not exists scope_keys (id blob primary key, scope blob not null, version integer not null, body blob not null);
             create table if not exists batches (
               hash blob primary key, scope blob not null, author blob not null, seq integer not null, body blob not null,
               unique (scope, author, seq));
             create table if not exists refused (hash blob primary key, why text not null);",
        )
        .context("opening the sync database")?;
        Ok(Profile { dir: dir.to_owned(), store, device, db: Mutex::new(db) })
    }

    fn kv_get(&self, k: &str) -> Result<Option<Vec<u8>>> {
        Ok(self.db.lock().unwrap().query_row("select v from kv where k = ?1", [k], |r| r.get(0)).optional()?)
    }

    fn kv_set(&self, k: &str, v: &[u8]) -> Result<()> {
        self.db
            .lock()
            .unwrap()
            .execute("insert into kv (k, v) values (?1, ?2) on conflict (k) do update set v = ?2", params![k, v])?;
        Ok(())
    }

    pub fn user(&self) -> Result<Option<UserKeys>> {
        Ok(match self.kv_get("user")? {
            Some(b) => Some(UserKeys::from_seeds(postcard::from_bytes::<UserSeeds>(&b)?)),
            None => None,
        })
    }

    fn me(&self) -> Result<UserKeys> {
        self.user()?.ok_or_else(|| anyhow!("this device has no person yet"))
    }

    pub fn workspace(&self) -> Result<Option<WorkspaceId>> {
        Ok(match self.kv_get("workspace")? {
            Some(b) => Some(postcard::from_bytes(&b)?),
            None => None,
        })
    }

    fn workspace_id(&self) -> Result<WorkspaceId> {
        self.workspace()?.ok_or_else(|| anyhow!("this device is in no workspace yet"))
    }

    pub fn state(&self) -> Result<State> {
        log::replay(&self.workspace_id()?, &self.entries()?)
    }

    pub fn endpoint_id(&self) -> [u8; 32] {
        *self.device.iroh_secret().public().as_bytes()
    }

    fn hlc_device(&self) -> u64 {
        u64::from_str_radix(self.store.device(), 16).expect("the store's device id is hex")
    }

    fn device_card(&self, user: &UserKeys, name: &str) -> DeviceCard {
        DeviceCard {
            device: self.device.id(),
            user: user.id(),
            kem: self.device.kem_pub.clone(),
            endpoint: self.endpoint_id(),
            hlc_device: self.hlc_device(),
            name: name.into(),
        }
    }

    // The membership log.

    pub fn entries(&self) -> Result<Vec<SignedEntry>> {
        let db = self.db.lock().unwrap();
        let mut stmt = db.prepare("select body from entries")?;
        let rows = stmt.query_map([], |r| r.get::<_, Vec<u8>>(0))?;
        rows.map(|b| Ok(postcard::from_bytes(&b?)?)).collect()
    }

    fn add_entries(&self, entries: &[SignedEntry]) -> Result<usize> {
        let db = self.db.lock().unwrap();
        let mut added = 0;
        for e in entries {
            added += db.execute(
                "insert into entries (hash, body) values (?1, ?2) on conflict do nothing",
                params![e.hash().0.to_vec(), postcard::to_stdvec(e)?],
            )?;
        }
        Ok(added)
    }

    fn append(&self, author: &UserKeys, body: Body) -> Result<SignedEntry> {
        let state = self.state()?;
        let e = SignedEntry::sign(
            &Entry {
                workspace: Some(state.workspace),
                parents: state.heads.clone(),
                author: author.id(),
                at_ms: now_ms(),
                body,
            },
            &author.sign,
        );
        self.add_entries(std::slice::from_ref(&e))?;
        let after = self.state()?;
        if let Some((_, why)) = after.refused.iter().find(|(h, _)| h == &e.hash()) {
            return Err(anyhow!("the log refused this change: {why}"));
        }
        Ok(e)
    }

    // Keys.

    fn key_records(&self) -> Result<Vec<SignedKeyRecord>> {
        let db = self.db.lock().unwrap();
        let mut stmt = db.prepare("select body from key_records")?;
        let rows = stmt.query_map([], |r| r.get::<_, Vec<u8>>(0))?;
        rows.map(|b| Ok(postcard::from_bytes(&b?)?)).collect()
    }

    /// Store key records and open the ones wrapped to this person.
    fn add_key_records(&self, records: &[SignedKeyRecord], state: &State) -> Result<usize> {
        let me = self.user()?;
        let mut added = 0;
        for r in records {
            let n = self.db.lock().unwrap().execute(
                "insert into key_records (hash, body) values (?1, ?2) on conflict do nothing",
                params![r.hash().0.to_vec(), postcard::to_stdvec(r)?],
            )?;
            added += n;
            if let Some(me) = &me {
                if let Ok(Some((scope, key))) = seal::unwrap_key(r, state, me) {
                    self.keep_scope_key(scope, &key)?;
                }
            }
        }
        Ok(added)
    }

    fn keep_scope_key(&self, scope: Scope, key: &ScopeKey) -> Result<()> {
        self.db.lock().unwrap().execute(
            "insert into scope_keys (id, scope, version, body) values (?1, ?2, ?3, ?4) on conflict do nothing",
            params![key.id.0.to_vec(), postcard::to_stdvec(&scope)?, key.version, postcard::to_stdvec(key)?],
        )?;
        Ok(())
    }

    fn scope_keys(&self) -> Result<Vec<(Scope, ScopeKey)>> {
        let db = self.db.lock().unwrap();
        let mut stmt = db.prepare("select scope, body from scope_keys")?;
        let rows = stmt.query_map([], |r| Ok((r.get::<_, Vec<u8>>(0)?, r.get::<_, Vec<u8>>(1)?)))?;
        rows.map(|row| {
            let (s, k) = row?;
            Ok((postcard::from_bytes(&s)?, postcard::from_bytes(&k)?))
        })
        .collect()
    }

    /// The key new changes in `scope` are sealed with: the highest version, and of two keys made at
    /// once for one version, the lower id.
    fn current_key(&self, scope: Scope) -> Result<ScopeKey> {
        self.scope_keys()?
            .into_iter()
            .filter(|(s, _)| *s == scope)
            .map(|(_, k)| k)
            .min_by_key(|k| (std::cmp::Reverse(k.version), k.id))
            .ok_or_else(|| anyhow!("this device holds no key for {scope:?}"))
    }

    fn key_by_id(&self, id: &KeyId) -> Option<ScopeKey> {
        self.scope_keys().ok()?.into_iter().map(|(_, k)| k).find(|k| &k.id == id)
    }

    /// Make a new version of every scope key and wrap it to every current member.
    fn rotate(&self, state: &State) -> Result<Vec<SignedKeyRecord>> {
        let members: Vec<(crate::keys::UserId, KemPub)> =
            state.members.iter().filter(|(_, m)| !m.removed).map(|(u, m)| (*u, m.card.kem.clone())).collect();
        let mut records = Vec::new();
        for scope in Scope::ALL {
            let version = self.current_key(scope).map(|k| k.version + 1).unwrap_or(1);
            let key = ScopeKey::create(version);
            records.push(seal::wrap_key(&state.workspace, scope, &key, &members, &self.device)?);
            self.keep_scope_key(scope, &key)?;
        }
        self.add_key_records(&records, state)?;
        Ok(records)
    }

    // Starting, inviting, joining, removing.

    /// Make a workspace with this device's person as its owner. Returns the recovery words, to show
    /// once.
    pub fn create_workspace(&self, name: &str, person: &str, device_name: &str) -> Result<RecoveryWords> {
        if self.workspace()?.is_some() {
            return Err(anyhow!("this device is already in a workspace"));
        }
        let (user, words) = UserKeys::create();
        self.kv_set("user", &postcard::to_stdvec(&user.seeds)?)?;
        let g = log::genesis(name, &user, person);
        self.add_entries(std::slice::from_ref(&g))?;
        self.kv_set("workspace", &postcard::to_stdvec(&WorkspaceId(g.hash()))?)?;
        self.append(&user, Body::EnrolDevice { card: self.device_card(&user, device_name) })?;
        self.rotate(&self.state()?)?;
        Ok(words)
    }

    /// An invite link for one person, naming the devices that may admit them.
    pub fn invite(&self, role: Role, valid_for_ms: u64, admit_by: Vec<[u8; 32]>) -> Result<InviteLink> {
        let me = self.me()?;
        let secret = crate::crypto::random32();
        let expires_ms = now_ms() + valid_for_ms;
        self.append(&me, Body::Invite { key: invite_key(&secret).public(), role, expires_ms })?;
        Ok(InviteLink { workspace: self.workspace_id()?, name: self.state()?.name, secret, admit_by, expires_ms })
    }

    /// On the joiner's device: make the person and the request to send to a member device.
    pub fn join_request(
        &self,
        link: &InviteLink,
        person: &str,
        device_name: &str,
    ) -> Result<(Join, Option<RecoveryWords>)> {
        if self.workspace()?.is_some() {
            return Err(anyhow!("this device is already in a workspace"));
        }
        // A retry reuses the person made the first time; its words were shown then.
        let (user, words) = match self.user()? {
            Some(u) => (u, None),
            None => {
                let (u, w) = UserKeys::create();
                self.kv_set("user", &postcard::to_stdvec(&u.seeds)?)?;
                (u, Some(w))
            }
        };
        let card = UserCard { user: user.id(), kem: user.kem_pub.clone(), name: person.into() };
        let device = self.device_card(&user, device_name);
        let key = link.key();
        let join = Join {
            workspace: link.workspace,
            invite: key.public(),
            proof: key.sign(Domain::InviteProof, &Join::proof_bytes(&link.workspace, &card, &device)),
            device_sig: user.sign.sign(Domain::DeviceCard, &Join::device_bytes(&link.workspace, &device)),
            user: card,
            device,
        };
        Ok((join, words))
    }

    /// On a member device: admit a joiner who proved they hold an open invite, and wrap every scope
    /// key this device holds to them. Asking again for the same person and invite gets the same
    /// welcome, so a joiner whose first answer was lost can retry.
    pub fn admit(&self, join: &Join) -> Result<Welcome> {
        let me = self.me()?;
        let state = self.state()?;
        let invite =
            state.invites.get(&join.invite).ok_or_else(|| anyhow!("this invite is not one this device knows"))?;
        let again = invite.used_by == Some(join.user.user);
        if !again {
            if invite.used_by.is_some() {
                return Err(anyhow!("this invite has already been used"));
            }
            if now_ms() > invite.expires_ms {
                return Err(anyhow!("this invite has expired"));
            }
            self.append(&me, Body::Admit { join: Box::new(join.clone()) })?;
            let state = self.state()?;
            let mut records = Vec::new();
            for (scope, key) in self.scope_keys()? {
                records.push(seal::wrap_key(
                    &state.workspace,
                    scope,
                    &key,
                    &[(join.user.user, join.user.kem.clone())],
                    &self.device,
                )?);
            }
            self.add_key_records(&records, &state)?;
        }
        Ok(Welcome { entries: self.entries()?, keys: self.key_records()? })
    }

    /// On the joiner's device: take the welcome, after checking it is the workspace the link names
    /// and that it admits this person.
    pub fn accept_welcome(&self, link: &InviteLink, welcome: &Welcome) -> Result<State> {
        let me = self.me()?;
        let state = log::replay(&link.workspace, &welcome.entries)?;
        if state.member(&me.id()).is_none() {
            return Err(anyhow!("the welcome does not admit this person"));
        }
        self.add_entries(&welcome.entries)?;
        self.kv_set("workspace", &postcard::to_stdvec(&link.workspace)?)?;
        self.add_key_records(&welcome.keys, &state)?;
        Ok(state)
    }

    /// Remove a person: their devices' batches after what this device holds now are refused
    /// everywhere, and every scope key moves to a new version they never receive.
    pub fn remove(&self, user: &crate::keys::UserId) -> Result<()> {
        let me = self.me()?;
        let state = self.state()?;
        let devices: BTreeSet<DeviceId> =
            state.devices.values().filter(|d| &d.user == user).map(|d| d.device).collect();
        let cuts = self
            .heads()?
            .into_iter()
            .filter(|(_, d, _, _)| devices.contains(d))
            .map(|(scope, device, seq, head)| Cut { device, scope, seq, head })
            .collect();
        self.append(&me, Body::Remove { user: *user, cuts })?;
        self.rotate(&self.state()?)?;
        Ok(())
    }

    // Batches.

    /// Per (scope, author): the highest contiguous batch number and its hash.
    fn heads(&self) -> Result<Vec<(Scope, DeviceId, u64, Hash32)>> {
        let db = self.db.lock().unwrap();
        let mut stmt = db.prepare("select scope, author, seq, hash from batches order by scope, author, seq")?;
        let rows = stmt.query_map([], |r| {
            Ok((r.get::<_, Vec<u8>>(0)?, r.get::<_, Vec<u8>>(1)?, r.get::<_, i64>(2)?, r.get::<_, Vec<u8>>(3)?))
        })?;
        let mut out: BTreeMap<(Scope, DeviceId), (u64, Hash32)> = BTreeMap::new();
        for row in rows {
            let (s, a, seq, h) = row?;
            let key = (postcard::from_bytes(&s)?, postcard::from_bytes(&a)?);
            let seq = seq as u64;
            let hash = Hash32(h.try_into().map_err(|_| anyhow!("a bad hash"))?);
            let at = out.get(&key).map_or(0, |(n, _)| *n);
            if seq == at + 1 {
                out.insert(key, (seq, hash));
            }
        }
        Ok(out.into_iter().map(|((s, d), (n, h))| (s, d, n, h)).collect())
    }

    fn batches_after(&self, scope: Scope, author: &DeviceId, seq: u64) -> Result<Vec<Batch>> {
        let db = self.db.lock().unwrap();
        let mut stmt =
            db.prepare("select body from batches where scope = ?1 and author = ?2 and seq > ?3 order by seq")?;
        let rows = stmt
            .query_map(params![postcard::to_stdvec(&scope)?, postcard::to_stdvec(author)?, seq as i64], |r| {
                r.get::<_, Vec<u8>>(0)
            })?;
        rows.map(|b| Ok(postcard::from_bytes(&b?)?)).collect()
    }

    fn keep_batch(&self, header: &BatchHeader, hash: &Hash32, batch: &Batch) -> Result<()> {
        self.db.lock().unwrap().execute(
            "insert into batches (hash, scope, author, seq, body) values (?1, ?2, ?3, ?4, ?5) on conflict do nothing",
            params![
                hash.0.to_vec(),
                postcard::to_stdvec(&header.scope)?,
                postcard::to_stdvec(&header.author)?,
                header.seq as i64,
                postcard::to_stdvec(batch)?
            ],
        )?;
        Ok(())
    }

    fn batch_at(&self, scope: Scope, author: &DeviceId, seq: u64) -> Result<Option<Hash32>> {
        let h: Option<Vec<u8>> = self
            .db
            .lock()
            .unwrap()
            .query_row(
                "select hash from batches where scope = ?1 and author = ?2 and seq = ?3",
                params![postcard::to_stdvec(&scope)?, postcard::to_stdvec(author)?, seq as i64],
                |r| r.get(0),
            )
            .optional()?;
        Ok(h.map(|h| Hash32(h.try_into().expect("32 bytes"))))
    }

    /// Seal this device's changes made since the last call, one batch per scope.
    pub fn seal_new(&self) -> Result<usize> {
        let Some(ws) = self.workspace()? else { return Ok(0) };
        let from = self.kv_get("sealed_through")?.map_or(0, |b| i64::from_le_bytes(b.try_into().unwrap_or([0; 8])));
        let device_hex = self.store.device().to_owned();
        let (ops, last): (Vec<Op>, i64) = self.store.read(|r| {
            let mut stmt = r.conn().prepare(
                "select seq, hlc, tbl, id, field, value from ops where seq > ?1 and substr(hlc, -16) = ?2 order by seq",
            )?;
            let mut last = from;
            let ops = stmt
                .query_map(params![from, device_hex], |row| {
                    let seq: i64 = row.get(0)?;
                    let value: Option<String> = row.get(5)?;
                    Ok((
                        seq,
                        Op {
                            hlc: row.get(1)?,
                            table: row.get(2)?,
                            id: row.get(3)?,
                            field: row.get(4)?,
                            value: value.and_then(|v| serde_json::from_str(&v).ok()),
                        },
                    ))
                })?
                .map(|r| {
                    r.map(|(s, op)| {
                        last = last.max(s);
                        op
                    })
                })
                .collect::<rusqlite::Result<Vec<_>>>()?;
            Ok((ops, last))
        })?;
        if ops.is_empty() {
            return Ok(0);
        }
        let mut by_scope: BTreeMap<Scope, Vec<Op>> = BTreeMap::new();
        for op in ops {
            let table =
                krnl_core::Table::from_number(op.table).ok_or_else(|| anyhow!("a change to an unknown table"))?;
            by_scope.entry(Scope::of(table)).or_default().push(op);
        }
        let state = self.state()?;
        let me = self.device.id();
        let mut sealed = 0;
        for (scope, ops) in by_scope {
            let key = self.current_key(scope)?;
            let (seq, prev) = match self.heads()?.into_iter().find(|(s, d, _, _)| *s == scope && *d == me) {
                Some((_, _, n, h)) => (n + 1, Some(h)),
                None => (1, None),
            };
            let header = BatchHeader {
                workspace: ws,
                scope,
                author: me,
                seq,
                prev,
                key: key.id,
                log_heads: state.heads.clone(),
                salt: crate::crypto::random32(),
            };
            let batch = Batch::seal(&header, &ops, &key, &self.device)?;
            self.keep_batch(&header, &batch.hash(), &batch)?;
            sealed += 1;
        }
        self.kv_set("sealed_through", &last.to_le_bytes())?;
        Ok(sealed)
    }

    // Catch-up.

    pub fn hello(&self) -> Result<Hello> {
        Ok(Hello {
            workspace: self.workspace_id()?,
            entries: self.entries()?.iter().map(SignedEntry::hash).collect(),
            keys: self.key_records()?.iter().map(SignedKeyRecord::hash).collect(),
            have: self.heads()?.into_iter().map(|(s, d, n, _)| (s, d, n)).collect(),
        })
    }

    /// Everything this device holds that `peer` said it lacks.
    pub fn pack_for(&self, peer: &Hello) -> Result<Pack> {
        if peer.workspace != self.workspace_id()? {
            return Err(anyhow!("that device is in another workspace"));
        }
        let their_entries: BTreeSet<&Hash32> = peer.entries.iter().collect();
        let their_keys: BTreeSet<&Hash32> = peer.keys.iter().collect();
        let their_have: BTreeMap<(Scope, DeviceId), u64> = peer.have.iter().map(|(s, d, n)| ((*s, *d), *n)).collect();
        let mut pack = Pack {
            entries: self.entries()?.into_iter().filter(|e| !their_entries.contains(&e.hash())).collect(),
            keys: self.key_records()?.into_iter().filter(|k| !their_keys.contains(&k.hash())).collect(),
            batches: vec![],
        };
        for (scope, author, seq, _) in self.heads()? {
            let theirs = their_have.get(&(scope, author)).copied().unwrap_or(0);
            if seq > theirs {
                pack.batches.extend(self.batches_after(scope, &author, theirs)?);
            }
        }
        Ok(pack)
    }

    /// Take in what a peer sent: log entries first, then keys, then batches in order per author.
    pub fn receive(&self, pack: &Pack) -> Result<Report> {
        let mut report = Report { entries: self.add_entries(&pack.entries)?, ..Default::default() };
        let state = self.state()?;
        report.keys = self.add_key_records(&pack.keys, &state)?;
        let mut batches: Vec<(BatchHeader, &Batch)> = Vec::new();
        for b in &pack.batches {
            match b.peek() {
                Ok(h) => batches.push((h, b)),
                Err(e) => report.refused.push(format!("a batch with an unreadable header: {e}")),
            }
        }
        batches.sort_by(|(a, _), (b, _)| (a.scope, a.author, a.seq).cmp(&(b.scope, b.author, b.seq)));
        for (header, batch) in batches {
            let hash = batch.hash();
            match self.batch_at(header.scope, &header.author, header.seq)? {
                Some(h) if h == hash => continue,
                Some(_) => {
                    report.refused.push(format!(
                        "two different batches {} from {:?} in {:?}: its author's device is broken or lying",
                        header.seq, header.author, header.scope
                    ));
                    continue;
                }
                None => {}
            }
            match seal::open(batch, &state, |id| self.key_by_id(id)) {
                Ok(opened) => {
                    if let Some(prev) = opened.header.prev {
                        if let Some(held) = self.batch_at(header.scope, &header.author, header.seq - 1)? {
                            if held != prev {
                                report.refused.push(format!(
                                    "batch {} from {:?} does not follow the one before it",
                                    header.seq, header.author
                                ));
                                continue;
                            }
                        }
                    }
                    report.rows_changed += self.store.write(|w| w.apply(&opened.ops))?;
                    self.keep_batch(&opened.header, &opened.hash, batch)?;
                    report.batches += 1;
                }
                Err(Refusal::Later(_)) => report.not_yet += 1,
                Err(Refusal::Never(why)) => {
                    self.db.lock().unwrap().execute(
                        "insert into refused (hash, why) values (?1, ?2) on conflict do nothing",
                        params![hash.0.to_vec(), why],
                    )?;
                    report.refused.push(why);
                }
            }
        }
        Ok(report)
    }

    /// The other member devices this device can dial.
    pub fn peers(&self) -> Result<Vec<DeviceCard>> {
        let state = self.state()?;
        let me = self.device.id();
        Ok(state.devices.values().filter(|d| d.device != me && state.member(&d.user).is_some()).cloned().collect())
    }
}

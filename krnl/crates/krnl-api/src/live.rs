//! Live updates. A query's answer names the topics and tables it read (`deps`); a write's names the
//! ones it touched. After a write commits, every socket joined to one of its topics hears which
//! tables changed and the window re-runs the queries that read them. The topic names and their
//! rules are today's (wire-protocol notes, section 6), so the UI's client needs no change.

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::sync::{Arc, Mutex, PoisonError};

use anyhow::Result;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use hmac::{Hmac, Mac};
use krnl_core::{table_number_of, Table};
use krnl_store::{Read, Scopes};
use serde_json::{json, Value};
use sha2::Sha256;
use tokio::sync::broadcast;

/// A message for the sockets joined to `topic`: a change notice, or a presence broadcast from
/// another window (`from` is that socket, which does not hear its own).
#[derive(Clone, Debug)]
pub struct Notice {
    pub topic: String,
    pub event: String,
    pub payload: Value,
    pub from: Option<u64>,
    /// The user a presence broadcast came from, as their pass says, never as the payload does.
    pub user: Option<String>,
}

/// The topics of this running core.
pub struct Topics {
    secret: [u8; 32],
}

impl Topics {
    pub fn new(secret: [u8; 32]) -> Self {
        Topics { secret }
    }

    /// `atlas-<home>-` and 22 characters of HMAC-SHA256(secret, scope): a topic someone may hear
    /// (by its home) that still cannot be guessed from the scope.
    pub fn topic(&self, scope: &str, home: &str) -> String {
        let mut mac = Hmac::<Sha256>::new_from_slice(&self.secret).expect("any key length");
        mac.update(scope.as_bytes());
        let tag = URL_SAFE_NO_PAD.encode(mac.finalize().into_bytes());
        format!("atlas-{home}-{}", &tag[..22])
    }

    /// Scopes as `[{topic, tables}]`. A scope with no home (an `id:` whose row names no workspace or person)
    /// is dropped: nothing may listen on it. With `may_hear`, only topics the caller may join.
    pub fn deps(&self, read: &Read, scopes: &Scopes, may_hear: Option<&dyn Fn(&str) -> bool>) -> Result<Vec<Value>> {
        let mut out = Vec::new();
        for (scope, tables) in &scopes.0 {
            // Older write receipts can still name tables that never reach live subscribers.
            let tables: Vec<_> = tables.iter().filter(|table| public_dependency(table)).collect();
            if tables.is_empty() {
                continue;
            }
            let Some(home) = home_of(read, scope)? else { continue };
            if let Some(f) = may_hear {
                if !f(&home) {
                    continue;
                }
            }
            // TS: hub/server/engine/runtime.ts:427 topicsOf. Old write receipts can still carry row-specific event keys.
            let tables: BTreeSet<_> = tables
                .iter()
                .map(|table| if table.starts_with("databaseRow:") { "databaseRows" } else { table.as_str() })
                .collect();
            out.push(json!({ "topic": self.topic(scope, &home), "tables": tables }));
        }
        Ok(out)
    }
}

/// System tables are never sent as live dependencies.
pub(crate) fn public_dependency(table: &str) -> bool {
    !table.starts_with('_')
}

/// The home of a scope: `g`, `u<user>`, or `w<workspace>`. An `id:` scope lives in its row's workspace. A row in
/// none, such as an AI connection to all of someone's spaces, lives with its person.
pub fn home_of(read: &Read, scope: &str) -> Result<Option<String>> {
    if scope == "global" {
        return Ok(Some("g".into()));
    }
    if let Some(u) = scope.strip_prefix("u:") {
        return Ok(Some(format!("u{u}")));
    }
    if let Some(w) = scope.strip_prefix("ws:") {
        return Ok(Some(format!("w{w}")));
    }
    if let Some(id) = scope.strip_prefix("id:") {
        let Some(table) = table_number_of(id).and_then(Table::from_number) else { return Ok(None) };
        // Every topic of every answer and change comes through here. The store words its own lookup the same
        // (`scope_of_id`, track.rs), so both use one compiled statement for a table.
        let sql = format!("select doc ->> '$.workspaceId', doc ->> '$.userId' from {} where id = ?1", table.name());
        let home: Option<(Option<String>, Option<String>)> =
            rusqlite_optional(read.conn().prepare_cached(&sql)?.query_row([id], |r| Ok((r.get(0)?, r.get(1)?))))?;
        return Ok(home.and_then(|(ws, user)| ws.map(|w| format!("w{w}")).or(user.map(|u| format!("u{u}")))));
    }
    Ok(None)
}

fn rusqlite_optional<T>(r: krnl_store::rusqlite::Result<T>) -> Result<Option<T>> {
    match r {
        Ok(v) => Ok(Some(v)),
        Err(krnl_store::rusqlite::Error::QueryReturnedNoRows) => Ok(None),
        Err(e) => Err(e.into()),
    }
}

/// Who may hear a topic home, from a realtime pass's claims or a caller's memberships.
pub fn may_hear(home: &str, user: Option<&str>, workspaces: &BTreeMap<String, bool>) -> bool {
    if home == "g" {
        return true;
    }
    if let Some(u) = home.strip_prefix('u') {
        return user == Some(u);
    }
    if let Some(w) = home.strip_prefix('w').or_else(|| home.strip_prefix('p')) {
        return workspaces.get(w).copied().unwrap_or(false);
    }
    false
}

/// The home of a topic name (`atlas-<home>-<tag>`).
pub fn home_of_topic(topic: &str) -> Option<&str> {
    let rest = topic.strip_prefix("atlas-")?;
    let (home, _) = rest.split_once('-')?;
    Some(home)
}

/// How many topics the core remembers the last change of. Past it, it starts again from nothing.
const TOPICS_REMEMBERED: usize = 20_000;

/// The changes since this core started, counted. An answer says how far the count was before it read, and a topic
/// how far at its last change, so a window asks again only for what has changed since (hub/src/backend/client.ts).
struct Changes {
    /// Tells this run of the core from any other, whose count says nothing here.
    core: u32,
    count: u64,
    last: HashMap<String, u64>,
    /// The count when `last` was emptied: a topic it does not name may have changed up to then.
    since: u64,
}

/// Everything sockets hear goes through here.
#[derive(Clone)]
pub struct Hub {
    tx: broadcast::Sender<Notice>,
    changes: Arc<Mutex<Changes>>,
    // A browser can reconnect with just a realtime pass. Invalidate that pass
    // as well as the gateway session when the person loses access.
    pub(crate) admissions: tokio::sync::watch::Sender<Admissions>,
}

#[derive(Clone)]
pub(crate) struct Admissions {
    initial: uuid::Uuid,
    versions: BTreeMap<String, uuid::Uuid>,
    // Only grants used for live passes. Forget the entry on revocation. A new
    // entry always gets a fresh version, including after a core restart.
    devices: BTreeMap<String, (uuid::Uuid, [u8; 32])>,
}

impl Admissions {
    pub(crate) fn version(&self, user: Option<&str>) -> uuid::Uuid {
        self.versions.get(user.unwrap_or_default()).copied().unwrap_or(self.initial)
    }

    pub(crate) fn device_current(&self, id: &str, version: uuid::Uuid) -> bool {
        self.devices.get(id).is_some_and(|(v, _)| *v == version)
    }

    pub(crate) fn revoke(&mut self, user: &str, keys: bool) {
        self.versions.insert(user.to_owned(), uuid::Uuid::new_v4());
        // Agent passes carry no user. Ask agents to renew when keys were revoked.
        if keys {
            self.versions.insert(String::new(), uuid::Uuid::new_v4());
        }
    }
}

impl Default for Hub {
    fn default() -> Self {
        // A socket that falls this far behind refreshes everything (see realtime.rs).
        let (tx, _) = broadcast::channel(4096);
        Hub {
            tx,
            changes: Arc::new(Mutex::new(Changes {
                core: uuid::Uuid::new_v4().as_fields().0,
                count: 0,
                last: HashMap::new(),
                since: 0,
            })),
            admissions: tokio::sync::watch::channel(Admissions {
                initial: uuid::Uuid::new_v4(),
                versions: BTreeMap::new(),
                devices: BTreeMap::new(),
            })
            .0,
        }
    }
}

impl Hub {
    pub(crate) fn admit_device(&self, id: &str, session: [u8; 32]) -> uuid::Uuid {
        let mut version = uuid::Uuid::new_v4();
        self.admissions.send_if_modified(|a| {
            version = a.devices.entry(id.to_owned()).or_insert((version, session)).0;
            false
        });
        version
    }

    pub(crate) fn revoke_devices(&self, ids: &[String]) {
        self.admissions.send_if_modified(|a| {
            let count = a.devices.len();
            for id in ids {
                a.devices.remove(id);
            }
            count != a.devices.len()
        });
    }

    pub(crate) fn revoke_sessions(&self, hashes: &[[u8; 32]]) {
        if !hashes.is_empty() {
            self.admissions.send_if_modified(|a| {
                let count = a.devices.len();
                a.devices.retain(|_, (_, session)| !hashes.contains(session));
                count != a.devices.len()
            });
        }
    }

    #[cfg(test)]
    pub(crate) async fn drained(&self) {
        tokio::time::timeout(std::time::Duration::from_secs(5), async {
            while !self.tx.is_empty() {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("a socket did not read the notice");
    }

    #[cfg(test)]
    pub(crate) fn has_subscribers(&self) -> bool {
        self.tx.receiver_count() > 0
    }

    pub fn subscribe(&self) -> broadcast::Receiver<Notice> {
        self.tx.subscribe()
    }

    pub fn send(&self, notice: Notice) {
        // No socket listening is fine: nothing is open.
        let _ = self.tx.send(notice);
    }

    fn changes(&self) -> std::sync::MutexGuard<'_, Changes> {
        self.changes.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// The count now. Whatever is read after this has every change up to it.
    pub(crate) fn at(&self) -> Value {
        let c = self.changes();
        json!([c.core, c.count])
    }

    /// The count at a topic's last change.
    pub(crate) fn changed_at(&self, topic: &str) -> Value {
        let c = self.changes();
        json!([c.core, c.last.get(topic).unwrap_or(&c.since)])
    }

    fn count(&self, topic: &str) {
        let mut c = self.changes();
        c.count += 1;
        let count = c.count;
        if c.last.len() >= TOPICS_REMEMBERED {
            c.last.clear();
            c.since = count;
        }
        c.last.insert(topic.to_owned(), count);
    }

    /// Tell every socket on these topics which tables changed. The change has been committed.
    pub fn changed(&self, writes: &[Value]) {
        for w in writes {
            let (Some(topic), Some(tables)) = (w["topic"].as_str(), w.get("tables")) else { continue };
            self.count(topic);
            self.send(Notice {
                topic: topic.to_owned(),
                event: "changed".into(),
                payload: json!({ "tables": tables }),
                from: None,
                user: None,
            });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // TS: hub/server/engine/readwrite.test.ts (live dependencies are ordered by scope and table).
    #[test]
    fn dependencies_are_sorted_by_scope_then_table() {
        let world = crate::functions::agent_api::tests::World::new("live-dependency-order");
        let mut scopes = Scopes::default();
        for (scope, table) in [
            ("ws:z", "runs"),
            ("ws:z", "apiKeys"),
            ("global", "workspaces"),
            ("ws:a", "messages"),
            ("ws:a", "channels"),
        ] {
            scopes.add(scope, table);
        }
        let topics = Topics::new([0; 32]);
        let actual = world.app.store.read(|read| topics.deps(read, &scopes, None)).unwrap();
        assert_eq!(
            actual,
            [
                json!({ "topic": topics.topic("global", "g"), "tables": ["workspaces"] }),
                json!({ "topic": topics.topic("ws:a", "wa"), "tables": ["channels", "messages"] }),
                json!({ "topic": topics.topic("ws:z", "wz"), "tables": ["apiKeys", "runs"] }),
            ]
        );
    }

    #[test]
    fn the_home_of_a_row_is_asked_with_one_compiled_statement_for_its_table() {
        let world = crate::functions::agent_api::tests::World::new("live-home-statement");
        let studio = world.studio("KRNL");
        let project = world.project(&studio, "Launch");
        let issue = world.issue(&studio, json!({ "projectId": project, "title": "Lift off" }));
        let issue = issue["id"].as_str().unwrap();
        let noted = world.put(Table::IssueActivity, json!({ "issueId": issue, "kind": "comment" }));
        let compiled = krnl_store::test_support::compiled(&world.app.store, |read| {
            for _ in 0..3 {
                for id in [issue, &project] {
                    assert_eq!(home_of(read, &format!("id:{id}"))?, Some(format!("w{}", studio.ws)));
                }
            }
            // The store asks the same of the issue, to say where its activity belongs.
            read.get(Table::IssueActivity, &noted).map(drop)
        });
        let compiled = compiled.unwrap();
        let of = |table: &str| compiled.iter().filter(|sql| sql.contains(&format!("$.userId' from {table} "))).count();
        assert_eq!((of("issues"), of("projects")), (1, 1), "{compiled:#?}");
    }

    #[test]
    fn a_topic_says_when_it_last_changed() {
        let hub = Hub::default();
        let write = |topic: &str| hub.changed(&[json!({ "topic": topic, "tables": ["issues"] })]);
        let count = |at: Value| at[1].as_u64().unwrap();
        let before = hub.at();
        assert_eq!(hub.changed_at("a"), before);
        write("a");
        write("b");
        assert!(count(hub.changed_at("a")) > count(before));
        assert_eq!(hub.changed_at("b"), hub.at());
        // A topic it has forgotten counts as changed.
        for n in 0..TOPICS_REMEMBERED {
            write(&n.to_string());
        }
        assert!(count(hub.changed_at("a")) > 2);
        // Another run of the core counts from nothing, under another name.
        assert_ne!(Hub::default().at()[0], hub.at()[0]);
    }

    /// Same secret and scope as today's backend gives the same topic (hub/server/engine/runtime.ts topicFor).
    #[test]
    fn topics_match_todays_format() {
        let t = Topics::new([0u8; 32]);
        let topic = t.topic("ws:abc", "wabc");
        assert!(topic.starts_with("atlas-wabc-"));
        assert_eq!(topic.len(), "atlas-wabc-".len() + 22);
        assert_eq!(home_of_topic(&topic), Some("wabc"));
        let mut ws = BTreeMap::new();
        ws.insert("abc".to_string(), true);
        assert!(may_hear("wabc", Some("me"), &ws));
        assert!(may_hear("pabc", Some("me"), &ws));
        assert!(!may_hear("wother", Some("me"), &ws));
        assert!(may_hear("ume", Some("me"), &ws));
        assert!(!may_hear("uyou", Some("me"), &ws));
    }
}

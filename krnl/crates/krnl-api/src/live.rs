//! Live updates. A query's answer names the topics and tables it read (`deps`); a write's names the
//! ones it touched. After a write commits, every socket joined to one of its topics hears which
//! tables changed and the window re-runs the queries that read them. The topic names and their
//! rules are today's (wire-protocol notes, section 6), so the UI's client needs no change.

use std::collections::{BTreeMap, BTreeSet};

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

    /// Scopes as `[{topic, tables}]`. A scope with no home (an `id:` whose row names no workspace)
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

/// The home of a scope: `g`, `u<user>`, or `w<workspace>` (an `id:` scope lives in its row's workspace).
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
        let ws: Option<String> = rusqlite_optional(read.conn().query_row(
            &format!("select doc ->> '$.workspaceId' from {} where id = ?1", table.name()),
            [id],
            |r| r.get(0),
        ))?
        .flatten();
        return Ok(ws.map(|w| format!("w{w}")));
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

/// Everything sockets hear goes through here.
#[derive(Clone)]
pub struct Hub {
    tx: broadcast::Sender<Notice>,
}

impl Default for Hub {
    fn default() -> Self {
        // A socket that falls this far behind refreshes everything (see realtime.rs).
        let (tx, _) = broadcast::channel(4096);
        Hub { tx }
    }
}

impl Hub {
    pub fn subscribe(&self) -> broadcast::Receiver<Notice> {
        self.tx.subscribe()
    }

    pub fn send(&self, notice: Notice) {
        // No socket listening is fine: nothing is open.
        let _ = self.tx.send(notice);
    }

    /// Tell every socket on these topics which tables changed.
    pub fn changed(&self, writes: &[Value]) {
        for w in writes {
            let (Some(topic), Some(tables)) = (w["topic"].as_str(), w.get("tables")) else { continue };
            self.send(Notice {
                topic: topic.to_owned(),
                event: "changed".into(),
                payload: json!({ "tables": tables }),
                from: None,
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

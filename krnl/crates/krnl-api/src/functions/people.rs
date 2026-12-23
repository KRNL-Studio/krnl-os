//! Members as the UI shows them next to what they wrote, and the members a text mentions.

use std::collections::HashMap;

use krnl_core::{AppResult, Table};
use krnl_store::{Doc, Read};
use serde_json::{json, Map, Value};

/// A member's picture, from their user row. A user row with `avatarUrl: null` gives null, as today.
fn avatar_of(r: &Read, member: &Doc) -> AppResult<Option<Value>> {
    let Some(user) = member.get("userId").and_then(Value::as_str) else { return Ok(None) };
    Ok(r.get(Table::Users, user)?.and_then(|u| u.get("avatarUrl").cloned()))
}

/// The author shape a message shows (messages.ts `authorOf`): a member gone since keeps its id and
/// reads as a human called Someone.
pub fn author_of(r: &Read, id: &str) -> AppResult<Value> {
    let member = r.get(Table::Members, id)?;
    let field = |f: &str, or: &str| {
        member.as_ref().and_then(|m| m.get(f)).filter(|v| !v.is_null()).cloned().unwrap_or_else(|| json!(or))
    };
    let mut out = json!({ "_id": id, "kind": field("kind", "human"), "name": field("name", "Someone") });
    if let Some(a) = match &member {
        Some(m) => avatar_of(r, m)?,
        None => None,
    } {
        out["avatarUrl"] = a;
    }
    Ok(out)
}

/// The person shape an issue and its activity show (issues.ts `personOf`): none for a member who
/// is gone.
pub fn person_of(r: &Read, id: &str) -> AppResult<Option<Value>> {
    let Some(m) = r.get(Table::Members, id)? else { return Ok(None) };
    let mut p = Doc::new();
    p.insert("_id".into(), json!(id));
    if let Some(a) = avatar_of(r, &m)? {
        p.insert("avatarUrl".into(), a);
    }
    for k in ["kind", "name"] {
        if let Some(v) = m.get(k) {
            p.insert(k.into(), v.clone());
        }
    }
    Ok(Some(Value::Object(p)))
}

/// Members looked up once per answer, however many rows name them (messages.ts `newCache`,
/// issues.ts `lookups`).
pub struct People<'r, 'c> {
    r: &'r Read<'c>,
    authors: HashMap<String, Value>,
    people: HashMap<String, Option<Value>>,
    names: HashMap<String, Option<String>>,
    shown: HashMap<String, Option<String>>,
}

impl<'r, 'c> People<'r, 'c> {
    pub fn new(r: &'r Read<'c>) -> Self {
        People { r, authors: HashMap::new(), people: HashMap::new(), names: HashMap::new(), shown: HashMap::new() }
    }

    pub fn author(&mut self, id: &str) -> AppResult<Value> {
        if let Some(a) = self.authors.get(id) {
            return Ok(a.clone());
        }
        let a = author_of(self.r, id)?;
        self.authors.insert(id.to_owned(), a.clone());
        Ok(a)
    }

    /// `personOf` for an optional id: none when it is not set.
    pub fn person(&mut self, id: Option<&str>) -> AppResult<Option<Value>> {
        let Some(id) = id.filter(|id| !id.is_empty()) else { return Ok(None) };
        if let Some(p) = self.people.get(id) {
            return Ok(p.clone());
        }
        let p = person_of(self.r, id)?;
        self.people.insert(id.to_owned(), p.clone());
        Ok(p)
    }

    /// `names` for only the members `shown` lets through (issues.ts `lookups`, for an issue's activity).
    pub fn names_shown<'a>(
        &mut self,
        ids: impl IntoIterator<Item = &'a str>,
        shown: &dyn Fn(&Doc) -> AppResult<bool>,
    ) -> AppResult<Value> {
        let mut out = Map::new();
        for id in ids {
            let name = match self.shown.get(id) {
                Some(n) => n.clone(),
                None => {
                    let n = match self.r.get(Table::Members, id)? {
                        Some(m) if shown(&m)? => m.get("name").and_then(Value::as_str).map(str::to_owned),
                        _ => None,
                    };
                    self.shown.insert(id.to_owned(), n.clone());
                    n
                }
            };
            if let Some(n) = name.filter(|n| !n.is_empty()) {
                out.insert(id.to_owned(), json!(n));
            }
        }
        Ok(Value::Object(out))
    }

    /// The name of each mentioned member who is still there and has one, by id (`namesFor`).
    pub fn names<'a>(&mut self, ids: impl IntoIterator<Item = &'a str>) -> AppResult<Value> {
        let mut out = Map::new();
        for id in ids {
            let name = match self.names.get(id) {
                Some(n) => n.clone(),
                None => {
                    let n = self
                        .r
                        .get(Table::Members, id)?
                        .and_then(|m| m.get("name").and_then(Value::as_str).map(str::to_owned));
                    self.names.insert(id.to_owned(), n.clone());
                    n
                }
            };
            if let Some(n) = name.filter(|n| !n.is_empty()) {
                out.insert(id.to_owned(), json!(n));
            }
        }
        Ok(Value::Object(out))
    }
}

/// The member ids a text mentions, written `<@memberId>`, each once, in order (lib/mentions.ts).
pub fn mention_ids(body: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut rest = body;
    while let Some(at) = rest.find("<@") {
        let after = &rest[at + 2..];
        let n = after.bytes().take_while(|b| b.is_ascii_lowercase() || b.is_ascii_digit()).count();
        if (10..=64).contains(&n) && after.as_bytes().get(n) == Some(&b'>') {
            let id = &after[..n];
            if !out.iter().any(|x| x == id) {
                out.push(id.to_owned());
            }
            rest = &after[n + 1..];
        } else {
            rest = after;
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mentions_are_read_as_todays_backend_reads_them() {
        let a = "k57eddnr09tpvfyds66h4qrb65xaqprx";
        let b = "k57abcdefghjkmnpqrstvwxyz0123456";
        let body = format!("<@{a}> and <@{b}>, again <@{a}>; <@short> <@{a}x <@{}>", "a".repeat(65));
        assert_eq!(mention_ids(&body), vec![a.to_owned(), b.to_owned()]);
        assert!(mention_ids("no mentions here").is_empty());
        assert!(mention_ids("<@short> <@UPPERCASEIDXX> <@abcdefghij").is_empty());
        assert_eq!(mention_ids("<@<@abcdefghij>"), vec!["abcdefghij".to_owned()]);
    }
}

//! A stand-in for what's true? (true.krnl.studio) in tests: its command endpoint as a product token calls it
//! (POST /api/command). TS: hub/tests/helpers/whats-true-standin.mjs:11-52 and :107-155, the token side only:
//! the provisioning side is off on the desktop (D4).

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use serde_json::{json, Value};

use crate::functions::js::truthy;
use crate::outbound::{Request, Response, Routes};

pub(crate) const TRUE: &str = "https://true.krnl.studio";

/// What what's true? lets a token with the read scope run (TS :14).
const TOKEN_READS: [&str; 14] = [
    "workspace.get",
    "github.status",
    "docs.list",
    "docs.get",
    "docs.check",
    "docs.report",
    "facts.list",
    "facts.usage",
    "stale.list",
    "stale.get",
    "review.list",
    "review.get",
    "legal.versions",
    "audit.list",
];
/// Never a token's, whatever its scopes (TS :16).
const PERSON_ONLY: [&str; 8] = [
    "review.decide",
    "stale.answer",
    "stale.dismiss",
    "legal.counsel",
    "legal.notice",
    "workspace.create",
    "workspace.delete",
    "product.delete",
];

#[derive(Default)]
pub(crate) struct State {
    /// `{ id, name, slug, repo, enforced, indexedAt, indexError }`.
    pub(crate) products: Vec<Value>,
    /// (product id, token, revoked).
    pub(crate) tokens: Vec<(String, String, bool)>,
    /// What a product's token reads, by product id.
    pub(crate) docs: HashMap<String, Vec<Value>>,
    pub(crate) records: HashMap<String, Vec<Value>>,
    pub(crate) facts: HashMap<String, Vec<Value>>,
    /// Every command sent, with its arguments.
    pub(crate) calls: Vec<(String, Value)>,
}

#[derive(Clone, Default)]
pub(crate) struct Standin(pub(crate) Arc<Mutex<State>>);

impl Standin {
    pub(crate) fn state(&self) -> std::sync::MutexGuard<'_, State> {
        self.0.lock().unwrap()
    }

    /// TS :45 addProduct. Returns its id.
    pub(crate) fn add_product(&self, name: &str, slug: &str) -> String {
        let mut s = self.state();
        let id = format!("prd_{}", s.products.len() + 1);
        s.products.push(json!({ "id": id, "name": name, "slug": slug, "repo": "", "enforced": null,
            "indexedAt": null, "indexError": null }));
        id
    }

    /// TS :47 addToken: a token made by hand in what's true?, as a self-hoster would paste.
    pub(crate) fn add_token(&self, product: &str) -> String {
        let token = format!("wt_{}", hex::encode(rand::random::<[u8; 32]>()));
        self.state().tokens.push((product.to_owned(), token.clone(), false));
        token
    }

    /// The commands sent, in order.
    pub(crate) fn commands(&self) -> Vec<String> {
        self.state().calls.iter().map(|(c, _)| c.clone()).collect()
    }

    /// Answers `POST {TRUE}/api/command`; anything else fails as a closed network does.
    pub(crate) fn routes(&self) -> Routes {
        let standin = self.clone();
        Routes::new().on(&format!("POST {TRUE}/api/command"), move |request| Ok(standin.handle(request)))
    }

    // TS :123-155 handle, for /api/command.
    fn handle(&self, request: &Request) -> Response {
        let answer = |status: u16, body: Value| Response::of_json(status, &body);
        let refused = |code: &str, message: &str, status: u16| {
            answer(status, json!({ "ok": false, "error": { "code": code, "message": message } }))
        };
        let body: Value = serde_json::from_str(&request.text()).unwrap_or(Value::Null);
        if !body.is_object() {
            return refused("invalid_arguments", "Expected a command envelope.", 400);
        }
        let args = body.get("args").filter(|a| !a.is_null()).cloned().unwrap_or_else(|| json!({}));
        let command = body.get("command").and_then(Value::as_str).unwrap_or_default().to_owned();
        let mut s = self.state();
        s.calls.push((command.clone(), args.clone()));
        let raw = request.header_value("authorization").and_then(|h| h.strip_prefix("Bearer "));
        let Some(product) =
            s.tokens.iter().find(|(_, token, revoked)| Some(token.as_str()) == raw && !revoked).map(|t| t.0.clone())
        else {
            return refused("unauthorized", "Invalid or revoked token.", 401);
        };
        match command_answer(&s, &product, &command, &args) {
            Ok(data) => answer(200, json!({ "ok": true, "data": data })),
            Err((code, message, status)) => refused(code, &message, status),
        }
    }
}

// TS :107-121 command.
fn command_answer(s: &State, product_id: &str, name: &str, args: &Value) -> Result<Value, (&'static str, String, u16)> {
    if PERSON_ONLY.contains(&name) {
        return Err(("forbidden", "This needs a person signed in to what's true? in their browser.".into(), 403));
    }
    if !TOKEN_READS.contains(&name) {
        return Err(("forbidden", "This token cannot run that command.".into(), 403));
    }
    if args.get("productId").is_some_and(|p| p != product_id) {
        return Err(("forbidden", "This token belongs to another product.".into(), 403));
    }
    let product = s.products.iter().find(|p| p["id"] == product_id).expect("a token's product");
    let docs = s.docs.get(product_id).cloned().unwrap_or_default();
    let arg = |key: &str| args.get(key);
    Ok(match name {
        "workspace.get" => {
            let mut shown = product.clone();
            shown.as_object_mut().unwrap().retain(|k, _| {
                ["id", "name", "slug", "repo", "enforced", "indexedAt", "indexError"].contains(&k.as_str())
            });
            json!({ "products": [shown] })
        }
        "docs.list" => {
            let matches = |d: &Value, key: &str| !truthy(arg(key)) || d.get(key) == arg(key);
            json!({ "docs": docs.iter().filter(|d| matches(d, "tier") && matches(d, "status")).collect::<Vec<_>>() })
        }
        "docs.get" => match docs.iter().find(|d| d.get("docId") == arg("docId")) {
            Some(doc) => json!({ "doc": doc }),
            None => return Err(("not_found", "Doc not found on the default branch.".into(), 404)),
        },
        "docs.check" => {
            let text = krnl_docs::pm::model::js_string(arg("text"));
            let promise = regex::Regex::new(r"(?i)within [0-9]+ hours").unwrap().is_match(&text);
            let findings = if promise {
                json!([{ "rule": "promise", "severity": "block", "match": "within 24 hours" }])
            } else {
                json!([])
            };
            json!({ "findings": findings })
        }
        "stale.list" => {
            let all = s.records.get(product_id).cloned().unwrap_or_default();
            let active = |r: &&Value| ["open", "in_progress", "in_review"].iter().any(|st| r["status"] == *st);
            let shown: Vec<&Value> = if arg("status") == Some(&json!("active")) {
                all.iter().filter(active).collect()
            } else {
                all.iter().collect()
            };
            json!({ "records": shown })
        }
        "facts.list" => json!({ "facts": s.facts.get(product_id).cloned().unwrap_or_default() }),
        "facts.usage" => {
            let facts = s.facts.get(product_id).cloned().unwrap_or_default();
            match facts.iter().find(|f| f.get("key") == arg("key")) {
                Some(fact) => json!({ "fact": fact, "uses": [], "mentions": [] }),
                None => {
                    let key = krnl_docs::pm::model::js_string(arg("key"));
                    return Err(("not_found", format!("No fact \"{key}\" on the default branch."), 404));
                }
            }
        }
        _ => json!({}),
    })
}

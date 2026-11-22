//! Counted outbound responses for isolated real-core tests. Unmatched calls fail closed.

use anyhow::{ensure, Result};
use serde::Deserialize;
use std::sync::{Condvar, Mutex};
use std::time::Duration;

use super::{Arc, Failure, Outbound, Response, ResponseFailure, Url};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Reply {
    method: String,
    url: String,
    status: u16,
    body: serde_json::Value,
    #[serde(default)]
    command: Option<String>,
    #[serde(default)]
    hold_first: bool,
}

pub(crate) struct Counts {
    replies: Vec<Reply>,
    calls: Mutex<Vec<usize>>,
    release: (Mutex<bool>, Condvar),
}

impl Counts {
    pub(crate) fn snapshot(&self) -> Vec<usize> {
        self.calls.lock().unwrap().clone()
    }

    pub(crate) fn release(&self) {
        *self.release.0.lock().unwrap() = true;
        self.release.1.notify_all();
    }
}

impl Outbound {
    pub(crate) fn h4_record_outbound(&self, replies: Vec<Reply>) -> Result<Arc<Counts>> {
        ensure!(!replies.is_empty() && replies.len() <= 32, "invalid outbound fixture size");
        for (index, reply) in replies.iter().enumerate() {
            ensure!(
                matches!(reply.method.as_str(), "GET" | "POST" | "PUT" | "PATCH" | "DELETE")
                    && (200..=599).contains(&reply.status)
                    && allowed_origin(&Url::parse(&reply.url)?),
                "invalid outbound fixture reply"
            );
            ensure!(
                replies[..index].iter().all(|previous| {
                    previous.method != reply.method || previous.url != reply.url || previous.command != reply.command
                }),
                "duplicate outbound fixture reply"
            );
        }
        let counts = Arc::new(Counts {
            calls: Mutex::new(vec![0; replies.len() + 1]),
            replies,
            release: (Mutex::new(false), Condvar::new()),
        });
        let fixture = Arc::clone(&counts);
        *self.env.write().unwrap() = Arc::new(|name| match name {
            "WHAT_CHANGED_ORIGINS" => Some("https://changes.h4.test".into()),
            "WHATS_TRUE_ORIGINS" => Some("https://docs.h4.test".into()),
            "GITHUB_WEBHOOK_SECRET" => Some("h4-local-webhook-fixture".into()),
            _ => None,
        });
        *self.fetch.write().unwrap() = Arc::new(move |request| {
            let body = request.body.as_ref().and_then(|bytes| serde_json::from_slice::<serde_json::Value>(bytes).ok());
            let command = body.as_ref().and_then(|body| body["command"].as_str());
            let slot = fixture.replies.iter().position(|reply| {
                reply.method == request.method
                    && reply.url == request.url
                    && reply.command.as_deref().is_none_or(|want| Some(want) == command)
            });
            let Some(slot) = slot else {
                fixture.calls.lock().unwrap()[fixture.replies.len()] += 1;
                return Err(ResponseFailure::Request(Failure::Network("no matching H4 fixture reply".into())));
            };
            let first = {
                let mut calls = fixture.calls.lock().unwrap();
                calls[slot] += 1;
                calls[slot] == 1
            };
            let reply = &fixture.replies[slot];
            if first && reply.hold_first {
                let (guard, _) = fixture
                    .release
                    .1
                    .wait_timeout_while(
                        fixture.release.0.lock().unwrap(),
                        request.timeout.min(Duration::from_secs(12)),
                        |released| !*released,
                    )
                    .unwrap();
                if !*guard {
                    return Err(ResponseFailure::Request(Failure::Timeout));
                }
            }
            Ok(Response::of_json(reply.status, &reply.body))
        });
        Ok(counts)
    }
}

fn allowed_origin(url: &Url) -> bool {
    url.scheme() == "https"
        && url.username().is_empty()
        && url.password().is_none()
        && url.fragment().is_none()
        && url.host_str().is_some_and(|host| {
            matches!(host, "github.com" | "api.github.com") || host.ends_with(".example") || host.ends_with(".test")
        })
}

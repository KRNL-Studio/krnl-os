//! Counted outbound responses for isolated real-core tests. Unmatched calls fail closed.

use anyhow::{Result, ensure};
use serde::Deserialize;
use std::sync::Mutex;

use super::{Arc, Failure, Outbound, Response, ResponseFailure, Url};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Reply {
    method: String,
    url: String,
    status: u16,
    body: serde_json::Value,
}

pub(crate) struct Counts {
    replies: Vec<Reply>,
    calls: Mutex<Vec<usize>>,
}

impl Counts {
    pub(crate) fn snapshot(&self) -> Vec<usize> {
        self.calls.lock().unwrap().clone()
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
                replies[..index].iter().all(|previous| previous.method != reply.method || previous.url != reply.url),
                "duplicate outbound fixture reply"
            );
        }
        let counts = Arc::new(Counts { calls: Mutex::new(vec![0; replies.len() + 1]), replies });
        let fixture = Arc::clone(&counts);
        *self.fetch.write().unwrap() = Arc::new(move |request| {
            let mut calls = fixture.calls.lock().unwrap();
            let slot =
                fixture.replies.iter().position(|reply| reply.method == request.method && reply.url == request.url);
            let Some(slot) = slot else {
                calls[fixture.replies.len()] += 1;
                return Err(ResponseFailure::Request(Failure::Network("no matching H4 fixture reply".into())));
            };
            calls[slot] += 1;
            let reply = &fixture.replies[slot];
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

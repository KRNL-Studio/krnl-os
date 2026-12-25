//! How much is read at once, and how much of what was read is held. A read takes memory while it runs, and its answer
//! takes memory until it has been sent, so both have a limit that no number of requests can pass:
//!
//! - Reads take turns, as many at once as the store keeps readers, whoever asks: a window's queries (`rpc`) and an
//!   agent's reads (`functions::agent_dispatch`). A request that only reads keeps its first turn until its answer is
//!   made, so no more of them than that are part way through one. The pages of one table that a request asks for are
//!   all cut in one turn, from one copy of its rows.
//! - A request that has gathered `GATHERED_MOST` runs no more of its queries. A window asks for the rest again.
//! - One caller has `OPEN_PER_CALLER` requests that read open at once, each until its answer is sent. The next waits
//!   for one of them, and holds up nobody else.
//!
//! A change takes no turn: the store makes one at a time already. Nor does an action, which may wait for another
//! service. Nothing that has a turn waits for one, so reads never wait for each other in a circle.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, Weak};

use bytes::Bytes;
use serde_json::Value;
use tokio::sync::{OwnedSemaphorePermit, Semaphore};

/// Twice the turns of a small machine, so one person's windows still fill every turn while some answers are sent.
pub(crate) const OPEN_PER_CALLER: usize = 8;
/// In bytes of JSON. The largest request of a trip round a workspace with 5,000 issues gathers 1.5 MB.
const GATHERED_MOST: usize = 4 * 1024 * 1024;
/// Past this many callers, those with nothing open are forgotten.
const CALLERS_KEPT: usize = 1024;

pub(crate) struct Reading {
    turns: Arc<Semaphore>,
    /// Each caller's open requests. An entry dies with the last of them.
    callers: Mutex<HashMap<String, Weak<Semaphore>>>,
    /// `GATHERED_MOST`, unless a test set it.
    pub(crate) gathered_most: std::sync::OnceLock<usize>,
}

/// A turn to read, given back when dropped.
pub(crate) struct Turn(#[allow(dead_code)] OwnedSemaphorePermit);

/// One of a caller's open requests, closed when dropped.
pub(crate) struct Open(#[allow(dead_code)] OwnedSemaphorePermit);

async fn one(of: Arc<Semaphore>) -> OwnedSemaphorePermit {
    of.acquire_owned().await.expect("it is never closed")
}

impl Reading {
    /// `at_once`: how many reads may run at the same time.
    pub(crate) fn new(at_once: usize) -> Self {
        Reading {
            turns: Arc::new(Semaphore::new(at_once.max(1))),
            callers: Mutex::default(),
            gathered_most: std::sync::OnceLock::new(),
        }
    }

    /// Wait for a turn. They are given in the order they were asked for.
    pub(crate) async fn turn(&self) -> Turn {
        Turn(one(self.turns.clone()).await)
    }

    /// Run `f` off the async threads, in its turn when it only reads. Nothing stops a read that has begun, not even its
    /// caller giving up, so the turn is the read's and not the request's.
    pub(crate) async fn off<T: Send + 'static>(
        &self,
        only_reads: bool,
        f: impl FnOnce() -> T + Send + 'static,
    ) -> Result<T, tokio::task::JoinError> {
        let turn = match only_reads {
            true => Some(self.turn().await),
            false => None,
        };
        tokio::task::spawn_blocking(move || {
            let _turn = turn;
            f()
        })
        .await
    }

    /// Wait for a turn, and take up to `most` in all if others are free as well.
    pub(crate) async fn turns(&self, most: usize) -> (Turn, Vec<Turn>) {
        let first = self.turn().await;
        let more = (1..most).map_while(|_| self.turns.clone().try_acquire_owned().ok().map(Turn)).collect();
        (first, more)
    }

    /// Open a request for `caller`, once they have fewer than `OPEN_PER_CALLER`.
    pub(crate) async fn open(&self, caller: &str) -> Open {
        let theirs = {
            let mut callers = self.callers.lock().unwrap_or_else(|e| e.into_inner());
            if callers.len() >= CALLERS_KEPT {
                callers.retain(|_, open| open.strong_count() > 0);
            }
            let known = callers.get(caller).and_then(Weak::upgrade);
            known.unwrap_or_else(|| {
                let new = Arc::new(Semaphore::new(OPEN_PER_CALLER));
                callers.insert(caller.to_owned(), Arc::downgrade(&new));
                new
            })
        };
        Open(one(theirs).await)
    }

    pub(crate) fn gathered_most(&self) -> usize {
        *self.gathered_most.get_or_init(|| GATHERED_MOST)
    }
}

/// How long `v` is as JSON, without making the text.
pub(crate) fn json_len(v: &Value) -> usize {
    struct Count(usize);
    impl std::io::Write for Count {
        fn write(&mut self, part: &[u8]) -> std::io::Result<usize> {
            self.0 += part.len();
            Ok(part.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }
    let mut count = Count(0);
    // Nothing fails: the count takes every byte, and a `Value` always has a text.
    let _ = serde_json::to_writer(&mut count, v);
    count.0
}

/// `text` as an answer's body, which keeps its request open until the last of it is sent or its connection closes.
pub(crate) fn body_of(text: Vec<u8>, open: Option<Open>) -> Bytes {
    struct Sending(Vec<u8>, #[allow(dead_code)] Option<Open>);
    impl AsRef<[u8]> for Sending {
        fn as_ref(&self) -> &[u8] {
            &self.0
        }
    }
    Bytes::from_owner(Sending(text, open))
}

#[cfg(test)]
mod tests {
    use futures_util::FutureExt;
    use serde_json::json;

    use super::*;

    #[test]
    fn a_request_takes_the_turns_that_are_free_and_the_next_waits_for_one() {
        let reading = Reading::new(4);
        let (first, more) = reading.turns(3).now_or_never().unwrap();
        assert_eq!(more.len(), 2);
        // One is left, so a request that could use four gets that one, and the one after it waits.
        let (last, none) = reading.turns(4).now_or_never().unwrap();
        assert!(none.is_empty());
        let mut next = Box::pin(reading.turns(4));
        assert!(next.as_mut().now_or_never().is_none());
        drop(more);
        // It asked for its first turn alone, and finds the other one free by the time it has it.
        assert_eq!(next.now_or_never().unwrap().1.len(), 1);
        drop((first, last));
        assert_eq!(reading.turns.available_permits(), 4);
    }

    #[tokio::test]
    async fn a_read_keeps_its_turn_until_it_ends_when_its_caller_gives_up() {
        let reading = Reading::new(1);
        let (began, begins) = tokio::sync::oneshot::channel();
        let (go_on, wait) = std::sync::mpsc::channel::<()>();
        let mut asked = Box::pin(reading.off(true, move || {
            let _ = began.send(());
            let _ = wait.recv();
        }));
        tokio::select! {
            _ = &mut asked => unreachable!("it waits"),
            read = begins => read.unwrap(),
        }
        drop(asked);
        assert_eq!(reading.turns.available_permits(), 0);
        // What does not only read takes no turn.
        assert_eq!(reading.off(false, || 1).await.unwrap(), 1);
        go_on.send(()).unwrap();
        assert_eq!(reading.off(true, || 2).await.unwrap(), 2);
    }

    #[test]
    fn a_callers_request_stays_open_until_its_answer_is_sent_and_holds_up_nobody_else() {
        let reading = Reading::new(4);
        let sending: Vec<Bytes> = (0..OPEN_PER_CALLER)
            .map(|_| body_of(b"{}".to_vec(), Some(reading.open("ana").now_or_never().unwrap())))
            .collect();
        let mut next = Box::pin(reading.open("ana"));
        assert!(next.as_mut().now_or_never().is_none());
        assert!(reading.open("bo").now_or_never().is_some());
        // The server holds a part of an answer while it sends it: the request is open until that is gone too.
        let mut sending = sending.into_iter();
        let answer = sending.next().unwrap();
        let part = answer.slice(1..);
        drop(answer);
        assert!(next.as_mut().now_or_never().is_none());
        drop(part);
        assert!(next.now_or_never().is_some());
    }

    #[test]
    fn a_caller_with_nothing_open_is_forgotten() {
        let reading = Reading::new(4);
        let open = reading.open("ana").now_or_never().unwrap();
        for i in 0..CALLERS_KEPT {
            drop(reading.open(&format!("caller {i}")).now_or_never().unwrap());
        }
        let callers = reading.callers.lock().unwrap();
        assert!(callers.len() < 8 && callers.contains_key("ana"), "{}", callers.len());
        drop(open);
    }

    #[test]
    fn the_length_of_an_answer_is_that_of_its_text() {
        for v in [json!(null), json!({ "a": [1, 2.5, "é\n\"", true], "b": {} }), json!("x".repeat(9000))] {
            assert_eq!(json_len(&v), v.to_string().len());
        }
    }
}

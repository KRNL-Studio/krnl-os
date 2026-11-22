//! Admission to the app database's single SQLite writer. A foreground request can pass
//! waiting maintenance transactions. The current transaction always commits or rolls back
//! as a unit, and maintenance gets a turn under sustained foreground load.

use std::ops::Deref;
use std::sync::{Condvar, Mutex};

use rusqlite::Connection;

const REQUEST_TURNS: usize = 4;

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum Lane {
    Request,
    Background,
}

#[derive(Default)]
struct Waiting {
    next: usize,
    serving: usize,
}

impl Waiting {
    fn pending(&self) -> bool {
        self.next != self.serving
    }
}

struct State {
    connection: Option<Connection>,
    waiting: [Waiting; 2],
    request_turns: usize,
}

impl State {
    fn next_lane(&self) -> Lane {
        if self.waiting[Lane::Request as usize].pending()
            && (!self.waiting[Lane::Background as usize].pending() || self.request_turns < REQUEST_TURNS)
        {
            Lane::Request
        } else {
            Lane::Background
        }
    }
}

pub(crate) struct Writer {
    state: Mutex<State>,
    changed: Condvar,
}

impl Writer {
    pub(crate) fn new(connection: Connection) -> Self {
        Self {
            state: Mutex::new(State { connection: Some(connection), waiting: Default::default(), request_turns: 0 }),
            changed: Condvar::new(),
        }
    }

    pub(crate) fn take(&self, lane: Lane) -> Turn<'_> {
        let mut state = self.state.lock().unwrap();
        let index = lane as usize;
        let ticket = state.waiting[index].next;
        state.waiting[index].next = ticket.wrapping_add(1);
        while state.connection.is_none() || state.next_lane() != lane || state.waiting[index].serving != ticket {
            state = self.changed.wait(state).unwrap();
        }
        state.waiting[index].serving = ticket.wrapping_add(1);
        if lane == Lane::Request && state.waiting[Lane::Background as usize].pending() {
            state.request_turns += 1;
        } else {
            state.request_turns = 0;
        }
        Turn { writer: self, connection: state.connection.take() }
    }
}

pub(crate) struct Turn<'a> {
    writer: &'a Writer,
    connection: Option<Connection>,
}

impl Deref for Turn<'_> {
    type Target = Connection;

    fn deref(&self) -> &Self::Target {
        self.connection.as_ref().expect("writer turn owns its connection")
    }
}

impl Drop for Turn<'_> {
    fn drop(&mut self) {
        self.writer.state.lock().unwrap().connection = self.connection.take();
        self.writer.changed.notify_all();
    }
}

#[cfg(test)]
mod tests {
    use std::sync::mpsc;
    use std::time::{Duration, Instant};

    use super::*;
    use crate::{temp_db, Doc, Store, Table};

    #[test]
    fn sync_local_request_takes_the_writer_before_the_next_seal_transaction() {
        let store = Store::open(&temp_db("sync-writer-foreground"), &[41; 32]).unwrap();
        let busy = store.writer.take(Lane::Background);
        let (release_seal, paused) = mpsc::channel();
        let (reply, written) = mpsc::channel();
        let wait_for_tickets = |count| {
            let started = Instant::now();
            loop {
                let waiting = store
                    .writer
                    .state
                    .lock()
                    .unwrap()
                    .waiting
                    .iter()
                    .map(|lane| lane.next.wrapping_sub(lane.serving))
                    .sum::<usize>();
                if waiting == count {
                    return;
                }
                assert!(started.elapsed() < Duration::from_secs(5), "writer did not receive its ticket");
                std::thread::yield_now();
            }
        };
        let result = std::thread::scope(|threads| {
            let store = &store;
            threads.spawn(move || {
                store
                    .write(|_| {
                        let _ = paused.recv_timeout(Duration::from_secs(5));
                        Ok(())
                    })
                    .unwrap();
            });
            wait_for_tickets(1);
            threads.spawn(move || {
                let row = store.write_for_request(|w| w.insert(Table::Users, Doc::new())).unwrap();
                let _ = reply.send(row);
            });
            wait_for_tickets(2);
            // The prior transaction releases the writer. The next seal transaction is still held
            // open by the test. The local transaction must commit before that transaction begins.
            drop(busy);
            let result = written.recv_timeout(Duration::from_secs(2));
            release_seal.send(()).unwrap();
            result
        });
        let row = result.expect("local request waited for the held seal transaction");
        assert!(store.read(|r| r.get(Table::Users, &row)).unwrap().is_some());
    }
}

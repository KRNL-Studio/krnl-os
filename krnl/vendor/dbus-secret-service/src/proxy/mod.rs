// Copyright 2016-2024 dbus-secret-service Contributors
//
// Licensed under the Apache License, Version 2.0, <LICENSE-APACHE or
// http://apache.org/licenses/LICENSE-2.0> or the MIT license <LICENSE-MIT or
// http://opensource.org/licenses/MIT>, at your option. This file may not be
// copied, modified, or distributed except according to those terms.

pub mod collection;
pub mod item;
pub mod prompt;
pub mod service;

use dbus::blocking::{Connection, Proxy};
use std::time::Duration;

/// KRNL OS's one change to this crate: how long a call waits for the Secret Service's answer. It was
/// 2 seconds. GNOME Keyring answers a save only once the key is on the disk (it calls fsync), so a
/// first launch failed while its key was being saved. On a busy SSD that has taken 23 seconds, too
/// close to the D-Bus library's own default of 25. A keyring that crashes is still noticed at once,
/// since the bus answers for it, so only one that hangs is waited for this long.
const ANSWER_WITHIN: Duration = Duration::from_secs(60);

pub fn new_proxy<'a, 'b>(connection: &'b Connection, path: &'a str) -> Proxy<'a, &'b Connection> {
    connection.with_proxy(crate::ss::SS_DBUS_DEST, path, ANSWER_WITHIN)
}

# dbus-secret-service, with one change

This is [dbus-secret-service](https://github.com/open-source-cooperative/dbus-secret-service) 4.1.0
from crates.io, the client the `keyring` crate uses for the Secret Service on Linux. Its licence is
MIT or Apache 2.0 (`LICENSE-MIT`, `LICENSE-APACHE`).

**The change** is in `src/proxy/mod.rs`. A call waits 60 seconds for the keyring's answer. The
published crate waits 2 and has no setting for it (4.2.1 is the same). GNOME Keyring answers a save
only once the key is on the disk. Just after a large download that can take longer than 2 seconds,
and KRNL OS then would not open on its first launch. We have measured 23 seconds on a busy SSD.

`crates/krnl-keys/tests/slow_keyring.rs` fails without the change. The only other edit removes a pair of
needless brackets in `src/error.rs` that the compiler warns about, as 4.2.0 does.

**To drop this copy:** once a published version waits longer or lets us say how long, delete this
folder and the `[patch.crates-io]` entry in `krnl/Cargo.toml`.

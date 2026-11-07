//! Sharing a KRNL OS workspace with no KRNL server, on `krnl-identity`'s keys and membership log:
//! scope keys sealed to member devices (`keys`), sealed change batches (`seal`), which scope a
//! table's rows go in (`scope`), invite links (`invite`), this device's sync database (`store`), and
//! one device's side of the protocol (`profile`). See the track spec (KRNL OS doc "T3: sharing a
//! workspace with no KRNL server", KOB-183).
//!
//! DRAFT. Built against the recommended answers to the GATE-SYNC questions; nothing here merges
//! until GATE-SYNC clears. Each answer sits in one place, named in the draft PR.

mod aead;
pub mod invite;
pub mod keys;
pub mod profile;
pub mod scope;
pub mod seal;
pub mod store;

pub use keys::{KeyId, KeyRecord, KeyView, Made, ScopeKey, SignedKeyRecord};
pub use scope::Scope;
pub use seal::{Batch, BatchHeader, Opened, Refusal};

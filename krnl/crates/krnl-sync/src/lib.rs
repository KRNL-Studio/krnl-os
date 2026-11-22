//! Sharing a KRNL OS workspace with no KRNL server, on `krnl-identity`'s keys and membership log:
//! scope keys sealed to member devices (`keys`), sealed change batches (`seal`), which scope a
//! table's rows go in (`scope`), invite links (`invite`), this device's sync database (`store`), and
//! one device's side of the protocol (`profile`), and that protocol over iroh (`net`). See the track spec (KRNL OS doc "T3: sharing a
//! workspace with no KRNL server", KOB-183).
//!
//! Built on the GATE-SYNC answers (the track spec names where each sits). Nothing turns sync on:
//! the desktop app and krnld do not use this crate yet, and the blockers left are on KOB-183.

mod aead;
pub mod backup;
pub mod blob_transfer;
pub mod cut_proof;
pub mod invite;
pub mod keys;
pub mod net;
pub mod profile;
pub mod row_admission;
pub mod scope;
pub mod seal;
pub mod store;
pub mod sync_pages;

pub use keys::{KeyId, KeyRecord, KeyView, Made, ScopeKey, SignedKeyRecord};
pub use scope::Scope;
pub use seal::{Batch, BatchHeader, Opened, Refusal};

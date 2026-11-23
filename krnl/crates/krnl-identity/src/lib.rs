//! Who a device and a person are in KRNL OS, with no KRNL server: KOB-18's identity keys, as the
//! T3 track spec (KOB-183) designs them.
//!
//! - A device has one random 32-byte root, which the desktop app keeps in the OS keychain through
//!   krnl-keys. Every device key is derived from it under a label of its own (`DeviceKeys`).
//! - A person is a user key made from 24 recovery words (`RecoveryWords`, `UserKeys`). The words
//!   alone make the same person again, so nothing needs backing up anywhere.
//! - No device keeps the user key. The words make it when the person signs up and when they
//!   recover; each device otherwise acts with its own device key. So removing a stolen device cuts
//!   it off: it never held the person's key, and what is sealed after goes to the remaining
//!   devices only.
//! - Who is in a workspace, with which role, on which devices, is a log of entries signed by
//!   devices (`log`), replayed the same way on every device. A first entry and an invite may carry
//!   a KRNL license (`license`), which nothing checks yet.
//! - A person adds a device by a short code approved on a device they already have, or recovers
//!   with the 24 words alone (`pairing`). No key moves between devices.
//!
//! Nothing here touches the network or the disk.

pub mod backup;
pub mod crypto;
pub mod device;
pub mod license;
pub mod log;
pub mod pairing;
pub mod user;

pub use crypto::{Domain, Hash32, KemPub, Sig, SignPub};
pub use device::{DeviceId, DeviceKeys, DeviceRoot};
pub use license::{License, LicenseTerms};
pub use log::{
    replay, AuthorityEpoch, Body, Bootstrap, Control, ControlFeature, ControlPlace, ControlRecord, Controls, CutStream,
    DeviceCard, Entry, GrantLevels, ImportPin, Join, MemberGrants, MemberRoleChange, Origin, PolicyAddress,
    PolicyUpdate, Role, ScopeCut, ScopePolicy, ScopeRight, SignedCard, SignedEntry, Signer, State, UserCard,
    WorkspaceId,
};
pub use pairing::{recover, Asking, Challenged, PairAnswer, PairApproval, PairRequest, Pairing, PairingOffer, Pending};
pub use user::{RecoveryWords, UserId, UserKeys};

//! Who a device and a person are in KRNL OS, with no KRNL server: KOB-18's identity keys, as the
//! T3 track spec (KOB-183) designs them.
//!
//! - A device has one random 32-byte root, which the desktop app keeps in the OS keychain through
//!   krnl-keys. Every device key is derived from it under a label of its own (`DeviceKeys`).
//! - A person is a user key made from 24 recovery words (`RecoveryWords`, `UserKeys`). The words
//!   alone make the same person again, so nothing needs backing up anywhere.
//! - The user key reaches each of that person's devices sealed to the device's key
//!   (`UserKeyTransfer`). At rest a device keeps only its own copy, which opens only with the device
//!   key, so the user key is never stored in the clear.
//!
//! Nothing here touches the network or the disk.

pub mod crypto;
pub mod device;
pub mod transfer;
pub mod user;

pub use crypto::{Domain, KemPub, Sig, SignPub};
pub use device::{DeviceId, DeviceKeys, DeviceRoot};
pub use transfer::UserKeyTransfer;
pub use user::{RecoveryWords, UserId, UserKeys};

//! KRNL OS's domain, with no IO: ids, the hybrid logical clock that orders changes across devices,
//! the access proofs every reply to a client must carry, and the errors the UI understands.

pub mod access;
pub mod collate;
pub mod error;
pub mod hlc;
pub mod id;
pub mod managed_refs;
pub mod parents;
pub mod sync_types;
pub mod text_search;

pub use access::{Viewer, Visible};
pub use error::{AppError, AppResult};
pub use hlc::{Clock, Hlc};
pub use id::{new_id, table_number_of, Table};

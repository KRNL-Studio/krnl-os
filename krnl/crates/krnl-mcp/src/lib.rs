//! KRNL OS's MCP server, served by the core on this device, so an agent on this machine talks to its
//! own machine's KRNL OS and never to a KRNL server.
//!
//! - `protocol.rs`: hub/server/mcp.ts, the JSON response mode of Streamable HTTP, ported as written:
//!   the versions, the checks on headers and metadata, and the errors, with the same codes and words.
//! - `catalog.rs`: the device kit's tools (hub/public/agent/atlas-tools.mjs, as `tools.json`), the
//!   catalogs hub/server/handler.ts makes of them for agents and for people, and the check that a call
//!   passes only arguments its tool defines.
//! - `merged.rs`: the tools that stand for a family of others, and the call each one means.
//! - `groups.rs`: every write action with the group a person sets Allow, Ask me or Off for.
//! - `spaces.rs`: which of a person's spaces a call is about, for a connection that covers them all.
//! - `order.rs`: the order an object's keys were sent in, which refusals name them in.
//!
//! Like mcp.ts, it is handed what it serves (`Backend`): who a bearer token is, and how to run a tool.
//! krnl-api gives it the agent API.

mod catalog;
mod groups;
mod lean;
mod merged;
mod order;
mod protocol;
mod spaces;

pub use catalog::*;
pub use groups::*;
pub use lean::lean;
pub use merged::{meant, shown, Merged, Op, Shown};
pub use order::{keys_as_run, keys_in_order};
pub use protocol::*;
pub use spaces::*;

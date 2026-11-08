//! KRNL OS's MCP server, served by the core on this device, so an agent on this machine talks to its
//! own machine's KRNL OS and never to a KRNL server.
//!
//! - `protocol.rs`: hub/server/mcp.ts, the JSON response mode of Streamable HTTP, ported as written:
//!   the versions, the checks on headers and metadata, and the errors, with the same codes and words.
//! - `catalog.rs`: the device kit's tools (hub/public/agent/atlas-tools.mjs, as `tools.json`), the
//!   catalogs hub/server/handler.ts makes of them for agents and for people, and the check that a call
//!   passes only arguments its tool defines.
//! - `order.rs`: the order an object's keys were sent in, which refusals name them in.
//!
//! Like mcp.ts, it is handed what it serves (`Backend`): who a bearer token is, and how to run a tool.
//! krnl-api gives it the agent API.

mod catalog;
mod order;
mod protocol;

pub use catalog::*;
pub use order::{keys_as_run, keys_in_order};
pub use protocol::*;

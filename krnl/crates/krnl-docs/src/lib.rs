//! KRNL OS's documents (T6, KOB-186). A doc is stored as a Yjs document (`yrs`) laid out as
//! y-prosemirror lays out a ProseMirror document, so two devices' edits merge, while the API keeps
//! answering in today's shapes: BlockNote blocks, Markdown, revisions and ProseMirror steps.
//!
//! - `pm`: today's ProseMirror schema and the parts of prosemirror-model it needs.
//! - `nodes`: BlockNote's conversions between blocks and nodes.
//! - `document`: the port of `hub/convex/lib/document.ts`.
//! - `yjs`: a document as a Yjs `XmlFragment`, read and written as y-prosemirror does.
//! - `blocknote`: the port of `hub/convex/lib/blocknote.ts`, Markdown to blocks and back.
//! - `knowledge`: the port of `hub/convex/lib/knowledge.ts` (search words, ranking, page text).
//! - `smallest`: the smallest edit that turns a page into another.
//! - `js`: JSON with JavaScript's key order, and JavaScript's rules for strings and numbers.
//!
//! No IO: the store and the API live in `krnl-store` and `krnl-api`.

pub mod blocknote;
pub mod document;
pub mod guards;
pub mod js;
pub mod knowledge;
pub mod nodes;
pub mod pm;
pub mod revisions;
pub mod smallest;
mod stored_text;
pub mod yjs;

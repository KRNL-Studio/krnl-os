//! A document as Yjs data, using the y-prosemirror 1.3.7 layout with the extensions below.
//! One `XmlFragment` named "document-store" holds the
//! doc's content; each non-text child is a `Y.XmlElement` named for its type, carrying its
//! attributes. Each run of text nodes is one `Y.XmlText`, with marks as formatting attributes
//! (`{markName: mark.attrs}`).
//!
//! Reading follows y-prosemirror's `createNodeFromYElement`, except that it never deletes
//! anything. Where concurrent edits left content the schema refuses (two contents in one block,
//! two child groups, an empty group, a repeated block id, marks that exclude each other), it is
//! repaired the same way on every device, so two devices holding the same updates show the same
//! document. Writing follows its `updateYFragment`: the smallest change that makes the Yjs data
//! match the new document, so edits from two devices merge.
//!
//! Where this differs from y-prosemirror, on purpose:
//! - Elements carry marks as `_mark_` attributes with the same keys and values as text marks.
//!   A null node attribute is stored explicitly when the schema default differs from null.
//! - Blocks are matched by block id, not by position. y-prosemirror rewrote a moved block's
//!   neighbours in place, so another device's edit to one of them landed in the wrong block.
//!   Child groups that two devices each added stay apart in Yjs and are written as one list.
//! - A run of adjacent `Y.XmlText`s (two devices typing into one empty block) is read and updated
//!   as one text, instead of the first one being rewritten with the others' content and the rest
//!   deleted. Two devices doing that rewrite at once would each copy the text and duplicate it.
//! - Text formatted with a mark of another name never counts as equal (y-prosemirror's
//!   `equalYTextPText` takes bold text for italic text, so turning one into the other was lost).
//! - Formatting keys are taken from the text's formatting runs, not from every formatting item
//!   (yrs does not expose the items), which changes no visible state.

use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use serde_json::{Map, Value};
use yrs::types::text::YChange;
use yrs::types::{Attrs, Delta};
use yrs::updates::decoder::Decode;
use yrs::updates::encoder::Encode;
use yrs::{
    Any, BranchID, ClientID, Doc, IdSet, OffsetKind, Options, Out, ReadTxn, StateVector, Text, Transact,
    TransactionMut, Update, Xml, XmlElementPrelim, XmlElementRef, XmlFragment, XmlFragmentRef, XmlOut, XmlTextPrelim,
    XmlTextRef, ID,
};

use crate::pm::model::{allowed_marks, len16, Fragment, Mark, Node};
use crate::pm::schema::{schema, NodeTypeId};

/// The fragment y-prosemirror binds the editor to (BlockNote's `collaboration.fragment`).
pub const FRAGMENT: &str = "document-store";

#[derive(Debug, thiserror::Error)]
pub enum YjsError {
    #[error("Invalid Yjs update: {0}")]
    Update(String),
}

/// What reading had to change so the document fits the schema.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Repair {
    /// Something this schema cannot hold was left out of the view (it stays in the Yjs data
    /// until the document is next written).
    Dropped(String),
    /// Several child groups in one place: their blocks were joined, in order.
    MergedGroups,
    /// A block with several contents: each extra content became a block right after it.
    SplitContent,
    /// A block without content got an empty paragraph.
    MissingContent,
    /// Content outside a block was put into one.
    Wrapped,
    /// A missing or repeated block id was replaced with one derived from the block's Yjs id.
    BlockId,
    /// A node carried marks that exclude each other.
    Marks,
    /// Required content was missing and was filled in (an empty table cell, say).
    Filled,
    /// The document had no blocks: it got one empty paragraph.
    EmptyDocument,
}

/// The node each Yjs type was last read as or written from, so a node a step left alone is
/// matched by identity (y-prosemirror's `meta.mapping`). Only types read without repair are in it.
#[derive(Default)]
pub struct Mapping(HashMap<BranchID, Mapped>);

enum Mapped {
    Node(Node),
    Texts(Vec<Node>),
}

impl Mapping {
    pub fn len(&self) -> usize {
        self.0.len()
    }
    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }
}

/// A document read from Yjs.
pub struct Read {
    pub doc: Node,
    pub mapping: Mapping,
    pub repairs: Vec<Repair>,
}

/// One document's Yjs state on this device.
pub struct YDoc {
    doc: Doc,
    root: XmlFragmentRef,
}

impl YDoc {
    /// An empty document. `client_id` (53 bits) names this device's edits in the updates; two
    /// devices must never share one, so take a fresh random one each time a document is loaded.
    pub fn new(client_id: u64) -> YDoc {
        // JavaScript counts text in UTF-16 units; yrs must too, or indexes from y-prosemirror and
        // ProseMirror positions land in the wrong place.
        let options = Options { offset_kind: OffsetKind::Utf16, ..Options::with_client_id(ClientID::new(client_id)) };
        let doc = Doc::with_options(options);
        let root = doc.get_or_insert_xml_fragment(FRAGMENT);
        YDoc { doc, root }
    }

    /// A document from its stored state (any number of updates, in any order, repeats allowed).
    pub fn load(client_id: u64, updates: &[&[u8]]) -> Result<YDoc, YjsError> {
        let doc = YDoc::new(client_id);
        for update in updates {
            doc.apply(update)?;
        }
        Ok(doc)
    }

    /// The same for updates that were each made on a document holding all the ones before it, as one core makes them.
    /// The time `load` takes grows with the square of how many editors there were, and this does not.
    ///
    /// These are the only updates that can go in together. No two of them were ever put in one place without knowing
    /// of each other, so what each builds on says where it goes. Where two devices did that, yrs may order what they
    /// wrote by the order it is given, and both devices must read the same document: use `load`.
    pub fn load_serial(client_id: u64, updates: &[&[u8]]) -> Result<YDoc, YjsError> {
        let doc = YDoc::new(client_id);
        let mut txn = doc.doc.transact_mut();
        let mut joined = Joined::default();
        for update in updates {
            joined.add(decode(update)?, &mut txn)?;
        }
        joined.apply(&mut txn)?;
        drop(txn);
        Ok(doc)
    }

    /// Applies an update from another device. Applying one twice changes nothing.
    pub fn apply(&self, update: &[u8]) -> Result<(), YjsError> {
        apply(decode(update)?, &mut self.doc.transact_mut())
    }

    /// Whether every update applied so far is part of the document. An update that builds on one
    /// not yet applied (another device's, still on its way) waits inside Yjs, unread, until it comes.
    pub fn complete(&self) -> bool {
        !self.doc.transact().has_missing_updates()
    }

    /// The whole state as one update.
    pub fn state(&self) -> Vec<u8> {
        self.doc.transact().encode_state_as_update_v1(&StateVector::default())
    }

    /// What this device has, for another device to send only what it lacks.
    pub fn state_vector(&self) -> Vec<u8> {
        self.doc.transact().state_vector().encode_v1()
    }

    /// What this device has that a device with `state_vector` lacks.
    pub fn diff(&self, state_vector: &[u8]) -> Result<Vec<u8>, YjsError> {
        let sv = StateVector::decode_v1(state_vector).map_err(|e| YjsError::Update(e.to_string()))?;
        Ok(self.doc.transact().encode_state_as_update_v1(&sv))
    }

    /// The document as ProseMirror sees it.
    pub fn read(&self) -> Read {
        let txn = self.doc.transact();
        let mut reader = Reader { txn: &txn, mapping: Mapping::default(), repairs: Vec::new(), ids: HashSet::new() };
        let doc = reader.root(&self.root);
        Read { doc, mapping: reader.mapping, repairs: reader.repairs }
    }

    /// The Yjs data's shape (what `ydump.ts` in krnl/tools/docs-oracle gives for y-prosemirror's),
    /// to compare the two.
    pub fn dump(&self) -> Value {
        let txn = self.doc.transact();
        Value::Array(self.root.children(&txn).map(|c| dump(&txn, &c)).collect())
    }

    /// Makes the Yjs data match `doc` (y-prosemirror's `updateYFragment`) and returns the update
    /// this made, for the other devices. `mapping` is the one `read` gave for the same state.
    pub fn write(&self, doc: &Node, mapping: &mut Mapping) -> Vec<u8> {
        let mut txn = self.doc.transact_mut();
        let mut writer = Writer { txn: &mut txn, mapping };
        writer.update_root(&self.root, doc);
        txn.encode_update_v1()
    }
}

fn decode(update: &[u8]) -> Result<Update, YjsError> {
    Update::decode_v1(update).map_err(|e| YjsError::Update(e.to_string()))
}

fn apply(update: Update, txn: &mut TransactionMut) -> Result<(), YjsError> {
    #[cfg(test)]
    tests::APPLIED.with(|n| n.set(n.get() + 1));
    txn.apply_update(update).map_err(|e| YjsError::Update(e.to_string()))
}

/// Updates that go into a document together. For each one it applies, yrs copies the list of everyone who ever changed
/// the document, and every load edits under an id of its own: a page of 5,000 keystrokes took 0.6 s to load.
#[derive(Default)]
struct Joined {
    editors: HashSet<ClientID>,
    added: Update,
    deleted: IdSet,
}

impl Joined {
    fn add(&mut self, update: Update, txn: &mut TransactionMut) -> Result<(), YjsError> {
        let editors: Vec<ClientID> = update.insertions(true).iter().map(|(editor, _)| *editor).collect();
        // Only updates by different editors are put side by side. The next one by the same editor waits for the first.
        if editors.iter().any(|editor| self.editors.contains(editor)) {
            std::mem::take(self).apply(txn)?;
        }
        self.editors.extend(editors);
        self.deleted.merge_with(update.delete_set().clone());
        self.added.merge(update);
        Ok(())
    }

    /// yrs's `merge` leaves out what an update deletes, so that follows in an update that adds nothing.
    fn apply(self, txn: &mut TransactionMut) -> Result<(), YjsError> {
        apply(self.added, txn)?;
        let mut deleted = vec![0];
        deleted.extend(self.deleted.encode_v1());
        apply(decode(&deleted)?, txn)
    }
}

// ---------------------------------------------------------------- values

/// A Yjs value as JSON; `None` for `undefined`.
pub fn any_to_json(a: &Any) -> Option<Value> {
    Some(match a {
        Any::Null => Value::Null,
        Any::Undefined => return None,
        Any::Bool(b) => Value::Bool(*b),
        Any::Number(n) => js_number(*n),
        Any::BigInt(n) => Value::from(*n),
        Any::String(s) => Value::String(s.to_string()),
        Any::Buffer(b) => Value::Array(b.iter().map(|x| Value::from(*x)).collect()),
        // JSON.stringify writes an undefined array item as null.
        Any::Array(items) => Value::Array(items.iter().map(|i| any_to_json(i).unwrap_or(Value::Null)).collect()),
        Any::Map(m) => Value::Object(m.iter().filter_map(|(k, v)| any_to_json(v).map(|v| (k.clone(), v))).collect()),
    })
}

/// JSON as a Yjs value. Numbers stay JavaScript numbers (`Any::Number`): a `BigInt` would reach
/// y-prosemirror as `1n`, not `1`.
pub fn json_to_any(v: &Value) -> Any {
    match v {
        Value::Null => Any::Null,
        Value::Bool(b) => Any::Bool(*b),
        Value::Number(n) => Any::Number(n.as_f64().unwrap_or(0.0)),
        Value::String(s) => Any::String(s.as_str().into()),
        Value::Array(a) => Any::Array(a.iter().map(json_to_any).collect::<Vec<_>>().into()),
        Value::Object(o) => Any::Map(Arc::new(o.iter().map(|(k, v)| (k.clone(), json_to_any(v))).collect())),
    }
}

fn js_number(n: f64) -> Value {
    if n.fract() == 0.0 && n.abs() <= 9_007_199_254_740_991.0 {
        Value::from(n as i64)
    } else {
        serde_json::Number::from_f64(n).map(Value::Number).unwrap_or(Value::Null)
    }
}

fn attr_any(v: &Option<Value>) -> Any {
    match v {
        None => Any::Undefined,
        Some(v) => json_to_any(v),
    }
}

/// An attribute object as JavaScript holds it: keys in order, `None` for an `undefined` value.
type JsObject = Vec<(String, Option<Value>)>;

fn object_of_value(o: &Map<String, Value>) -> JsObject {
    o.iter().map(|(k, v)| (k.clone(), Some(v.clone()))).collect()
}

fn object_of_any(a: &Any) -> JsObject {
    match a {
        Any::Map(m) => m.iter().map(|(k, v)| (k.clone(), any_to_json(v))).collect(),
        Any::Array(items) => items.iter().enumerate().map(|(i, v)| (i.to_string(), any_to_json(v))).collect(),
        _ => Vec::new(),
    }
}

fn mark_attrs(m: &Mark) -> JsObject {
    let specs = &schema().mark(m.ty).attrs;
    specs.iter().zip(m.attrs.iter()).map(|(a, v)| (a.name.clone(), v.clone())).collect()
}

fn get<'a>(o: &'a JsObject, key: &str) -> Option<&'a Option<Value>> {
    o.iter().find(|(k, _)| k == key).map(|(_, v)| v)
}

/// JavaScript's `===` on two attribute values (`None` is `undefined`). Objects are never `===`
/// unless they are one object, and these never are.
fn strict_eq(a: Option<&Value>, b: Option<&Value>) -> bool {
    match (a, b) {
        (None, None) => true,
        (Some(Value::Null), Some(Value::Null)) => true,
        (Some(Value::Bool(x)), Some(Value::Bool(y))) => x == y,
        (Some(Value::Number(x)), Some(Value::Number(y))) => x.as_f64() == y.as_f64(),
        (Some(Value::String(x)), Some(Value::String(y))) => x == y,
        _ => false,
    }
}

fn equal_attr(l: Option<&Value>, r: Option<&Value>) -> bool {
    match (l, r) {
        (Some(Value::Array(l)), Some(Value::Array(r))) => {
            l.len() == r.len() && l.iter().zip(r).all(|(l, r)| equal_attr(Some(l), Some(r)))
        }
        (Some(Value::Object(l)), Some(Value::Object(r))) => equal_attrs(&object_of_value(l), Some(&object_of_value(r))),
        _ => strict_eq(l, r),
    }
}

/// TS: y-prosemirror sync-plugin.js equalAttrs.
fn equal_attrs(pattrs: &JsObject, yattrs: Option<&JsObject>) -> bool {
    let keys: Vec<&(String, Option<Value>)> = pattrs.iter().filter(|(_, v)| !matches!(v, Some(Value::Null))).collect();
    let count = yattrs.map_or(0, |y| y.iter().filter(|(_, v)| !matches!(v, Some(Value::Null))).count());
    let mut eq = keys.len() == count;
    for (key, l) in keys {
        if !eq {
            break;
        }
        let r = yattrs.and_then(|y| get(y, key)).and_then(|v| v.as_ref());
        eq = key == "ychange" || equal_attr(l.as_ref(), r);
    }
    eq
}

const HASHED_SUFFIX: usize = 10;
const ELEMENT_MARK_PREFIX: &str = "_mark_";

/// TS: y-prosemirror sync-plugin.js yattr2markname: `bold--AbCd1234` is `bold` (marks that may
/// overlap get a hash; none in today's schema do).
fn mark_name(attr: &str) -> &str {
    let b = attr.as_bytes();
    if b.len() > HASHED_SUFFIX && &b[b.len() - HASHED_SUFFIX..b.len() - 8] == b"--" {
        let hash = &b[b.len() - 8..];
        if hash.iter().all(|c| c.is_ascii_alphanumeric() || matches!(c, b'+' | b'/' | b'=')) {
            return &attr[..attr.len() - HASHED_SUFFIX];
        }
    }
    attr
}

/// TS: y-prosemirror sync-plugin.js marksToAttributes.
fn marks_to_attributes(marks: &[Mark]) -> Attrs {
    let mut attrs = Attrs::new();
    for m in marks {
        let value: HashMap<String, Any> = mark_attrs(m).iter().map(|(k, v)| (k.clone(), attr_any(v))).collect();
        attrs.insert(m.name().into(), Any::Map(Arc::new(value)));
    }
    attrs
}

fn element_attrs(n: &Node) -> Vec<(String, Any)> {
    let mut attrs: Vec<_> = n
        .node_type()
        .attrs
        .iter()
        .zip(n.attrs.iter())
        .filter(|(spec, value)| {
            spec.name != "ychange" && !matches!((value, &spec.default), (Some(Value::Null), Some(Value::Null)))
        })
        .map(|(spec, value)| (spec.name.clone(), attr_any(value)))
        .collect();
    attrs.extend(
        marks_to_attributes(&n.marks).into_iter().map(|(key, value)| (format!("{ELEMENT_MARK_PREFIX}{key}"), value)),
    );
    attrs
}

fn branch_id(b: &impl AsRef<yrs::branch::Branch>) -> BranchID {
    b.as_ref().id()
}

fn item_id(b: &impl AsRef<yrs::branch::Branch>) -> Option<ID> {
    match b.as_ref().id() {
        BranchID::Nested(id) => Some(id),
        BranchID::Root(_) => None,
    }
}

fn out_id(o: &XmlOut) -> BranchID {
    match o {
        XmlOut::Element(e) => branch_id(e),
        XmlOut::Fragment(f) => branch_id(f),
        XmlOut::Text(t) => branch_id(t),
    }
}

fn dump_value(v: Option<Value>) -> Value {
    match v {
        None => serde_json::json!({ "$undefined": true }),
        Some(v) => v,
    }
}

fn dump_any(a: &Any) -> Value {
    match a {
        Any::Map(m) => Value::Object(m.iter().map(|(k, v)| (k.clone(), dump_any(v))).collect()),
        Any::Array(items) => Value::Array(items.iter().map(dump_any).collect()),
        other => dump_value(any_to_json(other)),
    }
}

fn dump<T: ReadTxn>(txn: &T, o: &XmlOut) -> Value {
    match o {
        XmlOut::Text(t) => {
            let chunks = t.diff(txn, YChange::identity).into_iter().map(|d| {
                let insert = match &d.insert {
                    Out::Any(a) => dump_any(a),
                    _ => Value::String("<shared type>".into()),
                };
                let attributes: Map<String, Value> =
                    d.attributes.iter().flat_map(|a| a.iter()).map(|(k, v)| (k.to_string(), dump_any(v))).collect();
                serde_json::json!({ "insert": insert, "attributes": attributes })
            });
            serde_json::json!({ "text": chunks.collect::<Vec<_>>() })
        }
        XmlOut::Element(e) => {
            let attrs: Map<String, Value> = e
                .attributes(txn)
                .map(|(k, v)| {
                    let v = match v {
                        Out::Any(a) => dump_any(&a),
                        _ => Value::String("<shared type>".into()),
                    };
                    (k.to_string(), v)
                })
                .collect();
            let children: Vec<Value> = e.children(txn).map(|c| dump(txn, &c)).collect();
            serde_json::json!({ "name": &**e.tag(), "attrs": attrs, "children": children })
        }
        XmlOut::Fragment(_) => serde_json::json!({ "unknown": "fragment" }),
    }
}

// ---------------------------------------------------------------- reading

struct Child {
    node: Node,
    /// The Yjs element it was read from, to derive ids from.
    origin: Option<ID>,
}

struct Reader<'t, T: ReadTxn> {
    txn: &'t T,
    mapping: Mapping,
    repairs: Vec<Repair>,
    ids: HashSet<String>,
}

impl<T: ReadTxn> Reader<'_, T> {
    fn root(&mut self, root: &XmlFragmentRef) -> Node {
        let s = schema();
        let group_ty = s.id("blockGroup");
        let (children, _) = self.children(root, s.top);
        let group = if children.len() == 1 && children[0].node.ty == group_ty {
            children.into_iter().next().unwrap().node
        } else {
            let mut blocks = Vec::new();
            let mut groups = 0;
            for c in children {
                self.gather_block(c, &mut blocks, &mut groups);
            }
            if groups > 1 {
                self.repairs.push(Repair::MergedGroups);
            }
            if blocks.is_empty() {
                self.repairs.push(Repair::EmptyDocument);
                let id = self.fresh_id(None, 0);
                blocks.push(container(&id, empty_paragraph()));
            }
            Node::create_checked(group_ty, None, Fragment::new(blocks), vec![]).expect("blocks fit a group")
        };
        Node::create_checked(s.top, None, Fragment::new(vec![group]), vec![]).expect("a group fits the doc")
    }

    /// Puts a node found where blocks belong into `blocks`: a group's blocks, a block, or a block's
    /// content wrapped in a new block.
    fn gather_block(&mut self, c: Child, blocks: &mut Vec<Node>, groups: &mut usize) {
        let t = schema().node(c.node.ty);
        if t.name == "blockGroup" {
            *groups += 1;
            blocks.extend(c.node.content.iter().cloned());
        } else if t.in_group("bnBlock") {
            blocks.push(c.node);
        } else if t.in_group("blockContent") {
            self.repairs.push(Repair::Wrapped);
            let id = self.fresh_id(c.origin, 2);
            blocks.push(container(&id, c.node));
        } else {
            self.repairs.push(Repair::Dropped(format!("{} outside a block", t.name)));
        }
    }

    fn children(&mut self, parent: &impl XmlFragment, parent_ty: NodeTypeId) -> (Vec<Child>, bool) {
        let mut out = Vec::new();
        let mut faithful = true;
        for child in parent.children(self.txn) {
            match child {
                XmlOut::Element(e) => {
                    let (nodes, f) = self.element(&e, parent_ty);
                    faithful &= f;
                    out.extend(nodes);
                }
                XmlOut::Text(t) => {
                    let (nodes, f) = self.text(&t);
                    faithful &= f;
                    out.extend(nodes.into_iter().map(|node| Child { node, origin: None }));
                }
                XmlOut::Fragment(_) => {
                    self.repairs.push(Repair::Dropped("fragment".into()));
                    faithful = false;
                }
            }
        }
        (out, faithful)
    }

    /// TS: y-prosemirror sync-plugin.js createNodeFromYElement, repairing instead of deleting.
    fn element(&mut self, el: &XmlElementRef, parent_ty: NodeTypeId) -> (Vec<Child>, bool) {
        let s = schema();
        let name: &str = el.tag();
        let origin = item_id(el);
        let Some(t) = s.node_type(name).filter(|t| !t.is_text && t.id != s.top) else {
            self.repairs.push(Repair::Dropped(format!("node {name}")));
            return (Vec::new(), false);
        };
        let (mut attrs, mark_attrs) = self.attributes(el);
        let (mut marks, mut faithful) = self.marks(Some(&mark_attrs));
        let parent = s.node(parent_ty);
        let mark_count = marks.len();
        marks.retain(|m| parent.allows_mark_type(m.ty));
        if marks.len() != mark_count {
            self.repairs.push(Repair::Dropped(format!("marks in {}", parent.name)));
            faithful = false;
        }
        if t.in_group("bnBlock") {
            let usable = |id: &str, ids: &HashSet<String>| !id.is_empty() && len16(id) <= 200 && !ids.contains(id);
            match attrs.get("id") {
                Some(Value::String(id)) if usable(id, &self.ids) => {
                    self.ids.insert(id.clone());
                }
                _ => {
                    self.repairs.push(Repair::BlockId);
                    let id = self.fresh_id(origin, 0);
                    attrs.insert("id".into(), Value::String(id));
                    faithful = false;
                }
            }
        }
        let (children, children_faithful) = self.children(el, t.id);
        faithful &= children_faithful;
        let attrs = Value::Object(attrs);
        let content = Fragment::from_array(children.iter().map(|c| c.node.clone()).collect());
        match Node::create_checked(t.id, Some(&attrs), content, marks.clone()) {
            Ok(node) => {
                if faithful {
                    self.mapping.0.insert(branch_id(el), Mapped::Node(node.clone()));
                }
                (vec![Child { node, origin }], faithful)
            }
            Err(_) => (self.repair(t.id, &attrs, children, origin, marks), false),
        }
    }

    fn attributes(&self, el: &impl Xml) -> (Map<String, Value>, Attrs) {
        let mut attrs = Map::new();
        let mut marks = Attrs::new();
        for (key, value) in el.attributes(self.txn) {
            let Out::Any(value) = value else { continue };
            if let Some(mark) = key.strip_prefix(ELEMENT_MARK_PREFIX) {
                marks.insert(mark.into(), value);
            } else if let Some(value) = any_to_json(&value) {
                attrs.insert(key.to_string(), value);
            }
        }
        (attrs, marks)
    }

    /// TS: y-prosemirror sync-plugin.js createTextNodesFromYText.
    fn text(&mut self, t: &XmlTextRef) -> (Vec<Node>, bool) {
        let mut nodes = Vec::new();
        let mut faithful = true;
        for d in t.diff(self.txn, YChange::identity) {
            let Out::Any(Any::String(s)) = &d.insert else {
                self.repairs.push(Repair::Dropped("embed in text".into()));
                faithful = false;
                continue;
            };
            if s.is_empty() {
                continue;
            }
            let (marks, ok) = self.marks(d.attributes.as_deref());
            faithful &= ok;
            nodes.push(Node::text_node(s.to_string(), marks).expect("text is not empty"));
        }
        (nodes, faithful)
    }

    /// TS: y-prosemirror sync-plugin.js attributesToMarks, keeping the node when a mark is unknown,
    /// and keeping only marks that can be together (in rank order, as ProseMirror adds them).
    fn marks(&mut self, attributes: Option<&Attrs>) -> (Vec<Mark>, bool) {
        let mut marks = Vec::new();
        let mut ok = true;
        for (key, value) in attributes.into_iter().flatten() {
            let name = mark_name(key);
            match Mark::named(name, any_to_json(value).as_ref()) {
                Ok(m) => marks.push(m),
                Err(_) => {
                    self.repairs.push(Repair::Dropped(format!("mark {name}")));
                    ok = false;
                }
            }
        }
        let sorted = Mark::set_from(marks);
        let mut set: Vec<Mark> = Vec::new();
        for m in &sorted {
            set = m.add_to_set(&set);
        }
        if set != sorted {
            self.repairs.push(Repair::Marks);
            ok = false;
        }
        (set, ok)
    }

    fn repair(
        &mut self,
        ty: NodeTypeId,
        attrs: &Value,
        children: Vec<Child>,
        origin: Option<ID>,
        marks: Vec<Mark>,
    ) -> Vec<Child> {
        match schema().node(ty).name.as_str() {
            "blockContainer" => self.repair_block(ty, attrs, children, origin),
            "blockGroup" => {
                let mut blocks = Vec::new();
                let mut groups = 0;
                for c in children {
                    self.gather_block(c, &mut blocks, &mut groups);
                }
                if groups > 0 {
                    self.repairs.push(Repair::MergedGroups);
                }
                if blocks.is_empty() {
                    // Concurrent deletes emptied it: nothing is lost by leaving it out.
                    return Vec::new();
                }
                let node = Node::create_checked(ty, None, Fragment::new(blocks), vec![]).expect("blocks fit a group");
                vec![Child { node, origin }]
            }
            _ => self.repair_other(ty, attrs, children, origin, marks),
        }
    }

    /// A block must hold one content and at most one group of child blocks.
    fn repair_block(&mut self, ty: NodeTypeId, attrs: &Value, children: Vec<Child>, origin: Option<ID>) -> Vec<Child> {
        let s = schema();
        let mut contents = Vec::new();
        let mut blocks = Vec::new();
        let mut groups = 0;
        for c in children {
            let t = s.node(c.node.ty);
            if t.in_group("blockContent") {
                contents.push(c);
            } else if t.name == "blockGroup" || t.in_group("bnBlock") {
                self.gather_block(c, &mut blocks, &mut groups);
            } else {
                self.repairs.push(Repair::Dropped(format!("{} in a block", t.name)));
            }
        }
        if groups > 1 {
            self.repairs.push(Repair::MergedGroups);
        }
        let mut contents = contents.into_iter();
        let content = match contents.next() {
            Some(c) => c.node,
            None => {
                self.repairs.push(Repair::MissingContent);
                empty_paragraph()
            }
        };
        let mut parts = vec![content];
        if !blocks.is_empty() {
            let group = Node::create_checked(s.id("blockGroup"), None, Fragment::new(blocks), vec![]);
            parts.push(group.expect("blocks fit a group"));
        }
        let mut out = Vec::new();
        match Node::create_checked(ty, Some(attrs), Fragment::new(parts), vec![]) {
            Ok(node) => out.push(Child { node, origin }),
            Err(e) => self.repairs.push(Repair::Dropped(format!("blockContainer: {}", e.0))),
        }
        for extra in contents {
            self.repairs.push(Repair::SplitContent);
            let id = self.fresh_id(extra.origin.or(origin), 1);
            out.push(Child { node: container(&id, extra.node), origin: extra.origin });
        }
        out
    }

    /// Any other node: keep the children its content allows, in order, with the marks it allows,
    /// then fill in required content where an empty node can do it.
    fn repair_other(
        &mut self,
        ty: NodeTypeId,
        attrs: &Value,
        children: Vec<Child>,
        origin: Option<ID>,
        marks: Vec<Mark>,
    ) -> Vec<Child> {
        let s = schema();
        let mut m = s.node(ty).content;
        let mut kept = Vec::new();
        for c in children {
            let mut node = c.node;
            let allowed = allowed_marks(ty, node.marks.to_vec());
            if allowed.len() != node.marks.len() {
                self.repairs.push(Repair::Dropped(format!("marks in {}", s.node(ty).name)));
                node = node.mark(allowed);
            }
            match s.match_type(m, node.ty) {
                Some(next) => {
                    m = next;
                    kept.push(node);
                }
                None => self.repairs.push(Repair::Dropped(format!("{} in {}", node.type_name(), s.node(ty).name))),
            }
        }
        while !s.valid_end(m) {
            let Some(d) = s.default_type(m) else { break };
            let Ok(filler) = Node::create_checked(d, None, Fragment::empty(), vec![]) else { break };
            let Some(next) = s.match_type(m, d) else { break };
            self.repairs.push(Repair::Filled);
            m = next;
            kept.push(filler);
        }
        match Node::create_checked(ty, Some(attrs), Fragment::from_array(kept), marks) {
            Ok(node) => vec![Child { node, origin }],
            Err(_) => {
                self.repairs.push(Repair::Dropped(format!("node {}", s.node(ty).name)));
                Vec::new()
            }
        }
    }

    /// A block id derived from the Yjs id of the element it is for, so every device derives the
    /// same one.
    fn fresh_id(&mut self, origin: Option<ID>, salt: u64) -> String {
        let mut n = salt;
        loop {
            let id = derived_id(origin, n);
            if self.ids.insert(id.clone()) {
                return id;
            }
            n += 1 << 8;
        }
    }
}

/// The id a repair gives a block, from the Yjs id of the element it is for: 0 for a missing or
/// repeated id, 1 for a content split off, 2 for content wrapped in a block.
fn derived_id(origin: Option<ID>, n: u64) -> String {
    let (client, clock) = origin.map_or((0, 0), |id| (id.client.get(), u64::from(id.clock)));
    uuid::Uuid::from_u64_pair(client, (clock << 16) | n).to_string()
}

fn empty_paragraph() -> Node {
    Node::create_checked(schema().id("paragraph"), None, Fragment::empty(), vec![]).expect("an empty paragraph")
}

fn container(id: &str, content: Node) -> Node {
    let attrs = serde_json::json!({ "id": id });
    Node::create_checked(schema().id("blockContainer"), Some(&attrs), Fragment::new(vec![content]), vec![])
        .expect("one content fits a block")
}

// ---------------------------------------------------------------- writing

#[derive(Clone)]
enum YParent {
    Root(XmlFragmentRef),
    El(XmlElementRef),
}

impl YParent {
    fn id(&self) -> BranchID {
        match self {
            YParent::Root(f) => branch_id(f),
            YParent::El(e) => branch_id(e),
        }
    }
    fn children<T: ReadTxn>(&self, txn: &T) -> Vec<XmlOut> {
        match self {
            YParent::Root(f) => f.children(txn).collect(),
            YParent::El(e) => e.children(txn).collect(),
        }
    }
    fn len<T: ReadTxn>(&self, txn: &T) -> u32 {
        match self {
            YParent::Root(f) => f.len(txn),
            YParent::El(e) => e.len(txn),
        }
    }
    fn remove_range(&self, txn: &mut TransactionMut, index: u32, len: u32) {
        match self {
            YParent::Root(f) => f.remove_range(txn, index, len),
            YParent::El(e) => e.remove_range(txn, index, len),
        }
    }
    fn insert_element(&self, txn: &mut TransactionMut, index: u32, tag: &str) -> XmlElementRef {
        if let Some(first) = self.front(txn, index) {
            match self.insert_front(txn, first, Some(tag)) {
                XmlOut::Element(e) => return e,
                _ => unreachable!("an element was written"),
            }
        }
        let prelim = XmlElementPrelim::empty(tag);
        match self {
            YParent::Root(f) => f.insert(txn, index, prelim),
            YParent::El(e) => e.insert(txn, index, prelim),
        }
    }
    fn insert_text(&self, txn: &mut TransactionMut, index: u32) -> XmlTextRef {
        if let Some(first) = self.front(txn, index) {
            match self.insert_front(txn, first, None) {
                XmlOut::Text(t) => return t,
                _ => unreachable!("a text was written"),
            }
        }
        let prelim = XmlTextPrelim::new("");
        match self {
            YParent::Root(f) => f.insert(txn, index, prelim),
            YParent::El(e) => e.insert(txn, index, prelim),
        }
    }

    /// The first child, when an insert at `index` goes before it.
    fn front<T: ReadTxn>(&self, txn: &T, index: u32) -> Option<ID> {
        if index != 0 {
            return None;
        }
        match self.children(txn).first().map(out_id) {
            Some(BranchID::Nested(id)) => Some(id),
            _ => None,
        }
    }

    /// An empty element (`tag`) or text before the first child, written as Yjs writes it.
    ///
    /// yrs 0.26.0 inserts at index 0 with no right neighbour (`Branch::insert_at` passes
    /// `(None, None)`, where Yjs and yrs 0.27.4 pass the parent's first item), and Yjs then places
    /// the new item after every leading item from a lower client id: a block one device added at
    /// the top of a page landed at the bottom. yrs 0.27 needs a newer Rust than the workspace's
    /// 1.93.1, so until then this writes the item itself, with the first child as its right
    /// origin, and applies it as an update. The child is the first one still there, where Yjs
    /// takes the first item even if deleted; that changes only where it sits among deleted items.
    fn insert_front(&self, txn: &mut TransactionMut, first: ID, tag: Option<&str>) -> XmlOut {
        use yrs::block::{BLOCK_ITEM_TYPE_REF_NUMBER, HAS_RIGHT_ORIGIN};
        use yrs::encoding::write::Write;
        use yrs::types::{TYPE_REFS_XML_ELEMENT, TYPE_REFS_XML_TEXT};
        use yrs::updates::encoder::{Encoder, EncoderV1};
        let client = txn.doc().client_id();
        let clock = txn.state_vector().get(&client);
        let mut e = EncoderV1::new();
        e.write_var(1u32); // clients
        e.write_var(1u32); // items from this client
        e.write_client(client);
        e.write_var(clock);
        e.write_info(HAS_RIGHT_ORIGIN | BLOCK_ITEM_TYPE_REF_NUMBER);
        e.write_right_id(&first);
        match tag {
            Some(tag) => {
                e.write_type_ref(TYPE_REFS_XML_ELEMENT);
                e.write_key(tag);
            }
            None => e.write_type_ref(TYPE_REFS_XML_TEXT),
        }
        e.write_var(0u32); // nothing deleted
        let update = Update::decode_v1(&e.to_vec()).expect("a well-formed item");
        txn.apply_update(update).expect("its right neighbour is in this document");
        let id = BranchID::Nested(ID::new(client, clock));
        let out = self.children(&*txn).into_iter().next().expect("the item was written");
        assert_eq!(out_id(&out), id, "the item went before the first child");
        out
    }
}

/// A child of a Yjs element as the diff sees it: adjacent texts are one.
enum YChild {
    El(XmlElementRef),
    Texts(Vec<XmlTextRef>),
    Other(XmlOut),
}

impl YChild {
    fn ids(&self) -> Vec<BranchID> {
        match self {
            YChild::El(e) => vec![branch_id(e)],
            YChild::Texts(ts) => ts.iter().map(branch_id).collect(),
            YChild::Other(o) => vec![out_id(o)],
        }
    }
}

/// A child of a ProseMirror node as the diff sees it: adjacent text nodes are one run.
enum PChild {
    Node(Node),
    Texts(Vec<Node>),
}

/// TS: y-prosemirror sync-plugin.js normalizePNodeContent.
fn normalize_p(p: &Node) -> Vec<PChild> {
    let mut out: Vec<PChild> = Vec::new();
    for n in p.content.iter() {
        if n.is_text() {
            if let Some(PChild::Texts(run)) = out.last_mut() {
                run.push(n.clone());
                continue;
            }
            out.push(PChild::Texts(vec![n.clone()]));
        } else {
            out.push(PChild::Node(n.clone()));
        }
    }
    out
}

fn normalize_y<T: ReadTxn>(txn: &T, parent: &YParent) -> Vec<YChild> {
    let mut out: Vec<YChild> = Vec::new();
    for c in parent.children(txn) {
        match c {
            XmlOut::Text(t) => {
                if let Some(YChild::Texts(run)) = out.last_mut() {
                    run.push(t);
                    continue;
                }
                out.push(YChild::Texts(vec![t]));
            }
            XmlOut::Element(e) => out.push(YChild::El(e)),
            other => out.push(YChild::Other(other)),
        }
    }
    out
}

fn match_name(y: &YChild, p: &PChild) -> bool {
    matches!((y, p), (YChild::El(e), PChild::Node(n)) if &**e.tag() == n.type_name())
}

/// A text run's formatted chunks, joined across texts where the formatting is the same; `None` if
/// it holds anything but text.
fn text_delta<T: ReadTxn>(txn: &T, texts: &[XmlTextRef]) -> Option<Vec<(String, Attrs)>> {
    let mut out: Vec<(String, Attrs)> = Vec::new();
    for t in texts {
        for d in t.diff(txn, YChange::identity) {
            let Out::Any(Any::String(s)) = &d.insert else { return None };
            let attrs = d.attributes.map(|a| *a).unwrap_or_default();
            match out.last_mut() {
                Some((text, a)) if *a == attrs => text.push_str(s),
                _ => out.push((s.to_string(), attrs)),
            }
        }
    }
    Some(out)
}

/// A text's length in UTF-16 units, an embed counting one.
fn text_len16<T: ReadTxn>(txn: &T, t: &XmlTextRef) -> u32 {
    let mut len = 0;
    for d in t.diff(txn, YChange::identity) {
        len += match &d.insert {
            Out::Any(Any::String(s)) => len16(s),
            _ => 1,
        };
    }
    len as u32
}

struct Writer<'a, 'doc> {
    txn: &'a mut TransactionMut<'doc>,
    mapping: &'a mut Mapping,
}

struct Equality {
    found_mapped_child: bool,
    equality_factor: usize,
}

impl Writer<'_, '_> {
    /// TS: y-prosemirror sync-plugin.js mappedIdentity.
    fn mapped_identity(&self, y: &YChild, p: &PChild) -> bool {
        let Some(first) = y.ids().into_iter().next() else { return false };
        match (self.mapping.0.get(&first), p) {
            (Some(Mapped::Node(m)), PChild::Node(n)) => m.same_object(n),
            (Some(Mapped::Texts(m)), PChild::Texts(ns)) => {
                m.len() == ns.len() && m.iter().zip(ns).all(|(a, b)| a.same_object(b))
            }
            _ => false,
        }
    }

    fn map(&mut self, y: &YChild, p: &PChild) {
        let Some(first) = y.ids().into_iter().next() else { return };
        let mapped = match p {
            PChild::Node(n) => Mapped::Node(n.clone()),
            PChild::Texts(ns) => Mapped::Texts(ns.clone()),
        };
        self.mapping.0.insert(first, mapped);
    }

    fn unmap(&mut self, y: &YChild) {
        for id in y.ids() {
            self.mapping.0.remove(&id);
        }
    }

    fn equal_element_attrs(&self, el: &XmlElementRef, n: &Node) -> bool {
        let attrs = element_attrs(n);
        el.attributes(&*self.txn).count() == attrs.len()
            && attrs.iter().all(|(key, value)| {
                let Some(Out::Any(stored)) = el.get_attribute(&*self.txn, key) else { return false };
                if key.starts_with(ELEMENT_MARK_PREFIX) {
                    stored == *value
                } else {
                    key == "ychange" || equal_attr(any_to_json(&stored).as_ref(), any_to_json(value).as_ref())
                }
            })
    }

    /// TS: y-prosemirror sync-plugin.js equalYTypePNode.
    fn equal_y_p(&self, y: &YChild, p: &PChild) -> bool {
        match (y, p) {
            (YChild::El(e), PChild::Node(n)) if match_name(y, p) => {
                let ys = normalize_y(&*self.txn, &YParent::El(e.clone()));
                let ps = normalize_p(n);
                ys.len() == ps.len()
                    && self.equal_element_attrs(e, n)
                    && ys.iter().zip(&ps).all(|(a, b)| self.equal_y_p(a, b))
            }
            (YChild::Texts(t), PChild::Texts(ns)) => self.equal_texts(t, ns),
            _ => false,
        }
    }

    /// TS: y-prosemirror sync-plugin.js equalYTextPText, requiring each formatting key to name one
    /// of the node's marks (see the module notes).
    fn equal_texts(&self, texts: &[XmlTextRef], ptexts: &[Node]) -> bool {
        let Some(delta) = text_delta(&*self.txn, texts) else { return false };
        delta.len() == ptexts.len()
            && delta.iter().zip(ptexts).all(|((text, attrs), p)| {
                Some(text.as_str()) == p.text()
                    && attrs.len() == p.marks.len()
                    && attrs.iter().all(|(key, value)| {
                        let name = mark_name(key);
                        p.marks
                            .iter()
                            .find(|m| m.name() == name)
                            .is_some_and(|m| equal_attrs(&object_of_any(value), Some(&mark_attrs(m))))
                    })
            })
    }

    /// TS: y-prosemirror sync-plugin.js computeChildEqualityFactor.
    fn child_equality(&self, el: &XmlElementRef, p: &Node) -> Equality {
        let ys = normalize_y(&*self.txn, &YParent::El(el.clone()));
        let ps = normalize_p(p);
        let min = ys.len().min(ps.len());
        let (mut left, mut right) = (0, 0);
        let mut found_mapped_child = false;
        while left < min {
            if self.mapped_identity(&ys[left], &ps[left]) {
                found_mapped_child = true;
            } else if !self.equal_y_p(&ys[left], &ps[left]) {
                break;
            }
            left += 1;
        }
        while left + right < min {
            let (y, q) = (&ys[ys.len() - right - 1], &ps[ps.len() - right - 1]);
            if self.mapped_identity(y, q) {
                found_mapped_child = true;
            } else if !self.equal_y_p(y, q) {
                break;
            }
            right += 1;
        }
        Equality { found_mapped_child, equality_factor: left + right }
    }

    /// The doc's one group of blocks. Groups that two devices each added are written as one list
    /// and stay apart in Yjs, so no device copies one into the other.
    fn update_root(&mut self, root: &XmlFragmentRef, doc: &Node) {
        let parent = YParent::Root(root.clone());
        self.mapping.0.insert(parent.id(), Mapped::Node(doc.clone()));
        let group = doc.child(0);
        let mut groups = Vec::new();
        let mut stray = Vec::new();
        for c in parent.children(&*self.txn) {
            match &c {
                XmlOut::Element(e) if &**e.tag() == "blockGroup" => groups.push(e.clone()),
                XmlOut::Element(e) if schema().node_type(e.tag()).is_none() => {}
                XmlOut::Fragment(_) => {}
                _ => stray.push(c),
            }
        }
        self.remove_outs(&parent, &stray);
        if groups.is_empty() {
            let at = parent.len(&*self.txn);
            self.insert_type(&parent, at, &PChild::Node(group.clone()));
        } else {
            self.update_blocks(&groups, group);
        }
    }

    /// A list of blocks, matched by block id rather than by position (y-prosemirror matches by
    /// position, so moving a block rewrote its neighbours in place and two devices' edits mixed
    /// their text). Blocks that keep their order are updated in place; the others are deleted and
    /// written anew where they now are.
    fn update_blocks(&mut self, groups: &[XmlElementRef], p_group: &Node) {
        if let [only] = groups {
            self.mapping.0.insert(branch_id(only), Mapped::Node(p_group.clone()));
        }
        struct YBlock {
            out: XmlOut,
            group: usize,
            el: Option<XmlElementRef>,
        }
        let mut ys: Vec<YBlock> = Vec::new();
        let mut by_id: HashMap<String, Vec<usize>> = HashMap::new();
        let mut by_derived: HashMap<String, usize> = HashMap::new();
        for (g, group) in groups.iter().enumerate() {
            for c in group.children(&*self.txn) {
                let el = match &c {
                    XmlOut::Element(e) if &**e.tag() == "blockContainer" => Some(e.clone()),
                    _ => None,
                };
                if let Some(e) = &el {
                    if let Some(Out::Any(Any::String(id))) = e.get_attribute(&*self.txn, "id") {
                        by_id.entry(id.to_string()).or_default().push(ys.len());
                    }
                    by_derived.insert(derived_id(item_id(e), 0), ys.len());
                }
                ys.push(YBlock { out: c, group: g, el });
            }
        }
        let ps: Vec<&Node> = p_group.content.iter().collect();
        let mut used = vec![false; ys.len()];
        let mut seq: Vec<(usize, usize)> = Vec::new();
        for (i, p) in ps.iter().enumerate() {
            let Some(Value::String(id)) = p.attr("id") else { continue };
            let found = by_id
                .get(id.as_str())
                .and_then(|js| js.iter().copied().find(|&j| !used[j]))
                // A block whose repeated id a read replaced is matched by the id it derived.
                .or_else(|| by_derived.get(id.as_str()).copied().filter(|&j| !used[j]));
            if let Some(j) = found {
                used[j] = true;
                seq.push((i, j));
            }
        }
        let mut pair: Vec<Option<usize>> = vec![None; ps.len()];
        let mut kept = vec![false; ys.len()];
        let order: Vec<usize> = seq.iter().map(|&(_, j)| j).collect();
        for k in longest_increasing(&order) {
            let (i, j) = seq[k];
            pair[i] = Some(j);
            kept[j] = true;
        }
        for (j, y) in ys.iter().enumerate() {
            let newer_node = matches!(&y.out, XmlOut::Element(e) if schema().node_type(e.tag()).is_none());
            if !kept[j] && !newer_node && !matches!(y.out, XmlOut::Fragment(_)) {
                let parent = YParent::El(groups[y.group].clone());
                self.remove_outs(&parent, std::slice::from_ref(&y.out));
            }
        }
        for (i, p) in ps.iter().enumerate() {
            let pc = PChild::Node((*p).clone());
            match pair[i] {
                Some(j) => {
                    let el = ys[j].el.clone().expect("only blocks are matched");
                    let yc = YChild::El(el.clone());
                    if !self.mapped_identity(&yc, &pc) {
                        if self.equal_y_p(&yc, &pc) {
                            self.map(&yc, &pc);
                        } else {
                            self.update_block(&el, p);
                        }
                    }
                }
                None => {
                    let (parent, at) = match pair[i + 1..].iter().flatten().next() {
                        Some(&j) => {
                            let parent = YParent::El(groups[ys[j].group].clone());
                            let at = self.position_out(&parent, &ys[j].out);
                            (parent, at)
                        }
                        None => {
                            let parent = YParent::El(groups.last().expect("a group").clone());
                            let at = parent.len(&*self.txn);
                            (parent, at)
                        }
                    };
                    self.insert_type(&parent, at, &pc);
                }
            }
        }
    }

    /// A block: its content, then its child blocks.
    fn update_block(&mut self, el: &XmlElementRef, p: &Node) {
        self.mapping.0.insert(branch_id(el), Mapped::Node(p.clone()));
        self.update_attrs(el, p);
        let parent = YParent::El(el.clone());
        let s = schema();
        let mut contents = Vec::new();
        let mut groups = Vec::new();
        let mut stray = Vec::new();
        for c in parent.children(&*self.txn) {
            match &c {
                XmlOut::Element(e) => match s.node_type(e.tag()) {
                    Some(t) if t.in_group("blockContent") => contents.push(e.clone()),
                    Some(t) if t.name == "blockGroup" => groups.push(e.clone()),
                    Some(_) => stray.push(c),
                    None => {}
                },
                XmlOut::Text(_) => stray.push(c),
                XmlOut::Fragment(_) => {}
            }
        }
        // Contents past the first (two devices changed the block's type) were read as blocks of
        // their own after this one, and the list this block is in writes those.
        stray.extend(contents.iter().skip(1).map(|e| XmlOut::Element(e.clone())));
        self.remove_outs(&parent, &stray);
        let pc = p.child(0);
        let pcc = PChild::Node(pc.clone());
        match contents.first() {
            Some(c) if &**c.tag() == pc.type_name() => {
                let yc = YChild::El(c.clone());
                if !self.mapped_identity(&yc, &pcc) {
                    if self.equal_y_p(&yc, &pcc) {
                        self.map(&yc, &pcc);
                    } else {
                        self.update_fragment(&YParent::El(c.clone()), pc);
                    }
                }
            }
            Some(c) => {
                let out = XmlOut::Element(c.clone());
                let at = self.position_out(&parent, &out);
                self.remove_outs(&parent, &[out]);
                self.insert_type(&parent, at, &pcc);
            }
            None => self.insert_type(&parent, 0, &pcc),
        }
        match p.content.maybe_child(1) {
            None => {
                let outs: Vec<XmlOut> = groups.into_iter().map(XmlOut::Element).collect();
                self.remove_outs(&parent, &outs);
            }
            Some(g) if groups.is_empty() => {
                let at = parent.len(&*self.txn);
                self.insert_type(&parent, at, &PChild::Node(g.clone()));
            }
            Some(g) => self.update_blocks(&groups, g),
        }
    }

    fn position_out(&self, parent: &YParent, out: &XmlOut) -> u32 {
        let id = out_id(out);
        let at = parent.children(&*self.txn).iter().position(|c| out_id(c) == id);
        at.expect("the child is still in its parent") as u32
    }

    fn remove_outs(&mut self, parent: &YParent, outs: &[XmlOut]) {
        for out in outs {
            self.mapping.0.remove(&out_id(out));
            let at = self.position_out(parent, out);
            parent.remove_range(self.txn, at, 1);
        }
    }

    /// TS: y-prosemirror sync-plugin.js updateYFragment.
    fn update_fragment(&mut self, parent: &YParent, p: &Node) {
        self.mapping.0.insert(parent.id(), Mapped::Node(p.clone()));
        if let YParent::El(el) = parent {
            debug_assert_eq!(&**el.tag(), p.type_name(), "node name mismatch!");
            self.update_attrs(el, p);
        }
        let ps = normalize_p(p);
        let ys = normalize_y(&*self.txn, parent);
        let (pn, yn) = (ps.len(), ys.len());
        let min = pn.min(yn);
        let (mut left, mut right) = (0, 0);
        while left < min {
            if !self.mapped_identity(&ys[left], &ps[left]) {
                if self.equal_y_p(&ys[left], &ps[left]) {
                    self.map(&ys[left], &ps[left]);
                } else {
                    break;
                }
            }
            left += 1;
        }
        while right + left < min {
            let (y, q) = (&ys[yn - right - 1], &ps[pn - right - 1]);
            if !self.mapped_identity(y, q) {
                if self.equal_y_p(y, q) {
                    self.map(y, q);
                } else {
                    break;
                }
            }
            right += 1;
        }
        while yn - left - right > 0 && pn - left - right > 0 {
            let (ly, lp) = (&ys[left], &ps[left]);
            let (ry, rp) = (&ys[yn - right - 1], &ps[pn - right - 1]);
            if let (YChild::Texts(t), PChild::Texts(ns)) = (ly, lp) {
                if !self.equal_texts(t, ns) {
                    self.update_texts(t, ns);
                }
                left += 1;
                continue;
            }
            let mut update_left = match_name(ly, lp);
            let mut update_right = match_name(ry, rp);
            if update_left && update_right {
                let (YChild::El(le), PChild::Node(ln), YChild::El(re), PChild::Node(rn)) = (ly, lp, ry, rp) else {
                    unreachable!("match_name holds only for elements and nodes")
                };
                let l = self.child_equality(le, ln);
                let r = self.child_equality(re, rn);
                if l.found_mapped_child && !r.found_mapped_child {
                    update_right = false;
                } else if (!l.found_mapped_child && r.found_mapped_child) || l.equality_factor < r.equality_factor {
                    // Two branches of y-prosemirror's, with the same body.
                    update_left = false;
                } else {
                    update_right = false;
                }
            }
            if update_left {
                let (YChild::El(e), PChild::Node(n)) = (ly, lp) else { unreachable!() };
                self.update_fragment(&YParent::El(e.clone()), n);
                left += 1;
            } else if update_right {
                let (YChild::El(e), PChild::Node(n)) = (ry, rp) else { unreachable!() };
                self.update_fragment(&YParent::El(e.clone()), n);
                right += 1;
            } else {
                self.unmap(ly);
                let at = self.position(parent, ly);
                parent.remove_range(self.txn, at, ly.ids().len() as u32);
                self.insert_type(parent, at, lp);
                left += 1;
            }
        }
        let y_del = yn - left - right;
        if yn == 1 && pn == 0 && matches!(ys[0], YChild::Texts(_)) {
            // TS: sync-plugin.js:1280 (y-prosemirror#108): empty the text rather than delete it, so
            // remote changes to it are kept.
            self.unmap(&ys[0]);
            if let YChild::Texts(ts) = &ys[0] {
                for t in ts {
                    let len = text_len16(&*self.txn, t);
                    if len > 0 {
                        t.remove_range(self.txn, 0, len);
                    }
                }
            }
        } else if y_del > 0 {
            let at = self.position(parent, &ys[left]);
            let count: usize = ys[left..yn - right].iter().map(|y| y.ids().len()).sum();
            for y in &ys[left..yn - right] {
                self.unmap(y);
            }
            parent.remove_range(self.txn, at, count as u32);
        }
        if left + right < pn {
            let mut at = if right > 0 { self.position(parent, &ys[yn - right]) } else { parent.len(&*self.txn) };
            for q in &ps[left..pn - right] {
                self.insert_type(parent, at, q);
                at += 1;
            }
        }
    }

    /// Where `y`'s first Yjs type is in `parent` now.
    fn position(&self, parent: &YParent, y: &YChild) -> u32 {
        let first = y.ids().into_iter().next().expect("a child has a type");
        let at = parent.children(&*self.txn).iter().position(|c| out_id(c) == first);
        at.expect("the child is still in its parent") as u32
    }

    /// TS: y-prosemirror sync-plugin.js updateYFragment (attributes).
    fn update_attrs(&mut self, el: &XmlElementRef, p: &Node) {
        let old_keys: Vec<_> = el.attributes(&*self.txn).map(|(key, _)| key.to_owned()).collect();
        let attrs = element_attrs(p);
        for (key, value) in &attrs {
            let same = match el.get_attribute(&*self.txn, key) {
                Some(Out::Any(stored)) if key.starts_with(ELEMENT_MARK_PREFIX) => stored == *value,
                Some(Out::Any(stored)) => strict_eq(any_to_json(&stored).as_ref(), any_to_json(value).as_ref()),
                None => matches!(value, Any::Undefined),
                _ => false,
            };
            if !same {
                el.insert_attribute(self.txn, key.as_str(), value.clone());
            }
        }
        for key in old_keys {
            if !attrs.iter().any(|(name, value)| *name == key && !matches!(value, Any::Undefined)) {
                el.remove_attribute(self.txn, &key);
            }
        }
    }

    /// TS: y-prosemirror sync-plugin.js updateYText, over a run of texts.
    fn update_texts(&mut self, texts: &[XmlTextRef], ptexts: &[Node]) {
        self.mapping.0.insert(branch_id(&texts[0]), Mapped::Texts(ptexts.to_vec()));
        // ytextTrans: the current string and every formatting key, each to be cleared unless a
        // mark sets it.
        let mut lens: Vec<usize> = Vec::with_capacity(texts.len());
        let mut old = String::new();
        let mut cleared = Attrs::new();
        for t in texts {
            let mut len = 0;
            for d in t.diff(&*self.txn, YChange::identity) {
                if let Out::Any(Any::String(s)) = &d.insert {
                    old.push_str(s);
                    len += len16(s);
                } else {
                    len += 1;
                    old.push('\u{fffc}');
                }
                for key in d.attributes.iter().flat_map(|a| a.keys()) {
                    cleared.insert(key.clone(), Any::Null);
                }
            }
            lens.push(len);
        }
        let content: Vec<(&str, Attrs)> = ptexts
            .iter()
            .map(|p| {
                let mut attrs = cleared.clone();
                attrs.extend(marks_to_attributes(&p.marks));
                (p.text().expect("a text node"), attrs)
            })
            .collect();
        let new: String = content.iter().map(|(t, _)| *t).collect();
        let (index, remove, insert) = simple_diff(&old, &new);
        // Delete [index, index + remove) wherever it falls.
        let mut start = 0;
        for (t, len) in texts.iter().zip(lens.iter_mut()) {
            let (a, b) = (index.max(start), (index + remove).min(start + *len));
            if a < b {
                t.remove_range(self.txn, (a - start) as u32, (b - a) as u32);
            }
            let removed = b.saturating_sub(a);
            start += *len;
            *len -= removed;
        }
        // Insert at `index`, at the end of the text it follows.
        if !insert.is_empty() {
            let mut start = 0;
            let mut target = texts.len() - 1;
            for (i, len) in lens.iter().enumerate() {
                if index <= start + len {
                    target = i;
                    break;
                }
                start += len;
            }
            texts[target].insert(self.txn, (index - start) as u32, &insert);
            lens[target] += len16(&insert);
        }
        // Format each text's share of the new content.
        let mut chunks = content.iter().map(|(t, a)| (len16(t), a)).peekable();
        let mut left_in_chunk = chunks.peek().map_or(0, |c| c.0);
        for (t, len) in texts.iter().zip(&lens) {
            let mut need = *len;
            let mut delta: Vec<Delta<Any>> = Vec::new();
            while need > 0 {
                let Some((_, attrs)) = chunks.peek() else { break };
                let take = left_in_chunk.min(need);
                if take > 0 {
                    delta.push(Delta::Retain(take as u32, Some(Box::new((*attrs).clone()))));
                }
                need -= take;
                left_in_chunk -= take;
                if left_in_chunk == 0 {
                    chunks.next();
                    left_in_chunk = chunks.peek().map_or(0, |c| c.0);
                }
            }
            if !delta.is_empty() {
                t.apply_delta(self.txn, delta);
            }
        }
    }

    /// TS: y-prosemirror sync-plugin.js createTypeFromTextOrElementNode.
    fn insert_type(&mut self, parent: &YParent, at: u32, p: &PChild) {
        match p {
            PChild::Texts(nodes) => {
                let t = parent.insert_text(self.txn, at);
                let delta: Vec<Delta<Any>> = nodes
                    .iter()
                    .map(|n| {
                        let text = Any::String(n.text().expect("a text node").into());
                        Delta::Inserted(text, Some(Box::new(marks_to_attributes(&n.marks))))
                    })
                    .collect();
                t.apply_delta(self.txn, delta);
                self.mapping.0.insert(branch_id(&t), Mapped::Texts(nodes.clone()));
            }
            PChild::Node(n) => {
                let e = parent.insert_element(self.txn, at, n.type_name());
                for (key, value) in element_attrs(n) {
                    e.insert_attribute(self.txn, key, value);
                }
                let parent = YParent::El(e.clone());
                for (i, c) in normalize_p(n).iter().enumerate() {
                    self.insert_type(&parent, i as u32, c);
                }
                self.mapping.0.insert(branch_id(&e), Mapped::Node(n.clone()));
            }
        }
    }
}

/// Indexes into `seq` of a longest strictly increasing subsequence (the blocks that keep their
/// order).
fn longest_increasing(seq: &[usize]) -> Vec<usize> {
    let mut tails: Vec<usize> = Vec::new();
    let mut prev: Vec<Option<usize>> = vec![None; seq.len()];
    for (i, &v) in seq.iter().enumerate() {
        let at = tails.partition_point(|&t| seq[t] < v);
        if at > 0 {
            prev[i] = Some(tails[at - 1]);
        }
        if at == tails.len() {
            tails.push(i);
        } else {
            tails[at] = i;
        }
    }
    let mut out = Vec::new();
    let mut at = tails.last().copied();
    while let Some(i) = at {
        out.push(i);
        at = prev[i];
    }
    out.reverse();
    out
}

/// TS: lib0 diff.js simpleDiffString, in UTF-16 units: (index, remove, insert).
pub fn simple_diff(a: &str, b: &str) -> (usize, usize, String) {
    let a: Vec<u16> = a.encode_utf16().collect();
    let b: Vec<u16> = b.encode_utf16().collect();
    let high = |c: u16| (0xD800..=0xDBFF).contains(&c);
    let low = |c: u16| (0xDC00..=0xDFFF).contains(&c);
    let mut left = 0;
    while left < a.len() && left < b.len() && a[left] == b[left] {
        left += 1;
    }
    if left > 0 && high(a[left - 1]) {
        left -= 1;
    }
    let mut right = 0;
    while right + left < a.len() && right + left < b.len() && a[a.len() - right - 1] == b[b.len() - right - 1] {
        right += 1;
    }
    if right > 0 && low(a[a.len() - right]) {
        right -= 1;
    }
    let insert = String::from_utf16(&b[left..b.len() - right]).expect("cut between characters");
    (left, a.len() - left - right, insert)
}

#[cfg(test)]
mod tests;

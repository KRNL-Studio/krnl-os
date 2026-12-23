//! Two devices editing one document offline, then exchanging updates in any order, repeated or not.
//! Each device edits the way the core will: read the document from Yjs, change it, write it back.

use krnl_docs::document::{blocks_node, check_document, document_blocks};
use krnl_docs::yjs::{Repair, YDoc};
use serde_json::{json, Value};
use yrs::updates::decoder::Decode;
use yrs::StateVector;

const A: u64 = 101;
const B: u64 = 202;

fn p(id: &str, text: &str) -> Value {
    json!({ "id": id, "type": "paragraph", "content": text })
}

/// A document's starting state, as the device that created it wrote it.
fn base(blocks: Value) -> Vec<u8> {
    let y = YDoc::new(1);
    let read = y.read();
    y.write(&blocks_node(&blocks).unwrap(), &mut { read.mapping });
    y.state()
}

fn device(id: u64, base: &[u8]) -> YDoc {
    YDoc::load(id, &[base]).unwrap()
}

/// One edit on a device: returns the update it made.
fn edit(y: &YDoc, change: impl FnOnce(&mut Vec<Value>)) -> Vec<u8> {
    let read = y.read();
    let mut blocks = document_blocks(&read.doc).unwrap();
    change(&mut blocks);
    let doc = blocks_node(&Value::Array(blocks)).unwrap();
    let mut mapping = read.mapping;
    y.write(&doc, &mut mapping)
}

fn text(block: &Value) -> String {
    block["content"].as_array().unwrap().iter().map(|c| c["text"].as_str().unwrap_or("")).collect()
}

fn set_text(block: &mut Value, text: &str) {
    block["content"] = json!([{ "type": "text", "text": text, "styles": {} }]);
}

/// Every order of the updates, each also delivered twice, gives one document on a fresh device;
/// returns it (as blocks) with the repairs reading it took.
fn converge(base: &[u8], updates: &[Vec<u8>]) -> (Vec<Value>, Vec<Repair>) {
    let mut orders: Vec<Vec<usize>> = vec![(0..updates.len()).collect()];
    orders.push((0..updates.len()).rev().collect());
    let mut doubled: Vec<usize> = (0..updates.len()).collect();
    doubled.extend((0..updates.len()).rev());
    orders.push(doubled);
    let mut seen: Option<(String, StateVector)> = None;
    let mut result = None;
    for (n, order) in orders.iter().enumerate() {
        let y = device(900 + n as u64, base);
        for &i in order {
            y.apply(&updates[i]).unwrap();
        }
        let read = y.read();
        let pm = read.doc.to_json_string();
        check_document(read.doc.clone()).unwrap_or_else(|_| panic!("today's check refuses the merge: {pm}"));
        let state_vector = StateVector::decode_v1(&y.state_vector()).unwrap();
        match &seen {
            None => seen = Some((pm.clone(), state_vector)),
            Some((first, sv)) => {
                assert_eq!(&pm, first, "order {order:?} reads differently");
                assert_eq!(&state_vector, sv, "order {order:?} holds different updates");
            }
        }
        result = Some((document_blocks(&read.doc).unwrap(), read.repairs));
    }
    result.unwrap()
}

/// Both devices exchange their updates and must then read the same document.
fn exchange(a: &YDoc, b: &YDoc, from_a: &[u8], from_b: &[u8]) {
    b.apply(from_a).unwrap();
    a.apply(from_b).unwrap();
    assert_eq!(a.read().doc.to_json_string(), b.read().doc.to_json_string());
}

#[test]
fn edits_to_different_blocks_both_land() {
    let s = base(json!([p("a", "Hello"), p("b", "World")]));
    let (a, b) = (device(A, &s), device(B, &s));
    let ua = edit(&a, |bl| set_text(&mut bl[0], "Hello there"));
    let ub = edit(&b, |bl| set_text(&mut bl[1], "World!"));
    let (blocks, repairs) = converge(&s, &[ua.clone(), ub.clone()]);
    assert_eq!(repairs, vec![]);
    assert_eq!(blocks.iter().map(text).collect::<Vec<_>>(), ["Hello there", "World!"]);
    exchange(&a, &b, &ua, &ub);
}

#[test]
fn typing_in_one_paragraph_merges_by_character() {
    let s = base(json!([p("a", "The cat sat")]));
    let (a, b) = (device(A, &s), device(B, &s));
    let ua = edit(&a, |bl| set_text(&mut bl[0], "The black cat sat"));
    let ub = edit(&b, |bl| set_text(&mut bl[0], "The cat sat down 👋🏽"));
    let (blocks, repairs) = converge(&s, &[ua.clone(), ub.clone()]);
    assert_eq!(repairs, vec![]);
    assert_eq!(text(&blocks[0]), "The black cat sat down 👋🏽");
    exchange(&a, &b, &ua, &ub);
}

#[test]
fn formatting_and_typing_merge() {
    let s = base(json!([p("a", "The cat sat")]));
    let (a, b) = (device(A, &s), device(B, &s));
    let ua = edit(&a, |bl| {
        bl[0]["content"] = json!([
            { "type": "text", "text": "The ", "styles": {} },
            { "type": "text", "text": "cat", "styles": { "bold": true } },
            { "type": "text", "text": " sat", "styles": {} },
        ])
    });
    let ub = edit(&b, |bl| set_text(&mut bl[0], "The cat sat down"));
    let (blocks, repairs) = converge(&s, &[ua, ub]);
    assert_eq!(repairs, vec![]);
    assert_eq!(
        blocks[0]["content"],
        json!([
            { "type": "text", "text": "The ", "styles": {} },
            { "type": "text", "text": "cat", "styles": { "bold": true } },
            { "type": "text", "text": " sat down", "styles": {} },
        ])
    );
}

#[test]
fn blocks_added_at_one_place_are_both_kept_in_one_order() {
    let s = base(json!([p("a", "first"), p("z", "last")]));
    let (a, b) = (device(A, &s), device(B, &s));
    let ua = edit(&a, |bl| bl.insert(1, p("x", "from A")));
    let ub = edit(&b, |bl| bl.insert(1, p("y", "from B")));
    let (blocks, repairs) = converge(&s, &[ua.clone(), ub.clone()]);
    assert_eq!(repairs, vec![]);
    let texts: Vec<String> = blocks.iter().map(text).collect();
    assert_eq!(texts.len(), 4);
    assert_eq!((texts[0].as_str(), texts[3].as_str()), ("first", "last"));
    assert!(texts.contains(&"from A".into()) && texts.contains(&"from B".into()));
    exchange(&a, &b, &ua, &ub);
}

#[test]
fn a_deleted_block_stays_deleted_and_edits_inside_it_go_with_it() {
    let s = base(json!([p("a", "keep"), p("b", "doomed")]));
    let (a, b) = (device(A, &s), device(B, &s));
    let ua = edit(&a, |bl| {
        bl.remove(1);
    });
    let ub = edit(&b, |bl| set_text(&mut bl[1], "doomed but edited"));
    let (blocks, repairs) = converge(&s, &[ua, ub]);
    assert_eq!(repairs, vec![]);
    assert_eq!(blocks.iter().map(text).collect::<Vec<_>>(), ["keep"]);
}

#[test]
fn two_devices_typing_into_one_empty_paragraph_keep_both_texts_once() {
    let s = base(json!([p("a", "")]));
    let (a, b) = (device(A, &s), device(B, &s));
    let ua = edit(&a, |bl| set_text(&mut bl[0], "abc"));
    let ub = edit(&b, |bl| set_text(&mut bl[0], "xyz"));
    exchange(&a, &b, &ua, &ub);
    let merged = text(&document_blocks(&a.read().doc).unwrap()[0]);
    assert!(merged == "abcxyz" || merged == "xyzabc", "{merged}");
    // Both keep typing before they hear from each other again: nothing is copied twice.
    let ua2 = edit(&a, |bl| {
        let t = text(&bl[0]);
        set_text(&mut bl[0], &format!("{t}1"));
    });
    let ub2 = edit(&b, |bl| {
        let t = text(&bl[0]);
        set_text(&mut bl[0], &format!("2{t}"));
    });
    exchange(&a, &b, &ua2, &ub2);
    let after = text(&document_blocks(&a.read().doc).unwrap()[0]);
    assert_eq!(after, format!("2{merged}1"));
}

#[test]
fn two_type_changes_of_one_block_keep_both_as_blocks() {
    let s = base(json!([p("a", "Title"), p("b", "body")]));
    let (a, b) = (device(A, &s), device(B, &s));
    let ua = edit(&a, |bl| {
        bl[0] = json!({ "id": "a", "type": "heading", "props": { "level": 2 }, "content": "Title" });
    });
    let ub = edit(&b, |bl| {
        bl[0] = json!({ "id": "a", "type": "bulletListItem", "content": "Title" });
    });
    let (blocks, repairs) = converge(&s, &[ua, ub]);
    assert_eq!(repairs, vec![Repair::SplitContent]);
    let kinds: Vec<&str> = blocks.iter().map(|b| b["type"].as_str().unwrap()).collect();
    assert_eq!(kinds.len(), 3);
    assert!(kinds[..2].contains(&"heading") && kinds[..2].contains(&"bulletListItem"), "{kinds:?}");
    assert_eq!(blocks[0]["id"], "a");
    assert_ne!(blocks[1]["id"], "a");
    assert_eq!(text(&blocks[2]), "body");
}

#[test]
fn children_added_to_one_block_on_two_devices_are_all_kept() {
    let s = base(json!([p("a", "parent")]));
    let (a, b) = (device(A, &s), device(B, &s));
    let ua = edit(&a, |bl| bl[0]["children"] = json!([p("x", "child from A")]));
    let ub = edit(&b, |bl| bl[0]["children"] = json!([p("y", "child from B")]));
    let (blocks, repairs) = converge(&s, &[ua, ub]);
    assert_eq!(repairs, vec![Repair::MergedGroups]);
    let children: Vec<String> = blocks[0]["children"].as_array().unwrap().iter().map(text).collect();
    assert_eq!(children.len(), 2);
    assert!(children.contains(&"child from A".into()) && children.contains(&"child from B".into()));
}

#[test]
fn deleting_every_child_from_two_devices_leaves_the_parent_whole() {
    let s = base(
        json!([{ "id": "a", "type": "paragraph", "content": "parent", "children": [p("x", "one"), p("y", "two")] }]),
    );
    let (a, b) = (device(A, &s), device(B, &s));
    let ua = edit(&a, |bl| {
        bl[0]["children"].as_array_mut().unwrap().remove(0);
    });
    let ub = edit(&b, |bl| {
        bl[0]["children"].as_array_mut().unwrap().remove(1);
    });
    let (blocks, repairs) = converge(&s, &[ua, ub]);
    assert_eq!(repairs, vec![]);
    assert_eq!(text(&blocks[0]), "parent");
    assert_eq!(blocks[0]["children"], json!([]));
}

#[test]
fn deleting_every_block_from_two_devices_leaves_one_empty_paragraph() {
    let s = base(json!([p("a", "one"), p("b", "two")]));
    let (a, b) = (device(A, &s), device(B, &s));
    let ua = edit(&a, |bl| {
        bl.remove(0);
    });
    let ub = edit(&b, |bl| {
        bl.remove(1);
    });
    let (blocks, repairs) = converge(&s, &[ua, ub]);
    assert_eq!(repairs, vec![Repair::EmptyDocument]);
    assert_eq!(blocks.len(), 1);
    assert_eq!((blocks[0]["type"].as_str(), text(&blocks[0]).as_str()), (Some("paragraph"), ""));
}

/// A block put first on a device whose client id is above the first block's writer stays first.
/// (yrs 0.26 wrote it with no right neighbour, and Yjs placed it last.)
#[test]
fn a_block_added_at_the_top_stays_at_the_top_on_every_device() {
    let s = base(json!([p("a", "one"), p("b", "two")]));
    let (a, b) = (device(A, &s), device(B, &s));
    let ua = edit(&a, |bl| bl.insert(0, p("top", "top from A")));
    let ub = edit(&b, |bl| bl.insert(1, p("mid", "middle from B")));
    let (blocks, repairs) = converge(&s, &[ua.clone(), ub.clone()]);
    assert_eq!(repairs, vec![]);
    let texts: Vec<String> = blocks.iter().map(text).collect();
    assert_eq!(texts, ["top from A", "one", "middle from B", "two"]);
    exchange(&a, &b, &ua, &ub);
    // Text put before a paragraph's mention, and a block's new type put back before its children.
    let mention = json!({ "type": "mention", "props": { "memberId": "abcdefghij0123", "name": "Rohan" } });
    let s = base(json!([{ "id": "a", "type": "paragraph", "content": [mention], "children": [p("kid", "child")] }]));
    let a = device(A, &s);
    let ua = edit(&a, |bl| bl[0]["content"] = json!([{ "type": "text", "text": "ask ", "styles": {} }, mention]));
    let (blocks, repairs) = converge(&s, &[ua]);
    assert_eq!(repairs, vec![]);
    assert_eq!(blocks[0]["content"][0]["text"], "ask ");
    assert_eq!(blocks[0]["content"][1]["type"], "mention");
    let a = device(A, &s);
    let ua = edit(&a, |bl| {
        bl[0]["type"] = json!("heading");
        bl[0]["props"] = json!({ "level": 2 });
    });
    let (blocks, repairs) = converge(&s, &[ua]);
    assert_eq!(repairs, vec![]);
    assert_eq!(blocks[0]["type"], "heading");
    assert_eq!(blocks[0]["children"][0]["id"], "kid");
}

#[test]
fn a_move_keeps_another_devices_edit_to_the_blocks_around_it() {
    let s = base(json!([p("a", "one"), p("b", "two"), p("c", "three"), p("d", "four")]));
    let (a, b) = (device(A, &s), device(B, &s));
    let ua = edit(&a, |bl| {
        let moved = bl.remove(3);
        bl.insert(0, moved);
    });
    let ub = edit(&b, |bl| {
        set_text(&mut bl[0], "one, edited");
        set_text(&mut bl[1], "two, edited");
    });
    let (blocks, repairs) = converge(&s, &[ua, ub]);
    assert_eq!(repairs, vec![]);
    let texts: Vec<String> = blocks.iter().map(text).collect();
    assert_eq!(texts, ["four", "one, edited", "two, edited", "three"]);
    let ids: Vec<&str> = blocks.iter().map(|b| b["id"].as_str().unwrap()).collect();
    assert_eq!(ids, ["d", "a", "b", "c"]);
}

#[test]
fn a_block_moved_to_two_places_shows_in_both_with_distinct_ids() {
    let s = base(json!([p("a", "one"), p("b", "two"), p("c", "three"), p("d", "four")]));
    let (a, b) = (device(A, &s), device(B, &s));
    let ua = edit(&a, |bl| {
        let moved = bl.remove(3);
        bl.insert(0, moved);
    });
    let ub = edit(&b, |bl| {
        let moved = bl.remove(3);
        bl.insert(1, moved);
    });
    let (blocks, repairs) = converge(&s, &[ua.clone(), ub.clone()]);
    assert_eq!(repairs, vec![Repair::BlockId]);
    let texts: Vec<String> = blocks.iter().map(text).collect();
    assert_eq!(texts, ["four", "one", "four", "two", "three"]);
    assert_eq!(blocks[0]["id"], "d");
    assert_ne!(blocks[2]["id"], "d");
    // Writing the repair on both devices at once sets one id on the same element: no copies.
    exchange(&a, &b, &ua, &ub);
    let fa = edit(&a, |_| {});
    let fb = edit(&b, |_| {});
    exchange(&a, &b, &fa, &fb);
    let read = a.read();
    assert_eq!(read.repairs, vec![]);
    assert_eq!(document_blocks(&read.doc).unwrap(), blocks);
}

#[test]
fn child_groups_from_two_devices_are_never_copied_into_one() {
    let s = base(json!([p("a", "parent")]));
    let (a, b) = (device(A, &s), device(B, &s));
    let ua = edit(&a, |bl| bl[0]["children"] = json!([p("x", "child from A")]));
    let ub = edit(&b, |bl| bl[0]["children"] = json!([p("y", "child from B")]));
    exchange(&a, &b, &ua, &ub);
    // Both now edit the parent and add a child, before hearing from each other.
    let ua2 = edit(&a, |bl| {
        set_text(&mut bl[0], "parent A");
        bl[0]["children"].as_array_mut().unwrap().push(p("x2", "second from A"));
    });
    let ub2 = edit(&b, |bl| set_text(&mut bl[0], "B parent"));
    exchange(&a, &b, &ua2, &ub2);
    let read = a.read();
    assert_eq!(read.repairs, vec![Repair::MergedGroups]);
    let blocks = document_blocks(&read.doc).unwrap();
    assert_eq!(text(&blocks[0]), "B parent A");
    let mut children: Vec<String> = blocks[0]["children"].as_array().unwrap().iter().map(text).collect();
    children.sort();
    assert_eq!(children, ["child from A", "child from B", "second from A"]);
}

/// Known limit (filed as a follow-up): when two devices changed one block's type, the read shows
/// both as blocks, and writing that splits the second off into a block of its own. Two devices
/// doing that before they hear from each other each make that block, so it shows twice.
#[test]
fn a_split_block_written_on_two_devices_at_once_shows_twice() {
    let s = base(json!([p("a", "Title")]));
    let (a, b) = (device(A, &s), device(B, &s));
    let ua = edit(&a, |bl| bl[0] = json!({ "id": "a", "type": "heading", "content": "Title" }));
    let ub = edit(&b, |bl| bl[0] = json!({ "id": "a", "type": "bulletListItem", "content": "Title" }));
    exchange(&a, &b, &ua, &ub);
    let fa = edit(&a, |_| {});
    let fb = edit(&b, |_| {});
    exchange(&a, &b, &fa, &fb);
    let read = a.read();
    let blocks = document_blocks(&read.doc).unwrap();
    assert_eq!(read.repairs, vec![Repair::BlockId]);
    assert_eq!(blocks.len(), 3);
    assert_eq!(blocks.iter().map(text).collect::<Vec<_>>(), ["Title", "Title", "Title"]);
}

/// An update that builds on one this device lacks stays out of the document until that one comes.
#[test]
fn an_update_without_the_one_it_builds_on_leaves_the_document_incomplete() {
    let start = base(json!([p("a", "One")]));
    let y = device(A, &start);
    let first = edit(&y, |b| set_text(&mut b[0], "One two"));
    let second = edit(&y, |b| set_text(&mut b[0], "One two three"));
    let fresh = YDoc::load(B, &[&start, &second]).unwrap();
    assert!(!fresh.complete());
    assert_eq!(text(&document_blocks(&fresh.read().doc).unwrap()[0]), "One");
    fresh.apply(&first).unwrap();
    assert!(fresh.complete());
    assert_eq!(text(&document_blocks(&fresh.read().doc).unwrap()[0]), "One two three");
    assert!(YDoc::load(B, &[&start, &first, &second]).unwrap().complete());
}

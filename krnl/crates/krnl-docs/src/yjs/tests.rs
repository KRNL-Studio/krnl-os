use serde_json::json;

use super::*;
use crate::document::{blocks_node, check_document, document_blocks};

thread_local! {
    /// How many updates this thread gave to yrs.
    pub(super) static APPLIED: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

const PARAGRAPH: &[u32] = &[0, 0, 0];
const MENTION: &[u32] = &[0, 0, 0, 0];

fn page(alignment: Value, marks: Value) -> Node {
    check_document(
        Node::from_json(&json!({
            "type": "doc", "content": [{ "type": "blockGroup", "content": [{
                "type": "blockContainer", "attrs": { "id": "block" }, "content": [{
                    "type": "paragraph", "attrs": { "textAlignment": alignment }, "content": [{
                        "type": "mention", "attrs": { "memberId": "member", "name": "Rohan" }, "marks": marks
                    }]
                }]
            }]}]
        }))
        .unwrap(),
    )
    .unwrap_or_else(|_| panic!("test page must pass document validation"))
}

fn element(y: &YDoc, path: &[u32]) -> XmlElementRef {
    let txn = y.doc.transact();
    let mut parent = YParent::Root(y.root.clone());
    for &index in path {
        let child = match &parent {
            YParent::Root(root) => root.get(&txn, index),
            YParent::El(el) => el.get(&txn, index),
        };
        let Some(XmlOut::Element(el)) = child else { panic!("expected an element at {path:?}") };
        parent = YParent::El(el);
    }
    let YParent::El(el) = parent else { panic!("expected a nonempty path") };
    el
}

fn assert_page(y: &YDoc, expected: &Node) {
    let read = y.read();
    assert_eq!(read.repairs, []);
    assert_eq!(read.doc.to_json_string(), expected.to_json_string());
}

#[test]
fn a_bold_mention_round_trips_through_yjs() {
    let page = page(json!("left"), json!([{ "type": "bold" }]));
    let update = YDoc::new(1).write(&page, &mut Mapping::default());
    let y = YDoc::load(2, &[&update]).unwrap();
    let mention = element(&y, MENTION);
    assert_eq!(mention.get_attribute(&y.doc.transact(), "_mark_bold"), Some(Out::Any(json_to_any(&json!({})))));
    assert_page(&y, &page);
}

#[test]
fn a_mention_keeps_two_yjs_marks_and_their_attributes() {
    let page = page(json!("left"), json!([{ "type": "bold" }, { "type": "link", "attrs": { "href": "/doc" } }]));
    let update = YDoc::new(1).write(&page, &mut Mapping::default());
    let y = YDoc::load(2, &[&update]).unwrap();
    let mention = element(&y, MENTION);
    assert_eq!(
        mention.get_attribute(&y.doc.transact(), "_mark_link"),
        Some(Out::Any(json_to_any(&json!({ "href": "/doc" }))))
    );
    assert_page(&y, &page);
    assert_eq!(y.write(&page, &mut Mapping::default()), [0, 0]);
}

#[test]
fn adding_and_removing_a_yjs_mark_keeps_the_same_element() {
    let plain = page(json!("left"), json!([]));
    let bold = page(json!("left"), json!([{ "type": "bold" }]));
    let y = YDoc::new(1);
    let base = y.write(&plain, &mut Mapping::default());
    let id = branch_id(&element(&y, MENTION));

    let add = y.write(&bold, &mut y.read().mapping);
    assert_eq!(branch_id(&element(&y, MENTION)), id);
    assert_page(&y, &bold);

    let remove = y.write(&plain, &mut y.read().mapping);
    let reloaded = YDoc::load(2, &[&base, &add, &remove]).unwrap();
    let mention = element(&reloaded, MENTION);
    assert_eq!(branch_id(&mention), id);
    assert!(mention.get_attribute(&reloaded.doc.transact(), "_mark_bold").is_none());
    assert_page(&reloaded, &plain);
}

#[test]
fn a_null_attribute_with_a_non_null_default_round_trips_through_yjs() {
    let page = page(Value::Null, json!([]));
    let update = YDoc::new(1).write(&page, &mut Mapping::default());
    let y = YDoc::load(2, &[&update]).unwrap();
    assert_eq!(element(&y, PARAGRAPH).get_attribute(&y.doc.transact(), "textAlignment"), Some(Out::Any(Any::Null)));
    assert_page(&y, &page);
    assert_eq!(y.write(&page, &mut Mapping::default()), [0, 0]);
}

#[test]
fn a_yjs_attribute_can_change_to_null_and_back() {
    let left = page(json!("left"), json!([]));
    let null = page(Value::Null, json!([]));
    let y = YDoc::new(1);
    let base = y.write(&left, &mut Mapping::default());
    let to_null = y.write(&null, &mut y.read().mapping);
    assert_page(&YDoc::load(2, &[&base, &to_null]).unwrap(), &null);
    let to_left = y.write(&left, &mut y.read().mapping);
    assert_page(&YDoc::load(2, &[&base, &to_null, &to_left]).unwrap(), &left);
}

#[test]
fn two_devices_yjs_updates_keep_element_marks_and_null_attributes_in_either_order() {
    let base = YDoc::new(1).write(&page(json!("left"), json!([])), &mut Mapping::default());
    let a = YDoc::load(2, &[&base]).unwrap();
    let b = YDoc::load(3, &[&base]).unwrap();
    let bold = json!([{ "type": "bold" }]);
    let mark = a.write(&page(json!("left"), bold.clone()), &mut a.read().mapping);
    let null = b.write(&page(Value::Null, json!([])), &mut b.read().mapping);
    let expected = page(Value::Null, bold);

    for updates in [[base.as_slice(), &mark, &null], [base.as_slice(), &null, &mark]] {
        let y = YDoc::load(4, &updates).unwrap();
        assert!(y.complete());
        assert_page(&y, &expected);
    }
}

#[test]
fn yjs_element_marks_use_text_mark_decoding_and_obey_the_parent_schema() {
    let y = YDoc::new(1);
    y.write(&page(json!("left"), json!([])), &mut Mapping::default());
    let paragraph = element(&y, PARAGRAPH);
    let mention = element(&y, MENTION);
    let mark = json_to_any(&json!({}));
    mention.insert_attribute(&mut y.doc.transact_mut(), "_mark_bold--AbCd1234", mark.clone());
    assert_page(&y, &page(json!("left"), json!([{ "type": "bold" }])));

    {
        let mut txn = y.doc.transact_mut();
        mention.insert_attribute(&mut txn, "_mark_code", mark.clone());
        paragraph.insert_attribute(&mut txn, "_mark_bold", mark);
    }
    let read = y.read();
    assert!(read.repairs.contains(&Repair::Marks));
    assert!(read.repairs.contains(&Repair::Dropped("marks in blockContainer".into())));
    assert_eq!(read.doc.to_json_string(), page(json!("left"), json!([{ "type": "code" }])).to_json_string());
}

fn edit(y: &YDoc, change: impl FnOnce(&mut Vec<Value>)) -> Vec<u8> {
    let read = y.read();
    let mut blocks = document_blocks(&read.doc).unwrap();
    change(&mut blocks);
    y.write(&blocks_node(&Value::Array(blocks)).unwrap(), &mut { read.mapping })
}

fn refs(updates: &[Vec<u8>]) -> Vec<&[u8]> {
    updates.iter().map(Vec::as_slice).collect()
}

fn paragraph(id: &str, text: &str) -> Value {
    json!({ "id": id, "type": "paragraph", "content": text })
}

#[test]
fn a_long_typed_page_loads_in_two_updates() {
    let mut updates = vec![edit(&YDoc::new(1), |blocks| *blocks = vec![paragraph("a", "")])];
    let mut text = String::new();
    // Every keystroke is written by a load of its own, as the core does.
    for n in 0..300 {
        if n % 9 == 8 {
            text.pop();
        } else {
            text.push(char::from(b'a' + (n % 26) as u8));
        }
        let y = YDoc::load_serial(100 + n, &refs(&updates)).unwrap();
        updates.push(edit(&y, |blocks| blocks[0] = paragraph("a", &text)));
    }
    let before = APPLIED.get();
    let y = YDoc::load_serial(2, &refs(&updates)).unwrap();
    assert_eq!(APPLIED.get() - before, 2, "one with all that was added and one with all that was deleted");
    assert!(y.complete());
    assert_eq!(document_blocks(&y.read().doc).unwrap()[0]["content"][0]["text"], text);
}

#[test]
fn a_serial_load_gives_the_same_document() {
    let mut seed: u64 = 1;
    let mut next = |below: usize| {
        seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
        (seed >> 33) as usize % below
    };
    let mut deleted = 0;
    for round in 0..150u64 {
        let start = ["a", "b", "c", "d"].map(|id| paragraph(id, "Order lanterns"));
        let mut updates = vec![edit(&YDoc::new(1), |blocks| *blocks = start.to_vec())];
        let mut last: Option<YDoc> = None;
        for step in 0..30u64 {
            // Mostly an editor of its own for each change, as after a load, and sometimes the one before goes on.
            let y = last
                .take()
                .filter(|_| next(4) == 0)
                .unwrap_or_else(|| YDoc::load(1_000 + next(1 << 30) as u64, &refs(&updates)).unwrap());
            let (kind, at, other, cut) = (next(11), next(100), next(100), next(12));
            let update = edit(&y, |blocks| {
                let (at, other) = (at % blocks.len(), other % blocks.len());
                let runs = blocks[at]["content"].as_array().cloned().unwrap_or_default();
                let text: String = runs.iter().filter_map(|run| run["text"].as_str()).collect();
                let (left, right) = text.split_at(cut.min(text.len()));
                let new = format!("n{round}-{step}");
                match kind {
                    0..=2 => {
                        blocks[at]["content"] = json!(format!("{left}{}{right}", char::from(b'a' + step as u8 % 26)))
                    }
                    3 => blocks[at]["content"] = json!(right),
                    4 => {
                        blocks[at]["content"] = json!([
                            { "type": "text", "text": format!("{left}."), "styles": { "bold": true } },
                            { "type": "text", "text": format!("{right}."), "styles": {} },
                        ])
                    }
                    5 => blocks.insert(at, paragraph(&new, "Hang garlands")),
                    6 => blocks[at]["children"] = json!([paragraph(&new, "Before noon")]),
                    7 if blocks.len() > 1 => drop(blocks.remove(at)),
                    8 => blocks[at]["props"]["textAlignment"] = json!(["left", "center", "right"][cut % 3]),
                    9 => {
                        blocks[at]["type"] = json!(["paragraph", "heading", "bulletListItem"][cut % 3]);
                        blocks[at]["props"] = json!({});
                    }
                    _ => {
                        let moved = blocks.remove(at);
                        blocks.insert(other.min(blocks.len()), moved);
                    }
                }
            });
            deleted += usize::from(!decode(&update).unwrap().delete_set().is_empty());
            updates.push(update);
            last = Some(y);
        }
        for some in [updates.len(), 1 + next(updates.len())] {
            let given = refs(&updates[..some]);
            let (joined, single) = (YDoc::load_serial(7, &given).unwrap(), YDoc::load(7, &given).unwrap());
            assert!(joined.complete());
            assert_eq!(joined.dump(), single.dump(), "round {round}");
            assert_eq!(joined.read().doc.to_json_string(), single.read().doc.to_json_string());
            let states = [&joined, &single].map(|y| StateVector::decode_v1(&y.state_vector()).unwrap());
            assert_eq!(states[0], states[1]);
            // What is typed next means the same to one who loads the page the other way.
            let typed = edit(&joined, |blocks| blocks[0] = paragraph("typed", "Next"));
            single.apply(&typed).unwrap();
            assert_eq!(joined.read().doc.to_json_string(), single.read().doc.to_json_string());
        }
        // Without one that others build on, the document is not whole.
        let mut given = refs(&updates);
        given.remove(0);
        assert!(!YDoc::load_serial(7, &given).unwrap().complete());
    }
    assert!(deleted > 2_000, "only {deleted} of the updates delete something");
}

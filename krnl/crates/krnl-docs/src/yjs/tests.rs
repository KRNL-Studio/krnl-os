use serde_json::json;

use super::*;
use crate::document::check_document;

const PARAGRAPH: &[u32] = &[0, 0, 0];
const MENTION: &[u32] = &[0, 0, 0, 0];

fn page(alignment: Value, marks: Value) -> Node {
    check_document(
        Node::from_json(&json!({
            "type": "doc", "content": [{ "type": "blockGroup", "content": [{
                "type": "blockContainer", "attrs": { "id": "block" }, "content": [{
                    "type": "paragraph", "attrs": { "textAlignment": alignment }, "content": [{
                        "type": "mention", "attrs": { "memberId": "member", "name": "Rohit" }, "marks": marks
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

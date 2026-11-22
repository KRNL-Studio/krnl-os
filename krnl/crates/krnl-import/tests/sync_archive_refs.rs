use std::collections::HashMap;

use krnl_core::id::new_id;
use krnl_core::managed_refs::{
    parse_url, ArchiveTarget, Inventory, ManagedUrl, ReferenceError, UNAVAILABLE_ATTACHMENT,
};
use krnl_core::Table;
use serde_json::json;

fn encoded(id: &str) -> String {
    format!("%{:02X}{}", id.as_bytes()[0], &id[1..])
}

#[test]
fn managed_urls_decode_embedded_ids_and_preserve_document_suffixes() {
    let file = new_id(Table::Storage);
    let page = new_id(Table::Docs);
    for url in [
        format!("atlas://file/{}#preview", encoded(&file)),
        format!("https://old.example/api/storage/blob?%73torageId={}&token=old", encoded(&file)),
    ] {
        assert_eq!(parse_url(&url).unwrap(), Some(ManagedUrl::Attachment { id: file.as_str().into() }));
    }
    let path = format!("/w/ws/p/project/docs/{}?tab=history#heading", encoded(&page));
    assert_eq!(
        parse_url(&path).unwrap(),
        Some(ManagedUrl::Document { id: page.as_str().into(), suffix: "?tab=history#heading", atlas: false })
    );
    assert_eq!(parse_url("atlas://file/a%2Fb"), Err(ReferenceError::InvalidUrl));
    assert_eq!(parse_url("https://cdn.example/guide.pdf").unwrap(), None);
}

#[test]
fn managed_refs_in_nested_blocks_and_editor_rows_use_only_the_archive_inventory() {
    let kept = new_id(Table::Storage);
    let missing_bytes = new_id(Table::Storage);
    let local_only = new_id(Table::Storage);
    let target = new_id(Table::Docs);
    let targets = HashMap::from([
        (kept.clone(), ArchiveTarget { table: Table::Storage, workspace: "archive", available: true }),
        (missing_bytes.clone(), ArchiveTarget { table: Table::Storage, workspace: "archive", available: false }),
        (target.clone(), ArchiveTarget { table: Table::Docs, workspace: "archive", available: true }),
    ]);
    let inventory = Inventory { workspace: "archive", targets: &targets };
    let external = format!("https://old.example/api/storage/blob?storageId={}&token=old", encoded(&kept));
    let other_profile = format!("atlas://file/{local_only}");
    let document = json!([{"type":"table","content":{"rows":[{"cells":[[
        {"type":"text","text":other_profile,"marks":[{"type":"link","attrs":{"href":external}}]},
        {"type":"link","href":other_profile},
        {"type":"link","href":format!("atlas://doc/{target}")}
    ]]}]},"children":[{"type":"image","props":{"storageId":missing_bytes,"url":format!("atlas://file/{missing_bytes}")}}]}]);
    let rewritten = inventory.rewrite_blocks(&document).unwrap();
    let cells = &rewritten[0]["content"]["rows"][0]["cells"][0];
    assert_eq!(cells[0]["text"], other_profile);
    assert_eq!(cells[0]["marks"][0]["attrs"]["href"], format!("atlas://file/{kept}"));
    assert_eq!(cells[1]["href"], UNAVAILABLE_ATTACHMENT);
    assert_eq!(cells[2]["href"], format!("atlas://doc/{target}"));
    assert_eq!(rewritten[0]["children"][0]["props"], json!({"url":UNAVAILABLE_ATTACHMENT}));
}

#[test]
fn foreign_and_mistyped_targets_and_missing_required_pages_refuse_the_whole_payload() {
    let foreign = new_id(Table::Storage);
    let missing = new_id(Table::Docs);
    let targets = HashMap::from([(
        foreign.clone(),
        ArchiveTarget { table: Table::Storage, workspace: "another", available: true },
    )]);
    let inventory = Inventory { workspace: "archive", targets: &targets };
    let doc = json!([{"type":"image","props":{"url":format!("atlas://file/{foreign}")}}]);
    assert_eq!(inventory.rewrite_blocks(&doc), Err(ReferenceError::Foreign(foreign.clone())));
    assert!(matches!(inventory.require(&foreign, Table::Docs), Err(ReferenceError::WrongTable { .. })));
    assert_eq!(
        inventory.rewrite_blocks(&json!([{"type":"link","href":format!("atlas://doc/{missing}")}])),
        Err(ReferenceError::Missing(missing))
    );
}

#[test]
fn refusing_a_required_reference_rolls_back_the_archive_write() {
    use krnl_store::Store;

    let path = std::env::temp_dir().join(format!("krnl-managed-{}.db", new_id(Table::Docs)));
    let store = Store::open(&path, &[65; 32]).unwrap();
    let missing = new_id(Table::Docs);
    let targets = HashMap::new();
    let inventory = Inventory { workspace: "archive", targets: &targets };
    let result = store.write(|w| {
        w.insert(Table::Docs, json!({"title":"Staged"}).as_object().unwrap().clone())?;
        inventory.require(&missing, Table::Docs)?;
        Ok(())
    });
    assert_eq!(result.unwrap_err().downcast::<ReferenceError>().unwrap(), ReferenceError::Missing(missing));
    assert!(store.ops_since(0, 100).unwrap().0.is_empty());
    drop(store);
    std::fs::remove_file(path).unwrap();
}

#[test]
fn normalized_routes_are_checked_inside_tables_and_editor_steps() {
    let foreign = new_id(Table::Docs);
    let missing = new_id(Table::Storage);
    let targets =
        HashMap::from([(foreign.clone(), ArchiveTarget { table: Table::Docs, workspace: "foreign", available: true })]);
    let inventory = Inventory { workspace: "archive", targets: &targets };
    for href in [format!("/w/foreign/DoCs/{foreign}"), format!("d%6fcs/{foreign}")] {
        let nested = json!([{"type":"table","content":{"rows":[{"cells":[[
            {"type":"link","href":href}
        ]]}]}}]);
        assert_eq!(inventory.rewrite_blocks(&nested), Err(ReferenceError::Foreign(foreign.clone())));
    }
    let step = json!({"stepType":"replace","slice":{"content":[{"type":"image","attrs":{
        "url":format!("/api/%2e/storage/blob?%73torageId={missing}")
    }}]}});
    assert_eq!(
        inventory.rewrite_blocks(&step).unwrap().pointer("/slice/content/0/attrs/url"),
        Some(&json!(UNAVAILABLE_ATTACHMENT))
    );
}

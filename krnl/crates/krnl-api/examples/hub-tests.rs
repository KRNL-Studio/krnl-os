//! A local helper for Vitest. Run pure format conversions on stdin and set up
//! rows that the public API cannot create. The server must be stopped to open its store.
use anyhow::{bail, Context, Result};
use krnl_api::functions::hub_tests::*;
use krnl_core::Table;
use krnl_docs::{blocknote, knowledge};
use serde::Deserialize;
use serde_json::{json, Value};
use std::io::stdin;
use std::path::Path;

type Fields = serde_json::Map<String, Value>;

#[derive(Deserialize)]
#[serde(tag = "action", content = "args")]
enum Call {
    Markdown(String),
    Form(Value, Option<(Fields, Fields)>),
    Blocks(Vec<Value>),
    Links(String),
    Keys(String),
    Ops,
    Apply(String, Vec<String>),
    Mcp,
    Replay(String, Vec<String>),
    Summary(String),
    Merge(Vec<(String, String, String)>),
    Ids(u32),
    Seed(Vec<Row>),
}

#[derive(Deserialize)]
struct Row {
    table: String,
    patch: Option<String>,
    delete: Option<String>,
    #[serde(default)]
    fields: serde_json::Map<String, Value>,
}

fn run(call: Call) -> Result<Value> {
    Ok(match call {
        Call::Form(form, feedback) => json!(form_page(&form, feedback)),
        Call::Markdown(text) => json!(blocknote::markdown_to_blocks(&text)?),
        Call::Blocks(blocks) => json!(blocknote::blocks_to_markdown(&blocks)),
        Call::Links(text) => json!(knowledge::internal_doc_targets(&text, None)?),
        Call::Keys(text) => Value::Array(
            issue_keys(&[Some(&text)]).into_iter().map(|k| json!({"key": k.key, "number": k.number})).collect(),
        ),
        Call::Ops => json!(BOARD_OP_TYPES),
        Call::Mcp => json!({
            "read": krnl_mcp::READ_ACTIONS,
            "write": krnl_mcp::WRITES.iter().filter(|w| w.personal).map(|w| w.action).collect::<Vec<_>>(),
            "instructions": krnl_mcp::agent_instructions(),
        }),
        Call::Apply(board, ops) => {
            let mut results = Vec::new();
            // Keep insertion order and properties with an undefined value across edits.
            let mut board: Node = serde_json::from_str(&board)?;
            for op in ops {
                let inverse = apply_board_op(&mut board, &serde_json::from_str(&op)?)?;
                results.push((board.json(), inverse.map(|i| i.json())));
            }
            json!(results)
        }
        Call::Replay(board, ops) => json!(replay_board(&board, &ops)?.json()),
        Call::Summary(board) => {
            let (key, cards, preview) = board_summary(&serde_json::from_str(&board)?);
            json!({"key":key,"cards":cards,"preview":preview})
        }
        Call::Merge(cases) => json!(cases.iter().map(|(a, b, c)| merge_text(a, b, c)).collect::<Vec<_>>()),
        Call::Ids(number) => {
            use krnl_core::id::{new_id_numbered, table_number_of};
            json!((0..20)
                .map(|_| {
                    let id = new_id_numbered(number);
                    let shortened = table_number_of(&id[..id.len() - 1]);
                    (id, shortened)
                })
                .collect::<Vec<_>>())
        }
        Call::Seed(rows) => {
            let key = hex::decode(std::env::var("KRNL_DB_KEY_HEX")?)?.try_into().ok().context("expected 32 bytes")?;
            let store = krnl_store::Store::open(Path::new("krnl.db"), &key)?;
            store.write(|w| {
                let mut ids = Vec::new();
                for row in rows {
                    let table = Table::ALL.into_iter().find(|t| t.name() == row.table).context("unknown table")?;
                    match (row.patch, row.delete) {
                        (Some(id), None) => {
                            w.patch(table, &id, row.fields)?;
                        }
                        (None, Some(id)) => {
                            w.delete(table, &id)?;
                        }
                        (None, None) => ids.push(w.insert(table, row.fields)?),
                        _ => bail!("choose patch or delete"),
                    }
                }
                Ok(json!(ids))
            })?
        }
    })
}

fn main() -> Result<()> {
    println!("{}", run(serde_json::from_reader(stdin().lock())?)?);
    Ok(())
}

//! The TypeScript backend (`hub/convex`) still serves os.krnl.studio until the cutover, and the UI calls its
//! functions by name. Each public one has to be here too, as the same kind, or the UI breaks the day the core
//! takes over. This reads the TypeScript files, so a function added there without a port fails here first.
//!
//! Once `hub/convex` is deleted there is nothing to read, and the test has nothing left to check.

use std::path::Path;

use super::find;

/// Every `export const name = query|mutation|action(` in `hub/convex/*.ts`, as `("file:name", kind)`. A
/// function exported another way (destructured from a component, as `prosemirror.ts` does) is not listed.
fn typescript_functions(convex: &Path) -> Vec<(String, &'static str)> {
    let mut found = Vec::new();
    let mut files: Vec<_> = std::fs::read_dir(convex).unwrap().map(|entry| entry.unwrap().path()).collect();
    files.sort();
    for file in files {
        let name = file.file_name().and_then(|n| n.to_str()).unwrap_or_default();
        let Some(module) = name.strip_suffix(".ts") else { continue };
        if module.ends_with(".test") || module.ends_with(".d") {
            continue;
        }
        for line in std::fs::read_to_string(&file).unwrap().lines() {
            let Some(rest) = line.strip_prefix("export const ") else { continue };
            let Some((function, value)) = rest.split_once('=') else { continue };
            let function = function.trim();
            if function.is_empty() || !function.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') {
                continue;
            }
            let value = value.trim_start();
            for kind in ["query", "mutation", "action"] {
                if value.strip_prefix(kind).is_some_and(|after| after.starts_with('(')) {
                    found.push((format!("{module}:{function}"), kind));
                }
            }
        }
    }
    found
}

#[test]
fn every_public_typescript_function_is_served_here_as_the_same_kind() {
    let convex = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../hub/convex");
    if !convex.is_dir() {
        return;
    }
    let functions = typescript_functions(&convex);
    // A scan that finds nothing has stopped reading the files, not proven them ported.
    assert!(functions.len() > 200, "found only {} functions in {}", functions.len(), convex.display());
    let missing: Vec<String> = functions
        .iter()
        .filter(|(path, kind)| find(path, kind).is_none())
        .map(|(path, kind)| format!("{path} ({kind})"))
        .collect();
    assert!(
        missing.is_empty(),
        "hub/convex has functions the core does not serve as the same kind; port each to krnl-api first \
         (AGENTS.md: a behaviour change to an API the UI calls goes in krnl/ first):\n{}",
        missing.join("\n")
    );
}

#[test]
fn the_scan_reads_each_kind_and_skips_the_rest() {
    let dir = krnl_store::test_support::test_dir("krnl-legacy-parity-");
    std::fs::write(
        dir.path().join("things.ts"),
        "export const list = query({\nexport const add = mutation({\nexport const sync = action({\n\
         export const hidden = internalMutation({\nexport const queryLimit = 5;\nexport const mutationOf = queryMaker(\n\
         export async function helper() {}\n",
    )
    .unwrap();
    std::fs::write(dir.path().join("things.test.ts"), "export const list = query({\n").unwrap();
    assert_eq!(
        typescript_functions(dir.path()),
        [
            ("things:list".to_owned(), "query"),
            ("things:add".to_owned(), "mutation"),
            ("things:sync".to_owned(), "action")
        ]
    );
}

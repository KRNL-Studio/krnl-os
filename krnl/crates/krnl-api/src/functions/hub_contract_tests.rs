//! Each public RPC in the hub must have a handler of the same kind. Parse the flat
//! Rpc map before TypeScript turns it into nested api.module.function references.

use super::find;

fn functions(source: &str) -> Vec<(&str, &'static str)> {
    let (_, map) = source.split_once("type Rpc = {").expect("missing Rpc");
    let (map, _) = map.split_once("\n};").expect("end of Rpc");
    map.lines()
        .filter(|line| {
            line.starts_with("  ") && !line.starts_with("   ") && line.contains(':') && !line.starts_with("  //")
        })
        .map(|line| {
            let (path, value) = line.trim().split_once(": ").unwrap_or_else(|| panic!("invalid RPC: {line}"));
            let path = path.trim_matches(['\'', '"']);
            assert!(path.contains(':'), "invalid RPC path: {path}");
            let kind = match value.split('<').next() {
                Some("Query") => "query",
                Some("Mutation") => "mutation",
                Some("Action") => "action",
                _ => panic!("unknown RPC kind: {line}"),
            };
            (path, kind)
        })
        .collect()
}

#[test]
fn every_hub_rpc_is_served_as_the_same_kind() {
    let functions = functions(include_str!("../../../../../hub/shared/api.ts"));
    assert!(functions.len() >= 300, "found only {} functions", functions.len());
    let missing: Vec<_> = functions.iter().filter(|(path, kind)| find(path, kind).is_none()).collect();
    assert!(missing.is_empty(), "Hub calls missing from the Rust registry: {missing:?}");
}

#[test]
fn the_scan_reads_each_kind_and_skips_the_rest() {
    let source = "type Rpc = {
  'things:list': Query<{}, string[]>;
  'things:add': Mutation<
    { name: string },
    null
  >;
  'things:sync': Action<{}, null>;
  // 'things:hidden': Mutation<{}, null>;
};
type Other = {
  'things:other': Query<{}, null>;
};";
    assert_eq!(functions(source), [("things:list", "query"), ("things:add", "mutation"), ("things:sync", "action")]);
}

mod guest_levels;
mod isolation;
pub(crate) use isolation::on_cloud;

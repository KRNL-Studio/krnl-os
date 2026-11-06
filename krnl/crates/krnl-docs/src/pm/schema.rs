//! prosemirror-model's `Schema`, `NodeType`, `MarkType` and `ContentMatch` (prosemirror-model 1.25,
//! `src/schema.ts` and `src/content.ts`), for the one schema today's backend uses. That schema is
//! read from `schema/prosemirror.json`, which `krnl/tools/docs-oracle` dumps from the backend's own
//! `documentSchema()`, so the node and mark definitions are today's exactly. No DOM parts.

use std::collections::HashMap;
use std::sync::OnceLock;

use serde::{Deserialize, Deserializer};
use serde_json::Value;

pub type NodeTypeId = u16;
pub type MarkTypeId = u16;
pub type MatchId = u32;

/// `ContentMatch.empty`: the match of an empty content expression. A node type is a leaf when its
/// content match is this one.
pub const EMPTY_MATCH: MatchId = 0;

/// One attribute of a node or mark type. Every attribute in today's schema has a default; `default`
/// is `None` where that default is `undefined`.
#[derive(Debug, Clone)]
pub struct Attr {
    pub name: String,
    pub default: Option<Value>,
    pub has_default: bool,
}

#[derive(Debug)]
pub struct NodeType {
    pub id: NodeTypeId,
    pub name: String,
    pub groups: Vec<String>,
    /// The spec's `group` string as written, which BlockNote compares whole (`spec.group === "blockContent"`).
    pub group: String,
    pub attrs: Vec<Attr>,
    pub is_block: bool,
    pub is_text: bool,
    pub inline_content: bool,
    pub spec_atom: bool,
    pub content: MatchId,
    /// `markSet`: `None` allows every mark.
    pub mark_set: Option<Vec<MarkTypeId>>,
}

impl NodeType {
    pub fn is_inline(&self) -> bool {
        !self.is_block
    }
    pub fn is_textblock(&self) -> bool {
        self.is_block && self.inline_content
    }
    pub fn is_leaf(&self) -> bool {
        self.content == EMPTY_MATCH
    }
    pub fn is_atom(&self) -> bool {
        self.is_leaf() || self.spec_atom
    }
    pub fn in_group(&self, group: &str) -> bool {
        self.groups.iter().any(|g| g == group)
    }
    pub fn has_required_attrs(&self) -> bool {
        self.attrs.iter().any(|a| !a.has_default)
    }
    pub fn attr_index(&self, name: &str) -> Option<usize> {
        self.attrs.iter().position(|a| a.name == name)
    }
    pub fn allows_mark_type(&self, mark: MarkTypeId) -> bool {
        self.mark_set.as_ref().is_none_or(|set| set.contains(&mark))
    }
}

#[derive(Debug)]
pub struct MarkType {
    pub id: MarkTypeId,
    pub name: String,
    /// The mark's position in the schema, which orders a node's marks.
    pub rank: usize,
    pub attrs: Vec<Attr>,
    pub excluded: Vec<MarkTypeId>,
    pub inclusive: Option<bool>,
}

impl MarkType {
    pub fn excludes(&self, other: MarkTypeId) -> bool {
        self.excluded.contains(&other)
    }
    pub fn attr_index(&self, name: &str) -> Option<usize> {
        self.attrs.iter().position(|a| a.name == name)
    }
}

/// A state of a content expression's automaton.
#[derive(Debug, Default)]
pub struct Match {
    pub valid_end: bool,
    pub next: Vec<(NodeTypeId, MatchId)>,
}

#[derive(Debug)]
pub struct Schema {
    pub nodes: Vec<NodeType>,
    pub marks: Vec<MarkType>,
    pub matches: Vec<Match>,
    pub top: NodeTypeId,
    pub text: NodeTypeId,
    node_names: HashMap<String, NodeTypeId>,
    mark_names: HashMap<String, MarkTypeId>,
}

impl Schema {
    pub fn node_type(&self, name: &str) -> Option<&NodeType> {
        self.node_names.get(name).map(|&id| &self.nodes[id as usize])
    }
    pub fn mark_type(&self, name: &str) -> Option<&MarkType> {
        self.mark_names.get(name).map(|&id| &self.marks[id as usize])
    }
    pub fn node(&self, id: NodeTypeId) -> &NodeType {
        &self.nodes[id as usize]
    }
    pub fn mark(&self, id: MarkTypeId) -> &MarkType {
        &self.marks[id as usize]
    }
    /// The node type named `name`, which the schema must have.
    pub fn id(&self, name: &str) -> NodeTypeId {
        self.node_names[name]
    }
    pub fn mark_id(&self, name: &str) -> MarkTypeId {
        self.mark_names[name]
    }

    pub fn match_type(&self, m: MatchId, ty: NodeTypeId) -> Option<MatchId> {
        self.matches[m as usize].next.iter().find(|(t, _)| *t == ty).map(|(_, n)| *n)
    }
    pub fn valid_end(&self, m: MatchId) -> bool {
        self.matches[m as usize].valid_end
    }
    /// `ContentMatch.matchFragment` over the types of `types`.
    pub fn match_types(&self, mut m: MatchId, types: impl IntoIterator<Item = NodeTypeId>) -> Option<MatchId> {
        for ty in types {
            m = self.match_type(m, ty)?;
        }
        Some(m)
    }
    /// `ContentMatch.compatible`.
    pub fn compatible(&self, a: MatchId, b: MatchId) -> bool {
        let (a, b) = (&self.matches[a as usize], &self.matches[b as usize]);
        a.next.iter().any(|(x, _)| b.next.iter().any(|(y, _)| x == y))
    }
    /// `ContentMatch.defaultType`.
    pub fn default_type(&self, m: MatchId) -> Option<NodeTypeId> {
        self.matches[m as usize]
            .next
            .iter()
            .map(|(t, _)| *t)
            .find(|&t| !(self.node(t).is_text || self.node(t).has_required_attrs()))
    }
}

fn present<'de, D: Deserializer<'de>>(d: D) -> Result<Option<Value>, D::Error> {
    Value::deserialize(d).map(Some)
}

#[derive(Deserialize)]
struct AttrSpec {
    name: String,
    #[serde(default, deserialize_with = "present")]
    default: Option<Value>,
    #[serde(rename = "hasDefault")]
    has_default: bool,
}

#[derive(Deserialize)]
struct NodeSpec {
    name: String,
    content: String,
    group: String,
    inline: bool,
    atom: bool,
    marks: Option<String>,
    attrs: Vec<AttrSpec>,
}

#[derive(Deserialize)]
struct MarkSpec {
    name: String,
    excludes: Option<String>,
    inclusive: Option<bool>,
    attrs: Vec<AttrSpec>,
}

#[derive(Deserialize)]
struct SchemaSpec {
    #[serde(rename = "topNode")]
    top_node: String,
    nodes: Vec<NodeSpec>,
    marks: Vec<MarkSpec>,
}

fn attrs(specs: Vec<AttrSpec>) -> Vec<Attr> {
    specs
        .into_iter()
        .map(|a| Attr { name: a.name, default: a.default.map(crate::pm::model::js_value), has_default: a.has_default })
        .collect()
}

/// Today's schema: the one `hub/convex/lib/document.ts` builds from BlockNote.
pub fn schema() -> &'static Schema {
    static SCHEMA: OnceLock<Schema> = OnceLock::new();
    SCHEMA.get_or_init(|| {
        let spec: SchemaSpec =
            serde_json::from_str(include_str!("../schema/prosemirror.json")).expect("prosemirror.json is valid");
        build(spec)
    })
}

fn build(spec: SchemaSpec) -> Schema {
    let node_names: HashMap<String, NodeTypeId> =
        spec.nodes.iter().enumerate().map(|(i, n)| (n.name.clone(), i as NodeTypeId)).collect();
    let mark_names: HashMap<String, MarkTypeId> =
        spec.marks.iter().enumerate().map(|(i, m)| (m.name.clone(), i as MarkTypeId)).collect();
    let mut schema = Schema {
        nodes: Vec::new(),
        marks: Vec::new(),
        matches: vec![Match { valid_end: true, next: Vec::new() }],
        top: node_names[&spec.top_node],
        text: node_names["text"],
        node_names,
        mark_names,
    };
    let mut contents = Vec::new();
    let mut mark_exprs = Vec::new();
    for (i, n) in spec.nodes.into_iter().enumerate() {
        contents.push(n.content);
        mark_exprs.push(n.marks);
        schema.nodes.push(NodeType {
            id: i as NodeTypeId,
            is_block: !(n.inline || n.name == "text"),
            is_text: n.name == "text",
            groups: n.group.split(' ').filter(|g| !g.is_empty()).map(String::from).collect(),
            group: n.group,
            name: n.name,
            attrs: attrs(n.attrs),
            inline_content: false,
            spec_atom: n.atom,
            content: EMPTY_MATCH,
            mark_set: None,
        });
    }
    let mut excludes = Vec::new();
    for (i, m) in spec.marks.into_iter().enumerate() {
        excludes.push(m.excludes);
        schema.marks.push(MarkType {
            id: i as MarkTypeId,
            name: m.name,
            rank: i,
            attrs: attrs(m.attrs),
            excluded: Vec::new(),
            inclusive: m.inclusive,
        });
    }
    // TS: prosemirror-model/src/schema.ts:607 (the Schema constructor), one match per expression.
    let mut cache: HashMap<String, MatchId> = HashMap::new();
    for i in 0..schema.nodes.len() {
        let expr = contents[i].clone();
        let m = match cache.get(&expr) {
            Some(&m) => m,
            None => {
                let m = parse_content(&expr, &mut schema);
                cache.insert(expr, m);
                m
            }
        };
        let inline_content =
            schema.matches[m as usize].next.first().is_some_and(|(t, _)| schema.nodes[*t as usize].is_inline());
        let mark_set = match mark_exprs[i].as_deref() {
            Some("_") => None,
            Some("") => Some(Vec::new()),
            Some(expr) => Some(gather_marks(&schema, expr)),
            None if !inline_content => Some(Vec::new()),
            None => None,
        };
        let node = &mut schema.nodes[i];
        node.content = m;
        node.inline_content = inline_content;
        node.mark_set = mark_set;
    }
    for (i, excl) in excludes.into_iter().enumerate() {
        schema.marks[i].excluded = match excl.as_deref() {
            None => vec![i as MarkTypeId],
            Some("") => Vec::new(),
            Some(expr) => gather_marks(&schema, expr),
        };
    }
    schema
}

/// TS: prosemirror-model/src/schema.ts gatherMarks. No mark in today's schema has a group.
fn gather_marks(schema: &Schema, expr: &str) -> Vec<MarkTypeId> {
    let mut found = Vec::new();
    for name in expr.split(' ') {
        if let Some(&id) = schema.mark_names.get(name) {
            found.push(id);
        } else if name == "_" {
            found.extend(schema.marks.iter().map(|m| m.id));
        } else {
            panic!("unknown mark type {name} in the schema");
        }
    }
    found
}

// ---------------------------------------------------------------- content expressions

#[derive(Debug)]
enum Expr {
    Choice(Vec<Expr>),
    Seq(Vec<Expr>),
    Plus(Box<Expr>),
    Star(Box<Expr>),
    Opt(Box<Expr>),
    Range(usize, Option<usize>, Box<Expr>),
    Name(NodeTypeId),
}

struct Tokens<'a> {
    tokens: Vec<String>,
    pos: usize,
    inline: Option<bool>,
    schema: &'a Schema,
    source: &'a str,
}

impl Tokens<'_> {
    fn next(&self) -> Option<&str> {
        self.tokens.get(self.pos).map(String::as_str)
    }
    fn eat(&mut self, tok: &str) -> bool {
        if self.next() == Some(tok) {
            self.pos += 1;
            true
        } else {
            false
        }
    }
    fn err(&self, what: &str) -> ! {
        panic!("{what} (in content expression '{}')", self.source)
    }
}

/// `string.split(/\s*(?=\b|\W|$)/)`: words and single non-word characters, without whitespace.
fn tokenize(s: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut chars = s.chars().peekable();
    while let Some(&c) = chars.peek() {
        if c.is_whitespace() {
            chars.next();
        } else if c.is_ascii_alphanumeric() || c == '_' {
            let mut word = String::new();
            while let Some(&c) = chars.peek() {
                if c.is_ascii_alphanumeric() || c == '_' {
                    word.push(c);
                    chars.next();
                } else {
                    break;
                }
            }
            out.push(word);
        } else {
            out.push(c.to_string());
            chars.next();
        }
    }
    out
}

fn parse_content(expr: &str, schema: &mut Schema) -> MatchId {
    let mut stream = Tokens { tokens: tokenize(expr), pos: 0, inline: None, schema, source: expr };
    if stream.next().is_none() {
        return EMPTY_MATCH;
    }
    let parsed = parse_expr(&mut stream);
    if stream.next().is_some() {
        stream.err("Unexpected trailing text");
    }
    let automaton = nfa(&parsed);
    dfa(&automaton, schema)
}

fn parse_expr(stream: &mut Tokens) -> Expr {
    let mut exprs = Vec::new();
    loop {
        exprs.push(parse_seq(stream));
        if !stream.eat("|") {
            break;
        }
    }
    if exprs.len() == 1 {
        exprs.pop().unwrap()
    } else {
        Expr::Choice(exprs)
    }
}

fn parse_seq(stream: &mut Tokens) -> Expr {
    let mut exprs = Vec::new();
    loop {
        exprs.push(parse_subscript(stream));
        match stream.next() {
            Some(t) if t != ")" && t != "|" => continue,
            _ => break,
        }
    }
    if exprs.len() == 1 {
        exprs.pop().unwrap()
    } else {
        Expr::Seq(exprs)
    }
}

fn parse_subscript(stream: &mut Tokens) -> Expr {
    let mut expr = parse_atom(stream);
    loop {
        if stream.eat("+") {
            expr = Expr::Plus(Box::new(expr));
        } else if stream.eat("*") {
            expr = Expr::Star(Box::new(expr));
        } else if stream.eat("?") {
            expr = Expr::Opt(Box::new(expr));
        } else if stream.eat("{") {
            expr = parse_range(stream, expr);
        } else {
            break;
        }
    }
    expr
}

fn parse_num(stream: &mut Tokens) -> usize {
    let n = stream.next().and_then(|t| t.parse().ok()).unwrap_or_else(|| stream.err("Expected number"));
    stream.pos += 1;
    n
}

fn parse_range(stream: &mut Tokens, expr: Expr) -> Expr {
    let min = parse_num(stream);
    let mut max = Some(min);
    if stream.eat(",") {
        max = if stream.next() != Some("}") { Some(parse_num(stream)) } else { None };
    }
    if !stream.eat("}") {
        stream.err("Unclosed braced range");
    }
    Expr::Range(min, max, Box::new(expr))
}

fn parse_atom(stream: &mut Tokens) -> Expr {
    if stream.eat("(") {
        let expr = parse_expr(stream);
        if !stream.eat(")") {
            stream.err("Missing closing paren");
        }
        return expr;
    }
    let Some(name) = stream.next().map(String::from) else { stream.err("Unexpected end") };
    if !name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') {
        stream.err(&format!("Unexpected token '{name}'"));
    }
    // TS: content.ts resolveName, in the schema's node order.
    let types: Vec<NodeTypeId> = match stream.schema.node_names.get(&name) {
        Some(&id) => vec![id],
        None => stream.schema.nodes.iter().filter(|t| t.in_group(&name)).map(|t| t.id).collect(),
    };
    if types.is_empty() {
        stream.err(&format!("No node type or group '{name}' found"));
    }
    let mut exprs = Vec::new();
    for ty in types {
        let inline = stream.schema.nodes[ty as usize].is_inline();
        match stream.inline {
            None => stream.inline = Some(inline),
            Some(i) if i != inline => stream.err("Mixing inline and block content"),
            _ => {}
        }
        exprs.push(Expr::Name(ty));
    }
    stream.pos += 1;
    if exprs.len() == 1 {
        exprs.pop().unwrap()
    } else {
        Expr::Choice(exprs)
    }
}

#[derive(Clone, Copy)]
struct Edge {
    term: Option<NodeTypeId>,
    to: Option<usize>,
}

type EdgeRef = (usize, usize);

struct Nfa {
    states: Vec<Vec<Edge>>,
}

impl Nfa {
    fn node(&mut self) -> usize {
        self.states.push(Vec::new());
        self.states.len() - 1
    }
    fn edge(&mut self, from: usize, to: Option<usize>, term: Option<NodeTypeId>) -> EdgeRef {
        self.states[from].push(Edge { term, to });
        (from, self.states[from].len() - 1)
    }
    fn connect(&mut self, edges: &[EdgeRef], to: usize) {
        for &(s, e) in edges {
            self.states[s][e].to = Some(to);
        }
    }
    fn compile(&mut self, expr: &Expr, from: usize) -> Vec<EdgeRef> {
        match expr {
            Expr::Choice(exprs) => exprs.iter().flat_map(|e| self.compile(e, from)).collect(),
            Expr::Seq(exprs) => {
                let mut from = from;
                for (i, e) in exprs.iter().enumerate() {
                    let next = self.compile(e, from);
                    if i == exprs.len() - 1 {
                        return next;
                    }
                    from = self.node();
                    self.connect(&next, from);
                }
                unreachable!()
            }
            Expr::Star(e) => {
                let looped = self.node();
                self.edge(from, Some(looped), None);
                let inner = self.compile(e, looped);
                self.connect(&inner, looped);
                vec![self.edge(looped, None, None)]
            }
            Expr::Plus(e) => {
                let looped = self.node();
                let first = self.compile(e, from);
                self.connect(&first, looped);
                let again = self.compile(e, looped);
                self.connect(&again, looped);
                vec![self.edge(looped, None, None)]
            }
            Expr::Opt(e) => {
                let mut out = vec![self.edge(from, None, None)];
                out.extend(self.compile(e, from));
                out
            }
            Expr::Range(min, max, e) => {
                let mut cur = from;
                for _ in 0..*min {
                    let next = self.node();
                    let inner = self.compile(e, cur);
                    self.connect(&inner, next);
                    cur = next;
                }
                match max {
                    None => {
                        let inner = self.compile(e, cur);
                        self.connect(&inner, cur);
                    }
                    Some(max) => {
                        for _ in *min..*max {
                            let next = self.node();
                            self.edge(cur, Some(next), None);
                            let inner = self.compile(e, cur);
                            self.connect(&inner, next);
                            cur = next;
                        }
                    }
                }
                vec![self.edge(cur, None, None)]
            }
            Expr::Name(ty) => vec![self.edge(from, None, Some(*ty))],
        }
    }
}

fn nfa(expr: &Expr) -> Nfa {
    let mut nfa = Nfa { states: vec![Vec::new()] };
    let edges = nfa.compile(expr, 0);
    let end = nfa.node();
    nfa.connect(&edges, end);
    nfa
}

/// TS: content.ts nullFrom: the states reachable by null edges, largest first.
fn null_from(nfa: &Nfa, node: usize) -> Vec<usize> {
    fn scan(nfa: &Nfa, node: usize, result: &mut Vec<usize>) {
        let edges = &nfa.states[node];
        if edges.len() == 1 && edges[0].term.is_none() {
            return scan(nfa, edges[0].to.unwrap(), result);
        }
        result.push(node);
        for edge in edges {
            if edge.term.is_none() && !result.contains(&edge.to.unwrap()) {
                scan(nfa, edge.to.unwrap(), result);
            }
        }
    }
    let mut result = Vec::new();
    scan(nfa, node, &mut result);
    result.sort_by(|a, b| b.cmp(a));
    result
}

fn dfa(nfa: &Nfa, schema: &mut Schema) -> MatchId {
    let mut labeled: HashMap<Vec<usize>, MatchId> = HashMap::new();
    fn explore(
        nfa: &Nfa,
        schema: &mut Schema,
        labeled: &mut HashMap<Vec<usize>, MatchId>,
        states: Vec<usize>,
    ) -> MatchId {
        let mut out: Vec<(NodeTypeId, Vec<usize>)> = Vec::new();
        for &node in &states {
            for edge in &nfa.states[node] {
                let Some(term) = edge.term else { continue };
                let mut set = out.iter().rposition(|(t, _)| *t == term);
                for n in null_from(nfa, edge.to.unwrap()) {
                    let i = *set.get_or_insert_with(|| {
                        out.push((term, Vec::new()));
                        out.len() - 1
                    });
                    if !out[i].1.contains(&n) {
                        out[i].1.push(n);
                    }
                }
            }
        }
        let id = schema.matches.len() as MatchId;
        schema.matches.push(Match { valid_end: states.contains(&(nfa.states.len() - 1)), next: Vec::new() });
        labeled.insert(states, id);
        for (term, mut set) in out {
            set.sort_by(|a, b| b.cmp(a));
            let next = match labeled.get(&set) {
                Some(&m) => m,
                None => explore(nfa, schema, labeled, set),
            };
            schema.matches[id as usize].next.push((term, next));
        }
        id
    }
    explore(nfa, schema, &mut labeled, null_from(nfa, 0))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_schema_is_todays() {
        let s = schema();
        assert_eq!(s.node(s.top).name, "doc");
        let container = s.node_type("blockContainer").unwrap();
        let (p, g) = (s.id("paragraph"), s.id("blockGroup"));
        // blockContent blockGroup?
        let after = s.match_type(container.content, p).unwrap();
        assert!(s.valid_end(after));
        assert!(s.valid_end(s.match_type(after, g).unwrap()));
        assert!(s.match_type(container.content, g).is_none());
        assert!(!s.valid_end(container.content));
        assert!(s.node_type("paragraph").unwrap().inline_content);
        assert!(s.node_type("divider").unwrap().is_leaf());
        assert!(s.node_type("codeBlock").unwrap().mark_set.as_ref().unwrap().is_empty());
        assert!(s.node_type("paragraph").unwrap().mark_set.is_none());
        let code = s.mark_type("code").unwrap();
        assert!(code.excludes(s.mark_id("link")) && code.excludes(s.mark_id("bold")));
        let bold = s.mark_type("bold").unwrap();
        assert_eq!(bold.excluded, vec![bold.id]);
        // (tableCell | tableHeader)+
        let row = s.node_type("tableRow").unwrap();
        let one = s.match_type(row.content, s.id("tableHeader")).unwrap();
        assert!(s.valid_end(one) && s.match_type(one, s.id("tableCell")).is_some());
        assert!(!s.valid_end(row.content));
    }
}

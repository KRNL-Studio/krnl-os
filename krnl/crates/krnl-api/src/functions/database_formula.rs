//! The restricted formula language from hub/shared/databaseFormula.ts.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::sync::OnceLock;

use super::database_shared::{field, includes, js_string, string, stringify, valid_date};
use super::js::{civil_date, civil_days, date_parse, js_len, js_number, js_slice, js_trim, number_in, to_iso_string};

type FormulaResult<T> = Result<T, String>;
pub const FORMULA_LIMITS: FormulaLimits =
    FormulaLimits { length: 4000, depth: 32, nodes: 512, steps: 10000, output: 100000 };
#[derive(Clone, Copy, Serialize)]
pub struct FormulaLimits {
    pub length: usize,
    pub depth: usize,
    pub nodes: usize,
    pub steps: usize,
    pub output: usize,
}
pub const FORMULA_FUNCTIONS: &[[&str; 3]] = &[
    [
        "prop",
        "prop(\"Name\")",
        "Read a property on this row. Use prop(\"Relation\").prop(\"Name\") for a list of related values.",
    ],
    ["if", "if(condition, yes, no)", "Evaluate only the selected branch."],
    ["and", "and(a, b, …)", "True when all values are true; stops at the first false value."],
    ["or", "or(a, b, …)", "True when any value is true; stops at the first true value."],
    ["not", "not(value)", "Reverse a checkbox value."],
    ["empty", "empty(value)", "True for null, empty text or an empty list. Zero and false have values."],
    ["length", "length(text or list)", "Number of characters or list items."],
    ["contains", "contains(text or list, value)", "Case-sensitive text search or exact list membership."],
    ["format", "format(value)", "Convert a value to text; dates use ISO format."],
    ["concat", "concat(a, b, …)", "Join text values."],
    ["lower", "lower(text)", "Lowercase text."],
    ["upper", "upper(text)", "Uppercase text."],
    ["trim", "trim(text)", "Remove surrounding whitespace."],
    ["replace", "replace(text, search, replacement)", "Replace all literal matches; no regular expressions."],
    ["substring", "substring(text, start, end?)", "Extract text using zero-based positions."],
    ["abs", "abs(number)", "Absolute value."],
    ["round", "round(number, decimals?)", "Round to 0–10 decimal places."],
    ["floor", "floor(number)", "Round down."],
    ["ceil", "ceil(number)", "Round up."],
    ["sqrt", "sqrt(number)", "Square root."],
    ["pow", "pow(number, exponent)", "Raise a number to a power."],
    ["sum", "sum(list or numbers)", "Add numeric values; null values are skipped."],
    ["average", "average(list or numbers)", "Numeric mean; null for no values."],
    ["min", "min(list or numbers)", "Smallest number; null for no values."],
    ["max", "max(list or numbers)", "Largest number; null for no values."],
    ["date", "date(\"2026-10-09\")", "Parse an ISO date or date/time."],
    [
        "dateAdd",
        "dateAdd(date, amount, \"days\")",
        "Add seconds, minutes, hours, days, weeks, months or years in UTC. Calendar month ends are clamped.",
    ],
    [
        "dateBetween",
        "dateBetween(end, start, \"days\")",
        "Difference in seconds, minutes, hours, days, weeks, months or years; fractional units are retained.",
    ],
    ["dateEnd", "dateEnd(date)", "When a date with an end finishes; null for one without."],
    ["now", "now()", "Current UTC date/time. Filters and sorts use a value refreshed every 15 minutes."],
];

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Node {
    Literal { value: Value },
    Call { name: String, args: Vec<Node> },
    Binary { op: String, left: Box<Node>, right: Box<Node> },
    Unary { op: String, arg: Box<Node> },
    Related { relation: String, property: String },
}
#[derive(Clone, Copy, PartialEq)]
enum TokenKind {
    Name,
    Number,
    String,
    Symbol,
    End,
}
struct Token {
    text: String,
    kind: TokenKind,
    at: usize,
}

static NUMBER_RE: OnceLock<regex::Regex> = OnceLock::new();
static NAME_RE: OnceLock<regex::Regex> = OnceLock::new();
static SYMBOL_RE: OnceLock<regex::Regex> = OnceLock::new();

fn token_re(cell: &'static OnceLock<regex::Regex>, pattern: &str) -> &'static regex::Regex {
    cell.get_or_init(|| regex::Regex::new(pattern).unwrap())
}

fn tokenize(source: &str) -> FormulaResult<Vec<Token>> {
    let units: Vec<u16> = source.encode_utf16().collect();
    if units.len() > FORMULA_LIMITS.length {
        return Err(format!("Formula is longer than {} characters", FORMULA_LIMITS.length));
    }
    let mut out = Vec::new();
    let mut at = 0;
    while at < units.len() {
        if char::from_u32(u32::from(units[at])).is_some_and(|c| js_trim(&c.to_string()).is_empty()) {
            at += 1;
            continue;
        }
        let start = at;
        let quote = units[at];
        if quote == u16::from(b'"') || quote == u16::from(b'\'') {
            at += 1;
            let mut value = Vec::new();
            let mut closed = false;
            while at < units.len() {
                let c = units[at];
                at += 1;
                if c == quote {
                    closed = true;
                    break;
                }
                if c != u16::from(b'\\') {
                    value.push(c);
                    continue;
                }
                let escaped = units.get(at).copied();
                at += 1;
                if escaped == Some(u16::from(b'u')) {
                    let hex =
                        units.get(at..at + 4).filter(|u| u.iter().all(|&c| c < 128 && (c as u8).is_ascii_hexdigit()));
                    let Some(hex) = hex else {
                        return Err(format!("Invalid string escape at {at}"));
                    };
                    value.push(u16::from_str_radix(&String::from_utf16_lossy(hex), 16).unwrap());
                    at += 4;
                } else {
                    let c = match escaped {
                        Some(110) => 10,
                        Some(114) => 13,
                        Some(116) => 9,
                        Some(c @ (92 | 34 | 39)) => c,
                        _ => return Err(format!("Invalid string escape at {at}")),
                    };
                    value.push(c);
                }
            }
            if !closed {
                return Err(format!("Unclosed string at {start}"));
            }
            out.push(Token { text: String::from_utf16_lossy(&value), kind: TokenKind::String, at: start });
        } else {
            let tail = String::from_utf16_lossy(&units[at..]);
            let number = token_re(&NUMBER_RE, r"^(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?").find(&tail);
            let name = token_re(&NAME_RE, r"^[a-zA-Z_][a-zA-Z0-9_]*").find(&tail);
            let symbol = token_re(&SYMBOL_RE, r"^(?:==|!=|>=|<=|&&|\|\||[()+\-*/%^<>=!,.])").find(&tail);
            let (matched, kind) = if let Some(n) = number {
                (n, TokenKind::Number)
            } else if let Some(n) = name {
                (n, TokenKind::Name)
            } else if let Some(n) = symbol {
                (n, TokenKind::Symbol)
            } else {
                return Err(format!("Unexpected character at {at}"));
            };
            at += matched.as_str().len();
            out.push(Token { text: matched.as_str().into(), kind, at: start });
        }
        if out.len() > FORMULA_LIMITS.nodes * 4 {
            return Err("Formula has too many tokens".into());
        }
    }
    out.push(Token { text: String::new(), kind: TokenKind::End, at });
    Ok(out)
}
fn precedence(s: &str) -> Option<usize> {
    Some(match s {
        "or" | "||" => 1,
        "and" | "&&" => 2,
        "==" | "!=" | "=" => 3,
        ">" | ">=" | "<" | "<=" => 4,
        "+" | "-" => 5,
        "*" | "/" | "%" => 6,
        "^" => 7,
        _ => return None,
    })
}
struct Parser {
    tokens: Vec<Token>,
    index: usize,
    nodes: usize,
}
impl Parser {
    fn peek(&self) -> &Token {
        &self.tokens[self.index.min(self.tokens.len() - 1)]
    }
    fn take(&mut self, text: &str) -> FormulaResult<()> {
        if self.peek().text != text {
            return Err(format!("Expected {text} at {}", self.peek().at));
        }
        self.index += 1;
        Ok(())
    }
    fn node(&mut self, node: Node) -> FormulaResult<Node> {
        self.nodes += 1;
        if self.nodes > FORMULA_LIMITS.nodes {
            Err("Formula has too many expressions".into())
        } else {
            Ok(node)
        }
    }
    fn expression(&mut self, min: usize, depth: usize) -> FormulaResult<Node> {
        if depth > FORMULA_LIMITS.depth {
            return Err("Formula is nested too deeply".into());
        }
        let token = self.peek();
        let kind = token.kind;
        let text = token.text.clone();
        let at = token.at;
        self.index += 1;
        let mut left = if kind == TokenKind::String {
            self.node(Node::Literal { value: json!(text) })?
        } else if kind == TokenKind::Number {
            let n = text.parse::<f64>().unwrap();
            if !n.is_finite() {
                return Err("Number is not finite".into());
            }
            self.node(Node::Literal { value: js_number(n) })?
        } else if ["true", "false", "null"].contains(&text.as_str()) {
            self.node(Node::Literal { value: if text == "null" { Value::Null } else { json!(text == "true") } })?
        } else if ["-", "+", "!"].contains(&text.as_str()) || (text == "not" && self.peek().text != "(") {
            let arg = self.expression(8, depth + 1)?;
            self.node(Node::Unary { op: text, arg: Box::new(arg) })?
        } else if text == "(" {
            let n = self.expression(0, depth + 1)?;
            self.take(")")?;
            n
        } else if kind == TokenKind::Name && FORMULA_FUNCTIONS.iter().any(|f| f[0] == text) {
            self.take("(")?;
            let mut args = Vec::new();
            if self.peek().text != ")" {
                while self.peek().kind != TokenKind::End {
                    args.push(self.expression(0, depth + 1)?);
                    if self.peek().text != "," {
                        break;
                    }
                    self.index += 1;
                }
            }
            self.take(")")?;
            self.node(Node::Call { name: text, args })?
        } else {
            return Err(format!("Unknown expression {} at {at}", if text.is_empty() { "at end" } else { &text }));
        };
        if self.peek().text == "." {
            let relation = match &left {
                Node::Call { name, args } if name == "prop" && args.len() == 1 => match &args[0] {
                    Node::Literal { value: Value::String(s) } => s.clone(),
                    _ => return Err("Related values start with prop(\"Relation\")".into()),
                },
                _ => return Err("Related values start with prop(\"Relation\")".into()),
            };
            self.index += 1;
            self.take("prop")?;
            self.take("(")?;
            let property = self.peek();
            let text = property.text.clone();
            let kind = property.kind;
            self.index += 1;
            if kind != TokenKind::String {
                return Err("Related property name must be quoted".into());
            }
            self.take(")")?;
            left = self.node(Node::Related { relation, property: text })?;
        }
        while let Some(p) = precedence(&self.peek().text).filter(|p| *p >= min) {
            let op = self.peek().text.clone();
            self.index += 1;
            let right = self.expression(p + usize::from(op != "^"), depth + 1)?;
            left = self.node(Node::Binary { op, left: Box::new(left), right: Box::new(right) })?;
        }
        Ok(left)
    }
}
pub fn parse_formula(source: &str) -> FormulaResult<Node> {
    let mut p = Parser { tokens: tokenize(source)?, index: 0, nodes: 0 };
    let root = p.expression(0, 0)?;
    if p.peek().kind != TokenKind::End {
        return Err(format!("Unexpected token {} at {}", p.peek().text, p.peek().at));
    }
    Ok(root)
}

fn is_option(v: &Value) -> bool {
    v.is_object() && v.get("option").is_some()
}
pub fn formula_input(property: &Value, value: Option<&Value>) -> Value {
    let options = property.pointer("/settings/options").filter(|v| !v.is_null()).cloned().unwrap_or(json!([]));
    let choice = |id: &Value| {
        options
            .as_array()
            .and_then(|opts| opts.iter().find(|o| field(o, "id") == id))
            .map_or_else(|| id.clone(), |o| json!({"option":field(o,"id"),"label":field(o,"name"),"options":options}))
    };
    match value {
        None => Value::Null,
        Some(Value::String(_)) if includes(&["select", "status"], field(property, "type")) => choice(value.unwrap()),
        Some(Value::Array(a)) if field(property, "type") == "multi_select" => {
            Value::Array(a.iter().map(choice).collect())
        }
        Some(v) => v.clone(),
    }
}
fn names_option(choice: &Value, s: &str) -> bool {
    field(choice, "option") == s
        || (field(choice, "label") == s
            && !field(choice, "options").as_array().is_some_and(|o| o.iter().any(|o| field(o, "id") == s)))
}
fn same_value(a: &Value, b: &Value) -> bool {
    if is_option(a) && is_option(b) {
        return field(a, "option") == field(b, "option");
    }
    if is_option(a) {
        return b.as_str().is_some_and(|b| names_option(a, b));
    }
    if is_option(b) {
        return a.as_str().is_some_and(|a| names_option(b, a));
    }
    if let (Value::Array(a), Value::Array(b)) = (a, b) {
        return a.len() == b.len() && a.iter().zip(b).all(|(a, b)| same_value(a, b));
    }
    stringify(a, false) == stringify(b, false)
}
fn number(v: &Value) -> FormulaResult<f64> {
    number_in(v).filter(|n| n.is_finite()).ok_or_else(|| "Expected a number".into())
}
fn numeric(v: &Value) -> bool {
    v.is_null() || number_in(v).is_some()
}
fn text(v: &Value) -> FormulaResult<&str> {
    if is_option(v) {
        return Ok(string(field(v, "label")));
    }
    v.as_str().ok_or_else(|| "Expected text".into())
}
fn bool_(v: &Value) -> FormulaResult<bool> {
    v.as_bool().ok_or_else(|| "Expected a checkbox".into())
}
fn formatted(v: &Value) -> String {
    if v.is_null() {
        String::new()
    } else if is_option(v) {
        string(field(v, "label")).into()
    } else if let Value::Array(a) = v {
        a.iter().map(formatted).collect::<Vec<_>>().join(", ")
    } else if v.is_object() && number_in(v).is_none() {
        string(field(v, "start")).into()
    } else {
        js_string(Some(v))
    }
}
fn date(v: &Value) -> FormulaResult<f64> {
    let s = if v.is_object() && !is_option(v) {
        v.get("start")
    } else if v.is_string() {
        Some(v)
    } else {
        None
    };
    if !valid_date(s) {
        return Err("Expected an ISO date".into());
    }
    Ok(date_parse(s.unwrap().as_str().unwrap()))
}
fn unit(v: &Value) -> FormulaResult<String> {
    let text = text(v)?;
    Ok(lower(text.strip_suffix('s').unwrap_or(text)))
}
fn unit_ms(u: &str) -> Option<f64> {
    Some(match u {
        "second" => 1000.0,
        "minute" => 60000.0,
        "hour" => 3600000.0,
        "day" => 86400000.0,
        "week" => 604800000.0,
        // TS: hub/shared/databaseFormula.ts:468. `u in unitMs` also finds Object.prototype's lowercase names, and
        // dividing by them gives NaN.
        "constructor" | "__proto__" => f64::NAN,
        _ => return None,
    })
}
fn iso(ms: f64) -> FormulaResult<Value> {
    stated(ms, false)
}
/// Whether a date is a day with no time. What is worked out from it by whole days is one too, so it is that day
/// wherever it is read.
fn is_day(v: &Value) -> bool {
    v.get("start").unwrap_or(v).as_str().is_some_and(|s| s.len() == 10)
}
fn stated(ms: f64, day: bool) -> FormulaResult<Value> {
    let mut s = to_iso_string(ms).ok_or("Invalid time value")?;
    // A year past 9999 has more in front, and no day of its own.
    if day && s.len() == 24 {
        s.truncate(10);
    }
    Ok(json!({"start":s}))
}
fn safe(v: Value) -> FormulaResult<Value> {
    if number_in(&v).is_some_and(|n| !n.is_finite()) {
        return Err("Math result is not finite".into());
    }
    if v.as_str().is_some_and(|s| js_len(s) > FORMULA_LIMITS.output)
        || v.as_array().is_some_and(|a| a.len() > FORMULA_LIMITS.output)
    {
        return Err("Formula result is too large".into());
    }
    Ok(v)
}
fn safe_number(n: f64) -> FormulaResult<Value> {
    if !n.is_finite() {
        Err("Math result is not finite".into())
    } else {
        Ok(js_number(n))
    }
}
fn lower(s: &str) -> String {
    // Unicode's final sigma rule is contextual in String.prototype.toLowerCase.
    static CASED: OnceLock<regex::Regex> = OnceLock::new();
    static IGNORABLE: OnceLock<regex::Regex> = OnceLock::new();
    let cased = CASED.get_or_init(|| regex::Regex::new(r"^\p{Cased}$").unwrap());
    let ignorable = IGNORABLE.get_or_init(|| regex::Regex::new(r"^\p{Case_Ignorable}$").unwrap());
    let chars: Vec<_> = s.chars().collect();
    let mut out = String::new();
    for (i, &c) in chars.iter().enumerate() {
        if c == 'Σ' {
            let before = chars[..i]
                .iter()
                .rev()
                .find(|c| !ignorable.is_match(&c.to_string()))
                .is_some_and(|c| cased.is_match(&c.to_string()));
            let after = chars[i + 1..]
                .iter()
                .find(|c| !ignorable.is_match(&c.to_string()))
                .is_some_and(|c| cased.is_match(&c.to_string()));
            out.push(if before && !after { 'ς' } else { 'σ' });
        } else {
            out.extend(c.to_lowercase());
        }
    }
    out
}

/// What a formula reads. Either may fail, as a computed property it reads can (TS: databaseComputed.ts Computation).
pub struct FormulaContext<'a> {
    pub prop: &'a dyn Fn(&str) -> FormulaResult<Value>,
    pub related: &'a dyn Fn(&str, &str) -> FormulaResult<Vec<Value>>,
    pub now: Option<f64>,
    pub steps: Option<f64>,
}
struct Evaluator<'a, 'b> {
    context: &'a FormulaContext<'b>,
    steps: usize,
}
fn arity(name: &str, args: &[Node], min: usize, max: usize) -> FormulaResult<()> {
    if args.len() < min || args.len() > max {
        Err(format!("{name} expects {} arguments", if min == max { min.to_string() } else { format!("{min}–{max}") }))
    } else {
        Ok(())
    }
}
impl Evaluator<'_, '_> {
    fn run(&mut self, node: &Node, depth: usize) -> FormulaResult<Value> {
        self.steps += 1;
        if self.steps as f64 > self.context.steps.unwrap_or(FORMULA_LIMITS.steps as f64) || depth > FORMULA_LIMITS.depth
        {
            return Err("Formula evaluation limit reached".into());
        }
        match node {
            Node::Literal { value } => return Ok(value.clone()),
            Node::Related { relation, property } => {
                return safe(Value::Array((self.context.related)(relation, property)?))
            }
            Node::Unary { op, arg } => {
                let v = self.run(arg, depth + 1)?;
                if (op == "-" || op == "+") && v.is_null() {
                    return Ok(Value::Null);
                }
                return if op == "!" || op == "not" {
                    Ok(json!(!bool_(&v)?))
                } else {
                    Ok(js_number(if op == "-" { -number(&v)? } else { number(&v)? }))
                };
            }
            Node::Binary { op, left, right } => {
                let a = self.run(left, depth + 1)?;
                if op == "and" || op == "&&" {
                    return Ok(json!(bool_(&a)? && bool_(&self.run(right, depth + 1)?)?));
                }
                if op == "or" || op == "||" {
                    return Ok(json!(bool_(&a)? || bool_(&self.run(right, depth + 1)?)?));
                }
                let b = self.run(right, depth + 1)?;
                if ["=", "==", "!="].contains(&op.as_str()) {
                    let eq = same_value(&a, &b);
                    return Ok(json!(if op == "!=" { !eq } else { eq }));
                }
                if [">", ">=", "<", "<="].contains(&op.as_str()) {
                    let comparable = |v: &Value| -> FormulaResult<Value> {
                        if is_option(v) {
                            Ok(field(v, "option").clone())
                        } else if v.is_object() && number_in(v).is_none() {
                            Ok(js_number(date(v)?))
                        } else {
                            Ok(v.clone())
                        }
                    };
                    let a = comparable(&a)?;
                    let b = comparable(&b)?;
                    let c = match (&a, &b) {
                        (Value::String(a), Value::String(b)) => Some(a.encode_utf16().cmp(b.encode_utf16())),
                        _ => match (number_in(&a), number_in(&b)) {
                            (Some(a), Some(b)) => a.partial_cmp(&b),
                            _ => return Err("Compare values of the same type".into()),
                        },
                    };
                    return Ok(json!(c.is_some_and(|c| match op.as_str() {
                        ">" => c.is_gt(),
                        ">=" => c.is_ge(),
                        "<" => c.is_lt(),
                        _ => c.is_le(),
                    })));
                }
                if op == "+" && (a.is_string() || is_option(&a)) && (b.is_string() || is_option(&b)) {
                    return safe(json!(format!("{}{}", text(&a)?, text(&b)?)));
                }
                if (a.is_null() || b.is_null()) && numeric(&a) && numeric(&b) {
                    return Ok(Value::Null);
                }
                let x = number(&a)?;
                let y = number(&b)?;
                return safe_number(match op.as_str() {
                    "+" => x + y,
                    "-" => x - y,
                    "*" => x * y,
                    "/" => x / y,
                    "%" => x % y,
                    _ => x.powf(y),
                });
            }
            _ => {}
        }
        let Node::Call { name, args } = node else { unreachable!() };
        if name == "if" {
            arity(name, args, 3, 3)?;
            let test = self.run(&args[0], depth + 1)?;
            return self.run(&args[if bool_(&test)? { 1 } else { 2 }], depth + 1);
        }
        if name == "and" || name == "or" {
            arity(name, args, 2, 100)?;
            for arg in args {
                let value = bool_(&self.run(arg, depth + 1)?)?;
                if name == "and" && !value {
                    return Ok(json!(false));
                }
                if name == "or" && value {
                    return Ok(json!(true));
                }
            }
            return Ok(json!(name == "and"));
        }
        if name == "prop" {
            arity(name, args, 1, 1)?;
            let key = self.run(&args[0], depth + 1)?;
            return safe((self.context.prop)(text(&key)?)?);
        }
        if name == "now" {
            arity(name, args, 0, 0)?;
            return iso(self.context.now.unwrap_or_else(super::now_ms));
        }
        let mut values = Vec::new();
        for arg in args {
            values.push(self.run(arg, depth + 1)?);
        }
        let a = values.first().unwrap_or(&Value::Null);
        let b = values.get(1).unwrap_or(&Value::Null);
        let c = values.get(2).unwrap_or(&Value::Null);
        if [
            "not", "empty", "length", "format", "lower", "upper", "trim", "abs", "floor", "ceil", "sqrt", "date",
            "dateEnd",
        ]
        .contains(&name.as_str())
        {
            arity(name, args, 1, 1)?;
        }
        match name.as_str() {
            "not" => Ok(json!(!bool_(a)?)),
            "empty" => Ok(json!(a.is_null() || a == "" || a.as_array().is_some_and(Vec::is_empty))),
            "length" => {
                if is_option(a) {
                    Ok(json!(js_len(text(a)?)))
                } else if let Value::String(s) = a {
                    Ok(json!(js_len(s)))
                } else if let Value::Array(a) = a {
                    Ok(json!(a.len()))
                } else {
                    Err("length needs text or a list".into())
                }
            }
            "contains" => {
                arity(name, args, 2, 2)?;
                Ok(json!(if let Value::Array(a) = a {
                    a.iter().any(|v| same_value(v, b))
                } else if is_option(a) {
                    text(a)?.contains(text(b)?) || string(field(a, "option")).contains(text(b)?)
                } else {
                    text(a)?.contains(text(b)?)
                }))
            }
            "format" => safe(json!(formatted(a))),
            "concat" => {
                arity(name, args, 1, 100)?;
                safe(json!(values.iter().map(text).collect::<FormulaResult<Vec<_>>>()?.join("")))
            }
            "lower" => Ok(json!(lower(text(a)?))),
            "upper" => Ok(json!(text(a)?.to_uppercase())),
            "trim" => Ok(json!(js_trim(text(a)?))),
            "replace" => {
                arity(name, args, 3, 3)?;
                let search = text(b)?;
                if search.is_empty() {
                    return Err("Search text is empty".into());
                }
                let pieces: Vec<_> = text(a)?.split(search).collect();
                let replacement = text(c)?;
                if pieces.iter().map(|s| js_len(s)).sum::<usize>() + (pieces.len() - 1) * js_len(replacement)
                    > FORMULA_LIMITS.output
                {
                    return Err("Formula result is too large".into());
                }
                Ok(json!(pieces.join(replacement)))
            }
            "substring" => {
                arity(name, args, 2, 3)?;
                let s = text(a)?;
                let len = js_len(s) as f64;
                let index =
                    |n: f64| if n < 0.0 { (len + n.trunc()).max(0.0) as usize } else { n.trunc().min(len) as usize };
                let start = index(number(b)?);
                let end = if values.len() < 3 { len as usize } else { index(number(c)?) };
                let prefix = js_slice(s, end);
                let start = js_slice(prefix, start).len();
                Ok(json!(&prefix[start..]))
            }
            "abs" | "floor" | "ceil" | "sqrt" => {
                if a.is_null() {
                    return Ok(Value::Null);
                }
                let n = number(a)?;
                safe_number(match name.as_str() {
                    "abs" => n.abs(),
                    "floor" => n.floor(),
                    "ceil" => n.ceil(),
                    _ => n.sqrt(),
                })
            }
            "pow" => {
                arity(name, args, 2, 2)?;
                if (a.is_null() || b.is_null()) && numeric(a) && numeric(b) {
                    Ok(Value::Null)
                } else {
                    safe_number(number(a)?.powf(number(b)?))
                }
            }
            "round" => {
                arity(name, args, 1, 2)?;
                let places = if values.len() < 2 { 0.0 } else { number(b)? };
                if places.fract() != 0.0 || !(0.0..=10.0).contains(&places) {
                    return Err("Round uses 0–10 decimal places".into());
                }
                if a.is_null() {
                    return Ok(Value::Null);
                }
                let scale = 10f64.powf(places);
                let n = number(a)? * scale;
                let rounded = if n.fract().abs() == 0.5 { n.ceil() } else { n.round() };
                safe_number(rounded / scale)
            }
            "sum" | "average" | "min" | "max" => {
                arity(name, args, 1, 100)?;
                let mut numbers = Vec::new();
                for v in &values {
                    if let Value::Array(a) = v {
                        for v in a {
                            if !v.is_null() {
                                numbers.push(number(v)?);
                            }
                        }
                    } else if !v.is_null() {
                        numbers.push(number(v)?);
                    }
                }
                if numbers.is_empty() {
                    return Ok(if name == "sum" { json!(0) } else { Value::Null });
                }
                let sum = numbers.iter().fold(0.0, |x, y| x + y);
                safe_number(match name.as_str() {
                    "sum" => sum,
                    "average" => sum / numbers.len() as f64,
                    "min" => numbers.into_iter().fold(f64::INFINITY, f64::min),
                    _ => numbers.into_iter().fold(f64::NEG_INFINITY, f64::max),
                })
            }
            "date" => stated(date(a)?, is_day(a)),
            "dateEnd" => {
                if a.is_null() {
                    return Ok(Value::Null);
                }
                date(a)?;
                match a.get("end") {
                    Some(end) if !(end.is_null() || end == "") => stated(date(end)?, is_day(end)),
                    _ => Ok(Value::Null),
                }
            }
            "dateAdd" => {
                arity(name, args, 3, 3)?;
                let value = date(a)?;
                let amount = number(b)?;
                let u = unit(c)?;
                if let Some(ms) = unit_ms(&u) {
                    let whole = ["day", "week"].contains(&u.as_str()) && (amount * ms) % 86400000.0 == 0.0;
                    return stated(value + amount * ms, whole && is_day(a));
                }
                if !["month", "year"].contains(&u.as_str()) || amount.fract() != 0.0 {
                    return Err("Calendar dates need whole months or years".into());
                }
                let (year, month, day) = civil_date((value as i64).div_euclid(86400000));
                let months = year as f64 * 12.0 + month as f64 - 1.0 + amount * if u == "year" { 12.0 } else { 1.0 };
                if months.abs() > 4_000_000.0 {
                    return Err("Invalid time value".into());
                }
                let months = months as i64;
                let y = months.div_euclid(12);
                let m = months.rem_euclid(12) + 1;
                let next = if m == 12 { civil_days(y + 1, 1, 1) } else { civil_days(y, m + 1, 1) };
                let day = day.min(next - civil_days(y, m, 1));
                stated((civil_days(y, m, day) * 86400000 + (value as i64).rem_euclid(86400000)) as f64, is_day(a))
            }
            "dateBetween" => {
                arity(name, args, 3, 3)?;
                let end = date(a)?;
                let start = date(b)?;
                let u = unit(c)?;
                if let Some(ms) = unit_ms(&u) {
                    // NaN has no JSON form: TS returns it and the formula's result check refuses it.
                    return if ms.is_nan() {
                        Err("Math result is not finite".into())
                    } else {
                        Ok(js_number((end - start) / ms))
                    };
                }
                if !["month", "year"].contains(&u.as_str()) {
                    return Err("Unknown date unit".into());
                }
                let (e_y, e_m, _) = civil_date((end as i64).div_euclid(86400000));
                let (s_y, s_m, _) = civil_date((start as i64).div_euclid(86400000));
                let months = ((e_y - s_y) * 12 + e_m - s_m) as f64;
                Ok(js_number(if u == "year" { months / 12.0 } else { months }))
            }
            _ => Err(format!("Unknown function {name}")),
        }
    }
}
pub fn evaluate_formula(root: &Node, context: &FormulaContext<'_>) -> FormulaResult<Value> {
    safe(Evaluator { context, steps: 0 }.run(root, 0)?)
}
pub fn formula_result(value: &Value, ty: &str) -> FormulaResult<Value> {
    if value.is_null() {
        return Ok(Value::Null);
    }
    match ty {
        "number" => Ok(js_number(number(value)?)),
        "text" => Ok(json!(text(value)?)),
        "checkbox" => Ok(json!(bool_(value)?)),
        _ => stated(date(value)?, is_day(value)),
    }
}
pub fn formula_dependencies(root: &Node) -> FormulaResult<Value> {
    fn visit(node: &Node, properties: &mut Vec<String>, related: &mut Vec<Value>) -> FormulaResult<()> {
        let mut add = |s: &str| {
            if !properties.iter().any(|p| p == s) {
                properties.push(s.into());
            }
        };
        match node {
            Node::Related { relation, property } => {
                related.push(json!({"relation":relation,"property":property}));
                add(relation);
            }
            Node::Binary { left, right, .. } => {
                visit(left, properties, related)?;
                visit(right, properties, related)?;
            }
            Node::Unary { arg, .. } => visit(arg, properties, related)?,
            Node::Call { name, args } => {
                if name == "prop" {
                    let s = match args.as_slice() {
                        [Node::Literal { value: Value::String(s) }] => s,
                        _ => return Err("Property names must be quoted".into()),
                    };
                    add(s);
                }
                for arg in args {
                    visit(arg, properties, related)?;
                }
            }
            _ => {}
        }
        Ok(())
    }
    let mut properties = Vec::new();
    let mut related = Vec::new();
    visit(root, &mut properties, &mut related)?;
    Ok(json!({"properties":properties,"related":related}))
}

#[cfg(test)]
mod tests {
    use super::super::database_shared::oracle;
    use super::*;
    fn context_value(source: &str, cells: &Value, related: &[Value], steps: Option<f64>) -> FormulaResult<Value> {
        evaluate_formula(
            &parse_formula(source)?,
            &FormulaContext {
                prop: &|name| Ok(field(cells, name).clone()),
                related: &|_, _| Ok(related.to_vec()),
                now: Some(date_parse("2026-10-09T12:00:00Z")),
                steps,
            },
        )
    }
    fn run(source: &str) -> FormulaResult<Value> {
        context_value(
            source,
            &json!({"Amount":12,"Name":"Acme","Paid":true,"Date":{"start":"2026-10-09"}}),
            &[json!(2), Value::Null, json!(4)],
            None,
        )
    }
    fn evaluate(source: &str, cells: &Value) -> FormulaResult<Value> {
        context_value(source, cells, &[], None)
    }
    fn option(id: &str, name: &str) -> Value {
        json!({"id":id,"name":name,"color":"gray"})
    }
    fn status_property() -> Value {
        json!({"id":"status","name":"Status","type":"status","settings":{"options":[option("o0","Scheduled"),option("o1","Sent"),option("o6","Cancelled (not sent)")]}})
    }
    fn tags_property() -> Value {
        json!({"id":"tags","name":"Tags","type":"multi_select","settings":{"options":[option("t1","Urgent"),option("t2","Follow up")]}})
    }
    #[test]
    fn database_formula_matches_typescript() {
        oracle::check("formula", |name, args| {
            let a = oracle::argument(args, 0).unwrap_or(Value::Null);
            let b = oracle::argument(args, 1).unwrap_or(Value::Null);
            Some(match name {
                "formulaLimits" => Ok(serde_json::to_value(FORMULA_LIMITS).unwrap()),
                "formulaFunctions" => Ok(json!(FORMULA_FUNCTIONS)),
                "parseFormula" => parse_formula(string(&a)).map(|node| serde_json::to_value(node).unwrap()),
                "formulaInput" => Ok(formula_input(&a, oracle::argument(args, 1).as_ref())),
                "formulaResult" => formula_result(&a, string(&b)),
                "formulaDependencies" => parse_formula(string(&a)).and_then(|root| formula_dependencies(&root)),
                "evaluateFormula" => {
                    let node = if let Value::String(s) = a {
                        parse_formula(&s)
                    } else {
                        serde_json::from_value(a).map_err(|e| e.to_string())
                    };
                    node.and_then(|root| {
                        evaluate_formula(
                            &root,
                            &FormulaContext {
                                prop: &|name| Ok(field(field(&b, "props"), name).clone()),
                                related: &|_, _| Ok(field(&b, "related").as_array().cloned().unwrap_or_default()),
                                now: b.get("now").and_then(Value::as_f64),
                                steps: b.get("steps").and_then(Value::as_f64),
                            },
                        )
                    })
                }
                _ => return None,
            })
        });
    }
    #[test]
    fn safe_formula_syntax_lazy_branches_typed_math_text_dates_and_related_values() {
        let cases = vec![
            ("2 + 3 * 4", json!(14)),
            ("-(2 + 3)", json!(-5)),
            ("2 ^ 3 ^ 2", json!(512)),
            ("prop(\"Amount\") / 2", json!(6)),
            ("if(prop(\"Paid\"), \"Yes\", 1 / 0)", json!("Yes")),
            ("false and (1 / 0 > 0)", json!(false)),
            ("true or (1 / 0 > 0)", json!(true)),
            ("and(true, not(false))", json!(true)),
            ("or(false, true)", json!(true)),
            ("empty(prop(\"Missing\"))", json!(true)),
            ("empty(false)", json!(false)),
            ("length(prop(\"Name\"))", json!(4)),
            ("contains(prop(\"Name\"), \"cm\")", json!(true)),
            ("format(prop(\"Amount\"))", json!("12")),
            ("concat(lower(\"A\"), upper(\"b\"), trim(\" c \"))", json!("aBc")),
            ("replace(\"abcabc\", \"ab\", \"X\")", json!("XcXc")),
            ("substring(\"abc\", 1, 2)", json!("b")),
            ("abs(-3) + floor(1.8) + ceil(1.2) + round(1.234, 2) + sqrt(4) + pow(2, 3)", json!(17.23)),
            ("sum(prop(\"Invoices\").prop(\"Amount\"))", json!(6)),
            ("average(prop(\"Invoices\").prop(\"Amount\"))", json!(3)),
            ("min(4, 2)", json!(2)),
            ("max(4, 2)", json!(4)),
            ("dateBetween(date(\"2026-10-10\"), prop(\"Date\"), \"days\")", json!(1)),
            ("dateAdd(date(\"2026-01-31\"), 1, \"months\")", json!({"start":"2026-02-28"})),
            ("now()", json!({"start":"2026-10-09T12:00:00.000Z"})),
        ];
        for (source, expected) in cases {
            assert_eq!(run(source), Ok(expected), "{source}");
        }
        assert_eq!(formula_result(&json!(4), "number"), Ok(json!(4)));
        assert!(formula_result(&json!("4"), "number").unwrap_err().contains("number"));
        assert_eq!(
            formula_dependencies(
                &parse_formula("prop(\"Amount\") + sum(prop(\"Invoices\").prop(\"Amount\"))").unwrap()
            )
            .unwrap(),
            json!({"properties":["Amount","Invoices"],"related":[{"relation":"Invoices","property":"Amount"}]})
        );
    }
    #[test]
    fn formulas_cannot_access_globals_or_execute_code_and_all_resource_limits_are_enforced() {
        for source in [
            "process.exit()",
            "globalThis",
            "prop(\"Name\").constructor",
            "new Date()",
            "Function(\"return 1\")()",
            "eval(\"1\")",
            "prop(\"Name\")[0]",
            "while(true){}",
            "prop(\"Name\").prop(\"X\").prop(\"Y\")",
        ] {
            assert!(parse_formula(source).is_err(), "{source}");
        }
        assert!(parse_formula(&"1".repeat(FORMULA_LIMITS.length + 1)).unwrap_err().contains("longer"));
        assert!(parse_formula(&format!("{}1{}", "(".repeat(40), ")".repeat(40))).unwrap_err().contains("deeply"));
        assert!(parse_formula(&vec!["1"; 300].join("+")).is_err());
        assert!(context_value("1 + 2", &json!({}), &[], Some(1.0)).unwrap_err().contains("limit"));
        for source in [
            "1 / 0",
            "sqrt(-1)",
            "pow(10, 1000)",
            "1 + true",
            "round(1, 100)",
            "date(\"bad\")",
            "date(\"2026-02-30\")",
            "now(1)",
            "contains(1, 2)",
            "prop()",
            "replace(\"x\", \"\", \"y\")",
        ] {
            assert!(run(source).is_err(), "{source}");
        }
    }
    #[test]
    fn select_and_status_values_match_by_option_id_or_by_label_case_sensitively() {
        let scheduled = json!({"Status":formula_input(&status_property(),Some(&json!("o0")))});
        let cancelled = json!({"Status":formula_input(&status_property(),Some(&json!("o6")))});
        for source in
            ["prop(\"Status\") == \"o0\"", "prop(\"Status\") == \"Scheduled\"", "prop(\"Status\") != \"Sent\""]
        {
            assert_eq!(evaluate(source, &scheduled), Ok(json!(true)), "{source}");
        }
        assert_eq!(evaluate("prop(\"Status\") == \"scheduled\"", &scheduled), Ok(json!(false)));
        for source in [
            "prop(\"Status\") != \"Cancelled (not sent)\"",
            "prop(\"Status\") != \"o6\"",
            "prop(\"Status\") == \"Sent\"",
        ] {
            assert_eq!(evaluate(source, &cancelled), Ok(json!(false)));
        }
        assert_eq!(
            evaluate("prop(\"Status\") == null", &json!({"Status":formula_input(&status_property(),None)})),
            Ok(json!(true))
        );
        assert_eq!(
            evaluate(
                "prop(\"Status\") == \"o9\"",
                &json!({"Status":formula_input(&status_property(),Some(&json!("o9")))})
            ),
            Ok(json!(true))
        );
    }
    #[test]
    fn multi_select_contains_and_equality_accept_option_ids_and_labels() {
        let cells = json!({"Tags":formula_input(&tags_property(),Some(&json!(["t1","t2"])))});
        for (source, expected) in [
            ("contains(prop(\"Tags\"), \"Urgent\")", true),
            ("contains(prop(\"Tags\"), \"t2\")", true),
            ("contains(prop(\"Tags\"), \"urgent\")", false),
            ("contains(prop(\"Tags\"), \"Missing\")", false),
        ] {
            assert_eq!(evaluate(source, &cells), Ok(json!(expected)));
        }
        assert_eq!(
            evaluate(
                "contains(prop(\"Tags\"), \"Follow up\")",
                &json!({"Tags":formula_input(&tags_property(),Some(&json!(["t1"])))})
            ),
            Ok(json!(false))
        );
        assert_eq!(evaluate("length(prop(\"Tags\"))", &cells), Ok(json!(2)));
    }
    #[test]
    fn when_a_label_is_another_option_id_the_id_wins() {
        let ambiguous = json!({"id":"direction","name":"Direction","type":"select","settings":{"options":[option("o0","o1"),option("o1","Inbound")]}});
        let label_only = json!({"Direction":formula_input(&ambiguous,Some(&json!("o0")))});
        let id_only = json!({"Direction":formula_input(&ambiguous,Some(&json!("o1")))});
        assert_eq!(evaluate("prop(\"Direction\") == \"o1\"", &label_only), Ok(json!(false)));
        for source in ["prop(\"Direction\") == \"o1\"", "prop(\"Direction\") == \"Inbound\""] {
            assert_eq!(evaluate(source, &id_only), Ok(json!(true)));
        }
        assert_eq!(evaluate("prop(\"Direction\") == \"o0\"", &label_only), Ok(json!(true)));
    }
    #[test]
    fn text_output_and_text_operators_use_the_option_label() {
        let cells = json!({"Status":formula_input(&status_property(),Some(&json!("o1"))),"Tags":formula_input(&tags_property(),Some(&json!(["t1","t2"])))});
        for (source, expected) in [
            ("format(prop(\"Status\"))", "Sent"),
            ("concat(\"Status: \", prop(\"Status\"))", "Status: Sent"),
            ("prop(\"Status\") + \"!\"", "Sent!"),
            ("format(prop(\"Tags\"))", "Urgent, Follow up"),
            ("upper(prop(\"Status\"))", "SENT"),
        ] {
            assert_eq!(evaluate(source, &cells), Ok(json!(expected)));
        }
        assert_eq!(evaluate("length(prop(\"Status\"))", &cells), Ok(json!(4)));
        let selected = evaluate("prop(\"Status\")", &cells).unwrap();
        assert_eq!(formula_result(&selected, "text"), Ok(json!("Sent")));
        assert!(formula_result(&selected, "number").unwrap_err().contains("number"));
    }
    #[test]
    fn options_order_by_stored_id_and_dates_still_compare_as_dates() {
        let cells = json!({"Status":formula_input(&status_property(),Some(&json!("o0")))});
        assert_eq!(evaluate("prop(\"Status\") < \"o1\"", &cells), Ok(json!(true)));
        assert_eq!(evaluate("prop(\"Status\") >= \"o1\"", &cells), Ok(json!(false)));
        assert_eq!(
            evaluate(
                "dateBetween(prop(\"Due\"), date(\"2026-01-01T00:00:00Z\"), \"minutes\")",
                &json!({"Due":{"start":"2026-01-02T00:00:00Z"}})
            ),
            Ok(json!(1440))
        );
    }
    #[test]
    fn formula_input_leaves_non_option_values_untouched() {
        let plain = json!({"id":"n","name":"N","type":"number"});
        assert_eq!(formula_input(&plain, Some(&json!(4))), json!(4));
        assert_eq!(formula_input(&plain, None), Value::Null);
        assert_eq!(formula_input(&status_property(), Some(&Value::Null)), Value::Null);
    }
    #[test]
    fn a_blank_number_in_arithmetic_gives_a_blank_result_as_the_formula_guide_says_kob_34() {
        let blank = json!({"Amount":null,"Score":null});
        let filled = json!({"Amount":100,"Score":0.5});
        for source in [
            "prop(\"Amount\") * 0.18",
            "0.18 * prop(\"Amount\")",
            "prop(\"Amount\") + 1",
            "prop(\"Amount\") - prop(\"Score\")",
            "prop(\"Score\") / (prop(\"Amount\") - prop(\"Amount\"))",
            "prop(\"Amount\") % 7",
            "prop(\"Amount\") ^ 2",
            "-prop(\"Amount\")",
            "abs(prop(\"Amount\"))",
            "round(prop(\"Amount\"), 2)",
            "floor(prop(\"Amount\"))",
            "ceil(prop(\"Amount\"))",
            "sqrt(prop(\"Amount\"))",
            "pow(prop(\"Amount\"), 2)",
            "pow(2, prop(\"Amount\"))",
        ] {
            assert_eq!(evaluate(source, &blank), Ok(Value::Null), "{source}");
        }
        assert!((evaluate("prop(\"Amount\") * 0.18", &filled).unwrap().as_f64().unwrap() - 18.0).abs() < 0.005);
        assert!(evaluate("prop(\"Score\") / (prop(\"Amount\") - prop(\"Amount\"))", &filled)
            .unwrap_err()
            .contains("not finite"));
        assert!(evaluate("prop(\"Name\") + 1", &json!({"Name":"Acme"})).unwrap_err().contains("Expected a number"));
        assert!(evaluate("prop(\"Amount\") + true", &blank).unwrap_err().contains("Expected a number"));
        assert_eq!(evaluate("sum(prop(\"Amount\"), 5)", &blank), Ok(json!(5)));
    }
}

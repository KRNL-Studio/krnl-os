import { validDate, type CellValue, type Property } from './databases';

export const formulaLimits = { length: 4000, depth: 32, nodes: 512, steps: 10000, output: 100000 } as const;
export const formulaFunctions = [
  [
    'prop',
    'prop("Name")',
    'Read a property on this row. Use prop("Relation").prop("Name") for a list of related values.',
  ],
  ['if', 'if(condition, yes, no)', 'Evaluate only the selected branch.'],
  ['and', 'and(a, b, …)', 'True when all values are true; stops at the first false value.'],
  ['or', 'or(a, b, …)', 'True when any value is true; stops at the first true value.'],
  ['not', 'not(value)', 'Reverse a checkbox value.'],
  ['empty', 'empty(value)', 'True for null, empty text or an empty list. Zero and false have values.'],
  ['length', 'length(text or list)', 'Number of characters or list items.'],
  ['contains', 'contains(text or list, value)', 'Case-sensitive text search or exact list membership.'],
  ['format', 'format(value)', 'Convert a value to text; dates use ISO format.'],
  ['concat', 'concat(a, b, …)', 'Join text values.'],
  ['lower', 'lower(text)', 'Lowercase text.'],
  ['upper', 'upper(text)', 'Uppercase text.'],
  ['trim', 'trim(text)', 'Remove surrounding whitespace.'],
  ['replace', 'replace(text, search, replacement)', 'Replace all literal matches; no regular expressions.'],
  ['substring', 'substring(text, start, end?)', 'Extract text using zero-based positions.'],
  ['abs', 'abs(number)', 'Absolute value.'],
  ['round', 'round(number, decimals?)', 'Round to 0–10 decimal places.'],
  ['floor', 'floor(number)', 'Round down.'],
  ['ceil', 'ceil(number)', 'Round up.'],
  ['sqrt', 'sqrt(number)', 'Square root.'],
  ['pow', 'pow(number, exponent)', 'Raise a number to a power.'],
  ['sum', 'sum(list or numbers)', 'Add numeric values; null values are skipped.'],
  ['average', 'average(list or numbers)', 'Numeric mean; null for no values.'],
  ['min', 'min(list or numbers)', 'Smallest number; null for no values.'],
  ['max', 'max(list or numbers)', 'Largest number; null for no values.'],
  ['date', 'date("2026-10-09")', 'Parse an ISO date or date/time.'],
  [
    'dateAdd',
    'dateAdd(date, amount, "days")',
    'Add seconds, minutes, hours, days, weeks, months or years in UTC. Calendar month ends are clamped.',
  ],
  [
    'dateBetween',
    'dateBetween(end, start, "days")',
    'Difference in seconds, minutes, hours, days, weeks, months or years; fractional units are retained.',
  ],
  ['dateEnd', 'dateEnd(date)', 'When a date with an end finishes; null for one without.'],
  ['now', 'now()', 'Current UTC date/time. Filters and sorts use a value refreshed every 15 minutes.'],
] as const;
/**
 * A select or status choice as a formula sees it: `option` is its stored id, `label` its name, and
 * `options` the property's option list (ids only), which decides how a string names this choice.
 */
export type FormulaOption = { option: string; label: string; options: readonly { id: string }[] };
export type FormulaValue =
  | null
  | string
  | number
  | boolean
  | { start: string; end?: string; timeZone?: string }
  | FormulaValue[]
  | FormulaOption;
type Node =
  | { kind: 'literal'; value: FormulaValue }
  | { kind: 'call'; name: string; args: Node[] }
  | { kind: 'binary'; op: string; left: Node; right: Node }
  | { kind: 'unary'; op: string; arg: Node }
  | { kind: 'related'; relation: string; property: string };
type Token = { text: string; kind: 'name' | 'number' | 'string' | 'symbol' | 'end'; at: number };
const functions = new Set<string>(formulaFunctions.map((f) => f[0]));
const precedence: Record<string, number> = {
  'or': 1,
  '||': 1,
  'and': 2,
  '&&': 2,
  '==': 3,
  '!=': 3,
  '=': 3,
  '>': 4,
  '>=': 4,
  '<': 4,
  '<=': 4,
  '+': 5,
  '-': 5,
  '*': 6,
  '/': 6,
  '%': 6,
  '^': 7,
};

function tokenize(source: string): Token[] {
  if (source.length > formulaLimits.length)
    throw new Error(`Formula is longer than ${formulaLimits.length} characters`);
  const out: Token[] = [];
  let at = 0;
  while (at < source.length) {
    if (/\s/.test(source[at])) {
      at++;
      continue;
    }
    const start = at;
    const quote = source[at];
    if (quote === '"' || quote === "'") {
      at++;
      let value = '';
      let closed = false;
      while (at < source.length) {
        const c = source[at++];
        if (c === quote) {
          closed = true;
          break;
        }
        if (c !== '\\') {
          value += c;
          continue;
        }
        const escaped = source[at++];
        if (escaped === 'u') {
          const hex = source.slice(at, at + 4);
          if (!/^[a-fA-F0-9]{4}$/.test(hex)) throw new Error(`Invalid string escape at ${at}`);
          value += String.fromCharCode(parseInt(hex, 16));
          at += 4;
        } else {
          const escapes: Record<string, string> = { 'n': '\n', 'r': '\r', 't': '\t', '\\': '\\', '"': '"', "'": "'" };
          if (!(escaped in escapes)) throw new Error(`Invalid string escape at ${at}`);
          value += escapes[escaped];
        }
      }
      if (!closed) throw new Error(`Unclosed string at ${start}`);
      out.push({ text: value, kind: 'string', at: start });
    } else {
      const number = source.slice(at).match(/^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/);
      const name = source.slice(at).match(/^[a-zA-Z_][a-zA-Z0-9_]*/);
      const symbol = source.slice(at).match(/^(?:==|!=|>=|<=|&&|\|\||[()+\-*/%^<>=!,.])/);
      const match = number ?? name ?? symbol;
      if (!match) throw new Error(`Unexpected character at ${at}`);
      at += match[0].length;
      out.push({ text: match[0], kind: number ? 'number' : name ? 'name' : 'symbol', at: start });
    }
    if (out.length > formulaLimits.nodes * 4) throw new Error('Formula has too many tokens');
  }
  out.push({ text: '', kind: 'end', at });
  return out;
}

export function parseFormula(source: string): Node {
  const tokens = tokenize(source);
  let index = 0;
  let nodes = 0;
  const peek = () => tokens[index];
  const take = (text: string) => {
    if (peek().text !== text) throw new Error(`Expected ${text} at ${peek().at}`);
    index++;
  };
  const node = <T extends Node>(value: T): T => {
    if (++nodes > formulaLimits.nodes) throw new Error('Formula has too many expressions');
    return value;
  };
  function expression(min = 0, depth = 0): Node {
    if (depth > formulaLimits.depth) throw new Error('Formula is nested too deeply');
    const token = tokens[index++];
    let left: Node;
    if (token.kind === 'string') left = node({ kind: 'literal', value: token.text });
    else if (token.kind === 'number') {
      const value = Number(token.text);
      if (!Number.isFinite(value)) throw new Error('Number is not finite');
      left = node({ kind: 'literal', value });
    } else if (['true', 'false', 'null'].includes(token.text))
      left = node({ kind: 'literal', value: token.text === 'null' ? null : token.text === 'true' });
    else if (['-', '+', '!'].includes(token.text) || (token.text === 'not' && peek().text !== '('))
      left = node({ kind: 'unary', op: token.text, arg: expression(8, depth + 1) });
    else if (token.text === '(') {
      left = expression(0, depth + 1);
      take(')');
    } else if (token.kind === 'name' && functions.has(token.text)) {
      take('(');
      const args: Node[] = [];
      if (peek().text !== ')')
        while (peek().kind !== 'end') {
          args.push(expression(0, depth + 1));
          if (peek().text !== ',') break;
          index++;
        }
      take(')');
      left = node({ kind: 'call', name: token.text, args });
    } else throw new Error(`Unknown expression ${token.text || 'at end'} at ${token.at}`);
    if (peek().text === '.') {
      if (
        left.kind !== 'call' ||
        left.name !== 'prop' ||
        left.args.length !== 1 ||
        left.args[0].kind !== 'literal' ||
        typeof left.args[0].value !== 'string'
      )
        throw new Error('Related values start with prop("Relation")');
      index++;
      take('prop');
      take('(');
      const property = tokens[index++];
      if (property.kind !== 'string') throw new Error('Related property name must be quoted');
      take(')');
      left = node({ kind: 'related', relation: left.args[0].value, property: property.text });
    }
    while (peek().text in precedence && precedence[peek().text] >= min) {
      const op = tokens[index++].text;
      left = node({ kind: 'binary', op, left, right: expression(precedence[op] + (op === '^' ? 0 : 1), depth + 1) });
    }
    return left;
  }
  const root = expression();
  if (peek().kind !== 'end') throw new Error(`Unexpected token ${peek().text} at ${peek().at}`);
  return root;
}

const isOption = (v: FormulaValue | undefined): v is FormulaOption =>
  typeof v === 'object' && v !== null && !Array.isArray(v) && 'option' in v;

/**
 * What a formula reads for a property. A select or status cell stores an option id, and the formula
 * sees the option, so comparisons accept its id or its label, and text output shows its label.
 * Multi-select cells become lists of options. An id that matches no option stays plain text.
 */
export function formulaInput(
  property: Pick<Property, 'type' | 'settings'>,
  value: CellValue | undefined,
): FormulaValue {
  const options = property.settings?.options ?? [];
  const choice = (id: string): FormulaValue => {
    const match = options.find((o) => o.id === id);
    return match ? { option: match.id, label: match.name, options } : id;
  };
  if (value === undefined) return null;
  if (['select', 'status'].includes(property.type) && typeof value === 'string') return choice(value);
  if (property.type === 'multi_select' && Array.isArray(value)) return value.map((id) => choice(id));
  return value;
}

/**
 * A string names an option by its id, or by its label. Labels are case-sensitive, as in Notion.
 * Ambiguity: when a label is also another option's id, the id wins. For example, an option labelled "o1"
 * beside an option whose id is "o1": the string "o1" selects the option whose id is "o1", never the one
 * labelled "o1". Formulas written against ids depend on this, so the id always takes precedence.
 */
function namesOption(choice: FormulaOption, s: string): boolean {
  return s === choice.option || (s === choice.label && !choice.options.some((o) => o.id === s));
}
/** Equality for formula values: options compare by id, or with a string by id or label. */
function sameValue(a: FormulaValue, b: FormulaValue): boolean {
  if (isOption(a) && isOption(b)) return a.option === b.option;
  if (isOption(a)) return typeof b === 'string' && namesOption(a, b);
  if (isOption(b)) return typeof a === 'string' && namesOption(b, a);
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((v, i) => sameValue(v, b[i]));
  return JSON.stringify(a) === JSON.stringify(b);
}
const number = (v: FormulaValue): number => {
  if (typeof v !== 'number' || !Number.isFinite(v)) throw new Error('Expected a number');
  return v;
};
/** A blank number: arithmetic on it gives a blank result, not an error (null in, null out). */
const blankNumber = (v: FormulaValue) => v === null;
const numeric = (v: FormulaValue) => v === null || typeof v === 'number';
const text = (v: FormulaValue): string => {
  if (isOption(v)) return v.label;
  if (typeof v !== 'string') throw new Error('Expected text');
  return v;
};
const bool = (v: FormulaValue): boolean => {
  if (typeof v !== 'boolean') throw new Error('Expected a checkbox');
  return v;
};
const formatted = (v: FormulaValue): string =>
  v === null
    ? ''
    : isOption(v)
      ? v.label
      : Array.isArray(v)
        ? v.map(formatted).join(', ')
        : typeof v === 'object'
          ? v.start
          : String(v);
function date(v: FormulaValue): Date {
  const s = typeof v === 'object' && v && !Array.isArray(v) && !isOption(v) ? v.start : typeof v === 'string' ? v : '';
  // The same calendar check as date cells, so 2026-02-30 is an error rather than March 2.
  if (!validDate(s)) throw new Error('Expected an ISO date');
  return new Date(s);
}
/** Whether a date is a day with no time. What is worked out from it by whole days is one too, so it is that day wherever it is read. */
const isDay = (v: FormulaValue) => {
  const said = typeof v === 'object' && v && 'start' in v ? v.start : v;
  return typeof said === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(said);
};
const stated = (value: Date, day: boolean) => {
  const iso = value.toISOString();
  // A year past 9999 has more in front, and no day of its own.
  return { start: day && iso.length === 24 ? iso.slice(0, 10) : iso };
};
const unitMs: Record<string, number> = { second: 1000, minute: 60000, hour: 3600000, day: 86400000, week: 604800000 };
const unit = (v: FormulaValue) => text(v).replace(/s$/, '').toLowerCase();
export type FormulaContext = {
  prop: (name: string) => FormulaValue | Promise<FormulaValue>;
  related: (relation: string, property: string) => Promise<FormulaValue[]>;
  now?: number;
  steps?: number;
};

export async function evaluateFormula(root: Node, context: FormulaContext): Promise<FormulaValue> {
  let steps = 0;
  const arity = (name: string, args: Node[], min: number, max = min) => {
    if (args.length < min || args.length > max)
      throw new Error(`${name} expects ${min === max ? min : `${min}–${max}`} arguments`);
  };
  const safe = (v: FormulaValue): FormulaValue => {
    if (typeof v === 'number' && !Number.isFinite(v)) throw new Error('Math result is not finite');
    if ((typeof v === 'string' || Array.isArray(v)) && v.length > formulaLimits.output)
      throw new Error('Formula result is too large');
    return v;
  };
  async function run(node: Node, depth = 0): Promise<FormulaValue> {
    if (++steps > (context.steps ?? formulaLimits.steps) || depth > formulaLimits.depth)
      throw new Error('Formula evaluation limit reached');
    if (node.kind === 'literal') return node.value;
    if (node.kind === 'related') return safe(await context.related(node.relation, node.property));
    if (node.kind === 'unary') {
      const value = await run(node.arg, depth + 1);
      if ((node.op === '-' || node.op === '+') && blankNumber(value)) return null;
      return node.op === '!' || node.op === 'not' ? !bool(value) : node.op === '-' ? -number(value) : number(value);
    }
    if (node.kind === 'binary') {
      const a = await run(node.left, depth + 1);
      if (['and', '&&'].includes(node.op)) return bool(a) && bool(await run(node.right, depth + 1));
      if (['or', '||'].includes(node.op)) return bool(a) || bool(await run(node.right, depth + 1));
      const b = await run(node.right, depth + 1);
      if (['=', '==', '!='].includes(node.op)) {
        const equal = sameValue(a, b);
        return node.op === '!=' ? !equal : equal;
      }
      if (['>', '>=', '<', '<='].includes(node.op)) {
        // Options order by stored id, as they always have.
        const comparable = (v: FormulaValue) =>
          isOption(v) ? v.option : typeof v === 'object' && v && !Array.isArray(v) ? date(v).getTime() : v;
        const left = comparable(a);
        const right = comparable(b);
        if (!['string', 'number'].includes(typeof left) || typeof left !== typeof right)
          throw new Error('Compare values of the same type');
        return node.op === '>'
          ? left! > right!
          : node.op === '>='
            ? left! >= right!
            : node.op === '<'
              ? left! < right!
              : left! <= right!;
      }
      // Text joins use labels for options, so "Status: " + prop("Status") reads as the label.
      const isText = (v: FormulaValue) => typeof v === 'string' || isOption(v);
      if (node.op === '+' && isText(a) && isText(b)) return safe(text(a) + text(b));
      // A blank number beside a number (or another blank) leaves nothing to calculate.
      if ((blankNumber(a) || blankNumber(b)) && numeric(a) && numeric(b)) return null;
      const x = number(a);
      const y = number(b);
      return safe(
        node.op === '+'
          ? x + y
          : node.op === '-'
            ? x - y
            : node.op === '*'
              ? x * y
              : node.op === '/'
                ? x / y
                : node.op === '%'
                  ? x % y
                  : x ** y,
      );
    }
    const { name, args } = node;
    if (name === 'if') {
      arity(name, args, 3);
      return run(args[bool(await run(args[0], depth + 1)) ? 1 : 2], depth + 1);
    }
    if (name === 'and' || name === 'or') {
      arity(name, args, 2, 100);
      for (const arg of args) {
        const value = bool(await run(arg, depth + 1));
        if (name === 'and' && !value) return false;
        if (name === 'or' && value) return true;
      }
      return name === 'and';
    }
    if (name === 'prop') {
      arity(name, args, 1);
      return safe(await context.prop(text(await run(args[0], depth + 1))));
    }
    if (name === 'now') {
      arity(name, args, 0);
      return { start: new Date(context.now ?? Date.now()).toISOString() };
    }
    const values: FormulaValue[] = [];
    for (const arg of args) values.push(await run(arg, depth + 1));
    const [a, b, c] = values;
    if (
      ['not', 'empty', 'length', 'format', 'lower', 'upper', 'trim', 'abs', 'floor', 'ceil', 'sqrt', 'date', 'dateEnd'].includes(
        name,
      )
    )
      arity(name, args, 1);
    if (name === 'not') return !bool(a);
    if (name === 'empty') return a === null || a === '' || (Array.isArray(a) && a.length === 0);
    if (name === 'length') {
      if (isOption(a)) return a.label.length;
      if (typeof a !== 'string' && !Array.isArray(a)) throw new Error('length needs text or a list');
      return a.length;
    }
    if (name === 'contains') {
      arity(name, args, 2);
      if (Array.isArray(a)) return a.some((v) => sameValue(v, b));
      // An option searches its label. Its id still counts, so a formula written against ids keeps its result.
      if (isOption(a)) return a.label.includes(text(b)) || a.option.includes(text(b));
      return text(a).includes(text(b));
    }
    if (name === 'format') return safe(formatted(a));
    if (name === 'concat') {
      arity(name, args, 1, 100);
      return safe(values.map(text).join(''));
    }
    if (name === 'lower') return text(a).toLowerCase();
    if (name === 'upper') return text(a).toUpperCase();
    if (name === 'trim') return text(a).trim();
    if (name === 'replace') {
      arity(name, args, 3);
      if (!text(b)) throw new Error('Search text is empty');
      const pieces = text(a).split(text(b));
      const replacement = text(c);
      if (
        pieces.reduce((n, part) => n + part.length, 0) + (pieces.length - 1) * replacement.length >
        formulaLimits.output
      )
        throw new Error('Formula result is too large');
      return pieces.join(replacement);
    }
    if (name === 'substring') {
      arity(name, args, 2, 3);
      return text(a).slice(number(b), c === undefined ? undefined : number(c));
    }
    if (name === 'abs') return blankNumber(a) ? null : Math.abs(number(a));
    if (name === 'floor') return blankNumber(a) ? null : Math.floor(number(a));
    if (name === 'ceil') return blankNumber(a) ? null : Math.ceil(number(a));
    if (name === 'sqrt') return blankNumber(a) ? null : safe(Math.sqrt(number(a)));
    if (name === 'pow') {
      arity(name, args, 2);
      return (blankNumber(a) || blankNumber(b)) && numeric(a) && numeric(b) ? null : safe(number(a) ** number(b));
    }
    if (name === 'round') {
      arity(name, args, 1, 2);
      const places = b === undefined ? 0 : number(b);
      if (!Number.isInteger(places) || places < 0 || places > 10) throw new Error('Round uses 0–10 decimal places');
      return blankNumber(a) ? null : safe(Math.round(number(a) * 10 ** places) / 10 ** places);
    }
    if (['sum', 'average', 'min', 'max'].includes(name)) {
      arity(name, args, 1, 100);
      const numbers = values
        .flatMap((v) => (Array.isArray(v) ? v : [v]))
        .filter((v) => v !== null)
        .map(number);
      if (!numbers.length) return name === 'sum' ? 0 : null;
      const sum = numbers.reduce((x, y) => x + y, 0);
      return safe(
        name === 'sum'
          ? sum
          : name === 'average'
            ? sum / numbers.length
            : name === 'min'
              ? Math.min(...numbers)
              : Math.max(...numbers),
      );
    }
    if (name === 'date') return stated(date(a), isDay(a));
    if (name === 'dateEnd') {
      if (a === null) return null;
      date(a);
      const end = typeof a === 'object' && 'end' in a ? a.end : undefined;
      return end ? stated(date(end), isDay(end)) : null;
    }
    if (name === 'dateAdd') {
      arity(name, args, 3);
      const value = date(a);
      const amount = number(b);
      const u = unit(c);
      if (u in unitMs) return stated(new Date(value.getTime() + amount * unitMs[u]), isDay(a) && ['day', 'week'].includes(u) && (amount * unitMs[u]) % unitMs.day === 0);
      if (!['month', 'year'].includes(u) || !Number.isInteger(amount))
        throw new Error('Calendar dates need whole months or years');
      const day = value.getUTCDate();
      value.setUTCDate(1);
      value.setUTCMonth(value.getUTCMonth() + amount * (u === 'year' ? 12 : 1));
      const end = new Date(value);
      end.setUTCMonth(end.getUTCMonth() + 1);
      end.setUTCDate(0);
      value.setUTCDate(Math.min(day, end.getUTCDate()));
      return stated(value, isDay(a));
    }
    if (name === 'dateBetween') {
      arity(name, args, 3);
      const end = date(a);
      const start = date(b);
      const u = unit(c);
      if (u in unitMs) return (end.getTime() - start.getTime()) / unitMs[u];
      if (!['month', 'year'].includes(u)) throw new Error('Unknown date unit');
      const months = (end.getUTCFullYear() - start.getUTCFullYear()) * 12 + end.getUTCMonth() - start.getUTCMonth();
      return u === 'year' ? months / 12 : months;
    }
    throw new Error(`Unknown function ${name}`);
  }
  return safe(await run(root));
}

export function formulaResult(value: FormulaValue, type: 'number' | 'text' | 'date' | 'checkbox'): CellValue {
  if (value === null) return null;
  if (type === 'number') return number(value);
  if (type === 'text') return text(value);
  if (type === 'checkbox') return bool(value);
  return stated(date(value), isDay(value));
}

export function formulaDependencies(root: Node): {
  properties: string[];
  related: { relation: string; property: string }[];
} {
  const properties = new Set<string>();
  const related: { relation: string; property: string }[] = [];
  function visit(node: Node) {
    if (node.kind === 'related') {
      related.push({ relation: node.relation, property: node.property });
      properties.add(node.relation);
    }
    if (node.kind === 'binary') {
      visit(node.left);
      visit(node.right);
    }
    if (node.kind === 'unary') visit(node.arg);
    if (node.kind === 'call') {
      if (node.name === 'prop') {
        if (node.args.length !== 1 || node.args[0].kind !== 'literal' || typeof node.args[0].value !== 'string')
          throw new Error('Property names must be quoted');
        properties.add(node.args[0].value);
      }
      node.args.forEach(visit);
    }
  }
  visit(root);
  return { properties: [...properties], related };
}

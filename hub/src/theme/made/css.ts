import type { Rule } from '../contract';
import { isRule, isSelector, LIMITS, mayTravel } from './own';

/* Reads the CSS someone wrote. It answers two things: what is wrong with it, and where, and which of it is plain enough to go to other
   people as rules. The rest works for its writer only. */

export type Note = {
  /** From 1. */
  line: number;
  /** It has no effect, it does not go with the theme, or it loads something from somewhere else. */
  kind: 'wrong' | 'stays' | 'loads';
  text: string;
};
type Declaration = { name: string; value: string; line: number };

const blank = (s: string) => s.replace(/[^\n]/g, ' ');
const supports = (...query: [string] | [string, string]) => {
  const css = (globalThis as { CSS?: { supports?: (...q: string[]) => boolean } }).CSS;
  return css?.supports?.(...query) ?? true;
};

/** Where the piece that starts at `from` ends: the first of `ends` that is in no string and no brackets. */
function until(css: string, from: number, ends: string): number {
  let depth = 0;
  for (let i = from; i < css.length; i++) {
    const c = css[i];
    if (c === '\\') i++;
    else if (c === '"' || c === "'") {
      const end = css.indexOf(c, i + 1);
      const line = css.indexOf('\n', i);
      if (end < 0 || (line >= 0 && line < end)) i = line < 0 ? css.length : line;
      else i = end;
    } else if (c === '(' || c === '[') depth++;
    else if (c === ')' || c === ']') depth = Math.max(0, depth - 1);
    else if (!depth && ends.includes(c)) return i;
  }
  return css.length;
}

/** Any way of writing a colour as the one a theme takes, or as it was. */
function colour(value: string): string {
  if (/^#[0-9a-f]{6}$/i.test(value)) return value.toLowerCase();
  const short = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/i.exec(value);
  if (short) return '#' + short.slice(1).map((c) => c + c).join('').toLowerCase();
  if (!/^(#[0-9a-f]{4}([0-9a-f]{4})?|(rgb|hsl)a?\(.*\)|[a-z]+)$/i.test(value) || /^(var|currentcolor|none|normal|inherit)\b/i.test(value)) return value.toLowerCase() === 'currentcolor' ? 'currentcolor' : value;
  const g = globalThis.document?.createElement('canvas').getContext('2d');
  if (!g) return value;
  g.fillStyle = '#010203';
  g.fillStyle = value;
  const found = String(g.fillStyle);
  const parts = /^rgba\((\d+), (\d+), (\d+), ([\d.]+)\)$/.exec(found);
  if (parts) return `rgb(${parts[1]} ${parts[2]} ${parts[3]} / ${Number(Number(parts[4]).toFixed(4))})`;
  return found === '#010203' ? value : found;
}

const pixels = (value: string) => value.replace(/(-?(?:\d+\.?\d*|\.\d+))rem\b/g, (_, n: string) => Number((Number(n) * 16).toFixed(4)) + 'px').replace(/(^|[\s,(])(-?)\.(\d)/g, '$1$20.$3');
const words = (value: string): string[] => value.match(/(?:[^\s(]+\([^)]*\)|\S)+/g) ?? [];
const LINE = /^(none|solid|dashed|dotted|double)$/;

/** The longer names of what a short one sets. */
function long(name: string, value: string): [string, string][] {
  const border = /^border(-top|-right|-bottom|-left)?$/.exec(name);
  if (border) {
    return words(value).map((part) => [name + (/^-?[\d.]/.test(part) ? '-width' : LINE.test(part) ? '-style' : '-color'), part]);
  }
  if (name === 'text-decoration') {
    return words(value).map((part) => [
      'text-decoration-' + (/^[\d.]/.test(part) ? 'thickness' : /^(solid|wavy|dotted|dashed|double)$/.test(part) ? 'style' : /^(none|underline|overline)$/.test(part) ? 'line' : 'color'),
      part,
    ]);
  }
  return [[name, value]];
}

/** The parts of a value, written as a rule has them. */
function plain(name: string, value: string): string {
  const tidy = pixels(value.replace(/\s*!important$/i, '').replace(/\s+/g, ' ').replace(/ ?, ?/g, ', ').trim());
  if (name === 'box-shadow') return tidy === 'none' ? tidy : tidy.split(/, (?![^(]*\))/).map((one) => {
    const parts = words(one);
    const sizes = parts.filter((p) => /^-?[\d.]/.test(p));
    const ink = parts.find((p) => !/^-?[\d.]/.test(p) && p !== 'inset');
    return parts.includes('inset') ? one : [...sizes, ...Array<string>(Math.max(0, 4 - sizes.length)).fill('0'), colour(ink ?? 'currentcolor')].join(' ');
  }).join(', ');
  if (name === 'font-weight') return { normal: '400', bold: '700' }[tidy] ?? tidy;
  if (name === 'line-height' && tidy.endsWith('%')) return String(Number.parseFloat(tidy) / 100);
  return /-color$|^accent/.test(name) ? words(tidy).map(colour).join(' ') : tidy;
}

const selectorOf = (prelude: string) =>
  prelude
    .replace(/\s+/g, ' ')
    .replace(/'([^'"]*)'/g, '"$1"')
    .replace(/ ?, ?/g, ', ')
    .replace(/ ?([>+~])(?![^([]*[)\]]) ?/g, ' $1 ')
    .trim();

export function distil(source: string): { rules: Rule[]; notes: Note[] } {
  const css = source.replace(/\/\*[\s\S]*?(\*\/|$)/g, blank);
  const rules: Rule[] = [];
  const notes: Note[] = [];
  const lineAt = (at: number) => css.slice(0, at).split('\n').length;
  const say = (at: number, kind: Note['kind'], text: string) => notes.push({ line: lineAt(at), kind, text });
  const skip = (at: number) => at + /^\s*/.exec(css.slice(at))![0].length;

  function declaration(from: number, to: number): Declaration | undefined {
    const text = css.slice(from, to);
    const at = skip(from);
    if (!text.trim()) return;
    const [, name, value] = /^\s*([-\w]+)\s*:([\s\S]*)$/.exec(text) ?? [];
    if (!name || !value?.trim()) return void say(at, 'wrong', `“${text.trim().split('\n')[0].slice(0, 40)}” is not finished. Write it as name: value;`);
    const load = /url\(\s*['"]?\s*((?:https?:)?\/\/([^/'")\s]+))/i.exec(value);
    if (load) say(at, 'loads', `This loads from ${load[2]} each time the app opens.`);
    const kept = value.trim();
    if (!name.startsWith('--') && !supports(name, kept.replace(/\s*!important$/i, ''))) {
      say(at, 'wrong', supports(name, 'inherit') ? `${name} does not take “${kept.slice(0, 40)}”.` : `There is no property called ${name}.`);
      return;
    }
    return { name: name.startsWith('--') ? name : name.toLowerCase(), value: kept, line: at };
  }

  /** One block, from after its bracket. Answers where it ends. */
  function block(from: number, on: string | null): number {
    const set = new Map<string, string>();
    let at = skip(from);
    while (at < css.length && css[at] !== '}') {
      const end = until(css, at, ';{}');
      if (css[end] === '{') {
        say(at, 'stays', 'A rule inside a rule works for you only.');
        at = skip(block(end + 1, null));
        continue;
      }
      const found = declaration(at, end);
      if (found && on !== null) {
        const parts = long(found.name, found.value).map(([name, value]) => [name, plain(name, value)] as const);
        if (!parts.every(([name, value]) => mayTravel(name, value))) say(found.line, 'stays', `${found.name} works for you only.`);
        else
          for (const [name, value] of parts) {
            // The last one written is the last one that counts.
            set.delete(name);
            set.set(name, value);
          }
      }
      at = skip(end + (css[end] === ';' ? 1 : 0));
    }
    if (at >= css.length) say(css.length, 'wrong', 'A closing } is missing.');
    if (on !== null && set.size) {
      const rule = { on, set: Object.fromEntries(set) };
      if (rules.length < LIMITS.rules && isRule(rule)) rules.push(rule);
      else say(from, 'stays', rules.length < LIMITS.rules ? 'This rule has too much in it to go with the theme.' : `Only the first ${LIMITS.rules} rules go with the theme.`);
    }
    return at + 1;
  }

  function sheet(from: number, inner: boolean): number {
    let at = skip(from);
    while (at < css.length) {
      if (css[at] === '}') {
        if (inner) return at + 1;
        say(at, 'wrong', 'There is no { for this }.');
        at = skip(at + 1);
        continue;
      }
      const end = until(css, at, ';{}');
      const prelude = css.slice(at, end).trim();
      if (css[end] !== '{') {
        if (/^@import\b/i.test(prelude)) say(at, 'wrong', '@import does nothing here. Paste the CSS itself.');
        else if (!/^@(layer|charset|namespace)\b/i.test(prelude)) say(at, 'wrong', `“${prelude.split('\n')[0].slice(0, 40)}” is not in a rule. Put it between { and }.`);
        at = skip(end + (css[end] === ';' ? 1 : 0));
        continue;
      }
      if (prelude.startsWith('@')) {
        const name = /^@[-\w]*/.exec(prelude)![0];
        say(at, 'stays', `${name} works for you only.`);
        const groups = /^@(media|supports|container|layer|scope|starting-style|keyframes|-webkit-keyframes)$/i.test(name);
        if (groups) {
          const many = rules.length;
          at = skip(sheet(end + 1, true));
          rules.length = many;
        } else at = skip(block(end + 1, null));
        continue;
      }
      const on = selectorOf(prelude);
      const frame = inner && /^(from|to|[\d.]+%)(, |$)/.test(on);
      if (!frame && !supports(`selector(${on.split(', ')[0]})`)) say(at, 'wrong', `“${on.slice(0, 40)}” is not something CSS can find.`);
      else if (!isSelector(on) && !frame && !inner) say(at, 'stays', `${on.slice(0, 40)} works for you only.`);
      at = skip(block(end + 1, isSelector(on) && !inner ? on : null));
    }
    if (inner) say(css.length, 'wrong', 'A closing } is missing.');
    return at;
  }
  sheet(0, false);
  const once = new Set<string>();
  return {
    rules,
    notes: notes.filter((note) => !once.has(JSON.stringify(note)) && once.add(JSON.stringify(note))).sort((a, b) => a.line - b.line),
  };
}

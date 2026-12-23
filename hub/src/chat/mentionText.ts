import { aiName } from '@/lib/aiName';
import { plainWords } from '@/lib/plainWords';

// Mentions in a draft: the "@Name" text people see, and the people behind it. Kept apart from the
// Composer so the rules can be tested without the UI.

/** A person picked from the @ menu: where their "@Name" sits in the draft, and who it is. */
export type Mention = { id: string; name: string; start: number; end: number };

/** Keep each mention on its text after an edit that turned `before` into `after`. A mention the edit
 *  touched is dropped: its text is no longer the name that was picked. */
export function shiftMentions(mentions: Mention[], before: string, after: string): Mention[] {
  const min = Math.min(before.length, after.length);
  let head = 0;
  while (head < min && before[head] === after[head]) head++;
  let tail = 0;
  while (tail < min - head && before[before.length - 1 - tail] === after[after.length - 1 - tail]) tail++;
  const delta = after.length - before.length;
  const editEnd = before.length - tail;
  const out: Mention[] = [];
  for (const m of mentions) {
    if (m.end <= head) out.push(m);
    else if (m.start >= editEnd) out.push({ ...m, start: m.start + delta, end: m.end + delta });
  }
  return out;
}

/** Turn the picked mentions into `<@id>` tokens. Each is matched by where it was picked, never by
 *  its name, so typing "@Alexandra" after picking Alex does not address Alex, and two people named
 *  Sam stay two people. A mention counts only while its text is intact and ends at a word's end. */
export function encodeMentions(text: string, mentions: Mention[]) {
  let out = '';
  let at = 0;
  for (const m of [...mentions].sort((a, b) => a.start - b.start)) {
    const starts = m.start === 0 || /\s/.test(text[m.start - 1]);
    const after = text[m.end];
    const intact = text.slice(m.start, m.end) === '@' + m.name && m.start >= at && starts && (after === undefined || /[\s.,!?;:)\]}]/.test(after));
    if (!intact) continue;
    out += text.slice(at, m.start) + `<@${m.id}>`;
    at = m.end;
  }
  return out + text.slice(at);
}

const TOKEN = /<@([a-z0-9]{10,64})>/g;

/** Who a stored body addresses, once each, in the order they appear. */
export function mentionedIds(body: string) {
  return [...new Set([...body.matchAll(TOKEN)].map((m) => m[1]))];
}

/** A stored body back into editable text, with each `<@id>` shown as its "@Name" and remembered. */
export function decodeMentions(body: string, names: Record<string, string>): { text: string; mentions: Mention[] } {
  const mentions: Mention[] = [];
  let text = '';
  let last = 0;
  for (const m of body.matchAll(TOKEN)) {
    const at = m.index ?? 0;
    text += body.slice(last, at);
    const name = aiName(names[m[1]] ?? 'someone');
    const start = text.length;
    text += '@' + name;
    mentions.push({ id: m[1], name, start, end: text.length });
    last = at + m[0].length;
  }
  return { text: text + body.slice(last), mentions };
}

// Intl.Segmenter is in every current browser but not in this project's TypeScript library.
type Segmenter = new (locale: undefined, options: { granularity: 'grapheme' }) => { segment(text: string): Iterable<{ segment: string }> };
const graphemes = (text: string) => {
  const Seg = (Intl as unknown as { Segmenter?: Segmenter }).Segmenter;
  return Seg ? Array.from(new Seg(undefined, { granularity: 'grapheme' }).segment(text), (s) => s.segment) : [...text];
};

/** The first line of a message with something in it, as plain words, cut to `max` characters with an ellipsis, so a
 *  dialog can say which message it is about. Counted in characters a person sees, so an emoji made
 *  of several code points is kept whole or dropped whole. */
export function firstLine(text: string, max = 80) {
  let line = '';
  for (const l of text.split('\n')) if ((line = plainWords(l))) break;
  if (line.length <= max) return line;
  const chars = graphemes(line);
  return chars.length <= max ? line : chars.slice(0, max).join('').trimEnd() + '…';
}

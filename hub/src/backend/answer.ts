import { jsonToConvex } from 'convex/values';

/** What the page keeps of an answer. */
export type Answer = {
  value: any;
  /** Whether it has a link to a file in it. */
  links: boolean;
  /** Whether it has a value that JSON cannot hold (`$float`). */
  coded: boolean;
};

const STORAGE = '/api/storage/';

/** What the core sends that no screen reads, taken off before the answer is kept. */
const LEAN: Record<string, (value: any) => any> = {
  // A page's whole text, twice over. Its editor asks for the text by itself, and a card shows the first picture.
  'docs:get': (value) => {
    if (!value?.doc) return value;
    const { blocks: _blocks, markdown, searchTail: _searchTail, ...doc } = value.doc;
    const cover = /!\[[^\]]*\]\(([^\s)]+)/.exec(markdown ?? '')?.[1];
    // Written out again: a part of a text keeps the whole text.
    return { ...value, doc: cover ? { ...doc, cover: JSON.parse(JSON.stringify(cover)) } : doc };
  },
};

/**
 * An answer as it is kept. `json` is changed in place: it is fresh from the server, and nobody else has it.
 *
 * A list names the same few people, projects and states in every row, and each is a string of its own as it is read. Here the rows share
 * one, which makes a long list lighter than its own text.
 */
export function answerOf(name: string, json: any): Answer {
  const seen: Seen = { links: false, coded: false, strings: new Map() };
  const value = walk(LEAN[name]?.(json) ?? json, seen);
  return { value, links: seen.links, coded: seen.coded };
}

type Seen = Omit<Answer, 'value'> & { strings: Map<string, string> };

function walk(value: any, seen: Seen): any {
  if (typeof value === 'string') {
    const had = seen.strings.get(value);
    if (had !== undefined) return had;
    seen.strings.set(value, value);
    seen.links ||= value.includes(STORAGE);
    return value;
  }
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) value[i] = walk(value[i], seen);
    return value;
  }
  const names = Object.keys(value);
  // A number JSON has no word for, or bytes: `{ $integer: … }`.
  if (names.length === 1 && names[0].startsWith('$')) {
    seen.coded = true;
    return jsonToConvex(value);
  }
  for (const name of names) value[name] = walk(value[name], seen);
  return value;
}

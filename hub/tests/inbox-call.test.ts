import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { PermissionGroup } from '../shared/api';
import { always, saysItAll, sent, wants, where, type Approval } from '../src/inbox/call';

// An AI's call is put to a person before it runs, so everything it would do has to be there to read. This goes over every write tool
// the core has, fills in each field, and changes one at a time: a change that reads the same is a field the person is not told about.

const crates = path.resolve(import.meta.dirname, '../../krnl/crates/krnl-mcp/src');
type Schema = { type?: string | string[]; properties?: Record<string, Schema>; required?: string[]; items?: Schema; anyOf?: Schema[]; enum?: unknown[]; const?: unknown; additionalProperties?: boolean | Schema };
const tools = (JSON.parse(readFileSync(`${crates}/tools.json`, 'utf8')) as { tools: { action: string; inputSchema: Schema }[] }).tools;
const words = (...keys: string[]): Schema => ({ properties: Object.fromEntries(keys.map((k) => [k, { type: 'string' }])), required: [] });
/** The write tools that are not in tools.json: catalog.rs has them, or the device kit makes the call itself. */
const besides: Record<string, Schema> = {
  decision_write: words('what', 'why', 'project', 'source', 'decided_by', 'replaces'),
  handoff_write: { properties: { ...words('project', 'doing', 'state', 'next', 'to').properties, links: { type: 'array', items: { type: 'string' } } } },
  handoff_take: words('id'),
  handoff_close: words('id', 'outcome'),
  knowledge_restore: { properties: { ...words('project', 'folder').properties, documents: { type: 'array', items: { type: 'object' } } } },
  board_upload_url: words('id', 'project'),
};
const writes = [...readFileSync(`${crates}/groups.rs`, 'utf8').matchAll(/^ {4}(?:both|agent)\("(\w+)", Group::(\w+), "([^"]+)"\)/gm)].map(([, action, group, does]) => {
  const properties = tools.filter((t) => t.action === action).reduce((all, t) => ({ ...all, ...t.inputSchema.properties }), besides[action]?.properties);
  return { action, group: group.toLowerCase() as PermissionGroup, does, properties, required: tools.find((t) => t.action === action)?.inputSchema.required ?? [] };
});

/** Fields that change nothing: who calls, how far a list has come, and what the call has read or checked before. */
const NOTHING = /^(agent|cursor|limit|dedupe_key|batch_id|by_id|schema_hash|expected.*|base[A-Z].*|source(Id|Hash)|confirm.*|not_duplicate|dry_run)$/;
/** The version of an issue the call has read. The core refuses it when there is a later one. */
const READ = ['issue_update.revision', 'issue_update.description_revision', 'work_result.revision'];
/** What a field means when it is left out. */
const DEFAULTS: Record<string, unknown> = { 'doc_write.mode': 'replace', 'db_row_page.mode': 'replace', 'issue_check.done': true };

const ALPHABET = '0123456789abcdefghjkmnpqrstvwxyz';
/** An id of a table, as the core makes them. */
function idOf(table: number, n: number) {
  const bytes: number[] = [];
  for (let left = table; ; left >>>= 7) {
    bytes.push(left > 127 ? (left & 127) | 128 : left);
    if (left <= 127) break;
  }
  bytes.push(...Array.from({ length: 18 }, (_, i) => (n * 37 + i * 11) % 256));
  const bits = bytes.map((b) => b.toString(2).padStart(8, '0')).join('');
  return (bits.padStart(Math.ceil(bits.length / 5) * 5, '0').match(/.{5}/g) ?? []).map((five) => ALPHABET[parseInt(five, 2)]).join('');
}

/** Values a field can have, each with a meaning of its own. */
function samples(schema: Schema, at: string): unknown[] {
  const key = at.split('.').pop()!;
  if (schema.anyOf) return schema.anyOf.flatMap((s, i) => samples(s, `${at}${i}`));
  if (schema.const !== undefined) return [schema.const];
  if (schema.enum) return schema.enum;
  if (Array.isArray(schema.type)) return schema.type.flatMap((type) => samples({ ...schema, type }, at));
  if (schema.type === 'null') return [null];
  if (schema.type === 'boolean') return [true, false];
  if (schema.type === 'number' || schema.type === 'integer') return key === 'priority' ? [1, 2, 3, 4] : key === 'reviewDueAt' ? [1.8e12, 1.9e12] : [3, 4];
  if (schema.type === 'string') return /^due/.test(key) ? ['2027-01-05', '2027-02-06', 'soon'] : [`${at} one`, `${at} two`];
  if (schema.type === 'array') {
    const each = samples(schema.items ?? {}, at);
    return [...each.map((v) => [v]), each.slice(0, 2), []];
  }
  if (schema.properties) return records(schema.properties, schema.required ?? [], at);
  // Anything goes in it, so its fields may be called what the call's own are.
  const inside = typeof schema.additionalProperties === 'object' ? samples(schema.additionalProperties, `${at}.x`) : ['red', 'blue', ['red', 'blue'], { deep: ['red'] }, { deep: ['blue'] }, true, false, 5, null];
  return ['Colour', 'limit', 'agent', 'confirm'].flatMap((name) => inside.map((v) => ({ [name]: v })));
}
/** A record with all its fields, and that record with each of them changed or left out. */
function records(properties: Record<string, Schema>, required: string[], at: string): Record<string, unknown>[] {
  const each = Object.entries(properties).map(([k, s]) => [k, samples(s, `${at}.${k}`)] as const);
  const full = Object.fromEntries(each.map(([k, [first]]) => [k, first]));
  return [
    full,
    ...each.flatMap(([k, [, ...rest]]) => rest.map((v) => ({ ...full, [k]: v }))),
    ...each.filter(([k]) => !required.includes(k)).map(([k]) => Object.fromEntries(Object.entries(full).filter(([other]) => other !== k))),
  ];
}

const ask = (w: (typeof writes)[number], args: Record<string, unknown>, about: Approval['about'] = []) => ({ asker: 'Claude', action: w.action, does: w.does, group: w.group, about, args, names: {} });
/** All the person is told. */
const told = (q: ReturnType<typeof ask>) => JSON.stringify([wants(q), sent(q), q.about]);

it('knows every write the core asks about', () => {
  expect(writes.length).toBeGreaterThan(90);
  expect(writes.filter((w) => !w.properties).map((w) => w.action)).toEqual([]);
});

it.each(writes)('$action hides nothing it would do', (w) => {
  const properties = Object.entries(w.properties!).map(([key, schema]) => ({ key, values: samples(schema, key) }));
  const full = Object.fromEntries(properties.map(({ key, values }) => [key, values[0]]));
  const least = Object.fromEntries(w.required.map((key) => [key, full[key]]));
  const hidden: string[] = [];
  for (const { key, values } of properties) {
    if (NOTHING.test(key) || READ.includes(`${w.action}.${key}`)) continue;
    for (const others of [least, full]) {
      const { [key]: _, ...without } = others;
      const seen = new Map(w.required.includes(key) ? [] : [[told(ask(w, without)), 'left out']]);
      for (const value of values) {
        if (DEFAULTS[`${w.action}.${key}`] === value) continue;
        const now = told(ask(w, { ...without, [key]: value }));
        const same = seen.get(now);
        if (same !== undefined) hidden.push(`${key}: ${JSON.stringify(value)} reads the same as ${same}`);
        seen.set(now, JSON.stringify(value));
      }
    }
  }
  expect(hidden).toEqual([]);
});

/** Every place in a call that takes any words, with the call as it is with `id` there. */
function placesOf(value: unknown, id: string, key = ''): { key: string; value: unknown }[] {
  if (typeof value === 'string') return / one$/.test(value) ? [{ key, value: id }] : [];
  if (Array.isArray(value)) return value.flatMap((v, i) => placesOf(v, id, key).map((p) => ({ key: p.key, value: value.with(i, p.value) })));
  if (typeof value !== 'object' || value === null) return [];
  return Object.entries(value).flatMap(([k, v]) => placesOf(v, id, k).map((p) => ({ key: p.key, value: { ...value, [k]: p.value } })));
}
/** Fields that hold words to write, so an id in them is only words. */
const WORDS = /^(title|name|headline|text|markdown|description|comment|prompt|quote|code|summary|what|why|doing|state|next|outcome)$/;
/** All that is on the screen under the headline. */
const read = (q: ReturnType<typeof ask>) => {
  const { notes, things, facts, words } = sent(q);
  return JSON.stringify([notes, things.map((t) => t.title), facts.map((f) => [f.name, f.value]), words.map((t) => [t.name, t.text])]);
};

it.each(writes)('$action says a thing it points at by name, and says so of one the person cannot see', (w) => {
  const [one, other] = [idOf(10100, 1), idOf(10100, 2)];
  const full = Object.fromEntries(Object.entries(w.properties!).map(([key, schema]) => [key, samples(schema, key)[0]]));
  const wrong: string[] = [];
  for (const { key, value } of placesOf(full, one)) {
    const args = value as Record<string, unknown>;
    const top = Object.keys(args).find((k) => args[k] !== full[k])!;
    if (NOTHING.test(top) || WORDS.test(key)) continue;
    const named = read(ask(w, args, [{ id: one, title: 'Marketing / Campaigns' }]));
    if (!named.includes('Marketing / Campaigns') || named.includes(one)) wrong.push(`${top} ${key} does not name it`);
    const hidden = read(ask(w, args, [{ id: other, title: 'Another' }]));
    if (!hidden.includes('you cannot see') || hidden.includes(one)) wrong.push(`${top} ${key} does not say it is hidden`);
  }
  expect(wrong).toEqual([]);
});

const issue = (n: number, title: string, place = 'Harbour') => ({ id: idOf(10008, n), title: `HAR-${n} ${title}`, place, path: `/w/w1/p/p1/issues/${n}` });
const doc = (n: number, title: string) => ({ id: idOf(10005, n), title, place: 'Harbour', path: `/w/w1/p/p1/docs/${n}` });
const folder = { id: idOf(10100, 1), title: 'Marketing / Campaigns', place: 'Harbour', path: '/w/w1/p/p1/f/1' };
const project = { id: idOf(10012, 1), title: 'Harbour' };
const keyed = { HAR: 'Harbour' };
const call = (action: string, args: Record<string, unknown>, about: Approval['about'] = [], names: Record<string, string> = {}) => ({ ...ask(writes.find((w) => w.action === action)!, args, about), names });
/** What is said under the headline, as lines. */
const lines = (q: ReturnType<typeof call>) => {
  const { notes, things, facts, words } = sent(q);
  return [...notes, ...things.map((t) => t.title), ...facts.map((f) => `${f.name}: ${f.value}`), ...words.map((w) => `${w.name}: ${w.text}`)];
};

describe('the headline', () => {
  it('uses the canvas phrases from the core and names the right item', () => {
    const canvas = { id: idOf(10003, 1), title: 'Launch map' };
    const comment = { id: idOf(10390, 1), title: 'Check dates' };
    const edit = call('board_edit', { id: canvas.id, edits: [{ op: 'board', wrap: true }] }, [canvas]);
    expect(wants(edit)).toBe('Claude wants to change “Launch map”');
    expect(lines(edit)).toContain('Change the canvas: Wrap: Yes');
    expect(always(edit)).toBe('Always means Claude stops asking before it changes canvases.');
    expect(wants(call('board_comment_delete', { comment: comment.id }, [canvas, comment]))).toBe('Claude wants to delete the comment “Check dates”');
    expect(wants(call('board_create', {}))).toBe('Claude wants to make a canvas');
    expect(wants(call('archive', { items: [canvas, { id: idOf(10003, 2) }] }))).toBe('Claude wants to archive 2 canvases');
  });

  it('says what would be deleted, or how many and of what', () => {
    const one = call('delete_forever', { kind: 'issue', id: 'HAR-7', confirm: 'HAR-7' }, [issue(7, 'Old press list')]);
    expect([wants(one), saysItAll(one)]).toEqual(['Claude wants to delete the issue “Old press list” forever', true]);
    const three = [7, 8, 9].map((n) => issue(n, 'Old'));
    expect(wants(call('delete_forever', { targets: three.map(({ id }) => ({ kind: 'issue', id })) }, three))).toBe('Claude wants to delete 3 issues forever');
    expect(wants(call('delete_forever', { targets: [{ kind: 'issue', id: 'HAR-7' }, { kind: 'doc', id: 'b' }] }))).toBe('Claude wants to delete 2 things forever');
    expect(wants(call('folder_delete', { project: 'HAR', folder: folder.id }, [folder, project]))).toBe('Claude wants to delete the folder “Marketing / Campaigns”');
    expect(wants(call('db_property_remove', { database: idOf(10110, 1), property_id: 'p_price' }, [], { p_price: 'Price' }))).toBe('Claude wants to delete the database property “Price”');
  });
  it('names what it would make by the title it sent, and what it would change by its own', () => {
    expect(wants(call('issue_add', { title: 'Book the hall' }))).toBe('Claude wants to file “Book the hall”');
    expect(wants(call('issue_update', { id: 'HAR-7', status: 'done' }, [issue(7, 'Book the hall')]))).toBe('Claude wants to change “Book the hall”');
    expect(wants(call('post', { channel: 'launch', text: 'Hi' }, [{ id: idOf(10004, 1), title: '#launch', path: '/w/w1/chat/c1' }]))).toBe('Claude wants to post in #launch');
    expect(wants(call('doc_update', { id: doc(1, '').id, title: 'Plan B' }, [doc(1, 'Plan A')]))).toBe('Claude wants to rename “Plan A” to “Plan B”');
  });
  it('calls an AI by its name', () => {
    const q = { ...call('delete_message', { id: idOf(10010, 1) }), asker: 'claude-code@rog' };
    expect(wants(q)).toMatch(/^Claude Code wants to /);
    expect(always(q)).toBe('Always means Claude Code stops asking before it deletes anything.');
  });
  it('says where it all is only when that is one place', () => {
    expect(where({ about: [issue(1, 'A'), issue(2, 'B')] })).toBe('Harbour');
    expect(where({ about: [issue(1, 'A'), issue(2, 'B', 'Orchard')] })).toBe('');
    expect(where({ about: [project] })).toBe('Harbour');
  });
});

describe('what it would do', () => {
  it('says whether a document is replaced, added to or new', () => {
    const write = (more: object, about = [doc(1, 'Launch plan')]) => lines(call('doc_write', { title: 'Launch plan', markdown: 'Doors at **six**.', expectedRevision: 4, ...more }, about))[0];
    expect(write({})).toBe('Replaces the whole document.');
    expect(write({ mode: 'append' })).toBe('Adds to the end.');
    expect(write({ create: true })).toBe('Makes a new document.');
    expect(write({}, [])).toBe('Makes a new document, as you have none with this title.');
    expect(lines(call('db_row_page', { row: idOf(10111, 1), markdown: 'New' }))[0]).toBe('Replaces the whole page.');
  });
  it('says which version, how many changes and which item', () => {
    expect(lines(call('doc_restore', { id: doc(1, '').id, revision: 12, expectedRevision: 14, baseVersion: 3 }, [doc(1, 'Launch plan')]))).toEqual(['Goes back to version 12.', 'Launch plan']);
    const undo = [{ issueId: issue(7, '').id, before: { status: 'todo', priority: 2 }, after: { status: 'done', priority: 2 }, seen: 3 }];
    expect(lines(call('issue_undo', { undo }, [issue(7, 'Book the hall')]))).toEqual(['Undoes 1 change.', 'HAR-7 Book the hall: Goes back to Status: To do']);
    expect(lines(call('issue_check', { id: 'HAR-7', item: 2, done: false, ref: 'Seen on site' }, [issue(7, 'Book the hall')]))).toEqual(['Unticks item 2.', 'HAR-7 Book the hall', 'Shown by: Seen on site']);
  });
  it('says the folder a thing goes to, or that it leaves the one it is in', () => {
    const [a, b] = [doc(1, 'Launch plan'), doc(2, 'Press list')];
    const moved = call('file', { project: 'HAR', folder: folder.id, items: [a, b].map(({ id }) => ({ kind: 'doc', id })) }, [folder, project, a, b], keyed);
    expect(wants(moved)).toBe('Claude wants to move 2 documents to “Marketing / Campaigns”');
    expect(lines(moved)).toEqual(['Launch plan', 'Press list', 'Project: Harbour', 'Folder: Marketing / Campaigns']);
    expect(lines(call('issue_move', { ids: ['HAR-7'], project: 'HAR' }, [issue(7, 'Book the hall'), project], keyed))).toContain('Folder: No folder');
    expect(lines(call('folder_access', { project: 'HAR', folder: folder.id, members: null }, [folder, project], keyed))).toContain('Who can open it: Everyone in the project');
  });
  it('names each of several things, and says how many it cannot name', () => {
    const things = [issue(7, 'Old menu'), doc(1, 'Launch plan')];
    const targets = [{ kind: 'issue', id: things[0].id }, { kind: 'doc', id: things[1].id }];
    expect(lines(call('archive', { targets, archived: true }, things))).toEqual(['HAR-7 Old menu', 'Launch plan']);
    expect(lines(call('archive', { targets, archived: true }, things.slice(0, 1)))).toEqual(['HAR-7 Old menu', 'Document: one you cannot see']);
    const ids = Array.from({ length: 53 }, (_, n) => issue(n, `Issue ${n}`));
    expect(lines(call('issue_update', { ids: ids.map(({ id }) => id), status: 'done' }, ids.slice(0, 50)))).toContain('Issues: 3 more');
    expect(lines(call('folder_update', { project: 'HAR', folder: folder.id, name: 'Pay' }, [project]))).toContain('Folder: one you cannot see');
  });
  it('says the fields beside the words it would write, and none that only programs read', () => {
    const args = { id: 'HAR-7', description: 'Ask for **two** days.', due: '2026-12-24', assignee: 'me', labels: ['venue', 'later'], priority: 2, revision: 3, dedupe_key: 'x' };
    const q = call('issue_update', args, [issue(7, 'Book the hall')]);
    expect(lines(q)).toEqual(['Replaces the description.', 'HAR-7 Book the hall', 'Due: 24 Dec 2026', 'Assignee: You', 'Labels: venue, later', 'Priority: High', 'Description: Ask for **two** days.']);
    expect(saysItAll(q)).toBe(false);
  });
  it('shows a field it has never heard of as it came', () => {
    const q = call('issue_update', { id: 'HAR-7', note: { by: 'Claude', limit: 2 } }, [issue(7, 'Book the hall')]);
    expect(lines(q)).toEqual(['HAR-7 Book the hall', 'Note: By: Claude, Limit: 2']);
  });
});

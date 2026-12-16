import { expect, test } from 'vitest';
import type { ActiveFilter } from '../src/lib/filters';
import {
  facetArgs,
  filtersFromParams,
  filtersToParams,
  keeps,
  markParts,
  narrows,
  searchText,
  sessionLine,
  watcherLine,
  watcherSteps,
  when,
} from '../src/history/model';

const is = (field: string, v: string): ActiveFilter => ({ field, op: 'is', values: [v] });
const not = (field: string, v: string): ActiveFilter => ({ field, op: 'is not', values: [v] });
const text = (v: string): ActiveFilter => ({ field: 'text', op: 'contains', values: [v] });

test('the server is asked for each facet set with "is"; "is not" and the text stay out', () => {
  expect(facetArgs([is('project', 'web'), not('kind', 'debug'), text('stripe'), is('topic', 'Pricing')])).toEqual({
    project: 'web',
    topic: 'Pricing',
  });
});

test('"is not" is applied on the rows the server returns', () => {
  const f = [is('project', 'web'), not('kind', 'debug')];
  expect(keeps(f, { project: 'web', kind: 'build' })).toBe(true);
  expect(keeps(f, { project: 'web', kind: 'debug' })).toBe(false);
  expect(keeps(f, { project: 'app', kind: 'build' })).toBe(false);
  // A row with no kind is not "debug".
  expect(keeps([not('kind', 'debug')], { project: 'web' })).toBe(true);
  // The text filter is the server's search, not a row test.
  expect(keeps([text('zzz')], { project: 'web' })).toBe(true);
});

test('the search runs from two characters, as the server needs', () => {
  expect(searchText([text(' a ')])).toBeUndefined();
  expect(searchText([text(' ab ')])).toBe('ab');
  expect(searchText([is('project', 'web')])).toBeUndefined();
});

test('a filter that is set narrows the list; none does not', () => {
  expect(narrows([])).toBe(false);
  expect(narrows([is('kind', 'debug')])).toBe(true);
});

test('filters round-trip through the address, keeping the map’s selected session', () => {
  const filters = [is('project', 'web app'), not('outcome', 'shipped'), text('rounding')];
  const params = filtersToParams(new URLSearchParams('s=abc'), filters);
  expect(params.get('s')).toBe('abc');
  expect(params.get('project')).toBe('web app');
  expect(params.get('outcome!')).toBe('shipped');
  expect(params.get('q')).toBe('rounding');
  expect(filtersFromParams(params)).toEqual(filters);
  // Clearing removes every filter key and leaves the rest.
  expect(filtersToParams(params, []).toString()).toBe('s=abc');
});

test('a session row says project, source and length; the date is its trailing cell', () => {
  expect(sessionLine({ project: 'krnl-os', source: 'claude', messageCount: 12 })).toBe('krnl-os · Claude Code · 12 messages');
  expect(sessionLine({ project: 'General', source: 'chatgpt', messageCount: 1, automated: true })).toBe(
    'General · ChatGPT · 1 message · agent run',
  );
});

test('dates read as a list says them', () => {
  const now = new Date(2026, 11, 5, 12).getTime();
  expect(when(now - 3 * 3_600_000, now)).toMatch(/3 hours ago/);
  expect(when(new Date(2026, 10, 12).getTime(), now)).toBe('12 Nov');
  expect(when(new Date(2025, 10, 12).getTime(), now)).toBe('12 Nov 2025');
});

test('search words are split out of a snippet, odd parts being the matches', () => {
  expect(markParts('Stripe webhooks retry twice', 'webhook')).toEqual(['Stripe ', 'webhooks', ' retry twice']);
  // One-letter words and regex characters are not special.
  expect(markParts('a (b) c', 'a (')).toEqual(['a (b) c']);
});

test('a search word is marked in any script, and runs on past accented letters', () => {
  expect(markParts('say नमस्ते now', 'नमस्ते')).toEqual(['say ', 'नमस्ते', ' now']);
  expect(markParts('Les cafés ouverts', 'caf')).toEqual(['Les ', 'cafés', ' ouverts']);
  expect(markParts('Été à Paris', 'été')).toEqual(['', 'Été', ' à Paris']);
  expect(markParts('客户 提交', '客户')).toEqual(['', '客户', ' 提交']);
  // Still a word's start: no match inside one.
  expect(markParts('résumé', 'sum')).toEqual(['résumé']);
});

test('the watcher’s state is one line, and nothing before it has reported', () => {
  expect(watcherLine(null)).toBeUndefined();
  expect(watcherLine({ claude: false, jev: false })).toMatch(/found no Claude Code/);
  expect(watcherLine({ claude: true, jev: false })).toMatch(/Your Claude labels/);
  expect(watcherLine({ claude: true, jev: true })).toMatch(/Jev checks/);
});

test('the watcher needs the device kit first, connected by the person whose chats they are (M13)', () => {
  // Not known yet: no steps that may not apply.
  expect(watcherSteps(undefined, true)).toEqual({ canConnect: false });
  // Never reported: an admin is sent to Connect a device for the kit, then given the command.
  const admin = watcherSteps(null, true);
  expect(admin.canConnect).toBe(true);
  expect(admin.connect).toMatch(/device kit/);
  expect(admin.watch).toMatch(/Then run this on that computer/);
  // Anyone else cannot connect a computer, and one an admin connects sends chats to the admin's history.
  const member = watcherSteps(null, false);
  expect(member).toMatchObject({ canConnect: false, watch: undefined });
  expect(member.connect).toMatch(/Only an owner or admin/);
  // Once it has reported, the command is for another computer.
  expect(watcherSteps({ claude: true, jev: false }, true)).toEqual({
    canConnect: false,
    watch: expect.stringMatching(/another computer/),
  });
});

// @vitest-environment happy-dom
// The rules of the front door: which question someone is on, which AIs are really here, and where a signed-out person was going.
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { Id } from '../shared/api';
import type { Grant } from '../src/agents/connections';
import { savePendingCode, savePendingPlace, takePendingCode, takePendingPlace } from '../src/lib/pending';
import { readWayIn } from '../src/lib/wayIn';
import { freshColour, PROJECT_COLOURS } from '../src/shell/projectColour';
import { aisOf, ANOTHER } from '../src/start/ais';
import { keep } from '../src/start/kept';
import { startOf, type Kept } from '../src/start/steps';
import { listWays, waysOf } from '../src/start/ways';

const id = (name: string) => name as Id<'workspaces'>;
const project = 'p1' as Id<'projects'>;
const at = (role: 'owner' | 'admin' | 'member' | 'guest', name = 'w1') => ({ _id: id(name), role });

describe('first run', () => {
  test('someone new has three questions, and starts at their name', () => {
    expect(startOf([], undefined, null)).toEqual({
      steps: ['name', 'work', 'ais'],
      at: 'name',
      workspaceId: undefined,
    });
  });

  test('a closed tab comes back to the question without an answer', () => {
    const next = (workspaces: Parameters<typeof startOf>[0], kept: Kept) => startOf(workspaces, undefined, kept)?.at;
    expect(next([], { named: true })).toBe('work');
    // The workspace was made and the project was not.
    expect(next([at('owner')], { named: true, making: true, workspaceId: id('w1') })).toBe('work');
    expect(next([at('owner')], { named: true, making: true, workspaceId: id('w1'), projectId: project })).toBe('ais');
  });

  test('a workspace that turned up while it was being made is the one the questions are about', () => {
    // The tab closed after the server made it and before this device heard.
    expect(startOf([at('owner')], id('w1'), { named: true, making: true })).toMatchObject({
      at: 'work',
      workspaceId: 'w1',
    });
  });

  test('the server says where someone was last once they have been in, and first run is over', () => {
    expect(startOf([at('owner')], id('w1'), null)).toBeNull();
    // It stays over when that workspace is gone and another is left.
    expect(startOf([at('member', 'w2')], id('w1'), null)).toBeNull();
  });

  test('an invited person is not asked what they are working on', () => {
    // KRNL Cloud let them in: there is a workspace they have not been in.
    expect(startOf([at('member')], undefined, null)).toEqual({ steps: ['name', 'ais'], at: 'name', workspaceId: 'w1' });
    expect(startOf([at('guest')], undefined, { named: true })?.at).toBe('ais');
    // A code let them in, and it says where they were going.
    const kept: Kept = { named: true, workspaceId: id('w1'), to: '/w/w1/p/p1' };
    expect(startOf([at('member')], id('w1'), kept)).toEqual({ steps: ['name', 'ais'], at: 'ais', workspaceId: 'w1' });
  });

  test('the owner of a workspace they have never opened still says what they are working on', () => {
    expect(startOf([at('owner')], undefined, { named: true })).toMatchObject({
      steps: ['name', 'work', 'ais'],
      at: 'work',
    });
  });
});

describe('what this device keeps', () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => vi.restoreAllMocks());

  const stored = () => Object.entries(localStorage).filter(([key]) => key.includes('atlas.start.'));

  test('answers add up, for one person at a time, and go when first run is over', () => {
    keep('u1', { named: true });
    keep('u1', { work: 'Harbour', colour: '#0ea5a4' });
    keep('u2', { named: true });
    const texts = stored().map(([, text]) => JSON.parse(String(text)) as Kept);
    expect(texts).toContainEqual({ named: true, work: 'Harbour', colour: '#0ea5a4' });
    expect(texts).toContainEqual({ named: true });
    keep('u1', null);
    expect(stored()).toHaveLength(1);
  });

  test('a browser that keeps nothing does not stop anyone', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('full', 'QuotaExceededError');
    });
    expect(() => keep('u1', { named: true })).not.toThrow();
  });
});

describe('which AIs are here', () => {
  const grant = (name: string, over: Partial<Grant> = {}) =>
    ({ id: name, name, workspaceId: 'w1', connected: true, revoked: false, ...over }) as Grant;
  const here = (grants: Grant[], near = false) =>
    aisOf(grants, id('w1'), near)
      .filter((ai) => ai.here)
      .map((ai) => ai.name);

  test('only one that really signed in to this workspace', () => {
    expect(here([grant('Claude Code (krnl-os)')])).toEqual(['Claude Code']);
    // Approved here, and never came back to finish.
    expect(here([grant('Codex', { connected: false })])).toEqual([]);
    expect(here([grant('Codex', { revoked: true })])).toEqual([]);
    expect(here([grant('Codex', { workspaceId: 'w2' as Grant['workspaceId'] })])).toEqual([]);
  });

  test('one that works in all the person’s spaces, unless it is switched off in this one', () => {
    const all = { everywhere: true, workspaceId: null };
    expect(here([grant('Codex', { ...all, off: [id('w2')] })])).toEqual(['Codex']);
    expect(here([grant('Codex', { ...all, off: [id('w1')] })])).toEqual([]);
  });

  test('Claude and Claude Code are two rows', () => {
    expect(here([grant('claude-code')])).toEqual(['Claude Code']);
    expect(here([grant('claude.ai')])).toEqual(['Claude']);
  });

  test('Cursor is one row, under either of its names', () => {
    expect(here([grant('Cursor')])).toEqual(['Cursor']);
    expect(here([grant('Grok Build')])).toEqual(['Cursor']);
  });

  test('one that is not on the list gets a row once it is here, and "Another one" is always last', () => {
    const rows = aisOf([grant('Zed'), grant('Zed', { id: 'again' })], id('w1'), false);
    expect(rows.filter((ai) => ai.name === 'Zed')).toHaveLength(1);
    expect(rows.at(-1)).toMatchObject({ id: ANOTHER, here: false });
  });

  test('a workspace on this computer offers only the AIs that can reach it', () => {
    const names = (near: boolean) => aisOf([], id('w1'), near).map((ai) => ai.id);
    expect(names(false)).toEqual(['claude-code', 'claude', 'codex', 'chatgpt', 'cursor', ANOTHER]);
    expect(names(true)).toEqual(['claude-code', 'codex', 'cursor', ANOTHER]);
  });
});

describe('the way in', () => {
  test('is only what the server says it is', () => {
    expect(readWayIn({ signIn: 'token', workspace: 'Harbour' })).toEqual({ signIn: 'token', workspace: 'Harbour' });
    expect(readWayIn({ signIn: 'account', workspace: '' })).toEqual({ signIn: 'account' });
    // An older server, or a page that is not one.
    for (const body of [{}, null, 'hello', { signIn: 'google' }]) expect(readWayIn(body)).toBeNull();
  });
});

describe('where a signed-out person was going', () => {
  beforeEach(() => sessionStorage.clear());

  test('survives the trip to the sign-in page and is taken once', () => {
    savePendingPlace('/w/w1/p/p1/issues');
    expect(takePendingPlace()).toBe('/w/w1/p/p1/issues');
    expect(takePendingPlace()).toBeNull();
    savePendingCode('ABCD1234');
    expect(takePendingCode()).toBe('ABCD1234');
    expect(takePendingCode()).toBeNull();
  });

  test('is never another site, nor the sign-in page itself', () => {
    for (const path of ['//evil.example/x', 'https://evil.example', '/signin?to=%2F', '/']) {
      savePendingPlace(path);
      expect(takePendingPlace(), path).toBeNull();
    }
  });
});

test('a new project gets the colour used least', () => {
  expect(freshColour([])).toBe(PROJECT_COLOURS[0]);
  expect(freshColour([PROJECT_COLOURS[0].toUpperCase()])).toBe(PROJECT_COLOURS[1]);
  expect(freshColour([...PROJECT_COLOURS, PROJECT_COLOURS[0]])).toBe(PROJECT_COLOURS[1]);
});

test('the ways to bring something in read as a sentence', () => {
  expect(listWays(waysOf({ pages: true, chats: true, issues: true }))).toBe('Pages, chats or GitHub issues');
  expect(listWays(waysOf({ pages: false, chats: true, issues: true }))).toBe('Chats or GitHub issues');
  expect(listWays(waysOf({ pages: false, chats: false, issues: true }))).toBe('GitHub issues');
});

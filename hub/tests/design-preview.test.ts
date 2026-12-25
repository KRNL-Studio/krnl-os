// @vitest-environment happy-dom
// The design preview (npm run preview:design) opens every screen on sample data. The e2e, axe and verify scripts
// and the screenshots people review depend on it, so these keep it opening instead of showing a gate, a Not found
// or a crash.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { act, createElement as h, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { makeFunctionReference } from 'convex/server';
import { describe, expect, test, vi } from 'vitest';
import { looksLikeId as realShape } from '../src/lib/ids';
import { looksLikeId as previewShape } from '../preview/ids';
import { needsTerms } from '../shared/legal';

const ROOT = join(import.meta.dirname, '..');
const read = (f: string) => readFileSync(join(ROOT, f), 'utf8');

/** Every literal `_id: '…'` in the sample data. */
const sampleIds = ['preview/fixtures.ts', 'preview/knowledge.ts', 'preview/databaseFixtures.ts'].flatMap((f) =>
  [...read(f).matchAll(/_id: '([^']+)'/g)].map((m) => m[1]),
);

describe('ids in the design preview', () => {
  test('every sample id opens its page', () => {
    expect(sampleIds.length).toBeGreaterThan(20);
    for (const id of sampleIds) expect(previewShape(id), id).toBe(true);
  });

  test('the ids the e2e and axe scripts open are sample ids the real check would refuse', () => {
    // So the preview needs its own stand-in, and the real check stays strict.
    for (const id of ['ws1', 'p_vale', 'i30', 'c_general', 'd1']) {
      expect(previewShape(id), id).toBe(true);
      expect(realShape(id), id).toBe(false);
    }
  });

  test('a real id still opens, and a link with no id shape is still Not found', () => {
    expect(previewShape('jd7f3g2k9m4n5p6q8r0s1t2v3w4x5y6z')).toBe(true);
    for (const bad of ['', 'not-an-id', 'NOPE', '../inbox', '1abc', 'a'.repeat(41), undefined, null]) expect(previewShape(bad), String(bad)).toBe(false);
  });

  test('the stand-in exports everything the real module does, so the preview still builds', async () => {
    // IssueDetail imported isIdOf, which the stand-in lacked, and npm run preview:design failed to build.
    const real = await import('../src/lib/ids');
    const preview = await import('../preview/ids');
    expect(Object.keys(preview).sort()).toEqual(expect.arrayContaining(Object.keys(real).sort()));
  });

  test('a sample issue id opens the issue page, and a real id of another table still does not', async () => {
    const { isIdOf } = await import('../preview/ids');
    expect(isIdOf('i30', 'issues')).toBe(true);
    expect(isIdOf('jd7f3g2k9m4n5p6q8r0s1t2v3w4x5y6z', 'issues')).toBe(false);
    expect(isIdOf(undefined, 'issues')).toBe(false);
  });

  test('the preview build swaps the id check for its stand-in', () => {
    const config = read('vite.preview.config.ts');
    expect(config).toMatch(/\{ find: \/\^@\\\/lib\\\/ids\$\/, replacement: p\('ids\.ts'\) \}/);
  });

  test('the app imports the id check only as @/lib/ids, which the preview replaces', () => {
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) walk(path);
        else if (/\.tsx?$/.test(name)) files.push(path);
      }
    };
    walk(join(ROOT, 'src'));
    const other = files.filter((f) => /from '[^']*\blib\/ids'/.test(readFileSync(f, 'utf8')) && !/from '@\/lib\/ids'/.test(readFileSync(f, 'utf8')));
    expect(other).toEqual([]);
  });
});

describe('the design preview signs in past the Terms', () => {
  test('the sample account has accepted the current Terms', async () => {
    const { answer } = await import('../preview/fixtures');
    const me = answer('users:me', {}) as { terms?: { version: number } };
    // Asked as if the pages were live, so it holds whichever way the switch is set.
    expect(needsTerms(true, me.terms)).toBe(false);
  });
});

describe('the sample member lists agree', () => {
  test('everyone in the whole list is in the lean one too, with the same name', async () => {
    const { answer } = await import('../preview/fixtures');
    const whole = answer('members:list', {}) as { member: { _id: string; name: string } }[];
    const lean = answer('members:mentionable', {}) as { id: string; name: string }[];
    expect(lean.map((m) => [m.id, m.name])).toEqual(whole.map((m) => [m.member._id, m.member.name]));
  });
});

describe('preview queries answer like the real client', () => {
  test('the same query gives the same object until the sample data changes', async () => {
    const { useQuery } = await import('../preview/convex-react');
    const me = makeFunctionReference<'query'>('users:me');
    const seen: unknown[] = [];
    // The issue list keeps the last answer it saw and sets state when it differs. A new object on every render
    // made that loop until React gave up ("Too many re-renders").
    function KeepsLast() {
      const value = useQuery(me, {});
      const [kept, setKept] = useState<unknown>();
      if (value !== undefined && kept !== value) setKept(value);
      seen.push(value);
      return null;
    }
    const el = document.createElement('div');
    const root = createRoot(el);
    act(() => root.render(h(KeepsLast)));
    expect(seen.length).toBeGreaterThan(0);
    expect(new Set(seen).size).toBe(1);

    act(() => window.dispatchEvent(new Event('atlas-preview-update')));
    expect(seen.at(-1)).not.toBe(seen[0]);
    act(() => root.unmount());
  });
});

describe('the preview client reads live, as the real one does', () => {
  test('useOptionalQuery and useIssueKeys get an answer instead of crashing every page', async () => {
    // Both call client.subscribe and client.current directly. The preview client had neither, so the shell's
    // header threw "current is not a function" and every workspace page showed "This page could not load".
    const { useConvex } = await import('../preview/convex-react');
    const client = useConvex() as unknown as {
      subscribe: (name: string, args: unknown, cb: () => void) => () => void;
      current: (name: string, args: unknown) => { value: unknown; error: Error | null; loaded: boolean };
    };
    const stop = client.subscribe('users:me', {}, () => {});
    const first = client.current('users:me', {});
    expect(first.loaded).toBe(true);
    expect(first.error).toBeNull();
    expect(client.current('users:me', {}).value).toBe(first.value);
    stop();
    // A board reads where pictures live from the client's transport; without one the board page crashed.
    expect((useConvex() as unknown as { transport: { remote: boolean } }).transport.remote).toBe(false);
  });
});

describe('every query the app reads has sample data', () => {
  test('a project page query never answers null for want of a fixture', async () => {
    // Overview, Apps, Releases, Product docs and Dev mode each crashed on a null the real backends never give.
    const { answer } = await import('../preview/fixtures');
    for (const name of ['members:ofProject', 'devmode:sites', 'github:forProject', 'github:proposals', 'whatChanged:status', 'whatsTrue:status', 'templates:list', 'uiPages:list']) {
      expect(answer(name, { projectId: 'p_vale', workspaceId: 'ws1' }), name).not.toBeNull();
    }
  });

  test('Settings shows the owner the working rules and every member a role', async () => {
    // With no rules answer, Working rules said "You cannot see these rules" to the owner. Three member rows had
    // no role, so their role select was empty.
    const { answer } = await import('../preview/fixtures');
    for (const args of [{ workspaceId: 'ws1' }, { workspaceId: 'ws1', projectId: 'p_vale' }]) {
      expect(answer('workingRules:get', args), JSON.stringify(args)).toMatchObject({ text: expect.any(String), canEdit: true });
    }
    const rows = answer('members:list', { workspaceId: 'ws1' }) as { member: { name: string; role?: string } }[];
    expect(rows.length).toBeGreaterThan(3);
    for (const { member } of rows) expect(member.role, member.name).toMatch(/\w/);
  });

  test('a query made to fail answers the same error each time, so a live read can settle', async () => {
    // useOptionalQuery compares errors by identity: a new one on every read never settles and React loops.
    // The client reads ?fail= when it loads, so load a fresh one with it set.
    window.history.replaceState(null, '', '/?fail=templates:list');
    vi.resetModules();
    const { useConvex } = await import('../preview/convex-react');
    const client = useConvex() as unknown as { current: (name: string, args: unknown) => { error: Error | null }; retryFailed: () => void };
    try {
      const first = client.current('templates:list', {}).error;
      expect(first).toBeInstanceOf(Error);
      expect(client.current('templates:list', {}).error).toBe(first);
    } finally {
      client.retryFailed();
      window.history.replaceState(null, '', '/');
    }
  });
});

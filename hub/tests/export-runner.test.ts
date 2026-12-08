// The browser half of an export (src/export/runner.ts), against the real server functions: it asks for pages,
// keeps them with their cursors, fetches files through links, and writes a ZIP. Checked by unzipping it.
import { ConvexError } from 'convex/values';
import { strFromU8, unzipSync } from 'fflate';
import { describe, expect, test } from 'vitest';
import { api } from '../convex/_generated/api';
import type { Id } from '../convex/_generated/dataModel';
import { PAGE_ROWS } from '../convex/lib/exportWalk';
import { recordUpload } from '../server/engine/runtime';
import { isCancel, runExport, STALE_MS, type Deps, type Progress } from '../src/export/runner';
import { memoryStaging } from '../src/export/staging';
import { setup, signIn } from './setup';

const A = 'ZX9RUNNERA';

async function world() {
  const t = setup();
  const alice = await signIn(t, 'Alice');
  const mia = await signIn(t, 'Mia');
  const W = await alice.mutation(api.workspaces.create, { name: 'Runner Workspace' });
  const P = await alice.mutation(api.projects.create, { workspaceId: W, name: 'Alpha' });
  const channelId = await alice.mutation(api.channels.create, { workspaceId: W, projectId: P, name: 'alpha' });
  const doc = await alice.mutation(api.docs.create, { workspaceId: W, projectId: P, title: `Plan ${A}` });
  const issue = await alice.mutation(api.issues.create, {
    projectId: P,
    title: `Issue ${A}`,
    description: `Details ${A}`,
  });
  await alice.mutation(api.issues.comment, { issueId: issue.id, body: `Comment ${A}` });
  const key = await alice.mutation(api.keys.create, { workspaceId: W, label: 'Device' });
  await t.finishAllScheduledFunctions(() => {});
  const made = await t.run(async (ctx) => {
    const me = (
      await ctx.db
        .query('members')
        .withIndex('by_workspaceId_and_kind', (q) => q.eq('workspaceId', W).eq('kind', 'human'))
        .take(1)
    )[0]!;
    await ctx.db.patch('docs', doc, { markdown: `# Plan ${A}\n\nThe text ${A}.\n` });
    for (let i = 0; i < PAGE_ROWS + 60; i++)
      await ctx.db.insert('messages', {
        workspaceId: W,
        channelId,
        authorId: me._id,
        body: `Message ${i} ${A}`,
        kind: 'note',
        mentions: [],
      });
    const storageId = (await recordUpload({
      path: 'a',
      store: 'postgres',
      key: 'a',
      workspaceId: W,
      owner: me._id,
      size: 3,
      sha256: 'x',
      contentType: 'image/png',
    })) as Id<'_storage'>;
    await ctx.db.insert('docMedia', {
      workspaceId: W,
      docId: doc,
      storageId,
      createdBy: me._id,
      name: 'Shot.png',
      contentType: 'image/png',
      size: 3,
    });
    const history = await ctx.db.insert('historySessions', {
      userId: me.userId!,
      source: 'claude',
      sourceId: 's',
      title: `Session ${A}`,
      project: A,
      startedAt: 1,
      endedAt: 2,
      messageCount: 0,
      searchText: A,
    });
    await ctx.db.insert('historyItems', {
      userId: me.userId!,
      sessionId: history,
      type: 'decision',
      seq: 0,
      text: `Decision ${A}`,
      project: A,
      at: 1,
    });
    return { storageId, userId: me.userId! };
  });
  return { t, alice, mia, W, made, key, channelId };
}

type Caller = Awaited<ReturnType<typeof signIn>>;

function deps(as: Caller, staging = memoryStaging(), more: Partial<Deps> = {}) {
  const calls = { page: 0, links: 0, fetched: 0, waits: [] as number[] };
  const d: Deps = {
    query: async (ref, args) => {
      return await as.query(ref, args as never);
    },
    fetchFile: async () => {
      calls.fetched++;
      return new Blob(['FILE-BYTES']);
    },
    staging,
    sleep: async (ms) => {
      calls.waits.push(ms);
    },
    paceMs: 0,
    ...more,
  };
  return { d, calls, staging };
}

const unzip = async (blob: Blob) => unzipSync(new Uint8Array(await blob.arrayBuffer()));
const text = (files: Record<string, Uint8Array>, path: string) => strFromU8(files[path]!);
const tableRows = (files: Record<string, Uint8Array>, table: string) =>
  JSON.parse(text(files, `tables/${table}.json`)) as Record<string, any>[];

test('an expired cursor replaces only the staged table and its Markdown', async () => {
  const staging = memoryStaging();
  const workspaceId = 'workspace' as Id<'workspaces'>;
  const key = 'workspace:workspace';
  const startedAt = Date.now();
  await staging.save({
    key, scope: 'workspace', workspaceId, startedAt, phase: 'tables', table: 1,
    plan: { scope: 'workspace', name: 'Test', by: 'Alice', tables: ['docs', 'issues'], skipped: [], removed: [] },
    cursor: 'expired legacy cursor', counts: { docs: 1, issues: 1 }, warnings: [], moreWarnings: 0,
    texts: ['docs/previous.md', 'issues/old.md'], attachments: [], seq: 4,
  }, [
    { kind: 'text', path: 'tables/docs.json', seq: 0, text: '{"title":"Saved page"}' },
    { kind: 'text', path: 'docs/previous.md', seq: 1, text: 'Saved page' },
    { kind: 'text', path: 'tables/issues.json', seq: 2, text: '{"title":"Old issue"}' },
    { kind: 'text', path: 'issues/old.md', seq: 3, text: 'Old issue' },
  ]);
  const asks: unknown[] = [];
  const out = await runExport({ scope: 'workspace', workspaceId }, {
    staging, paceMs: 0, fetchFile: async () => { throw new Error('Unexpected attachment'); },
    query: async (_ref, args) => {
      asks.push([args.table, args.cursor]);
      if (args.cursor) throw new ConvexError({ code: 'export_cursor_expired', message: 'The export must restart this table' });
      return { rows: [{ title: 'Current issue' }], files: [{ path: 'issues/new.md', text: 'Current issue' }],
        attachments: [], warnings: [], cursor: null };
    },
  }, new AbortController().signal);
  const files = await unzip(out.blob);
  expect(asks).toEqual([['issues', 'expired legacy cursor'], ['issues', null]]);
  expect(out.counts).toEqual({ docs: 1, issues: 1 });
  expect(tableRows(files, 'docs')).toEqual([{ title: 'Saved page' }]);
  expect(tableRows(files, 'issues')).toEqual([{ title: 'Current issue' }]);
  expect(text(files, 'docs/previous.md')).toBe('Saved page');
  expect(files['issues/old.md']).toBeUndefined();
  expect(text(files, 'issues/new.md')).toBe('Current issue');
});

test('a restarted media table keeps the files of the messages staged before it', async () => {
  const staging = memoryStaging();
  const workspaceId = 'workspace' as Id<'workspaces'>;
  const message = {
    _id: 'm1', _creationTime: 1, body: '', kind: 'note',
    files: [{ storageId: 'kept', name: 'chat.png', size: 3, contentType: 'image/png' }],
  };
  await staging.save({
    key: 'workspace:workspace', scope: 'workspace', workspaceId, startedAt: Date.now(), phase: 'tables', table: 1,
    plan: { scope: 'workspace', name: 'Test', by: 'Alice', tables: ['messages', 'issueMedia'], skipped: [], removed: [] },
    cursor: 'expired cursor', counts: { messages: 1, issueMedia: 1 }, warnings: [], moreWarnings: 0, texts: [],
    attachments: [{ storageId: 'kept', name: 'chat.png' }, { storageId: 'gone', name: 'old.png' }], seq: 2,
    stagedMessages: true,
  }, [
    { kind: 'messages', path: 'tables/messages.json', seq: 0, messages: [{ row: message, thread: { key: 'm1' } }] },
    { kind: 'text', path: 'tables/issueMedia.json', seq: 1, text: '{"storageId":"gone","name":"old.png"}' },
  ]);
  const fetched: string[] = [];
  const out = await runExport({ scope: 'workspace', workspaceId }, {
    staging, paceMs: 0,
    fetchFile: async (url) => {
      fetched.push(url);
      return new Blob(['FILE']);
    },
    query: async (ref, args) => {
      if (args.storageIds) {
        const ids = args.storageIds as string[];
        return ids.map((id) => ({ storageId: id, url: `https://files/${id}` }));
      }
      if (args.cursor) throw new ConvexError({ code: 'export_cursor_expired', message: 'The export must restart this table' });
      return { rows: [{ storageId: 'new', name: 'new.png' }], files: [], attachments: [{ storageId: 'new', name: 'new.png' }],
        warnings: [], cursor: null };
    },
  }, new AbortController().signal);
  const files = await unzip(out.blob);
  expect(fetched.sort()).toEqual(['https://files/kept', 'https://files/new']);
  expect(Object.keys(files).filter((p) => p.startsWith('files/')).sort()).toEqual(['files/kept-chat.png', 'files/new-new.png']);
});

test.each([false, true])('a reply uses its staged root after live deletion (legacy first page: %s)', async (legacy) => {
  const { t, alice, W, channelId } = await world();
  const { root, reply } = await t.run(async (ctx) => {
    const member = (await ctx.db.query('members').withIndex('by_workspaceId_and_kind', (q) => q.eq('workspaceId', W).eq('kind', 'human')).first())!;
    const existing = await ctx.db.query('messages').withIndex('by_channelId', (q) => q.eq('channelId', channelId)).take(PAGE_ROWS + 60);
    const base = { channelId: channelId, workspaceId: W, authorId: member._id, kind: 'note' as const, mentions: [] };
    const root = existing[0]!._id;
    const reply = await ctx.db.insert('messages', { ...base, parentId: root, body: 'A reply using its staged root' });
    return { root, reply };
  });
  let removed = false;
  const { d } = deps(alice, undefined, {
    query: async (ref, args) => {
      const inputs = { ...args };
      if (legacy && !removed && args.table === 'messages') delete inputs.stageMessages;
      const response = await alice.query(ref, inputs as never);
      if (args.table === 'messages' && !removed && response.rows?.some((row: { _id: string }) => row._id === root)) {
        expect(response.cursor).toBeTruthy();
        await t.run((ctx) => ctx.db.delete('messages', root));
        removed = true;
      }
      return response;
    },
  });
  const result = await runExport({ scope: 'workspace', workspaceId: W }, d, new AbortController().signal);
  const files = await unzip(result.blob);
  const messages = tableRows(files, 'messages');
  expect(removed).toBe(true);
  expect(messages.find((row) => row._id === root)).toBeDefined();
  expect(messages.find((row) => row._id === reply)?.parentId).toBe(root);
  const markdown = Object.keys(files).filter((p) => p.startsWith('channels/')).map((p) => text(files, p)).join('');
  expect(markdown).toMatch(/↳ \*\*Alice\*\*[^\n]*replying to Alice[^\n]*\n\nA reply using its staged root/);
});

describe('the export runner', () => {
  test('writes a ZIP with a README, a JSON file for every table, Markdown, and the files', async () => {
    const w = await world();
    const { d } = deps(w.alice);
    const progress: Progress[] = [];
    const done = await runExport({ scope: 'workspace', workspaceId: w.W }, d, new AbortController().signal, (p) =>
      progress.push(p),
    );
    const files = await unzip(done.blob);

    expect(done.name).toMatch(/^krnl-os-runner-workspace-\d{4}-\d{2}-\d{2}\.zip$/);
    const readme = text(files, 'README.md');
    expect(readme).toContain('# Runner Workspace: workspace export');
    expect(readme).toContain('Exported from KRNL OS');
    expect(readme).toContain('## Fields that are never exported');
    expect(readme).toContain('- apiKeys: tokenHash, hint');
    expect(readme).toContain('## Tables left out');
    expect(readme).toContain(`- messages: ${PAGE_ROWS + 60}`);
    expect(readme).not.toContain('## Not exported');

    // A JSON file for every table the plan names, each a valid array, with every row.
    const tables = Object.keys(files).filter((p) => p.startsWith('tables/'));
    expect(tables.length).toBeGreaterThan(20);
    for (const p of tables) expect(Array.isArray(JSON.parse(strFromU8(files[p]!))), p).toBe(true);
    expect(tableRows(files, 'messages').length).toBe(PAGE_ROWS + 60);
    expect(new Set(tableRows(files, 'messages').map((m) => m._id)).size).toBe(PAGE_ROWS + 60);
    expect(tableRows(files, 'docs')[0].title).toBe(`Plan ${A}`);
    expect(tableRows(files, 'apiKeys').length).toBe(1);
    expect('tokenHash' in tableRows(files, 'apiKeys')[0]).toBe(false);
    expect(Object.values(files).map(strFromU8).join('').includes(w.key.key)).toBe(false);

    // Markdown for a page, an issue and a channel.
    const doc = Object.keys(files).find((p) => p.startsWith('docs/'))!;
    expect(text(files, doc)).toContain(`The text ${A}.`);
    expect(text(files, doc).startsWith('---\n')).toBe(true);
    const issue = Object.keys(files).find((p) => p.startsWith('issues/'))!;
    expect(issue).toMatch(/^issues\/[A-Z]+-1\.md$/);
    expect(text(files, issue)).toContain(`Comment ${A}`);
    const month = Object.keys(files).find((p) => p.startsWith('channels/'))!;
    expect(text(files, month)).toContain(`Message 7 ${A}`);

    // The file, under its id, with the bytes that were fetched.
    const attached = Object.keys(files).filter((p) => p.startsWith('files/'));
    expect(attached).toEqual([`files/${w.made.storageId}-Shot.png`]);
    expect(text(files, attached[0])).toBe('FILE-BYTES');

    // No History in a workspace export, and the progress ran from start to done.
    expect(Object.keys(files).some((p) => p.includes('history'))).toBe(false);
    expect(progress[0].phase).toBe('starting');
    expect(progress.at(-1)!.phase).toBe('done');
    expect(progress.some((p) => p.phase === 'files' && p.filesDone === 1)).toBe(true);
  });

  test('resumes from the cursor it saved, and ends with the same files as an export that was never stopped', async () => {
    const w = await world();
    const whole = deps(w.alice);
    const full = await unzip(
      (await runExport({ scope: 'workspace', workspaceId: w.W }, whole.d, new AbortController().signal)).blob,
    );

    // Stop an export after four pages, as a closed tab would.
    const staging = memoryStaging();
    const stopped = new AbortController();
    let pages = 0;
    const first = deps(w.alice, staging, {
      query: async (ref, args) => {
        if ('table' in args) pages++;
        return await w.alice.query(ref, args as never);
      },
    });
    await expect(
      runExport({ scope: 'workspace', workspaceId: w.W }, first.d, stopped.signal, (p) => {
        if (pages >= 4 && p.phase === 'tables') stopped.abort();
      }),
    ).rejects.toSatisfy(isCancel);
    const saved = await staging.load(`workspace:${w.W}`);
    expect(saved).not.toBeNull();
    expect(saved!.phase).toBe('tables');
    expect(pages).toBe(4);

    // A new run, as after a reload, takes the same staging and carries on.
    let more = 0;
    const second = deps(w.alice, staging, {
      query: async (ref, args) => {
        if ('table' in args) more++;
        return await w.alice.query(ref, args as never);
      },
    });
    const resumed = await unzip(
      (await runExport({ scope: 'workspace', workspaceId: w.W }, second.d, new AbortController().signal)).blob,
    );
    let all = 0;
    const count = deps(w.alice, memoryStaging(), {
      query: async (ref, args) => {
        if ('table' in args) all++;
        return await w.alice.query(ref, args as never);
      },
    });
    await runExport({ scope: 'workspace', workspaceId: w.W }, count.d, new AbortController().signal);
    expect(pages + more, 'no page is asked for twice').toBe(all);

    expect(Object.keys(resumed).sort()).toEqual(Object.keys(full).sort());
    for (const p of Object.keys(full)) if (p !== 'README.md') expect(text(resumed, p), p).toBe(text(full, p));
    expect(tableRows(resumed, 'messages').length).toBe(PAGE_ROWS + 60);
  });

  test('waits longer each time the server asks it to slow down, and stops at once for an answer that will not change', async () => {
    const w = await world();
    let refused = 0;
    const slow = deps(w.alice, memoryStaging(), {
      query: async (ref, args) => {
        if ('table' in args && refused < 3) {
          refused++;
          throw new Error('Too many requests. Wait a moment and try again.');
        }
        return await w.alice.query(ref, args as never);
      },
    });
    const waiting: boolean[] = [];
    const done = await runExport({ scope: 'workspace', workspaceId: w.W }, slow.d, new AbortController().signal, (p) =>
      waiting.push(p.waiting),
    );
    expect(slow.calls.waits).toEqual([1000, 2000, 4000]);
    expect(waiting.includes(true)).toBe(true);
    expect(waiting.at(-1)).toBe(false);
    expect(tableRows(await unzip(done.blob), 'messages').length).toBe(PAGE_ROWS + 60);

    // Mia is not an admin: the server says no, and the runner does not wait and ask again.
    const refusedRun = deps(w.mia);
    await expect(
      runExport({ scope: 'workspace', workspaceId: w.W }, refusedRun.d, new AbortController().signal),
    ).rejects.toBeInstanceOf(ConvexError);
    expect(refusedRun.calls.waits).toEqual([]);

    // A connection that never comes back ends the export, and the next run can try again.
    const dead = deps(w.alice, memoryStaging(), {
      query: async () => Promise.reject(new TypeError('Failed to fetch')),
    });
    await expect(
      runExport({ scope: 'workspace', workspaceId: w.W }, dead.d, new AbortController().signal),
    ).rejects.toThrow('Failed to fetch');
    expect(dead.calls.waits.length).toBe(6);
  });

  test('asks for a new link when one has run out, and says so in the README when a file cannot be had', async () => {
    const w = await world();
    let links = 0;
    let first = true;
    const expiring = deps(w.alice, memoryStaging(), {
      query: async (ref, args) => {
        if ('storageIds' in args) links++;
        return await w.alice.query(ref, args as never);
      },
      fetchFile: async () => {
        if (first) {
          first = false;
          throw new Error('HTTP 403');
        }
        return new Blob(['FILE-BYTES']);
      },
    });
    const done = await runExport({ scope: 'workspace', workspaceId: w.W }, expiring.d, new AbortController().signal);
    expect(links).toBe(2);
    expect(Object.keys(await unzip(done.blob)).filter((p) => p.startsWith('files/')).length).toBe(1);

    const missing = deps(w.alice, memoryStaging(), {
      query: async (ref, args) => {
        const answer = await w.alice.query(ref, args as never);
        return 'storageIds' in args
          ? (answer as { storageId: string }[]).map((l) => ({ storageId: l.storageId, url: null }))
          : answer;
      },
    });
    const lacking = await runExport({ scope: 'workspace', workspaceId: w.W }, missing.d, new AbortController().signal);
    const files = await unzip(lacking.blob);
    expect(Object.keys(files).filter((p) => p.startsWith('files/'))).toEqual([]);
    expect(missing.calls.fetched).toBe(0);
    expect(text(files, 'README.md')).toContain('## Not exported');
    expect(text(files, 'README.md')).toContain('Shot.png');
    expect(lacking.warnings.length).toBe(1);
  });

  test('drops a saved run that is too old, and starts again', async () => {
    const w = await world();
    const staging = memoryStaging();
    const stopped = new AbortController();
    await expect(
      runExport({ scope: 'workspace', workspaceId: w.W }, deps(w.alice, staging).d, stopped.signal, (p) => {
        if (p.phase === 'tables' && p.tableIndex >= 2) stopped.abort();
      }),
    ).rejects.toSatisfy(isCancel);
    const before = (await staging.load(`workspace:${w.W}`))!.startedAt;
    const later = before + STALE_MS + 1000;
    const done = await runExport(
      { scope: 'workspace', workspaceId: w.W },
      deps(w.alice, staging, { now: () => later }).d,
      new AbortController().signal,
    );
    expect(tableRows(await unzip(done.blob), 'messages').length).toBe(PAGE_ROWS + 60);
    expect((await staging.load(`workspace:${w.W}`))!.startedAt).toBe(later);
  });

  test('a personal export is the same ZIP with a person’s data in it', async () => {
    const w = await world();
    const { d } = deps(w.alice);
    const done = await runExport({ scope: 'personal', userId: w.made.userId }, d, new AbortController().signal);
    const files = await unzip(done.blob);
    expect(done.name).toMatch(/^krnl-os-my-data-\d{4}-\d{2}-\d{2}\.zip$/);
    expect(text(files, 'README.md')).toContain('Alice: your data');
    expect(
      Object.keys(files)
        .filter((p) => p.startsWith('tables/'))
        .sort(),
    ).toEqual(
      [
        'boardComments',
        'databaseComments',
        'historyItems',
        'historyMessages',
        'historySessions',
        'issueActivity',
        'members',
        'messages',
        'users',
        'workspaces',
      ]
        .map((t) => `tables/${t}.json`)
        .sort(),
    );
    expect(tableRows(files, 'historyItems')[0].text).toBe(`Decision ${A}`);
    expect(tableRows(files, 'historySessions')[0].title).toBe(`Session ${A}`);
    expect(tableRows(files, 'users')[0].name).toBe('Alice');
    expect('tokenIdentifier' in tableRows(files, 'users')[0]).toBe(false);
    expect(
      Object.keys(files).some((p) => p.startsWith('files/') || p.startsWith('docs/') || p.startsWith('issues/')),
    ).toBe(false);
    expect(text(files, 'README.md')).not.toContain('## Tables left out');
  });
});

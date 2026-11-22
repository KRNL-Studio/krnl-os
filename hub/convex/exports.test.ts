// Taking your data out (convex/exports.ts), on the real engine and a real Postgres.
//
// The workspace export is read the way the browser reads it, a page at a time, for every table the plan names.
// What these tests hold to:
//   - it carries every row of every table that the app would show the exporter, and the Markdown and file
//     list that go with them;
//   - it carries no secret: every secret in the database (a field named like one, or one the map removes) is
//     looked for in the whole export, and not one is there;
//   - only owners and admins can take it, on every page, and one workspace's cursor opens no other;
//   - a cursor resumes where a page stopped, across tables with parents, and through rows that come and go;
//   - a person's own export holds their History and what they wrote, and nobody else's.
import { describe, expect, test } from 'vitest';
import { api } from './_generated/api';
import type { Id } from './_generated/dataModel';
import { cascade } from './lib/purge';
import { decodeCursor, encodeCursor, PAGE_BYTES, PAGE_ROWS, posOf, walk, type Db, type Hop, type Row } from './lib/exportWalk';
import { HISTORY_EXPORT } from './history';
import { recordUpload } from '../server/engine/runtime';
import { setup, signIn } from '../tests/setup';
import { NOT_A_SECRET, SECRET_NAME } from '../tests/exportSecrets';

/** Words in everything of one workspace's, so a copy of it anywhere else is plain to see. */
const A = 'ZX9EXPORTA';
const B = 'ZX9EXPORTB';
const C = 'ZX9EXPORTC';

test('an export cursor at a null sort key does not revisit rows with an absent key', async () => {
  const hop: Hop = { table: 'projects', index: 'by_workspaceId_and_order', eq: [], extra: 'order' };
  const absent = { _id: 'missing', _creationTime: 3 };
  const explicitNull = { _id: 'null', _creationTime: 1, order: null };
  const following = { _id: 'next', _creationTime: 2, order: null };
  const db: Db = {
    get: async (_table, id) => id === explicitNull._id ? explicitNull : null,
    query: () => ({
      withIndex: (_, addBounds) => {
        let lower: unknown;
        addBounds({ gte: (_field: string, value: unknown) => { lower = value; } });
        return {
          async *[Symbol.asyncIterator]() {
            if (lower === undefined) yield absent;
            yield explicitNull;
            yield following;
          },
        };
      },
    }),
  };
  const encoded = encodeCursor('test', [posOf(hop, explicitNull)]);
  expect(JSON.parse(encoded).v).toBe(2);
  const legacy = JSON.stringify({ v: 1, scope: 'test', pos: [[null, explicitNull._creationTime, explicitNull._id]] });
  const root: Row = { _id: 'workspace', _creationTime: 0 };
  for (const serialized of [encoded, legacy]) {
    const cursor = decodeCursor(serialized, 'test');
    const ids = [];
    for await (const step of walk(db, [hop], root, cursor, () => Promise.resolve(true))) ids.push(step.row._id);
    expect(ids).toEqual(['next']);
  }
});

type Page = {
  rows: Record<string, any>[];
  files: { path: string; text: string }[];
  attachments: { storageId: string; name: string }[];
  warnings: string[];
  cursor: string | null;
};
type Caller = Awaited<ReturnType<typeof signIn>>;
type Drained = {
  rows: Record<string, any>[];
  files: Map<string, string>;
  attachments: { storageId: string; name: string }[];
  warnings: string[];
  pages: number;
};

/** Every page of a table, the way the browser asks for them. */
async function drain(call: (cursor: string | null) => Promise<Page>): Promise<Drained> {
  const out: Drained = { rows: [], files: new Map(), attachments: [], warnings: [], pages: 0 };
  let cursor: string | null = null;
  do {
    const page: Page = await call(cursor);
    out.pages++;
    expect(page.rows.length, 'a page holds at most PAGE_ROWS rows').toBeLessThanOrEqual(PAGE_ROWS);
    out.rows.push(...page.rows);
    for (const f of page.files) out.files.set(f.path, (out.files.get(f.path) ?? '') + f.text);
    out.attachments.push(...page.attachments);
    out.warnings.push(...page.warnings);
    cursor = page.cursor;
    expect(out.pages, 'a table that never ends').toBeLessThan(200);
  } while (cursor);
  return out;
}

async function exportWorkspace(as: Caller, workspaceId: Id<'workspaces'>) {
  const plan = await as.query(api.exports.plan, { workspaceId });
  const tables: Record<string, Drained> = {};
  for (const table of plan.tables)
    tables[table] = await drain((cursor) => as.query(api.exports.page, { workspaceId, table, cursor }));
  return { plan, tables };
}

async function exportPerson(as: Caller) {
  const plan = await as.query(api.exports.personalPlan, {});
  const tables: Record<string, Drained> = {};
  for (const table of plan.tables)
    tables[table] = await drain((cursor) => as.query(api.exports.personalPage, { table, cursor }));
  return { plan, tables };
}

/** All of an export as one text: rows, Markdown, file names and warnings. */
const textOf = (e: { tables: Record<string, Drained> }) =>
  Object.entries(e.tables)
    .map(
      ([table, d]) =>
        `${table}\n${JSON.stringify(d.rows)}\n${[...d.files].map(([p, t]) => `${p}\n${t}`).join('\n')}\n${JSON.stringify(d.attachments)}\n${d.warnings.join('\n')}`,
    )
    .join('\n');
const idsOf = (d: Drained) => d.rows.map((r) => r._id as string).sort();

const refusal = async (promise: Promise<unknown>) => {
  try {
    await promise;
  } catch (e) {
    const err = e as { data?: { code?: string; message?: string }; message?: string };
    return { code: err.data?.code ?? 'error', message: err.data?.message ?? String(err.message) };
  }
  return null;
};

const ALL: Record<'chat' | 'issues' | 'docs' | 'boards' | 'agents', 'edit'> = {
  chat: 'edit',
  issues: 'edit',
  docs: 'edit',
  boards: 'edit',
  agents: 'edit',
};

/* ------------------------------------------------------------------ a workspace with everything in it */

async function world() {
  const t = setup();
  const alice = await signIn(t, 'Alice');
  const dave = await signIn(t, 'Dave');
  const mia = await signIn(t, 'Mia');
  const bob = await signIn(t, 'Bob');

  const W = await alice.mutation(api.workspaces.create, { name: `Workspace ${A}` });
  const W3 = await alice.mutation(api.workspaces.create, { name: `Other ${C}` });
  const W2 = await bob.mutation(api.workspaces.create, { name: `Workspace ${B}` });

  const ids = await t.run(async (ctx) => {
    const user = async (email: string) =>
      (await ctx.db
        .query('users')
        .withIndex('by_email', (q) => q.eq('email', email))
        .unique())!;
    const [ua, ud, um, ub] = [
      await user('alice@example.com'),
      await user('dave@example.com'),
      await user('mia@example.com'),
      await user('bob@example.com'),
    ];
    const memberIn = async (workspaceId: Id<'workspaces'>, userId: Id<'users'>) =>
      (await ctx.db
        .query('members')
        .withIndex('by_userId_and_workspaceId', (q) => q.eq('userId', userId).eq('workspaceId', workspaceId))
        .unique())!._id;
    return {
      users: { alice: ua._id, dave: ud._id, mia: um._id, bob: ub._id },
      aliceM: await memberIn(W, ua._id),
      daveM: await ctx.db.insert('members', {
        workspaceId: W,
        kind: 'human',
        userId: ud._id,
        name: 'Dave',
        role: 'admin',
      }),
      miaM: await ctx.db.insert('members', {
        workspaceId: W,
        kind: 'human',
        userId: um._id,
        name: 'Mia',
        role: 'member',
      }),
      bobM: await memberIn(W2, ub._id),
    };
  });
  const { aliceM, daveM, miaM } = ids;

  const P1 = await alice.mutation(api.projects.create, { workspaceId: W, name: `Alpha ${A}` });
  const P2 = await alice.mutation(api.projects.create, { workspaceId: W, name: `Beta ${A}` });
  const P3 = await bob.mutation(api.projects.create, { workspaceId: W2, name: `Other ${B}` });
  // Mia is let into both projects, writes in both, and then loses the second.
  await alice.mutation(api.members.setAccess, { memberId: miaM, projectId: P1, perms: ALL });
  await alice.mutation(api.members.setAccess, { memberId: miaM, projectId: P2, perms: ALL });

  const c1 = await alice.mutation(api.channels.create, {
    workspaceId: W,
    projectId: P1,
    name: `alpha-${A.toLowerCase()}`,
  });
  const c2 = await alice.mutation(api.channels.create, {
    workspaceId: W,
    projectId: P2,
    name: `beta-${A.toLowerCase()}`,
  });
  const c3 = await bob.mutation(api.channels.create, {
    workspaceId: W2,
    projectId: P3,
    name: `other-${B.toLowerCase()}`,
  });
  const m1 = await alice.mutation(api.messages.send, { channelId: c1, body: `Alice in alpha ${A}` });
  await alice.mutation(api.messages.send, { channelId: c2, body: `Alice in beta ${A}` });
  const miaOne = await mia.mutation(api.messages.send, { channelId: c1, body: `Mia in alpha ${A}` });
  const miaTwo = await mia.mutation(api.messages.send, { channelId: c2, body: `Mia in beta ${A}` });
  await alice.mutation(api.messages.send, { channelId: c1, body: `Alice replies ${A}`, parentId: miaOne });
  await bob.mutation(api.messages.send, { channelId: c3, body: `Bob in other ${B}` });

  const issue1 = await alice.mutation(api.issues.create, {
    projectId: P1,
    title: `First issue ${A}`,
    description: `Describe ${A}`,
    assigneeId: daveM,
  });
  const issue2 = await alice.mutation(api.issues.create, {
    projectId: P2,
    title: `Second issue ${A}`,
    description: `Beta ${A}`,
  });
  await alice.mutation(api.issues.update, { issueId: issue1.id, description: `Revised ${A}` });
  await alice.mutation(api.issues.comment, { issueId: issue1.id, body: `Alice commented ${A}` });
  await mia.mutation(api.issues.comment, { issueId: issue1.id, body: `Mia commented in alpha ${A}` });
  await mia.mutation(api.issues.comment, { issueId: issue2.id, body: `Mia commented in beta ${A}` });

  const doc1 = await alice.mutation(api.docs.create, {
    workspaceId: W,
    projectId: P1,
    title: `Plan: the "first" ${A}`,
  });
  const doc2 = await alice.mutation(api.docs.create, { workspaceId: W, projectId: P2, title: `Beta page ${A}` });
  const doc3 = await alice.mutation(api.docs.create, { workspaceId: W, title: `Workspace page ${A}` });
  const docB = await bob.mutation(api.docs.create, { workspaceId: W2, title: `Bob page ${B}` });
  const folderId = await alice.mutation(api.folders.create, { projectId: P1, name: `Folder ${A}` });
  await alice.mutation(api.folders.file, { kind: 'doc', id: doc1, folderId });

  const boardId = await alice.mutation(api.boards.create, { workspaceId: W, projectId: P1, name: `Board ${A}` });
  const archivedBoardId = await alice.mutation(api.boards.create, {
    workspaceId: W,
    projectId: P1,
    name: `Archived board ${A}`,
  });

  const databaseId = await alice.mutation(api.databases.create, {
    workspaceId: W,
    projectId: P1,
    name: `Database ${A}`,
    properties: [
      { id: 'title', name: `Name ${A}`, type: 'title' },
      { id: 'status', name: 'Status', type: 'select', settings: { options: [{ id: 'new', name: A, color: 'blue' }] } },
    ],
  });
  await alice.mutation(api.databases.rowsAdd, {
    databaseId,
    rows: [
      { title: `Row one ${A}`, status: 'new' },
      { title: `Row two ${A}`, status: 'new' },
      { title: `Archived row ${A}`, status: 'new' },
    ],
  });
  const rows = (await alice.query(api.databases.view, { databaseId, request: {} })).rows as unknown as {
    _id: Id<'databaseRows'>;
    values: any;
  }[];
  const rowOf = (word: string) => rows.find((r) => JSON.stringify(r.values).includes(word))!._id;
  const [row1, row2, archivedRow] = [rowOf('Row one'), rowOf('Row two'), rowOf('Archived row')];
  await alice.mutation(api.databasePages.comment, { databaseId, rowId: row1, body: `Alice on the row ${A}` });
  await mia.mutation(api.databasePages.comment, { databaseId, rowId: row1, body: `Mia on the row ${A}` });
  await alice.mutation(api.databases.saveView, { databaseId, name: `Shared view ${A}`, type: 'table', config: {} });
  await alice.mutation(api.databaseTemplates.save, { databaseId, name: `Template ${A}`, values: { title: A } });
  const form = await alice.mutation(api.databaseForms.save, {
    databaseId,
    name: `Form ${A}`,
    fields: [{ propertyId: 'title', label: `Question ${A}`, help: '', required: true }],
    defaults: {},
    thankYou: A,
  });
  await alice.mutation(api.databaseForms.publish, { databaseId, formId: form, enabled: true });

  const key = await alice.mutation(api.keys.create, { workspaceId: W, label: `Device ${A}` });
  const pairing = await alice.mutation(api.keys.startPairing, { workspaceId: W, label: `Pairing ${A}` });
  const room = await alice.mutation(api.rooms.createCode, { workspaceId: W, projectId: P1 });
  const siteId = await alice.mutation(api.devmode.saveSite, {
    projectId: P1,
    name: `Site ${A}`,
    origins: ['https://a.example.com'],
  });

  const file = async (name: string, owner: Id<'members'>, workspaceId: Id<'workspaces'>) =>
    (await t.withEngine(() => recordUpload({
      path: name,
      store: 'postgres',
      key: name,
      workspaceId,
      owner,
      size: 3,
      sha256: 'test',
      contentType: 'image/png',
    }))) as Id<'_storage'>;

  const SECRET = {
    hint: 'HINTSECRET1234',
    display: 'DISPLAYSECRET-1234',
    whatChanged: 'WHATCHANGEDSECRET1234',
    whatChangedLease: 'WHATCHANGEDLEASE1234',
    whatChangedOpen: 'WHATCHANGEDOPEN1234',
    whatsTrueLease: 'WHATSTRUELEASE1234',
    whatsTrue: 'WHATSTRUESEALED1234',
    whatsTrueTokenId: 'WHATSTRUETOKENID1234',
    runToken: 'RUNTOKENHASH-0123456789',
    runRelease: 'RUNRELEASEHASH-0123456789',
    runClaim: 'RUNCLAIMNONCEHASH-0123456789',
    audience: 'RUNAUDIENCE-0123456789',
    sessionId: 'RESUMESESSION-0123456789',
    mcpCode: 'MCPCODEHASH-0123456789',
    mcpToken: 'MCPTOKENHASH-0123456789',
    challenge: 'MCPCHALLENGE-0123456789',
    siteToken: 'SITETOKENHASH-0123456789',
    sso: 'SSOCODEHASH-0123456789',
    ssoNonce: 'SSONONCE-0123456789',
    ssoSub: 'SSOSUB-0123456789',
    ssoSid: 'SSOSID-0123456789',
  };

  // Pages are written by the scheduler after they are made. Let that finish, so the text patched in below stays.
  await t.finishAllScheduledFunctions(() => {});
  const made = await t.run(async (ctx) => {
    const stored = await file(`doc-${A}`, aliceM, W);
    const docFile = await ctx.db.insert('docMedia', {
      workspaceId: W,
      docId: doc1,
      storageId: stored,
      createdBy: aliceM,
      name: `Attachment ${A}.png`,
      contentType: 'image/png',
      size: 3,
    });
    const issueFile = await file(`issue-${A}`, aliceM, W);
    await ctx.db.insert('issueMedia', {
      workspaceId: W,
      issueId: issue1.id,
      storageId: issueFile,
      createdBy: aliceM,
      name: `Shot ${A}.png`,
      contentType: 'image/png',
      size: 3,
      role: 'page',
    });
    const boardFile = await file(`board-${A}`, aliceM, W);
    await ctx.db.insert('boardMedia', { boardId, name: `${A}.png`, storageId: boardFile });
    const otherFile = await file(`other-${B}`, ids.bobM, W2);
    await ctx.db.insert('docMedia', {
      workspaceId: W2,
      docId: docB,
      storageId: otherFile,
      createdBy: ids.bobM,
      name: `Other ${B}.png`,
      contentType: 'image/png',
      size: 3,
    });
    await ctx.db.insert('boardOps', { boardId, hid: 'h1', by: aliceM, label: `Op ${A}`, op: '{}', inv: '{}' });
    await ctx.db.insert('boardComments', { workspaceId: W, boardId, cardId: 'c1', body: `Alice on the card ${A}`, by: aliceM });
    await ctx.db.insert('boardComments', { workspaceId: W, boardId, cardId: 'c1', body: `Mia on the card ${A}`, by: miaM });

    // The page text, as the sync component leaves it for search and export.
    await ctx.db.patch('docs', doc1, {
      markdown: `# Plan: the "first" ${A}\n\nThe plan text ${A}.\n\n- one\n- two\n`,
      tags: ['plan', A],
    });
    await ctx.db.patch('docs', doc2, { markdown: `Beta text ${A}` });
    await ctx.db.patch('docs', doc3, { markdown: `Workspace text ${A}` });
    await ctx.db.insert('docLinks', { workspaceId: W, fromId: doc1, toId: doc3 });
    await ctx.db.insert('docLinks', { workspaceId: W, fromId: doc2, toId: doc3 });

    // What is hidden from everyone, or from all but one.
    await ctx.db.patch('boards', archivedBoardId, { archived: true });
    await ctx.db.patch('databaseRows', archivedRow, { archived: true });
    await ctx.db.insert('databaseRelationEdges', { sourceId: row1, propertyId: 'link', targetId: row2, databaseId });
    await ctx.db.insert('databaseRelationEdges', {
      sourceId: row1,
      propertyId: 'link',
      targetId: archivedRow,
      databaseId,
    });
    const personalView = await ctx.db.insert('databaseViews', {
      databaseId,
      workspaceId: W,
      name: `Dave's own view ${A}`,
      type: 'table',
      config: {},
      order: 9,
      visibility: 'personal',
      createdBy: daveM,
    });
    const aliceView = await ctx.db.insert('databaseViews', {
      databaseId,
      workspaceId: W,
      name: `Alice's own view ${A}`,
      type: 'table',
      config: {},
      order: 10,
      visibility: 'personal',
      createdBy: aliceM,
    });

    // Secrets, in the fields the map removes and in the tables it leaves out.
    await ctx.db.patch('apiKeys', key.id, { hint: SECRET.hint });
    await ctx.db.patch('roomCodes', room.id, { display: SECRET.display });
    await ctx.db.patch('projects', P1, {
      whatChanged: [
        { origin: 'https://wc.example.com', productId: 'prod', credential: 'other-sealed-credential' },
        { origin: 'https://wc.example.com', productId: 'prod-2', credential: SECRET.whatChanged },
      ],
      whatChangedLease: { id: SECRET.whatChangedLease, until: Date.now() + 60_000 },
      whatChangedOpen: [{ id: 'enable-1', origin: 'https://wc.example.com', workspaceId: 'ws', subject: SECRET.whatChangedOpen, at: Date.now(), tries: 0 }],
      whatsTrueLease: { id: SECRET.whatsTrueLease, until: Date.now() + 60_000 },
    });
    await ctx.db.insert('whatsTrueLinks', {
      workspaceId: W,
      projectId: P1,
      origin: 'https://true.example.com',
      productId: `product-${A}`,
      credential: SECRET.whatsTrue,
      tokenId: SECRET.whatsTrueTokenId,
      remoteWorkspaceId: 'ws_remote',
      name: `Docs ${A}`,
      slug: 'docs',
      enabledBy: aliceM,
    });
    const runId = await ctx.db.insert('runs', {
      workspaceId: W,
      agentId: daveM,
      requestedBy: aliceM,
      prompt: `Prompt ${A}`,
      status: 'queued',
      deviceKeyId: key.id,
      issueId: issue1.id,
      expiresAt: Date.now() + 3_600_000,
      tokenHash: SECRET.runToken,
      releaseHash: SECRET.runRelease,
      claimNonceHash: SECRET.runClaim,
      audience: SECRET.audience,
      resume: { sessionId: SECRET.sessionId, cwd: '/tmp' },
      heldOn: key.id,
    });
    const grant = await ctx.db.insert('mcpGrants', {
      clientId: `client-${A}`,
      userId: ids.users.alice,
      memberId: aliceM,
      workspaceId: W,
      scope: 'write',
      resource: 'https://os.example.com/api/mcp',
      createdAt: Date.now(),
    });
    await ctx.db.insert('mcpCodes', {
      codeHash: SECRET.mcpCode,
      grantId: grant,
      clientId: `client-${A}`,
      redirectUri: 'https://x.example.com/cb',
      resource: 'https://os.example.com/api/mcp',
      challenge: SECRET.challenge,
      expiresAt: Date.now() + 60_000,
    });
    await ctx.db.insert('mcpTokens', {
      tokenHash: SECRET.mcpToken,
      grantId: grant,
      kind: 'access',
      expiresAt: Date.now() + 60_000,
      family: `family-${A}`,
    });
    await ctx.db.insert('siteConnections', {
      workspaceId: W,
      siteId,
      memberId: aliceM,
      origin: 'https://a.example.com',
      tokenHash: SECRET.siteToken,
      expiresAt: Date.now() + 60_000,
    });
    await ctx.db.insert('ssoCodes', {
      codeHash: SECRET.sso,
      clientId: 'c',
      redirectUri: 'https://x.example.com/cb',
      challenge: 'ch',
      nonce: SECRET.ssoNonce,
      sub: SECRET.ssoSub,
      email: 'alice@example.com',
      name: 'Alice',
      emailVerified: true,
      sid: SECRET.ssoSid,
      expiresAt: Date.now() + 60_000,
    });

    await ctx.db.insert('pins', {
      workspaceId: W,
      projectId: P1,
      siteId,
      issueId: issue1.id,
      createdBy: aliceM,
      origin: 'https://a.example.com',
      route: '/',
      url: 'https://a.example.com/',
      target: { tag: 'button', css: [], rect: { x: 0, y: 0, w: 1, h: 1 }, point: { x: 0, y: 0 } },
      page: { title: `Page ${A}`, viewport: { w: 1, h: 1, dpr: 1 }, scrollY: 0, userAgent: 'test' },
      evidence: { console: [], network: [], steps: [] },
    });
    await ctx.db.insert('githubInstallations', {
      workspaceId: W,
      installationId: 1,
      account: `acct-${A}`,
      accountType: 'User',
      addedBy: aliceM,
    });
    const githubRepoId = await ctx.db.insert('githubRepos', {
      workspaceId: W,
      projectId: P1,
      installationId: 1,
      repoId: 1,
      fullName: `a/${A}`,
      defaultBranch: 'main',
      private: true,
      automation: false,
      addedBy: aliceM,
    });
    await ctx.db.insert('releaseFeeds', {
      workspaceId: W,
      projectId: P1,
      productId: `product-${A}`,
      githubRepoId,
      repoId: 1,
      mode: 'pulls',
      addedBy: aliceM,
      last: { at: 1, ok: true, message: `1 captured ${A}` },
    });
    await ctx.db.insert('githubLinks', {
      workspaceId: W,
      projectId: P1,
      issueId: issue1.id,
      repoId: 1,
      repo: 'a/b',
      kind: 'pull',
      number: 1,
      title: `Pull ${A}`,
      url: 'https://github.com/a/b/pull/1',
      at: 1,
    });
    await ctx.db.insert('issueMoves', { workspaceId: W, projectId: P1, number: 900, issueId: issue1.id });
    await ctx.db.insert('retiredKeys', { workspaceId: W, projectId: P1, key: 'OLD' });
    await ctx.db.insert('changelogEntries', {
      workspaceId: W,
      projectId: P1,
      repoId: 1,
      repo: 'a/b',
      releaseId: 1,
      tag: 'v1',
      name: `Release ${A}`,
      notes: A,
      url: 'https://github.com/a/b/releases/1',
      prerelease: false,
      publishedAt: 1,
      issueIds: [issue1.id, issue2.id],
    });
    await ctx.db.insert('workingRules', {
      workspaceId: W,
      text: `Rules ${A}`,
      revision: 1,
      updatedBy: aliceM,
      updatedAt: 1,
    });
    await ctx.db.insert('reviews', {
      workspaceId: W,
      issueId: issue1.id,
      round: 1,
      reviewer: `Reviewer ${A}`,
      verdict: 'changes',
      findings: [{ text: `Finding ${A}`, blocking: false }],
      by: aliceM,
      at: 1,
    });
    await ctx.db.insert('workingRules', {
      workspaceId: W,
      projectId: P1,
      text: `Project rules ${A}`,
      revision: 1,
      updatedBy: aliceM,
      updatedAt: 1,
    });

    // History, theirs alone.
    const history = async (userId: Id<'users'>, word: string) => {
      const sessionId = await ctx.db.insert('historySessions', {
        userId,
        source: 'claude',
        sourceId: `session-${word}`,
        title: `Session ${word}`,
        project: word,
        startedAt: 1,
        endedAt: 2,
        messageCount: 1,
        searchText: `Session ${word}`,
      });
      await ctx.db.insert('historyItems', {
        userId,
        sessionId,
        type: 'decision',
        seq: 0,
        text: `Decision ${word}`,
        project: word,
        at: 1,
      });
      await ctx.db.insert('historyMessages', {
        userId,
        sessionId,
        seq: 0,
        role: 'user',
        at: 1,
        text: `Hello ${word}`,
        project: word,
        source: 'claude',
      });
    };
    await history(ids.users.alice, `${A}-HISTORY`);
    await history(ids.users.bob, `${B}-HISTORY`);
    return { stored, docFile, issueFile, boardFile, otherFile, runId, personalView, aliceView };
  });

  // Mia loses the second project after writing in it.
  await alice.mutation(api.members.setAccess, { memberId: miaM, projectId: P2, perms: null });

  return {
    t,
    alice,
    dave,
    mia,
    bob,
    W,
    W2,
    W3,
    P1,
    P2,
    ids,
    key,
    pairing,
    room,
    form,
    made,
    SECRET,
    miaOne,
    miaTwo,
    m1,
    issue1,
    issue2,
    doc1,
    doc2,
    doc3,
    row1,
    row2,
    archivedRow,
    archivedBoardId,
    boardId,
    databaseId,
    siteId,
    c1,
    c2,
  };
}

/** The values the database holds that are secrets: a field named like one, or one the map removes. */
async function secretsIn(w: Awaited<ReturnType<typeof world>>) {
  const found = new Map<string, string>();
  const isId = new Set<string>();
  const leaves = function* (value: unknown, path: string[]): Generator<[string[], string]> {
    if (typeof value === 'string') yield [path, value];
    else if (Array.isArray(value)) for (const v of value) yield* leaves(v, path);
    else if (value && typeof value === 'object')
      for (const [k, v] of Object.entries(value)) yield* leaves(v, [...path, k]);
  };
  for (const [table, entry] of Object.entries(cascade)) {
    const rows = (await w.t.run(async (ctx) => await (ctx.db as any).query(table).collect())) as Record<string, any>[];
    const never = 'skip' in entry.export ? [] : entry.export.never;
    for (const row of rows) {
      isId.add(row._id);
      for (const [path, value] of leaves(row, [])) {
        if (value.length < 8) continue;
        const named = SECRET_NAME.test(path[path.length - 1]) && !NOT_A_SECRET[`${table}.${path.join('.')}`];
        if (named || never.includes(path[0])) found.set(value, `${table}.${path.join('.')}`);
      }
    }
  }
  // A value that is the id of a row is not a secret: the id is in the export, as the row's own.
  for (const value of [...found.keys()]) if (isId.has(value)) found.delete(value);
  return found;
}

describe('a workspace export', () => {
  test('carries every row the exporter can see, in every table the plan names, and the layout around them', async () => {
    const w = await world();
    const e = await exportWorkspace(w.alice, w.W);
    expect(e.plan.tables).toEqual(
      Object.entries(cascade)
        .filter(([, entry]) => !('skip' in entry.export) && entry.export.in.includes('workspace'))
        .map(([name]) => name),
    );

    // What is hidden even from an owner, as the app hides it.
    const hidden = new Set<string>([w.archivedBoardId, w.archivedRow, w.made.personalView]);
    const hiddenRows = await w.t.run(async (ctx) => {
      const out: string[] = [];
      for (const c of await ctx.db.query('databaseChanges').collect()) if (c.rowId === w.archivedRow) out.push(c._id);
      for (const r of await ctx.db.query('databaseRelationEdges').collect())
        if (r.targetId === w.archivedRow) out.push(r._id);
      return out;
    });
    for (const id of hiddenRows) hidden.add(id);
    expect(hidden.size, 'the test hides something').toBeGreaterThan(3);

    const empty: string[] = [];
    for (const table of e.plan.tables) {
      const inDb = (await w.t.run(async (ctx) => await (ctx.db as any).query(table).collect())) as Record<
        string,
        any
      >[];
      const mine = inDb.filter(
        (r) =>
          (table === 'workspaces' ? r._id === w.W : r.workspaceId === undefined || r.workspaceId === w.W) &&
          !hidden.has(r._id),
      );
      if (!mine.length) empty.push(table);
      expect(idsOf(e.tables[table]), table).toEqual(mine.map((r) => r._id as string).sort());
    }
    expect(empty, 'a table nothing is seeded in, so nothing is tested for it').toEqual([]);

    // Markdown: a page, an issue, and a channel month.
    const files = new Map([...Object.values(e.tables)].flatMap((d) => [...d.files]));
    const docPath = [...files.keys()].find(
      (p) => p.startsWith('docs/') && files.get(p)!.includes(`The plan text ${A}`),
    )!;
    expect(docPath).toMatch(/^docs\/[A-Z0-9]+\/plan-the-first-zx9exporta-[A-Za-z0-9]{8}\.md$/);
    const doc = files.get(docPath)!;
    expect(doc.startsWith('---\n')).toBe(true);
    expect(doc).toContain(`title: "Plan: the \\"first\\" ${A}"`);
    expect(doc).toContain('updatedBy: "Alice"');
    expect(doc).toContain('- one\n- two');
    // The three pages, and the pages of database rows.
    expect([...files.keys()].filter((p) => p.startsWith('docs/')).length).toBeGreaterThanOrEqual(3);
    expect([...files.keys()].some((p) => p.startsWith('docs/workspace/'))).toBe(true);

    const issueFiles = [...files].filter(([p]) => p.startsWith('issues/'));
    expect(issueFiles.length).toBe(2);
    const first = issueFiles.find(([, text]) => text.includes(`First issue ${A}`))![1];
    expect(first).toContain('assignee: "Dave"');
    expect(first).toContain(`**Alice** commented on`);
    expect(first).toContain(`Mia commented in alpha ${A}`);

    const channelFiles = [...files].filter(([p]) => p.startsWith('channels/'));
    const month = channelFiles.find(([, text]) => text.includes(`Mia in alpha ${A}`))!;
    expect(month[0]).toMatch(/^channels\/[A-Z0-9]+\/alpha-zx9exporta\/\d{4}-\d{2}\.md$/);
    expect(month[1]).toContain(`**Alice** ·`);
    expect(month[1]).toContain(`replying to Mia`);

    // Files are named for the browser to fetch, and for the three kinds that hold them.
    const attached = Object.values(e.tables).flatMap((d) => d.attachments.map((a) => a.storageId));
    expect(attached.sort()).toEqual([w.made.stored, w.made.issueFile, w.made.boardFile].sort());

    // The channel with the member who left a project: removed members come reduced, and by name.
    expect(e.tables.members.rows.every((m) => 'name' in m)).toBe(true);
  });

  test('carries no secret: every secret in the database is looked for in the whole export, and none is there', async () => {
    const w = await world();
    const e = await exportWorkspace(w.alice, w.W);
    const text = textOf(e);
    const found = await secretsIn(w);

    // The test sees what it means to: a value in every field the map removes, and in the tables it leaves out.
    const labels = new Set([...found.values()]);
    for (const [table, entry] of Object.entries(cascade)) {
      if ('skip' in entry.export) continue;
      for (const field of entry.export.never) {
        if (['heldOn'].includes(field)) continue; // an id: found below, by its key
        if (table === 'users') continue; // in a person's own export: checked there
        expect(
          [...labels].some((l) => l.startsWith(`${table}.${field}`)),
          `no value seeded for ${table}.${field}`,
        ).toBe(true);
      }
    }
    for (const table of ['mcpCodes', 'mcpTokens', 'siteConnections', 'ssoCodes', 'pairings'])
      expect(
        [...labels].some((l) => l.startsWith(`${table}.`)),
        `no secret seeded in ${table}`,
      ).toBe(true);
    expect(found.size).toBeGreaterThan(15);

    for (const [value, label] of found) expect(text.includes(value), `${label} is in the export`).toBe(false);
    // The one-time secrets the mutations handed back.
    for (const value of [w.key.key, w.pairing.code, w.room.display]) expect(text.includes(value)).toBe(false);

    // And no row has a field the map removes, whatever its value.
    for (const [table, d] of Object.entries(e.tables)) {
      const never = (cascade as Record<string, any>)[table].export.never as string[];
      for (const row of d.rows) for (const field of never) expect(field in row, `${table}.${field}`).toBe(false);
    }
    // Tables left out are not there at all.
    for (const [table, entry] of Object.entries(cascade))
      if ('skip' in entry.export) expect(e.tables[table]).toBeUndefined();
    // And the README of the plan says what was removed.
    expect(e.plan.removed.find((r: { table: string }) => r.table === 'apiKeys')?.fields).toEqual(['tokenHash', 'hint']);
    expect(e.plan.skipped.map((s: { table: string }) => s.table)).toContain('mcpTokens');
  });

  test('has nothing of another workspace, and none of anyone’s History', async () => {
    const w = await world();
    const e = await exportWorkspace(w.alice, w.W);
    const text = textOf(e);
    for (const word of [B, C, `${A}-HISTORY`, `${B}-HISTORY`]) expect(text.includes(word), word).toBe(false);
    expect(e.tables.historySessions).toBeUndefined();
    for (const table of HISTORY_EXPORT) expect(e.tables[table]).toBeUndefined();
    // Its own workspace is there, once.
    expect(e.tables.workspaces.rows.map((r) => r._id)).toEqual([w.W]);
  });

  test('is for owners and admins on every call, and an admin who is demoted is refused at the next page', async () => {
    const w = await world();
    // An admin can.
    const asDave = await exportWorkspace(w.dave, w.W);
    expect(asDave.tables.messages.rows.length).toBe(5);
    // Members, people outside, and people signed out cannot take any part of it.
    for (const [who, name] of [
      [w.mia, 'a member'],
      [w.bob, 'someone outside'],
      [w.t, 'nobody'],
    ] as const) {
      for (const call of [
        () => who.query(api.exports.plan, { workspaceId: w.W }),
        () => who.query(api.exports.page, { workspaceId: w.W, table: 'messages', cursor: null }),
        () => who.query(api.exports.fileLinks, { workspaceId: w.W, storageIds: [w.made.stored] }),
      ]) {
        const refused = await refusal(call());
        expect(refused?.code, name).toMatch(/forbidden|unauthenticated|unauthorized/);
      }
    }
    expect((await refusal(w.mia.query(api.exports.plan, { workspaceId: w.W })))?.message).toContain('owner or admin');
  });

  test('stops at the page after the exporter stops being an admin, and after they are removed', async () => {
    const w = await lightWorld(450);
    const first = await w.dave.query(api.exports.page, { workspaceId: w.W, table: 'messages', cursor: null });
    expect(first.cursor).not.toBeNull();
    await w.alice.mutation(api.members.setRole, { memberId: w.daveM, role: 'member' });
    const refused = await refusal(
      w.dave.query(api.exports.page, { workspaceId: w.W, table: 'messages', cursor: first.cursor }),
    );
    expect(refused?.code).toBe('forbidden');
    // Made an admin again, the same cursor works; removed, it does not.
    await w.alice.mutation(api.members.setRole, { memberId: w.daveM, role: 'admin' });
    expect(
      (await w.dave.query(api.exports.page, { workspaceId: w.W, table: 'messages', cursor: first.cursor })).rows.length,
    ).toBeGreaterThan(0);
    await w.alice.mutation(api.members.remove, { memberId: w.daveM });
    expect(
      (await refusal(w.dave.query(api.exports.page, { workspaceId: w.W, table: 'messages', cursor: first.cursor })))
        ?.code,
    ).toBe('forbidden');
  });

  test('cannot page another workspace, with its id or with a cursor made for another table or workspace', async () => {
    const w = await world();
    // Bob owns workspace B and has no place in A.
    expect(
      (await refusal(w.bob.query(api.exports.page, { workspaceId: w.W, table: 'messages', cursor: null })))?.code,
    ).toBe('forbidden');
    // Alice owns A and another workspace. A cursor from one is no use in the other, or on another table.
    const lightA = await lightWorld(450);
    const page = await lightA.alice.query(api.exports.page, { workspaceId: lightA.W, table: 'messages', cursor: null });
    expect(page.cursor).not.toBeNull();
    expect(
      (
        await refusal(
          lightA.alice.query(api.exports.page, { workspaceId: lightA.W2, table: 'messages', cursor: page.cursor }),
        )
      )?.code,
    ).toBe('bad_request');
    expect(
      (
        await refusal(
          lightA.alice.query(api.exports.page, { workspaceId: lightA.W, table: 'issues', cursor: page.cursor }),
        )
      )?.code,
    ).toBe('bad_request');
    expect(
      (
        await refusal(
          lightA.alice.query(api.exports.page, { workspaceId: lightA.W, table: 'messages', cursor: 'not a cursor' }),
        )
      )?.code,
    ).toBe('bad_request');
    // A cursor that is the right one for this table and workspace but whose position holds an object, not a value.
    const forged = JSON.parse(String(page.cursor));
    forged.pos[0][0] = { $gt: '' };
    expect(
      (
        await refusal(
          lightA.alice.query(api.exports.page, {
            workspaceId: lightA.W,
            table: 'messages',
            cursor: JSON.stringify(forged),
          }),
        )
      )?.code,
    ).toBe('bad_request');
    expect(
      (await refusal(lightA.alice.query(api.exports.page, { workspaceId: lightA.W, table: 'mcpTokens', cursor: null })))
        ?.code,
    ).toBe('bad_request');
    expect(
      (await refusal(lightA.alice.query(api.exports.page, { workspaceId: lightA.W, table: 'users', cursor: null })))
        ?.code,
    ).toBe('bad_request');
    // A table that belongs to a person's own export is not one of the workspace's.
    for (const table of HISTORY_EXPORT)
      expect(
        (await refusal(lightA.alice.query(api.exports.page, { workspaceId: lightA.W, table, cursor: null })))?.code,
        table,
      ).toBe('bad_request');
  });

  test('links a file only to someone who can open it, and not at all for a file of another workspace', async () => {
    const w = await world();
    const links = await w.alice.query(api.exports.fileLinks, {
      workspaceId: w.W,
      storageIds: [w.made.stored, w.made.issueFile, w.made.boardFile, w.made.otherFile],
    });
    const byId = new Map(links.map((l: { storageId: string; url: string | null }) => [l.storageId, l.url]));
    for (const id of [w.made.stored, w.made.issueFile, w.made.boardFile])
      expect(byId.get(id), id).toEqual(expect.stringContaining('http'));
    expect(byId.get(w.made.otherFile)).toBeNull();
    // Alice owns another workspace too: its export gets no link to a file of the first.
    const other = await w.alice.query(api.exports.fileLinks, { workspaceId: w.W3, storageIds: [w.made.stored] });
    expect(other[0].url).toBeNull();
    // At most 25 at a time.
    const many = Array.from({ length: 26 }, () => w.made.stored);
    expect((await refusal(w.alice.query(api.exports.fileLinks, { workspaceId: w.W, storageIds: many })))?.code).toBe(
      'bad_request',
    );
  });
});

/* ------------------------------------------------------------------ paging */

/** One workspace with an owner and an admin, and `n` messages in one channel, made in a single write. */
async function lightWorld(n: number) {
  const t = setup();
  const alice = await signIn(t, 'Alice');
  const dave = await signIn(t, 'Dave');
  const W = await alice.mutation(api.workspaces.create, { name: `Workspace ${A}` });
  const W2 = await alice.mutation(api.workspaces.create, { name: `Second ${C}` });
  const P = await alice.mutation(api.projects.create, { workspaceId: W, name: 'Alpha' });
  const channelId = await alice.mutation(api.channels.create, { workspaceId: W, projectId: P, name: 'alpha' });
  const daveM = await t.run(async (ctx) => {
    const user = (await ctx.db
      .query('users')
      .withIndex('by_email', (q) => q.eq('email', 'dave@example.com'))
      .unique())!;
    return await ctx.db.insert('members', {
      workspaceId: W,
      kind: 'human',
      userId: user._id,
      name: 'Dave',
      role: 'admin',
    });
  });
  const aliceM = (
    await t.run(
      async (ctx) =>
        await ctx.db
          .query('members')
          .withIndex('by_workspaceId_and_kind', (q) => q.eq('workspaceId', W).eq('kind', 'human'))
          .take(1),
    )
  )[0]._id;
  const made = await t.run(async (ctx) => {
    const out: Id<'messages'>[] = [];
    for (let i = 0; i < n; i++)
      out.push(
        await ctx.db.insert('messages', {
          workspaceId: W,
          channelId,
          authorId: aliceM,
          body: `Message ${i} ${A}`,
          kind: 'note',
          mentions: [],
        }),
      );
    return out;
  });
  return { t, alice, dave, W, W2, P, channelId, aliceM, daveM, made };
}

describe('paging', () => {
  test('a workspace export emits replies with a missing root as standalone messages (KOB-405)', async () => {
    const w = await lightWorld(2);
    const [gone, kept] = w.made;
    const reply = await w.alice.mutation(api.messages.send, {
      channelId: w.channelId, body: 'After the purge', parentId: gone,
    });
    const linked = await w.alice.mutation(api.messages.send, {
      channelId: w.channelId, body: 'Root still here', parentId: kept,
    });
    await w.t.run((ctx) => ctx.db.delete('messages', gone));
    const page = await w.alice.query(api.exports.page, { workspaceId: w.W, table: 'messages', cursor: null });
    expect(page.rows.find((row) => row._id === reply)).not.toHaveProperty('parentId');
    expect(page.rows.find((row) => row._id === linked)).toMatchObject({ parentId: kept });
  });

  test('a cursor resumes where a page stopped, whatever happens to the rows around it', async () => {
    const w = await lightWorld(2 * PAGE_ROWS + 50);
    const ask = (cursor: string | null) =>
      w.alice.query(api.exports.page, { workspaceId: w.W, table: 'messages', cursor }) as Promise<Page>;
    const first = await ask(null);
    expect(first.rows.length).toBe(PAGE_ROWS);
    expect(first.cursor).not.toBeNull();
    const seen = first.rows.map((r) => r._id as string);
    // The tab is reloaded: the saved cursor is all that is kept. Meanwhile the row it stopped at is deleted
    // and a new message is sent.
    await w.t.run(async (ctx) => {
      await ctx.db.delete('messages', seen[seen.length - 1] as Id<'messages'>);
    });
    const late = await w.alice.mutation(api.messages.send, { channelId: w.channelId, body: `Late ${A}` });
    const second = await ask(first.cursor);
    const third = second.cursor ? await ask(second.cursor) : null;
    const all = [...seen, ...second.rows.map((r) => r._id), ...(third?.rows.map((r) => r._id) ?? [])] as string[];
    expect(new Set(all).size, 'a row came twice').toBe(all.length);
    // Every message that was there and was not deleted came, and the late one too.
    const expected = [...w.made.filter((id) => id !== seen[seen.length - 1]), late] as string[];
    expect(all.filter((id) => id !== seen[seen.length - 1]).sort()).toEqual(expected.sort());
    // And in the order the app keeps them.
    expect(second.rows[0]._id).toBe(w.made[PAGE_ROWS]);
    expect((third ?? second).cursor).toBeNull();
  });

  test('walks tables that hang off a parent, and resumes in the middle of one', async () => {
    const w = await lightWorld(0);
    const { issues, activity } = await w.t.run(async (ctx) => {
      const issues: Id<'issues'>[] = [];
      const activity: Id<'issueActivity'>[] = [];
      for (let i = 0; i < 4; i++) {
        const issue = await ctx.db.insert('issues', {
          workspaceId: w.W,
          projectId: w.P,
          number: i + 1,
          title: `Issue ${i}`,
          status: 'todo',
          priority: 0,
          labels: [],
          creatorId: w.aliceM,
          rank: i,
        });
        issues.push(issue);
        for (let j = 0; j < 130; j++)
          activity.push(
            await ctx.db.insert('issueActivity', {
              issueId: issue,
              authorId: w.aliceM,
              kind: 'comment',
              body: `Comment ${i}.${j}`,
            }),
          );
      }
      return { issues, activity };
    });
    const ask = (cursor: string | null) =>
      w.alice.query(api.exports.page, { workspaceId: w.W, table: 'issueActivity', cursor }) as Promise<Page>;
    const pages: Page[] = [];
    let cursor: string | null = null;
    do {
      const page: Page = await ask(cursor);
      pages.push(page);
      cursor = page.cursor;
    } while (cursor);
    expect(pages.length).toBeGreaterThan(2);
    const all = pages.flatMap((p) => p.rows.map((r) => r._id as string));
    expect(new Set(all).size).toBe(all.length);
    expect(all.sort()).toEqual([...activity].sort());
    expect(issues.length).toBe(4);
    // The same walk from a cursor saved after the first page, asked again from scratch, gives the same rest.
    const again = await ask(pages[0].cursor);
    expect(again.rows.map((r) => r._id)).toEqual(pages[1].rows.map((r) => r._id));
  });

  test('stops a page when it holds enough bytes, and leaves out a row too large to send, saying so', async () => {
    const w = await lightWorld(0);
    const big = (n: number) => 'x'.repeat(n);
    const ids = await w.t.run(async (ctx) => {
      const out: Id<'messages'>[] = [];
      for (let i = 0; i < 3; i++)
        out.push(
          await ctx.db.insert('messages', {
            workspaceId: w.W,
            channelId: w.channelId,
            authorId: w.aliceM,
            body: big(PAGE_BYTES / 2 - 1000),
            kind: 'note',
            mentions: [],
          }),
        );
      return out;
    });
    const tooBig = await w.t.run(
      async (ctx) =>
        await ctx.db.insert('messages', {
          workspaceId: w.W,
          channelId: w.channelId,
          authorId: w.aliceM,
          body: big(1_600_000),
          kind: 'note',
          mentions: [],
        }),
    );
    const d = await drain((cursor) => w.alice.query(api.exports.page, { workspaceId: w.W, table: 'messages', cursor }));
    expect(d.pages).toBeGreaterThan(1);
    expect(idsOf(d)).toEqual([...ids].sort());
    expect(d.warnings.length).toBe(1);
    expect(d.warnings[0]).toContain(tooBig);
    expect(d.warnings[0]).toContain('too large');
    expect(JSON.stringify(d.rows).includes(tooBig)).toBe(false);
  });
});

/* ------------------------------------------------------------------ a person's own export */

describe('a personal export', () => {
  test('holds the person’s profile, memberships, History and what they wrote, and nobody else’s', async () => {
    const w = await world();
    const e = await exportPerson(w.alice);
    expect(Object.keys(e.tables).sort()).toEqual(
      [
        'users',
        'workspaces',
        'members',
        'messages',
        'issueActivity',
        'databaseComments',
        'boardComments',
        'historySessions',
        'historyMessages',
        'historyItems',
      ].sort(),
    );
    const text = textOf(e);
    // Their History, and only theirs.
    expect(text).toContain(`Session ${A}-HISTORY`);
    expect(text).toContain(`Decision ${A}-HISTORY`);
    expect(text).toContain(`Hello ${A}-HISTORY`);
    expect(text.includes(`${B}-HISTORY`)).toBe(false);
    expect(e.tables.historySessions.rows.every((r) => r.userId === w.ids.users.alice)).toBe(true);
    // Their profile without the sign-in handle.
    expect(e.tables.users.rows.length).toBe(1);
    expect(e.tables.users.rows[0].name).toBe('Alice');
    expect('tokenIdentifier' in e.tables.users.rows[0]).toBe(false);
    expect(text.includes('test|Alice')).toBe(false);
    // Their memberships: the three workspaces they own or are in, not Bob's.
    expect(e.tables.workspaces.rows.map((r) => r._id).sort()).toEqual([w.W, w.W3].sort());
    expect(e.tables.members.rows.every((m) => m.userId === w.ids.users.alice)).toBe(true);
    // What they wrote: their messages and comments, not Mia's or Bob's.
    expect(e.tables.messages.rows.every((m) => m.authorId === w.ids.aliceM)).toBe(true);
    expect(e.tables.messages.rows.length).toBe(3);
    expect(e.tables.issueActivity.rows.every((a) => a.kind === 'comment' && a.authorId === w.ids.aliceM)).toBe(true);
    expect(e.tables.issueActivity.rows.length).toBe(1);
    expect(e.tables.databaseComments.rows.every((c) => c.by === w.ids.aliceM)).toBe(true);
    expect(e.tables.databaseComments.rows.length).toBe(1);
    expect(e.tables.boardComments.rows.map((c) => c.body)).toEqual([`Alice on the card ${A}`]);
    for (const word of [B, 'Mia in', 'Mia commented', 'Mia on the row', 'Mia on the card']) expect(text.includes(word), word).toBe(false);
    // No file or Markdown: it is a list of what they wrote, not a copy of the workspace.
    for (const d of Object.values(e.tables)) {
      expect(d.files.size).toBe(0);
      expect(d.attachments.length).toBe(0);
    }
  });

  test('has no secret either', async () => {
    const w = await world();
    const text = textOf(await exportPerson(w.alice)) + textOf(await exportPerson(w.bob));
    const found = await secretsIn(w);
    for (const [value, label] of found) expect(text.includes(value), `${label} is in a personal export`).toBe(false);
    expect(found.has('test|Alice')).toBe(true);
  });

  test('is limited to what the person can still read: a project they lost, a workspace they left', async () => {
    const w = await world();
    const e = await exportPerson(w.mia);
    const text = textOf(e);
    // Mia wrote in two projects and lost the second: only the first is in her export.
    expect(text).toContain(`Mia in alpha ${A}`);
    expect(text.includes(`Mia in beta ${A}`)).toBe(false);
    expect(text).toContain(`Mia commented in alpha ${A}`);
    expect(text.includes(`Mia commented in beta ${A}`)).toBe(false);
    expect(text).toContain(`Mia on the row ${A}`);
    // Nothing of Alice's, though Mia can read it.
    expect(text.includes('Alice in alpha')).toBe(false);
    expect(text.includes('Alice commented')).toBe(false);
    // She has no History.
    expect(e.tables.historySessions.rows).toEqual([]);

    // Removed from the workspace, what she wrote there is not hers to export any more, and her memberships
    // no longer list it.
    await w.alice.mutation(api.members.remove, { memberId: w.ids.miaM });
    const after = await exportPerson(w.mia);
    expect(after.tables.messages.rows).toEqual([]);
    expect(after.tables.members.rows).toEqual([]);
    expect(after.tables.workspaces.rows).toEqual([]);
  });

  test('is for the signed-in person alone', async () => {
    const w = await world();
    expect((await refusal(w.t.query(api.exports.personalPlan, {})))?.code).toBe('unauthenticated');
    expect((await refusal(w.t.query(api.exports.personalPage, { table: 'messages', cursor: null })))?.code).toBe(
      'unauthenticated',
    );
    // Tables a person's export does not carry.
    for (const table of ['apiKeys', 'docs', 'runs', 'mcpTokens', 'nothing'])
      expect((await refusal(w.alice.query(api.exports.personalPage, { table, cursor: null })))?.code, table).toBe(
        'bad_request',
      );
    // A cursor from one person's export is no use to another's, nor on another table.
    const light = await lightWorld(PAGE_ROWS + 10);
    const page = await light.alice.query(api.exports.personalPage, { table: 'messages', cursor: null });
    expect(page.cursor).not.toBeNull();
    expect(
      (await refusal(light.dave.query(api.exports.personalPage, { table: 'messages', cursor: page.cursor })))?.code,
    ).toBe('bad_request');
    expect(
      (await refusal(light.alice.query(api.exports.personalPage, { table: 'issueActivity', cursor: page.cursor })))
        ?.code,
    ).toBe('bad_request');
    // And resumes for the person it was made for.
    const rest = await light.alice.query(api.exports.personalPage, { table: 'messages', cursor: page.cursor });
    expect(rest.rows.length).toBeGreaterThan(0);
  });
});

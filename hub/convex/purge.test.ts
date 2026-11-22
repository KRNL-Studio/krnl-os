// Deleting for good, on the real engine and a real Postgres. A small workspace is built with every kind
// of content in it, every row tagged with what it belongs to as it is made. Then each kind of root is
// purged, and the test checks, from the tags and not from the map under test:
//   - exactly the rows that belong to the root are gone, and nothing else;
//   - every other row is exactly as it was;
//   - no row left behind names a row that went, bar the pointers each test says it expects to remain;
//   - the files of what went are gone, and the files of what stayed are not;
//   - one log row says what kind of thing, which, who asked and how much, and nothing else.
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import postgres from 'postgres';
import { afterAll, describe, expect, test } from 'vitest';
import { api, internal } from './_generated/api';
import type { Id } from './_generated/dataModel';
import { PURGE_BATCH, refusalFor, type PurgeRoot } from './lib/purge';
import { setup, signIn } from '../tests/setup';
import { recordUpload } from '../server/engine/runtime';
import { appModules } from '../server/modules';

const sql = postgres(process.env.ATLAS_TEST_DATABASE_URL!, { max: 2, onnotice: () => {} });
afterAll(async () => {
  await sql.end();
});

type Stored = { tbl: string; doc: Record<string, any> };
/** Every row, without the scheduler's own. */
async function snapshot(schema: string) {
  const rows = (await sql.unsafe(
    `select id, tbl, doc from ${schema}.documents where tbl <> '_scheduled_functions'`,
  )) as unknown as (Stored & { id: string })[];
  return new Map(rows.map((r) => [r.id, { tbl: r.tbl, doc: r.doc }] as const));
}
const logs = async (schema: string) =>
  (await sql.unsafe(
    `select id, doc from ${schema}.documents where tbl = 'deletions' order by creation_time`,
  )) as unknown as { id: string; doc: Record<string, any> }[];

/** The string values of a row, with the field each sits under at the top. */
function* strings(value: unknown, field: string): Generator<[string, string]> {
  if (typeof value === 'string') yield [field, value];
  else if (Array.isArray(value)) for (const v of value) yield* strings(v, field);
  else if (value && typeof value === 'object') for (const v of Object.values(value)) yield* strings(v, field);
}

type Member = Id<'members'>;

/** Everything the tests need to find again. */
async function world() {
  const t = setup();
  const schema = t.schema;
  const owned = new Map<string, Set<string>>();
  const tag = (id: string, tags: string[]) => {
    for (const name of tags) {
      if (!owned.has(name)) owned.set(name, new Set());
      owned.get(name)!.add(id);
    }
  };
  const files = new Map<string, { store: 'postgres' | 'r2'; key: string }>();

  const rohit = await signIn(t, 'Rohit');
  const priya = await signIn(t, 'Priya');
  // Rohit's last workspace is the one made last, so purging it leaves that pointer to be noticed.
  const side = await rohit.mutation(api.workspaces.create, { name: 'Side' });
  const W = await rohit.mutation(api.workspaces.create, { name: 'KRNL' });
  const [rohitUser, priyaUser] = await t.run(async (ctx) => [
    (await ctx.db
      .query('users')
      .withIndex('by_email', (q) => q.eq('email', 'rohit@example.com'))
      .unique())!,
    (await ctx.db
      .query('users')
      .withIndex('by_email', (q) => q.eq('email', 'priya@example.com'))
      .unique())!,
  ]);
  const members = await t.run(async (ctx) => ({
    rohit: (await ctx.db
      .query('members')
      .withIndex('by_userId_and_workspaceId', (q) => q.eq('userId', rohitUser._id).eq('workspaceId', W))
      .unique())!._id,
    rohitSide: (await ctx.db
      .query('members')
      .withIndex('by_userId_and_workspaceId', (q) => q.eq('userId', rohitUser._id).eq('workspaceId', side))
      .unique())!._id,
    priya: await ctx.db.insert('members', {
      workspaceId: W,
      kind: 'human',
      userId: priyaUser._id,
      name: 'Priya',
      role: 'member',
    }),
    agent: await ctx.db.insert('members', {
      workspaceId: W,
      kind: 'agent',
      name: 'claude@rog',
      role: 'member',
      agent: {
        runtime: 'local',
        createdBy: (await ctx.db
          .query('members')
          .withIndex('by_userId_and_workspaceId', (q) => q.eq('userId', rohitUser._id).eq('workspaceId', W))
          .unique())!._id,
      },
    }),
  }));
  const me = members.rohit;
  // What workspaces.create made.
  const made = (await sql.unsafe(
    `select id, tbl from ${schema}.documents where tbl in ('workspaces', 'members', 'channels')`,
  )) as unknown as { id: string; tbl: string }[];
  for (const r of made) {
    const doc = (
      (await sql.unsafe(`select doc from ${schema}.documents where id = $1`, [r.id])) as unknown as { doc: any }[]
    )[0].doc;
    const ws = r.tbl === 'workspaces' ? r.id : doc.workspaceId;
    tag(r.id, [ws === W ? 'ws:W' : 'ws:Side']);
  }
  tag(members.priya, ['ws:W']);
  tag(members.agent, ['ws:W']);
  tag(rohitUser._id, ['user:rohit']);
  tag(priyaUser._id, ['user:priya']);

  /** A stored file with real bytes (or, for R2, the note a delete leaves in the blob ledger). */
  const file = async (
    workspaceId: Id<'workspaces'>,
    owner: Member,
    store: 'postgres' | 'r2',
    tags: string[],
    bytes = 'file bytes',
  ) => {
    const key = `${store}-${Math.random().toString(36).slice(2)}`;
    const path = key;
    if (store === 'postgres')
      await sql.unsafe(
        `insert into ${schema}.files (id, content, content_type, size) values ($1, $2, 'image/png', $3)`,
        [key, Buffer.from(bytes), bytes.length],
      );
    const id = await t.withEngine(() => recordUpload({
      path,
      store,
      key,
      workspaceId,
      owner,
      size: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('base64'),
      contentType: 'image/png',
    }));
    files.set(id, { store, key });
    tag(id, tags);
    return id as Id<'_storage'>;
  };

  const now = Date.now();
  const perms = { chat: 'edit', issues: 'edit', docs: 'edit', boards: 'edit', agents: 'view' } as const;
  const keys = await t.run(async (ctx) => {
    const insert = async (table: string, fields: Record<string, unknown>, ...tags: string[]) => {
      const id = await ctx.db.insert(table as never, fields as never);
      tag(id, tags);
      return id as any;
    };
    const key1 = await insert(
      'apiKeys',
      { workspaceId: W, label: 'rog', tokenHash: 'th1', hint: 'abcd', perms, createdBy: me, revoked: false },
      'ws:W',
    );
    await insert('runRefusals', { workspaceId: W, deviceKeyId: key1, starterId: me, notifiedAt: now }, 'ws:W');
    await insert(
      'pairings',
      { workspaceId: W, label: 'laptop', perms, codeHash: 'ch1', expiresAt: now + 1000, createdBy: me },
      'ws:W',
    );
    await insert(
      'agentStatus',
      { memberId: members.agent, workspaceId: W, doing: 'reading', runner: false, lastSeen: now },
      'ws:W',
    );
    await insert(
      'agentSessions',
      {
        workspaceId: W,
        agentId: members.agent,
        deviceKeyId: key1,
        ownerId: me,
        conversation: 'thread:x',
        audience: 'a',
        sessionId: 's1',
        cwd: '/',
        lastRunAt: now,
        turns: 1,
      },
      'ws:W',
    );
    await insert(
      'githubInstallations',
      { workspaceId: W, installationId: 77, account: 'krnl', accountType: 'Organization', addedBy: me },
      'ws:W',
    );
    // A log row from an earlier purge inside this workspace goes with it.
    await insert(
      'deletions',
      { kind: 'doc', rootId: 'older', workspaceId: W, startedAt: now, finishedAt: now, rows: 3, files: 0, bytes: 0 },
      'ws:W',
    );
    // Connections: Rohit's in two workspaces, Priya's in one. The client registration belongs to none.
    await ctx.db.insert('mcpClients', {
      clientId: 'client-1',
      name: 'Claude',
      redirectUris: ['https://x.example/cb'],
      createdAt: now,
    });
    await ctx.db.insert('githubDeliveries', { deliveryId: 'delivery-1', at: now });
    const grants: [string, Member, Id<'users'>, string[]][] = [
      ['W-rohit', me, rohitUser._id, ['ws:W', 'user:rohit']],
      ['Side-rohit', members.rohitSide, rohitUser._id, ['ws:Side', 'user:rohit']],
      ['W-priya', members.priya, priyaUser._id, ['ws:W', 'user:priya']],
    ];
    for (const [name, memberId, userId, tags] of grants) {
      const workspaceId = name.startsWith('Side') ? side : W;
      const grant = await insert(
        'mcpGrants',
        { clientId: 'client-1', userId, memberId, workspaceId, scope: 'read', resource: 'r', createdAt: now },
        ...tags,
      );
      await insert(
        'mcpCodes',
        {
          codeHash: `code-${name}`,
          grantId: grant,
          clientId: 'client-1',
          redirectUri: 'https://x.example/cb',
          resource: 'r',
          challenge: 'c',
          expiresAt: now + 1000,
        },
        ...tags,
      );
      await insert(
        'mcpTokens',
        { tokenHash: `token-${name}`, grantId: grant, kind: 'access', expiresAt: now + 1000, family: `family-${name}` },
        ...tags,
      );
    }
    // History is a person's own, in no workspace.
    for (const [user, name] of [
      [rohitUser._id, 'rohit'],
      [priyaUser._id, 'priya'],
    ] as const) {
      for (const n of [1, 2]) {
        const session = await insert(
          'historySessions',
          {
            userId: user,
            source: 'claude',
            sourceId: `${name}-${n}`,
            title: 'private',
            project: 'p',
            startedAt: now,
            endedAt: now + n,
            messageCount: 2,
          },
          `user:${name}`,
        );
        await insert(
          'historyNodes',
          {
            userId: user,
            sessionId: session,
            title: 'private',
            project: 'p',
            source: 'claude',
            endedAt: now + n,
            messages: 2,
          },
          `user:${name}`,
        );
        for (const seq of [0, 1])
          await insert(
            'historyMessages',
            {
              userId: user,
              sessionId: session,
              seq,
              role: seq ? 'assistant' : 'user',
              at: now,
              text: 'private words',
              project: 'p',
              source: 'claude',
            },
            `user:${name}`,
          );
        await insert(
          'historyItems',
          {
            userId: user,
            sessionId: session,
            type: 'decision',
            seq: 0,
            text: 'private decision',
            project: 'p',
            at: now,
          },
          `user:${name}`,
        );
      }
    }
    return { key1 };
  });
  // Bytes nothing claims: uploaded to the workspace and never attached.
  await file(W, me, 'postgres', ['ws:W'], 'unattached');

  /** One workspace-level or project-level set of content, each family tagged for its own purge. */
  const set = async (label: string, project?: { id: Id<'projects'>; name: string }) => {
    const p = project?.id;
    const base = project ? ['ws:W', `project:${label}`] : ['ws:W'];
    const family = (name: string) => `${name}:${label}`;
    // Files first: they are made with their own connection, and the rows below claim them.
    const shared = await file(W, me, 'postgres', [...base, family('shared')], 'shared bytes');
    const f = {
      doc: await file(W, me, 'postgres', [...base, family('doc')], 'doc bytes'),
      child: await file(W, me, 'postgres', [...base, family('doc')], 'child bytes'),
      rowPage: await file(W, me, 'postgres', [...base, family('database')], 'row page bytes'),
      board: await file(W, me, 'r2', [...base, family('board')], 'board bytes'),
      board2: await file(W, me, 'postgres', base, 'other board bytes'),
      issue: await file(W, me, 'postgres', [...base, family('issue')], 'issue bytes'),
    };
    const out: Record<string, any> = { label, files: f, shared };

    // Docs go through the API: the page row, its editor text in the component, and its first revision.
    const D = await rohit.mutation(api.docs.create, { workspaceId: W, projectId: p, title: `Plan ${label}` });
    const C = await rohit.mutation(api.docs.create, {
      workspaceId: W,
      projectId: p,
      parentId: D,
      title: `Child ${label}`,
    });
    await t.finishAllScheduledFunctions(() => {});
    for (const id of [D, C]) {
      tag(id, [...base, family('doc')]);
      const revisions = (await sql.unsafe(
        `select id from ${schema}.documents where tbl = 'docRevisions' and doc->>'docId' = $1`,
        [id],
      )) as unknown as { id: string }[];
      for (const r of revisions) tag(r.id, [...base, family('doc')]);
      const editor = (await sql.unsafe(
        `select id from ${schema}.documents where tbl like 'prosemirrorSync/%' and doc->>'id' = $1`,
        [id],
      )) as unknown as { id: string }[];
      for (const r of editor) tag(r.id, [...base, family('doc')]);
    }
    out.D = D;
    out.C = C;

    await t.run(async (ctx) => {
      const insert = async (table: string, fields: Record<string, unknown>, ...tags: string[]) => {
        const id = await ctx.db.insert(table as never, fields as never);
        tag(id, tags);
        return id as any;
      };
      const ws = { workspaceId: W };
      const inProject = p ? { projectId: p } : {};
      const authored = { createdBy: me, updatedBy: me, updatedAt: now, archived: false };
      const folder = p ? await insert('folders', { ...ws, projectId: p, name: 'Specs', order: 1 }, ...base) : undefined;
      out.folder = folder;

      // Chat: a thread with two replies, another root, an inbox item for each, and runs.
      const channel = await insert(
        'channels',
        { ...ws, ...inProject, folderId: folder, name: `build-${label}` },
        ...base,
        family('channel'),
      );
      const root = await insert(
        'messages',
        { ...ws, channelId: channel, authorId: me, body: 'Thread root', kind: 'note', mentions: [], replyCount: 2 },
        ...base,
        family('channel'),
        family('message'),
      );
      // Each reply is another person's own, so each has its own tag: purging the root takes none of them.
      const replies = [];
      for (const [n, body] of ['First reply', 'Second reply'].entries())
        replies.push(
          await insert(
            'messages',
            { ...ws, channelId: channel, parentId: root, authorId: members.priya, body, kind: 'note', mentions: [] },
            ...base,
            family('channel'),
            family(`reply${n + 1}`),
          ),
        );
      await insert(
        'notifications',
        { ...ws, recipientId: me, kind: 'reply', title: 'First reply', messageId: replies[0], channelId: channel },
        ...base,
        family('channel'),
        family('reply1'),
      );
      const other = await insert(
        'messages',
        { ...ws, channelId: channel, authorId: me, body: 'A separate line', kind: 'note', mentions: [] },
        ...base,
        family('channel'),
      );
      const threadRun = await insert(
        'runs',
        {
          ...ws,
          ...inProject,
          agentId: members.agent,
          requestedBy: me,
          prompt: 'private prompt',
          channelId: channel,
          threadId: root,
          status: 'done',
          expiresAt: now,
        },
        ...base,
        family('channel'),
        family('message'),
      );
      await insert(
        'runs',
        {
          ...ws,
          ...inProject,
          agentId: members.agent,
          requestedBy: me,
          prompt: 'another private prompt',
          channelId: channel,
          status: 'done',
          expiresAt: now,
        },
        ...base,
        family('channel'),
      );
      await insert(
        'notifications',
        {
          ...ws,
          recipientId: members.priya,
          kind: 'mention',
          title: 'Thread root',
          messageId: root,
          channelId: channel,
        },
        ...base,
        family('channel'),
        family('message'),
      );
      await insert(
        'notifications',
        { ...ws, recipientId: me, kind: 'reply', title: 'Reply', channelId: channel },
        ...base,
        family('channel'),
      );
      await insert(
        'notifications',
        { ...ws, recipientId: me, kind: 'mention', title: 'Separate', messageId: other },
        ...base,
        family('channel'),
      );
      await insert(
        'notifications',
        { ...ws, recipientId: me, kind: 'run', title: 'Done', runId: threadRun, channelId: channel },
        ...base,
        family('channel'),
        family('message'),
      );
      Object.assign(out, { channel, root, replies, other });

      // Access to a project, and a way into it.
      if (p) {
        await insert(
          'roomCodes',
          {
            ...ws,
            projectId: p,
            code: `CODE${label.toUpperCase()}`,
            display: `CODE-${label}`,
            role: 'guest',
            perms,
            createdBy: me,
            uses: 0,
            revoked: false,
          },
          ...base,
        );
        await insert('grants', { ...ws, projectId: p, memberId: members.priya, perms }, ...base);
      } else {
        await insert(
          'roomCodes',
          { ...ws, code: 'CODEWS', display: 'CODE-WS', role: 'member', perms, createdBy: me, uses: 0, revoked: false },
          ...base,
        );
        await insert('grants', { ...ws, memberId: members.priya, perms }, ...base);
      }

      // Issues belong to a project: descriptions, activity, a picture, a pin on a site, a pull request, a run.
      if (p) {
        const issue = await insert(
          'issues',
          {
            ...ws,
            projectId: p,
            folderId: folder,
            number: 1,
            title: `Fix login ${label}`,
            description: 'private text',
            status: 'todo',
            priority: 3,
            creatorId: me,
            labels: [],
            rank: 1,
          },
          ...base,
          family('issue'),
        );
        await insert(
          'issueDescriptions',
          { issueId: issue, revision: 1, description: 'older private text', authorId: me },
          ...base,
          family('issue'),
        );
        await insert(
          'issueActivity',
          { issueId: issue, authorId: me, kind: 'comment', body: 'a private comment' },
          ...base,
          family('issue'),
        );
        await insert(
          'issueMedia',
          {
            ...ws,
            issueId: issue,
            storageId: f.issue,
            createdBy: me,
            name: 'shot.png',
            contentType: 'image/png',
            size: 11,
            role: 'page',
          },
          ...base,
          family('issue'),
        );
        const site = await insert(
          'sites',
          { ...ws, projectId: p, name: 'Marketing', origins: ['https://a.example'], createdBy: me },
          ...base,
        );
        await insert(
          'siteConnections',
          {
            ...ws,
            siteId: site,
            memberId: me,
            origin: 'https://a.example',
            tokenHash: `site-${label}`,
            expiresAt: now + 1000,
          },
          ...base,
        );
        await insert(
          'pins',
          {
            ...ws,
            projectId: p,
            siteId: site,
            issueId: issue,
            createdBy: me,
            origin: 'https://a.example',
            route: '/',
            url: 'https://a.example/',
            target: { tag: 'div', css: ['div'], rect: { x: 0, y: 0, w: 1, h: 1 }, point: { x: 0, y: 0 } },
            page: { title: 'Home', viewport: { w: 1, h: 1, dpr: 1 }, scrollY: 0, userAgent: 'test' },
            evidence: { console: [], network: [], steps: [] },
          },
          ...base,
          family('issue'),
        );
        await insert(
          'githubRepos',
          {
            ...ws,
            projectId: p,
            installationId: 77,
            repoId: 500 + label.length,
            fullName: 'krnl/app',
            defaultBranch: 'main',
            private: false,
            automation: false,
            addedBy: me,
          },
          ...base,
        );
        await insert(
          'githubLinks',
          {
            ...ws,
            projectId: p,
            issueId: issue,
            repoId: 500 + label.length,
            repo: 'krnl/app',
            kind: 'pull',
            number: 1,
            title: 'Fix',
            url: 'https://github.com/krnl/app/pull/1',
            at: now,
          },
          ...base,
          family('issue'),
        );
        await insert(
          'changelogEntries',
          {
            ...ws,
            projectId: p,
            repoId: 500 + label.length,
            repo: 'krnl/app',
            releaseId: 900 + label.length,
            tag: 'v1',
            name: 'One',
            notes: 'notes',
            url: 'https://github.com/krnl/app/releases/1',
            prerelease: false,
            publishedAt: now,
            issueIds: [issue],
          },
          ...base,
        );
        await insert(
          'runs',
          {
            ...ws,
            projectId: p,
            agentId: members.agent,
            requestedBy: me,
            prompt: 'issue prompt',
            issueId: issue,
            status: 'done',
            expiresAt: now,
          },
          ...base,
          family('issue'),
        );
        await insert(
          'notifications',
          { ...ws, recipientId: members.priya, kind: 'assigned', title: 'Fix login', issueId: issue },
          ...base,
          family('issue'),
        );
        // A chat line about the issue, in the channel: it stays when the issue goes.
        await insert(
          'messages',
          {
            ...ws,
            channelId: channel,
            authorId: me,
            body: 'See the issue',
            kind: 'system',
            mentions: [],
            issueId: issue,
          },
          ...base,
          family('channel'),
        );
        out.issue = issue;
      }

      // The docs the API made get their revisions and edits, links, files and an inbox item. K is another
      // page that points at the plan and is replaced by it, and shares one of its files.
      const K = await insert(
        'docs',
        { ...ws, ...inProject, title: 'Related', markdown: '', ...authored, supersededBy: D },
        ...base,
      );
      for (const revision of [2, 3])
        await insert(
          'docRevisions',
          { ...ws, docId: D, revision, markdown: `r${revision}`, createdBy: me, createdAt: now },
          ...base,
          family('doc'),
        );
      await insert('docEdits', { ...ws, docId: D, memberId: me, fromVersion: 1 }, ...base, family('doc'));
      await insert('docLinks', { ...ws, fromId: D, toId: C }, ...base, family('doc'));
      await insert('docLinks', { ...ws, fromId: K, toId: D }, ...base, family('doc'));
      await insert(
        'docMedia',
        { ...ws, docId: D, storageId: f.doc, createdBy: me, name: 'a.png', contentType: 'image/png', size: 9 },
        ...base,
        family('doc'),
      );
      await insert(
        'docMedia',
        {
          ...ws,
          docId: C,
          storageId: f.child,
          createdBy: me,
          name: 'b.png',
          contentType: 'image/png',
          size: 11,
          removedAt: now,
        },
        ...base,
        family('doc'),
      );
      await insert(
        'docMedia',
        { ...ws, docId: D, storageId: shared, createdBy: me, name: 'shared.png', contentType: 'image/png', size: 12 },
        ...base,
        family('doc'),
        family('shared'),
      );
      await insert(
        'docMedia',
        { ...ws, docId: K, storageId: shared, createdBy: me, name: 'shared.png', contentType: 'image/png', size: 12 },
        ...base,
        family('shared'),
      );
      await insert(
        'notifications',
        { ...ws, recipientId: members.priya, kind: 'comment', title: 'Plan', docId: D },
        ...base,
        family('doc'),
      );
      out.K = K;

      // A database: rows (one with a page of its own), a relation, a comment, a view, a form, a template
      // with a page, a pending change, and the history of its edits.
      const property = { id: 'p1', name: 'Name', type: 'title' } as const;
      const database = await insert(
        'databases',
        {
          ...ws,
          ...inProject,
          folderId: folder,
          name: `Tasks ${label}`,
          description: '',
          properties: [property],
          rowCount: 2,
          nextSequence: 3,
          createdBy: me,
          archived: false,
        },
        ...base,
        family('database'),
      );
      const rowFields = (n: number) => ({
        ...ws,
        databaseId: database,
        values: { p1: `Row ${n}` },
        order: n,
        createdBy: me,
        editedBy: me,
        editedAt: now,
        archived: false,
        sequence: n,
        searchText: `Row ${n}`,
      });
      const row1 = await insert('databaseRows', rowFields(1), ...base, family('database'));
      const row2 = await insert('databaseRows', rowFields(2), ...base, family('database'));
      const rowPage = await insert(
        'docs',
        { ...ws, ...inProject, databaseRowId: row1, title: 'Row 1', markdown: 'page', ...authored },
        ...base,
        family('database'),
      );
      await ctx.db.patch('databaseRows', row1, { pageId: rowPage });
      await insert(
        'docRevisions',
        { ...ws, docId: rowPage, revision: 1, markdown: 'page', createdBy: me, createdAt: now },
        ...base,
        family('database'),
      );
      await insert(
        'docMedia',
        {
          ...ws,
          docId: rowPage,
          storageId: f.rowPage,
          createdBy: me,
          name: 'c.png',
          contentType: 'image/png',
          size: 14,
        },
        ...base,
        family('database'),
      );
      await insert(
        'notifications',
        { ...ws, recipientId: me, kind: 'comment', title: 'New response', docId: rowPage },
        ...base,
        family('database'),
      );
      await insert(
        'databaseComments',
        { ...ws, databaseId: database, rowId: row2, body: 'a private note', by: me },
        ...base,
        family('database'),
      );
      await insert(
        'databaseRelationEdges',
        { sourceId: row1, propertyId: 'p2', targetId: row2, databaseId: database },
        ...base,
        family('database'),
      );
      await insert(
        'databaseViews',
        { ...ws, databaseId: database, name: 'All', type: 'table', config: {}, order: 0 },
        ...base,
        family('database'),
      );
      const templatePage = await insert(
        'docs',
        { ...ws, ...inProject, title: 'Template', markdown: '', ...authored },
        ...base,
        family('database'),
      );
      const template = await insert(
        'databaseTemplates',
        { ...ws, databaseId: database, name: 'Bug', values: {}, order: 0, pageId: templatePage },
        ...base,
        family('database'),
      );
      await ctx.db.patch('docs', templatePage, { databaseTemplateId: template });
      await insert(
        'databaseForms',
        {
          ...ws,
          databaseId: database,
          name: 'Report',
          fields: [],
          defaults: {},
          thankYou: 'Thanks',
          enabled: true,
          actorId: me,
        },
        ...base,
        family('database'),
      );
      await insert(
        'databaseConfirmations',
        {
          ...ws,
          databaseId: database,
          by: me,
          signature: 'sig',
          targets: [],
          totalMatched: 0,
          cursor: null,
          batchId: 'b1',
          expiresAt: now + 1000,
        },
        ...base,
        family('database'),
      );
      await insert(
        'databaseChanges',
        {
          ...ws,
          databaseId: database,
          rowId: row1,
          propertyId: 'p1',
          before: 'a',
          after: 'b',
          by: me,
          at: now,
          batchId: 'batch-1',
        },
        ...base,
        family('database'),
      );
      // Another database in the same place, with a row that relates to one of this one's, and a change that
      // was made in this one. Its rows and history are its own; the relation to a row that goes is not.
      const database2 = await insert(
        'databases',
        {
          ...ws,
          ...inProject,
          name: `Other ${label}`,
          description: '',
          properties: [property],
          rowCount: 1,
          nextSequence: 2,
          createdBy: me,
          archived: false,
        },
        ...base,
      );
      const otherRow = await insert('databaseRows', { ...rowFields(1), databaseId: database2 }, ...base);
      await insert(
        'databaseRelationEdges',
        { sourceId: otherRow, propertyId: 'p2', targetId: row1, databaseId: database2 },
        ...base,
        family('database'),
      );
      await insert(
        'databaseChanges',
        {
          ...ws,
          databaseId: database2,
          rowId: otherRow,
          propertyId: 'p1',
          before: 'a',
          after: 'b',
          by: me,
          at: now,
          batchId: 'batch-2',
          undoDatabaseId: database,
        },
        ...base,
      );
      Object.assign(out, { database, row1, row2, database2 });

      // A board with two edits and a picture, and another board that stays.
      const board = await insert(
        'boards',
        {
          ...ws,
          ...inProject,
          folderId: folder,
          name: `Flow ${label}`,
          theme: 'light',
          board: '{}',
          snapshotAt: 0,
          createdBy: me,
          updatedBy: me,
          updatedAt: now,
          archived: false,
        },
        ...base,
        family('board'),
      );
      for (const hid of ['h1', 'h2'])
        await insert(
          'boardOps',
          { boardId: board, hid, by: me, label: 'edit', op: '{}', inv: '{}' },
          ...base,
          family('board'),
        );
      await insert('boardMedia', { boardId: board, name: 'abc.png', storageId: f.board }, ...base, family('board'));
      const board2 = await insert(
        'boards',
        {
          ...ws,
          ...inProject,
          name: `Kept ${label}`,
          theme: 'light',
          board: '{}',
          snapshotAt: 0,
          createdBy: me,
          updatedBy: me,
          updatedAt: now,
          archived: false,
        },
        ...base,
      );
      await insert('boardOps', { boardId: board2, hid: 'h1', by: me, label: 'edit', op: '{}', inv: '{}' }, ...base);
      await insert('boardMedia', { boardId: board2, name: 'def.png', storageId: f.board2 }, ...base);
      Object.assign(out, { board, board2 });
    });
    return out;
  };

  const project = async (label: string, name: string, key: string) =>
    await t.run(async (ctx) => {
      const id = await ctx.db.insert('projects', {
        workspaceId: W,
        name,
        key,
        color: '#000',
        status: 'active',
        nextIssueNumber: 2,
        order: label === 'p1' ? 1 : 2,
      });
      tag(id, ['ws:W', `project:${label}`]);
      return id;
    });
  const p1 = await project('p1', 'Alpha', 'ALP');
  const p2 = await project('p2', 'Beta', 'BET');
  const sets = {
    p1: await set('p1', { id: p1, name: 'Alpha' }),
    p2: await set('p2', { id: p2, name: 'Beta' }),
    ws: await set('ws'),
  };

  // Every row that names the workspace has been tagged as in it, so the tags are complete.
  const rows = await snapshot(schema);
  const untagged = [...rows]
    .filter(([id, r]) => r.doc.workspaceId === W && !owned.get('ws:W')?.has(id))
    .map(([id, r]) => `${r.tbl}/${id}`);
  expect(untagged, 'rows in the workspace that the test did not tag').toEqual([]);

  return { t, schema, owned, files, W, side, p1, p2, sets, members, rohit, priya, rohitUser, priyaUser, keys };
}
type World = Awaited<ReturnType<typeof world>>;

/** Purge a root to the end, and check the tags against what went. */
async function purgeAndCheck(
  w: World,
  root: PurgeRoot,
  tagName: string,
  expectedLeft: string[],
  by?: Member | Id<'users'>,
  /** Rows outside the root that change, such as a reply’s thread root or an ambiguous file. */
  changes: string[] = [],
) {
  const before = await snapshot(w.schema);
  const expected = w.owned.get(tagName)!;
  expect(expected.size, `nothing is tagged ${tagName}`).toBeGreaterThan(0);
  const first = await w.t.mutation(internal.deletions.start, { root, by });
  await w.t.finishAllScheduledFunctions(() => {});
  const after = await snapshot(w.schema);

  // Exactly what belongs to the root went.
  const named = (ids: Iterable<string>) => [...ids].map((id) => `${before.get(id)?.tbl}/${id}`).sort();
  const gone = [...before.keys()].filter((id) => !after.has(id));
  expect(named(gone)).toEqual(named(expected));

  // Everything else is exactly as it was. The only new row is the log of this purge.
  const added = [...after].filter(([id]) => !before.has(id));
  expect(added.map(([, row]) => row.tbl)).toEqual(['deletions']);
  for (const [id, row] of after)
    if (before.has(id) && !changes.includes(id))
      expect(isDeepStrictEqual(row.doc, before.get(id)!.doc), `${row.tbl}/${id} changed`).toBe(true);

  // No row left names one that went, except the pointers this root is expected to leave.
  const goneIds = new Set(gone);
  const left = new Set<string>();
  for (const [id, row] of after)
    if (before.has(id))
      for (const [field, value] of Object.entries(row.doc))
        for (const [top, text] of strings(value, field)) if (goneIds.has(text)) left.add(`${row.tbl}.${top}`);
  expect([...left].sort()).toEqual([...expectedLeft].sort());

  // Files: the bytes of what went are gone; the bytes of what stayed are there.
  let rows = 0;
  let fileCount = 0;
  let bytes = 0;
  for (const id of gone) {
    const tbl = before.get(id)!.tbl;
    if (tbl === '_storage') {
      fileCount++;
      bytes += Number(before.get(id)!.doc.size);
    } else if (!tbl.startsWith('prosemirrorSync/')) rows++;
  }
  const notes = (await sql.unsafe(`select object_key, action from ${w.schema}.file_blobs`)) as unknown as {
    object_key: string;
    action: string;
  }[];
  const present = new Set(
    ((await sql.unsafe(`select id from ${w.schema}.files`)) as unknown as { id: string }[]).map((r) => r.id),
  );
  for (const [id, { store, key }] of w.files) {
    const removed = goneIds.has(id);
    if (store === 'postgres') expect(present.has(key), `bytes of ${id}`).toBe(!removed);
    else
      expect(
        notes.some((n) => n.object_key === key && n.action === 'delete'),
        `ledger note for ${id}`,
      ).toBe(removed);
  }

  // One log row says what was deleted, and nothing about it.
  const logged = (await logs(w.schema)).filter((l) => l.doc.rootId === root.id);
  expect(logged).toHaveLength(1);
  const { doc } = logged[0];
  expect(Object.keys(doc).sort()).toEqual(
    ['bytes', 'files', 'finishedAt', 'kind', 'rootId', 'rows', 'startedAt', 'workspaceId', 'by']
      .filter((k) => k in doc)
      .sort(),
  );
  expect(doc).toMatchObject({ kind: root.kind, rootId: root.id, rows, files: fileCount, bytes });
  expect(doc.finishedAt).toBeGreaterThanOrEqual(doc.startedAt);
  expect(doc.by).toBe(by);
  expect(first.deletionId).toBe(logged[0].id);
  return { before, after, gone: goneIds, log: doc };
}

/** A purge that is refused: it throws, and nothing at all changes, not even a log row. */
async function refused(w: World, root: PurgeRoot, why: RegExp) {
  const before = await snapshot(w.schema);
  const logsBefore = await logs(w.schema);
  await expect(w.t.mutation(internal.deletions.start, { root })).rejects.toThrow(why);
  await w.t.finishAllScheduledFunctions(() => {});
  const after = await snapshot(w.schema);
  expect([...after.keys()].sort()).toEqual([...before.keys()].sort());
  for (const [id, row] of after)
    expect(isDeepStrictEqual(row.doc, before.get(id)!.doc), `${row.tbl}/${id} changed`).toBe(true);
  expect((await logs(w.schema)).length).toBe(logsBefore.length);
}

describe('purging each kind of root', () => {
  test('a doc takes its child pages, revisions, edits, links, files and inbox items, and its editor text', async () => {
    const w = await world();
    const s = w.sets.p1;
    const { before, after, log } = await purgeAndCheck(
      w,
      { kind: 'doc', id: s.D },
      'doc:p1',
      ['docs.supersededBy'],
      w.members.rohit,
      [s.shared],
    );
    expect(log.workspaceId).toBe(w.W);
    // The editor text was really there to go: two pages' worth.
    const editor = [...w.owned.get('doc:p1')!].filter((id) => before.get(id)?.tbl.startsWith('prosemirrorSync/'));
    expect(editor.length).toBeGreaterThanOrEqual(2);
    // The remaining claim keeps the bytes but gains no access.
    expect(after.get(s.shared)?.doc).toEqual({ ...before.get(s.shared)?.doc, ambiguousClaims: true });
    const stays = await sql.unsafe(`select 1 from ${w.schema}.documents where id = $1`, [s.shared]);
    expect(stays).toHaveLength(1);
  });

  test('a database takes its rows, row pages, comments, relations, views, forms, templates, confirmations and changes', async () => {
    const w = await world();
    const s = w.sets.p1;
    await purgeAndCheck(
      w,
      { kind: 'database', id: s.database },
      'database:p1',
      ['databaseChanges.undoDatabaseId'],
      w.members.rohit,
    );
  });

  test('a board takes its edits and its pictures', async () => {
    const w = await world();
    await purgeAndCheck(w, { kind: 'board', id: w.sets.p1.board }, 'board:p1', [], w.members.rohit);
  });

  test('a channel takes every message, thread, run and inbox item in it', async () => {
    const w = await world();
    await purgeAndCheck(w, { kind: 'channel', id: w.sets.p1.channel }, 'channel:p1', [], w.members.rohit);
  });

  test('a reply on its own can be purged, and the root and the other reply stay, the root counting one fewer', async () => {
    const w = await world();
    const s = w.sets.p1;
    const root = (await snapshot(w.schema)).get(s.root)!.doc;
    const { after } = await purgeAndCheck(w, { kind: 'message', id: s.replies[0] }, 'reply1:p1', [], w.members.rohit, [
      s.root,
    ]);
    expect(after.has(s.root) && after.has(s.replies[1])).toBe(true);
    expect(after.get(s.root)!.doc).toEqual({ ...root, replyCount: (root.replyCount as number) - 1 });
  });

  test('a message with replies is refused, and nothing changes', async () => {
    const w = await world();
    await refused(w, { kind: 'message', id: w.sets.p1.root }, /This message has replies/);
  });

  test('a message takes its inbox items and the runs of its thread once its last reply has gone', async () => {
    const w = await world();
    const s = w.sets.p1;
    await purgeAndCheck(w, { kind: 'message', id: s.replies[0] }, 'reply1:p1', [], w.members.rohit, [s.root]);
    // One reply is still there.
    await refused(w, { kind: 'message', id: s.root }, /This message has replies/);
    await purgeAndCheck(w, { kind: 'message', id: s.replies[1] }, 'reply2:p1', [], w.members.rohit, [s.root]);
    // A hand-off reporting in a different thread keeps its inherited quota.
    await w.t.run(async (ctx) => {
      const forwarded = await ctx.db.query('runs')
        .withIndex('by_threadId', (q) => q.eq('threadId', w.sets.p2.root)).first();
      await ctx.db.patch('runs', forwarded!._id, { threadQuotaId: s.root });
    });
    const { after } = await purgeAndCheck(
      w, { kind: 'message', id: s.root }, 'message:p1', ['runs.threadQuotaId'], w.members.rohit,
    );
    // The rest of the channel is as it was.
    expect(after.has(s.channel) && after.has(s.other)).toBe(true);
  });

  test('an issue takes its descriptions, activity, picture, pin, pull request link, runs and inbox items', async () => {
    const w = await world();
    // Family activity stays with the issue it was written on.
    await w.t.run(async (ctx) => {
      const activity = await ctx.db.query('issueActivity')
        .withIndex('by_issueId', (q) => q.eq('issueId', w.sets.p2.issue)).first();
      await ctx.db.patch('issueActivity', activity!._id, {
        kind: 'change', body: 'removed sub-issue KRNL-1', relatedIssueId: w.sets.p1.issue,
      });
    });
    // The site the pin was on, the repository, and the release that finished the issue stay.
    await purgeAndCheck(
      w,
      { kind: 'issue', id: w.sets.p1.issue },
      'issue:p1',
      ['messages.issueId', 'changelogEntries.issueIds', 'issueActivity.relatedIssueId'],
      w.members.rohit,
    );
  });

  test('a project takes everything filed in it, and a second project in the same workspace is untouched', async () => {
    const w = await world();
    const { after } = await purgeAndCheck(w, { kind: 'project', id: w.p1 }, 'project:p1', [], w.members.rohit);
    // The other project, and the workspace-level content, are all still there.
    for (const label of ['p2', 'ws']) {
      const s = w.sets[label as 'p2' | 'ws'];
      for (const id of [s.channel, s.root, s.D, s.C, s.database, s.board])
        expect(after.has(id), `${label} ${id}`).toBe(true);
    }
    expect(after.has(w.p2)).toBe(true);
    expect(after.has((w.sets.p2 as any).issue)).toBe(true);
  });

  test('a workspace takes every row that names it and every child of one, and no other workspace is touched', async () => {
    const w = await world();
    const { after, log } = await purgeAndCheck(
      w,
      { kind: 'workspace', id: w.W },
      'ws:W',
      ['users.lastWorkspaceId'],
      w.rohitUser._id,
    );
    expect([...after.values()].filter((r) => r.doc.workspaceId === w.W)).toEqual([]);
    // Its own log goes with it; the row for the purge itself names no workspace, and stays.
    expect(log.workspaceId).toBeUndefined();
    expect((await logs(w.schema)).map((l) => l.doc.rootId)).toEqual([w.W]);
    // The other workspace, the people, their History and the global tables are all there.
    expect(after.has(w.side)).toBe(true);
    expect(after.has(w.rohitUser._id) && after.has(w.priyaUser._id)).toBe(true);
  });

  test('an account takes its History and its connections, and keeps what it wrote in shared workspaces', async () => {
    const w = await world();
    const { after } = await purgeAndCheck(
      w,
      { kind: 'user', id: w.rohitUser._id },
      'user:rohit',
      ['members.userId', 'workspaces.createdBy'],
      w.rohitUser._id,
    );
    // Priya's History and connection are there, and Rohit's member rows are kept for the account step to anonymise.
    expect(after.has(w.members.rohit) && after.has(w.members.rohitSide)).toBe(true);
    expect(
      [...after.values()].filter((r) => r.tbl === 'historySessions' && r.doc.userId === w.priyaUser._id),
    ).toHaveLength(2);
  });
});

describe('a live run beneath the root', () => {
  /** A run put in a state, filed under only the one thing it names, so it is found through the map. */
  const run = (
    w: World,
    status: 'queued' | 'running',
    under: { issueId?: Id<'issues'>; threadId?: Id<'messages'> },
    ...tags: string[]
  ) =>
    w.t.run(async (ctx) => {
      const id = await ctx.db.insert('runs', {
        workspaceId: w.W,
        agentId: w.members.agent,
        requestedBy: w.members.rohit,
        prompt: 'live',
        status,
        expiresAt: Date.now() + 1000,
        ...under,
      });
      for (const tag of tags) w.owned.get(tag)!.add(id);
      return id;
    });

  test('a purge is refused while a run is live beneath the root, and goes ahead once it has ended', async () => {
    const w = await world();
    const { p1, p2 } = w.sets;
    const queued = await run(w, 'queued', { threadId: p1.other }, 'ws:W', 'project:p1');
    const running = await run(w, 'running', { issueId: p1.issue }, 'ws:W', 'project:p1');
    // A run in the other project does not count against this one.
    await run(w, 'running', { issueId: p2.issue }, 'ws:W', 'project:p2');

    await refused(w, { kind: 'issue', id: p1.issue }, /Stop the runs on this first \(1 running or queued\)/);
    await refused(w, { kind: 'message', id: p1.other }, /Stop the runs on this first \(1 running or queued\)/);
    await refused(w, { kind: 'channel', id: p1.channel }, /Stop the runs on this first \(1 running or queued\)/);
    await refused(w, { kind: 'project', id: w.p1 }, /Stop the runs on this first \(2 running or queued\)/);
    await refused(w, { kind: 'workspace', id: w.W }, /Stop the runs on this first \(3 running or queued\)/);

    // No run is beneath a doc, a database, a board or an account, so a live run elsewhere does not stop them.
    for (const root of [
      { kind: 'doc', id: p1.D },
      { kind: 'database', id: p1.database },
      { kind: 'board', id: p1.board },
      { kind: 'user', id: w.rohitUser._id },
    ] as PurgeRoot[])
      expect(await w.t.run((ctx) => refusalFor(ctx, root)), root.kind).toBeNull();

    // Once they have ended, the project goes, and the other project's live run stays.
    await w.t.run(async (ctx) => {
      for (const id of [queued, running]) await ctx.db.patch('runs', id, { status: 'done' });
    });
    const { after } = await purgeAndCheck(w, { kind: 'project', id: w.p1 }, 'project:p1', [], w.members.rohit);
    expect([...after.values()].filter((r) => r.tbl === 'runs' && r.doc.status === 'running')).toHaveLength(1);
  });
});

describe('the walk', () => {
  /** A doc with a lot beneath it: revisions, and media with files that cost two to remove. */
  async function heavy(revisions: number, media: number) {
    const t = setup();
    const owner = await signIn(t, 'Rohit');
    const workspaceId = await owner.mutation(api.workspaces.create, { name: 'KRNL' });
    const docId = await owner.mutation(api.docs.create, { workspaceId, title: 'Big' });
    await t.finishAllScheduledFunctions(() => {});
    const me = (
      await t.run(
        async (ctx) =>
          (await ctx.db
            .query('members')
            .withIndex('by_workspaceId_and_kind', (q) => q.eq('workspaceId', workspaceId))
            .first())!,
      )
    )._id;
    await t.run(async (ctx) => {
      for (let revision = 10; revision < 10 + revisions; revision++)
        await ctx.db.insert('docRevisions', {
          workspaceId,
          docId,
          revision,
          markdown: `r${revision}`,
          createdBy: me,
          createdAt: Date.now(),
        });
    });
    for (let n = 0; n < media; n++) {
      const key = `heavy-${n}-${Math.random().toString(36).slice(2)}`;
      await sql.unsafe(
        `insert into ${t.schema}.files (id, content, content_type, size) values ($1, 'x', 'image/png', 1)`,
        [key],
      );
      const storageId = await t.withEngine(() => recordUpload({
        path: key,
        store: 'postgres',
        key,
        workspaceId,
        owner: me,
        size: 1,
        sha256: 'x',
        contentType: 'image/png',
      }));
      await t.run((ctx) =>
        ctx.db.insert('docMedia', {
          workspaceId,
          docId,
          storageId: storageId as Id<'_storage'>,
          createdBy: me,
          name: `m${n}`,
          contentType: 'image/png',
          size: 1,
        }),
      );
    }
    return { t, docId, workspaceId };
  }

  // Seeding 1,250 rows and files takes 15 s here and longer on a busy machine; the batch size is what is checked (KOB-131).
  test('a call removes at most 500 rows and files, then schedules the next until nothing is left', async () => {
    const { t, docId, workspaceId } = await heavy(1100, 150);
    const first = await t.mutation(internal.deletions.start, { root: { kind: 'doc', id: docId } });
    expect(first.done).toBe(false);
    expect(first.removed.rows + first.removed.files).toBeLessThanOrEqual(PURGE_BATCH);
    expect(first.removed.rows + first.removed.files).toBeGreaterThan(400);
    await t.finishAllScheduledFunctions(() => {});

    const log = (await logs(t.schema))[0].doc;
    // The doc, 1101 revisions (the first came with the page), 150 media rows and their 150 files.
    expect(log).toMatchObject({
      kind: 'doc',
      rootId: docId,
      workspaceId,
      rows: 1 + 1101 + 150,
      files: 150,
      bytes: 150,
    });
    expect(log.finishedAt).toBeDefined();
    const steps = (await sql.unsafe(
      `select doc->>'name' as name, doc->'state'->>'kind' as state from ${t.schema}.documents where tbl = '_scheduled_functions' and doc->>'name' like 'deletions:%'`,
    )) as unknown as { name: string; state: string }[];
    expect(steps.every((s) => s.state === 'success')).toBe(true);
    // Every call is full but the last: 1402 units is three calls, so two were scheduled by the first and the second.
    expect(steps.filter((s) => s.name === 'deletions:step')).toHaveLength(
      Math.ceil((1 + 1101 + 150 + 150) / PURGE_BATCH) - 1,
    );
    const left = await sql.unsafe(
      `select 1 from ${t.schema}.documents where tbl in ('docs', 'docRevisions', 'docMedia', '_storage') and doc->>'workspaceId' = $1 and tbl <> 'x' and (id = $2 or doc->>'docId' = $2 or tbl = '_storage')`,
      [workspaceId, docId],
    );
    expect(left).toHaveLength(0);
    expect(await sql.unsafe(`select 1 from ${t.schema}.files`)).toHaveLength(0);
  }, 120_000);

  test('a purge that starts again after its root went still removes what was left beneath it', async () => {
    const w = await world();
    const issue = w.sets.p1.issue as Id<'issues'>;
    // The row went and its children did not, as after a purge cut short.
    await w.t.run((ctx) => ctx.db.delete('issues', issue));
    w.owned.get('issue:p1')!.delete(issue);
    await purgeAndCheck(w, { kind: 'issue', id: issue }, 'issue:p1', [], w.members.rohit);
  });

  test('nothing public reaches it', async () => {
    // The same check /api/rpc makes: a function is callable from outside only if it is public.
    const module = await appModules.deletions();
    expect(Object.keys(module).sort()).toEqual(['start', 'step', 'sweep']);
    const flag = (fn: unknown) => !!(fn as { isPublic?: boolean }).isPublic;
    expect(flag((await appModules.users()).me), 'the check tells a public function apart').toBe(true);
    for (const name of ['start', 'step', 'sweep']) expect(flag(module[name]), name).toBe(false);
  });
});

import { afterEach, expect, test, vi } from 'vitest';
import { api, internal } from './_generated/api';
import { setup, signIn } from '../tests/setup';

afterEach(() => vi.restoreAllMocks());
async function fixture() {
  const t = setup();
  const owner = await signIn(t, 'Owner');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Secret workspace' });
  const databaseId = await owner.mutation(api.databases.create, {
    workspaceId,
    name: 'Private pipeline',
    properties: [
      { id: 'title', name: 'Name', type: 'title' },
      { id: 'email', name: 'Email', type: 'email' },
      {
        id: 'status',
        name: 'Status',
        type: 'select',
        settings: { options: [{ id: 'new', name: 'New', color: 'blue' }] },
      },
    ],
  });
  const formId = await owner.mutation(api.databaseForms.save, {
    databaseId,
    name: 'Contact us',
    fields: [
      { propertyId: 'title', label: 'Your name', help: 'Tell us your name', required: true },
      { propertyId: 'email', label: 'Email address', help: '', required: true },
    ],
    defaults: { status: 'new' },
    thankYou: 'We will be in touch.',
  });
  const form = async () => (await owner.query(api.databaseForms.list, { databaseId }))[0];
  const publish = async () => {
    await owner.mutation(api.databaseForms.publish, { databaseId, formId, enabled: true });
    return (await form()).token!;
  };
  const post = (token: string, body: unknown, ip = '192.0.2.1', contentType = 'application/json') =>
    t.withClient(ip).fetch(`/api/forms/${token}`, {
      method: 'POST',
      headers: { 'content-type': contentType },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });
  const count = async () => (await owner.query(api.databases.get, { databaseId })).database.rowCount;
  return { t, owner, workspaceId, databaseId, formId, form, publish, post, count };
}
test('public forms start off, expose only questions, create attributed rows with templates and notify watchers', async () => {
  const { t, owner, databaseId, form, publish, post, count } = await fixture();
  expect((await form()).enabled).toBe(false);
  const templateId = await owner.mutation(api.databaseTemplates.save, {
    databaseId,
    name: 'Inbound',
    values: { title: 'Preset title' },
  });
  await owner.mutation(api.databaseTemplates.configure, { databaseId, defaultId: templateId });
  await owner.mutation(api.databaseForms.watch, { databaseId, watching: true });
  const token = await publish();
  const html = await (await t.fetch(`/api/forms/${token}`)).text();
  expect(html).toContain('Your name');
  expect(html).toContain('aria-describedby');
  for (const hidden of ['Private pipeline', 'Secret workspace', 'Status', databaseId])
    expect(html).not.toContain(hidden);
  expect((await post(token, { title: 'Acme', email: 'lead@example.com' })).status).toBe(200);
  expect(await count()).toBe(1);
  const row = (await owner.query(api.databases.view, { databaseId, request: {} })).rows[0];
  expect(row.values).toMatchObject({ title: 'Acme', status: 'new' });
  expect(row.pageId).toBeTruthy();
  expect((await t.run((ctx) => ctx.db.get('members', row.createdBy as never)))!.name).toBe('Form: Contact us');
  expect(
    (await owner.query(api.databases.history, { databaseId, rowId: row._id as never })).page.every(
      (c) => c.author === 'Form: Contact us',
    ),
  ).toBe(true);
  expect((await owner.query(api.databases.history, { databaseId, rowId: row._id as never })).page).toMatchObject([
    { kind: 'created', propertyId: '__created' },
  ]);
  expect((await owner.query(api.inbox.list, { workspaceId: row.workspaceId as never }))[0].n.title).toBe(
    'New response to Contact us',
  );
});
test('the honeypot is the only silent success; malformed, oversized and unknown submissions are visible errors', async () => {
  const { publish, post, count } = await fixture();
  const token = await publish();
  const thanks = await (await post(token, { title: 'Bot', email: 'ok@example.com', _atlas_contact: 'bot' })).text();
  expect(thanks).toContain('We will be in touch.');
  expect(await (await post(token, { title: 'No', email: 'bad', _atlas_contact: 'bot' })).text()).toBe(thanks);
  for (const [input, status, notice] of [
    [[], 400, 'could not read your submission'],
    [null, 400, 'could not read your submission'],
    ['{bad', 400, 'could not read your submission'],
    ['x'.repeat(70_000), 400, 'could not read your submission'],
    [{ title: 'Big', email: 'ok@example.com', notes: 'x'.repeat(300_000) }, 413, 'too long to submit'],
    [{ title: 'Unknown', email: 'ok@example.com', status: 'new' }, 503, 'could not save your response'],
  ] as const) {
    const reply = await post(token, input);
    expect(reply.status).toBe(status);
    const html = await reply.text();
    expect(html.toLowerCase()).toContain(notice);
    expect(html).not.toContain('We will be in touch.');
  }
  expect(await count()).toBe(0);
});
test('visible validation errors preserve answers, link errors, hide database details and allow correction', async () => {
  const { t, owner, databaseId, formId, publish, post, count } = await fixture();
  await owner.mutation(api.databases.properties, {
    databaseId,
    properties: [
      { id: 'title', name: 'Private name', type: 'title' },
      { id: 'email', name: 'Private email', type: 'email' },
      { id: 'phone', name: 'Private phone', type: 'phone' },
      { id: 'number', name: 'Private budget', type: 'number', settings: { min: 10, max: 100 } },
      {
        id: 'status',
        name: 'Private status',
        type: 'select',
        settings: { options: [{ id: 'new', name: 'New', color: 'blue' }] },
      },
      { id: 'notes', name: 'Private notes', type: 'text' },
      {
        id: 'multiple',
        name: 'Private interests',
        type: 'multi_select',
        settings: { options: [{ id: 'live', name: 'Live', color: 'blue' }] },
      },
      { id: 'checkbox', name: 'Private opt in', type: 'checkbox' },
    ],
  });
  await owner.mutation(api.databaseForms.save, {
    databaseId,
    formId,
    name: 'Contact us',
    fields: ['title', 'email', 'phone', 'number', 'status', 'notes', 'multiple', 'checkbox'].map((propertyId) => ({
      propertyId,
      label: `Question ${propertyId}`,
      help: propertyId === 'phone' ? 'Include your country code' : '',
      required: propertyId === 'email',
    })),
    defaults: {},
    thankYou: 'Thanks!',
    redirect: 'https://example.com/thanks',
  });
  const token = await publish();
  const answers = {
    title: 'A & B',
    email: 'bad',
    phone: 'call me',
    number: '101',
    status: 'removed',
    notes: '</textarea><script>alert(1)</script>',
    multiple: ['live', 'removed'],
    checkbox: true,
  };
  await owner.mutation(api.databaseForms.watch, { databaseId, watching: true });
  const reply = await post(token, answers);
  expect(reply.status).toBe(422);
  expect(reply.headers.get('location')).toBeNull();
  const html = await reply.text();
  expect(html).toContain('Please check the marked answers');
  expect(html.match(/aria-invalid="true"/g)).toHaveLength(5);
  expect(html).toContain('aria-describedby="f2-help f2-error"');
  expect(html).toContain('<p id="f2-error"');
  for (const answer of [
    'A &amp; B',
    'value="call me"',
    'value="101"',
    'value="removed" selected disabled',
    'value="live" selected',
    'checked',
    '&lt;/textarea&gt;&lt;script&gt;',
  ])
    expect(html).toContain(answer);
  for (const hidden of ['Private', databaseId, 'Secret workspace', '<script>', 'Private pipeline'])
    expect(html).not.toContain(hidden);
  expect(await count()).toBe(0);
  const workspaceId = (await owner.query(api.databases.get, { databaseId })).database.workspaceId;
  expect(await owner.query(api.inbox.list, { workspaceId })).toHaveLength(0);
  const missing = await post(token, { title: 'Kept answer' });
  expect(missing.status).toBe(422);
  expect(await missing.text()).toContain('Please answer this question.');
  const encoded = new URLSearchParams({
    title: 'Kept',
    email: 'ok@example.com',
    phone: 'bad',
    number: '12',
    status: 'new',
    checkbox: 'true',
    _atlas_contact: '',
  });
  encoded.append('multiple', 'live');
  encoded.append('multiple', 'removed');
  const urlencoded = await post(token, encoded.toString(), '192.0.2.2', 'application/x-www-form-urlencoded');
  expect(urlencoded.status).toBe(422);
  expect(await urlencoded.text()).toContain('value="live" selected');
  expect(await count()).toBe(0);
  expect(
    (
      await post(token, {
        ...answers,
        email: 'ok@example.com',
        phone: '+1 202 555 0123',
        number: '100',
        status: 'new',
        multiple: ['live'],
      })
    ).status,
  ).toBe(303);
  expect(await count()).toBe(1);
  expect(await owner.query(api.inbox.list, { workspaceId })).toHaveLength(1);
  expect((await owner.query(api.databases.view, { databaseId, request: {} })).rows[0].values).toMatchObject({
    title: answers.title,
    number: 100,
    phone: '+1 202 555 0123',
    multiple: ['live'],
    checkbox: true,
    notes: answers.notes,
  });
  // The limit check takes precedence over otherwise recoverable field errors, and says so.
  for (let i = 0; i < 10; i++) await post(token, { email: 'bad' }, '192.0.2.3');
  const limited = await post(token, { email: 'bad', title: 'Kept on limit' }, '192.0.2.3');
  expect(limited.status).toBe(429);
  expect(await limited.text()).toContain('Kept on limit');
  expect(await count()).toBe(1);
  expect((await t.fetch(`/api/forms/${token}`)).status).toBe(200);
});
test('an option removed after loading the form is retained with current choices on retry', async () => {
  const { t, owner, databaseId, formId, post, publish, count } = await fixture();
  await owner.mutation(api.databaseForms.save, {
    databaseId,
    formId,
    name: 'Contact',
    fields: [{ propertyId: 'status', label: 'Interest', help: '', required: true }],
    defaults: {},
    thankYou: 'Thanks',
  });
  const token = await publish();
  expect(await (await t.fetch(`/api/forms/${token}`)).text()).toContain('value="new"');
  const database = (await owner.query(api.databases.get, { databaseId })).database;
  await owner.mutation(api.databases.properties, {
    databaseId,
    properties: database.properties.map((p) =>
      p.id === 'status'
        ? { ...p, settings: { options: [{ id: 'current', name: 'Current choice', color: 'blue' }] } }
        : p,
    ),
  });
  const rejected = await post(token, 'status=new&_atlas_contact=', '192.0.2.4', 'application/x-www-form-urlencoded');
  expect(rejected.status).toBe(422);
  const html = await rejected.text();
  expect(html).toContain('value="new" selected disabled');
  expect(html).toContain('value="current"');
  expect(await count()).toBe(0);
  expect(
    (await post(token, 'status=current&_atlas_contact=', '192.0.2.4', 'application/x-www-form-urlencoded')).status,
  ).toBe(200);
  expect(await count()).toBe(1);
});
test('persistent per-IP and per-form limits refuse excess submissions visibly and keep the answers', async () => {
  const { t, publish, post, count } = await fixture();
  const token = await publish();
  vi.spyOn(Date, 'now').mockReturnValue(Date.now());
  for (let i = 0; i < 10; i++)
    expect((await post(token, { title: `Lead ${i}`, email: 'ok@example.com' })).status).toBe(200);
  const refused = await post(token, { title: 'Lead 10', email: 'ok@example.com' });
  expect(refused.status).toBe(429);
  const html = await refused.text();
  expect(html).toContain('Too many submissions');
  expect(html).toContain('value="Lead 10"');
  expect(await count()).toBe(10);
  for (let i = 0; i < 89; i++)
    expect(await t.withClient(`198.18.0.${i}`).mutation(internal.databaseForms.attempt, { token })).toBe('ok');
  expect(await t.withClient('198.18.1.1').mutation(internal.databaseForms.attempt, { token })).toBe('limited');
});
test('a form disabled while a submission is in flight saves nothing and says so', async () => {
  const { t, owner, databaseId, formId, publish, post, count } = await fixture();
  const token = await publish();
  await owner.mutation(api.databaseForms.publish, { databaseId, formId, enabled: false });
  expect(await t.withClient('198.18.1.2').mutation(internal.databaseForms.attempt, { token })).toBe('unavailable');
  await expect(
    t.mutation(internal.databaseForms.submit, { token, values: { title: 'Late', email: 'ok@example.com' } }),
  ).rejects.toThrow();
  expect((await post(token, { title: 'Late', email: 'ok@example.com' })).status).toBe(404);
  expect(await count()).toBe(0);
});
test('a full database shows a retryable error with the answers kept, never the thank-you page', async () => {
  const { t, databaseId, publish, post, count } = await fixture();
  const token = await publish();
  await t.run((ctx) => ctx.db.patch('databases', databaseId, { rowCount: 50_000 }));
  const failed = await post(token, { title: 'Kept for retry', email: 'ok@example.com' });
  expect(failed.status).toBe(503);
  const html = await failed.text();
  expect(html).toContain('We could not save your response');
  expect(html).toContain('value="Kept for retry"');
  expect(html).not.toContain('We will be in touch.');
  expect(await count()).toBe(50_000);
  await t.run((ctx) => ctx.db.patch('databases', databaseId, { rowCount: 0 }));
  expect((await post(token, { title: 'Kept for retry', email: 'ok@example.com' })).status).toBe(200);
  expect(await count()).toBe(1);
});
test('disabled, regenerated and deleted links stop immediately; redirects are validated', async () => {
  const { t, owner, databaseId, formId, form, publish, post, count } = await fixture();
  const token = await publish();
  await owner.mutation(api.databaseForms.publish, { databaseId, formId, enabled: false });
  expect((await post(token, { title: 'No', email: 'ok@example.com' })).status).toBe(404);
  await owner.mutation(api.databaseForms.publish, { databaseId, formId, enabled: true, regenerate: true });
  expect((await t.fetch(`/api/forms/${token}`)).status).toBe(404);
  const current = (await form()).token!;
  await owner.mutation(api.databaseForms.save, {
    databaseId,
    formId,
    name: 'Contact us',
    fields: (await form()).fields,
    defaults: { status: 'new' },
    thankYou: 'Thanks',
    redirect: 'https://example.com/thanks',
  });
  expect((await post(current, { title: 'Yes', email: 'ok@example.com' })).headers.get('location')).toBe(
    'https://example.com/thanks',
  );
  await expect(
    owner.mutation(api.databaseForms.save, {
      databaseId,
      formId,
      name: 'Bad',
      fields: [],
      defaults: {},
      thankYou: '',
      redirect: 'javascript:alert(1)',
    }),
  ).rejects.toThrow();
  await owner.mutation(api.databaseForms.remove, { databaseId, formId });
  expect((await t.fetch(`/api/forms/${current}`)).status).toBe(404);
  expect(await count()).toBe(1);
});
test('all form writes enforce Docs access, database IDs and human-only publication', async () => {
  const { t, owner, workspaceId, databaseId, formId, form } = await fixture();
  const stranger = await signIn(t, 'Stranger');
  const viewer = await signIn(t, 'Viewer');
  const agent = await signIn(t, 'Agent');
  const key = await owner.mutation(api.keys.create, { workspaceId, label: 'Form publisher test' });
  await t.run(async (ctx) => {
    for (const [name, kind, role] of [
      ['Viewer', 'human', 'member'],
      ['Agent', 'agent', 'owner'],
    ] as const) {
      const user = await ctx.db
        .query('users')
        .withIndex('by_tokenIdentifier', (q) => q.eq('tokenIdentifier', `test|${name}`))
        .unique();
      const ownerId = (await ctx.db.get('apiKeys', key.id))!.createdBy;
      const memberId = await ctx.db.insert('members', {
        workspaceId,
        userId: user!._id,
        name,
        kind,
        role,
        ...(kind === 'agent' ? { agent: { runtime: 'local', createdBy: ownerId, keyId: key.id } } : {}),
      });
      await ctx.db.insert('grants', {
        workspaceId,
        memberId,
        perms: {
          docs: kind === 'agent' ? 'edit' : 'view',
          chat: 'none',
          issues: 'none',
          boards: 'none',
          agents: 'none',
        },
      });
    }
  });
  for (const actor of [stranger, viewer])
    for (const [ref, args] of [
      [api.databaseForms.save, { name: 'Denied', fields: [], defaults: {}, thankYou: '' }],
      [api.databaseForms.publish, { formId, enabled: true }],
      [api.databaseForms.remove, { formId }],
    ] as const)
      await expect(actor.mutation(ref, { databaseId, ...args } as never)).rejects.toThrow();
  await expect(stranger.query(api.databaseForms.list, { databaseId })).rejects.toThrow();
  await expect(stranger.mutation(api.databaseForms.watch, { databaseId, watching: true })).rejects.toThrow();
  await viewer.mutation(api.databaseForms.watch, { databaseId, watching: true });
  expect(await viewer.query(api.databaseForms.watching, { databaseId })).toBe(true);
  await expect(agent.mutation(api.databaseForms.publish, { databaseId, formId, enabled: true })).rejects.toThrow(
    /Only a person/,
  );
  const other = await owner.mutation(api.databases.create, { workspaceId, name: 'Other' });
  await expect(
    owner.mutation(api.databaseForms.publish, { databaseId: other, formId, enabled: true }),
  ).rejects.toThrow();
  expect((await form()).enabled).toBe(false);
});
test('public form revokes with publisher access and never leaks hidden defaults or unsafe labels', async () => {
  const { t, owner, databaseId, formId, publish, form, workspaceId } = await fixture();
  const token = await publish();
  const original = await form();
  await owner.mutation(api.databaseForms.save, {
    databaseId,
    formId,
    name: '<Contact>',
    fields: original.fields.map((f) => ({ ...f, label: '<script> text' })),
    defaults: original.defaults,
    thankYou: 'Thanks',
  });
  const page = await t.fetch(`/api/forms/${token}`);
  expect(page.headers.get('content-security-policy')).toContain("default-src 'none'");
  expect(page.headers.get('x-content-type-options')).toBe('nosniff');
  expect(page.headers.get('permissions-policy')).toContain('camera=()');
  expect(page.headers.get('strict-transport-security')).toContain('includeSubDomains');
  const html = await page.text();
  expect(html).toContain('&lt;script&gt; text');
  expect(html).not.toContain('<script>');
  const projectId = await owner.mutation(api.projects.create, { workspaceId, name: 'Sales' });
  const folderId = await owner.mutation(api.folders.create, { projectId, name: 'Private' });
  await t.run((ctx) => ctx.db.patch('databases', databaseId, { projectId, folderId }));
  const publisher = await t.run((ctx) =>
    ctx.db
      .query('members')
      .withIndex('by_workspaceId_and_kind', (q) => q.eq('workspaceId', workspaceId).eq('kind', 'human'))
      .unique(),
  );
  await t.run((ctx) => ctx.db.patch('members', publisher!._id, { removed: true }));
  expect((await t.fetch(`/api/forms/${token}`)).status).toBe(404);
});

import { createHash } from 'node:crypto';
import { afterEach, expect, test, vi } from 'vitest';
import { api, internal } from './_generated/api';
import { setup, signIn } from '../tests/setup';
import { validEmail } from './lib/databaseValues';
import { formLimiter } from './databaseFormLimits';
import { FORM_BODY_LIMIT } from '../shared/databaseFormHtml';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});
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
test('legacy form submissions ignore extra answer keys and the rendered form makes room for its encoding', async () => {
  const { t, owner, databaseId, formId, publish, post, count } = await fixture();
  const ids = ['one', 'two'];
  await owner.mutation(api.databases.properties, { databaseId, properties: [
    { id: 'title', name: 'Name', type: 'title' }, ...ids.map((id) => ({ id, name: id, type: 'text' as const })),
  ] });
  await owner.mutation(api.databaseForms.save, { databaseId, formId, name: 'Lengths', fields: ['title', ...ids].map((id) => ({ propertyId: id, label: id, required: true, help: '' })), defaults: {}, thankYou: 'Thanks' });
  const token = await publish();
  const kind = 'application/x-www-form-urlencoded';
  const legacy = new URLSearchParams({ title: 'Old', 'answer.title': 'Ignored', one: '€'.repeat(14_000), two: '€'.repeat(14_000) });
  legacy.set('ignored', 'x'.repeat(FORM_BODY_LIMIT - legacy.toString().length - '&ignored='.length));
  expect(legacy.toString().length).toBe(FORM_BODY_LIMIT);
  expect((await post(token, legacy.toString(), '192.0.2.1', kind)).status).toBe(200);
  const html = await (await t.fetch(`/api/forms/${token}`)).text();
  const action = /action="\/api\/forms\/([^"]+)"/.exec(html)![1];
  const encoded = new URLSearchParams([['answer.title', 'New'], ['answer.one', legacy.get('one')!], ['answer.two', legacy.get('two')!], ['ignored', legacy.get('ignored')! + 'x'.repeat(30)]]).toString();
  expect(encoded.length).toBeGreaterThan(FORM_BODY_LIMIT);
  expect((await post(action, encoded, '192.0.2.2', kind)).status).toBe(200);
  expect(await count()).toBe(2);
});

// Refresh the Rust ingress fixture with vitest -u after changing the hosted form response.
test('hosted public form responses match the member ingress fixtures', async () => {
  vi.stubEnv('TURNSTILE_SITE_KEY', '');
  vi.stubEnv('TURNSTILE_SECRET_KEY', '');
  const { t, owner, databaseId, formId, form, publish, post, count } = await fixture();
  const token = await publish();
  const valid = { title: 'Acme', email: 'ok@example.com' };
  const page = await t.withClient('192.0.2.1').fetch(`/api/forms/${token}`);
  const submit = await post(token, valid);
  const validation = await post(token, { title: 'Keep <this>', email: 'bad' });
  const { name, fields, defaults, thankYou } = await form();
  await owner.mutation(api.databaseForms.save, {
    databaseId, formId, name, fields, defaults, thankYou, redirect: 'https://example.com/thanks',
  });
  const redirect = await post(token, valid);
  const cases = { page, submit, validation, redirect };
  const headers = [
    'content-type', 'cache-control', 'content-security-policy', 'referrer-policy', 'x-content-type-options',
    'permissions-policy', 'strict-transport-security', 'location',
  ];
  const actual = Object.fromEntries(await Promise.all(Object.entries(cases).map(async ([name, answer]) => [
    name,
    {
      status: answer.status,
      headers: Object.fromEntries(headers.map((header) => [header, answer.headers.get(header)])),
      htmlSha256: createHash('sha256').update((await answer.text()).replaceAll(token, '{token}')).digest('hex'),
    },
  ])));
  await expect(JSON.stringify(actual, null, 2) + '\n').toMatchFileSnapshot('./databaseForms.tunnel-fixture.json');
  expect(await count()).toBe(2);
});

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
  const [notice] = await owner.query(api.inbox.list, { workspaceId: row.workspaceId as never });
  expect(notice.n.title).toBe('New response to Contact us');
  expect(notice.n.kind).toBe('form_response');
});
test('responses to one form are one row in the inbox, and the badge counts it once', async () => {
  const { owner, workspaceId, formId, databaseId, publish, post } = await fixture();
  await owner.mutation(api.databaseForms.watch, { databaseId, watching: true });
  const token = await publish();
  for (const name of ['Acme', 'Globex', 'Initech'])
    expect((await post(token, { title: name, email: `${name.toLowerCase()}@example.com` }, `192.0.2.${name.length}`)).status).toBe(200);

  // A second form on the same database is its own row.
  const other = await owner.mutation(api.databaseForms.save, {
    databaseId,
    name: 'Newsletter',
    fields: [{ propertyId: 'title', label: 'Your name', help: '', required: true }],
    defaults: {},
    thankYou: 'Thanks.',
  });
  await owner.mutation(api.databaseForms.publish, { databaseId, formId: other, enabled: true });
  const otherToken = (await owner.query(api.databaseForms.list, { databaseId })).find((f) => f._id === other)!.token!;
  expect((await post(otherToken, { title: 'Umbrella' }, '192.0.2.99')).status).toBe(200);

  const items = await owner.query(api.inbox.list, { workspaceId });
  expect(items).toHaveLength(4);
  expect(items.every((i) => i.n.kind === 'form_response' && i.source.kind === 'form')).toBe(true);
  expect(items.filter((i) => i.source.name === 'Contact us')).toHaveLength(3);
  expect(new Set(items.map((i) => i.source.key)).size).toBe(2);
  expect(await owner.query(api.inbox.unreadCount, { workspaceId })).toBe(2);
  expect(formId).toBeTruthy();
});
test('the honeypot is the only silent success; malformed and oversized submissions are visible errors', async () => {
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
    [Object.fromEntries(Array.from({ length: 101 }, (_, i) => [`q${i}`, 'x'])), 400, 'could not read your submission'],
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
  // The limit check takes precedence over otherwise recoverable field errors, and says so. The address's
  // bucket refills a turn every six seconds, so the clock is held still while it is used up.
  vi.spyOn(Date, 'now').mockReturnValue(Date.now());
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
  // The IP refusal also counts. Check each intervening attempt without saving another row.
  for (let i = 0; i < 88; i++)
    expect(await t.withClient(`198.18.0.${i}`).mutation(internal.databaseForms.attempt, { token })).toBe('ok');
  const last = await post(token, { title: 'Last lead', email: 'ok@example.com' }, '198.18.0.88');
  expect(last.status).toBe(200);
  const excess = await post(token, { title: 'Extra lead', email: 'ok@example.com' }, '198.18.1.1');
  expect(excess.status).toBe(429);
  const page = await excess.text();
  expect(page).toContain('Too many submissions');
  expect(page).toContain('value="Extra lead"');
  expect(await count()).toBe(11);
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

const anotherForm = async (
  f: Awaited<ReturnType<typeof fixture>>,
  extra: { dailyLimit?: number; notes?: boolean; fields?: string[] } = {},
) => {
  const { owner, databaseId, formId } = f;
  if (extra.notes)
    await owner.mutation(api.databases.properties, {
      databaseId,
      properties: [
        { id: 'title', name: 'Name', type: 'title' },
        { id: 'email', name: 'Email', type: 'email' },
        { id: 'notes', name: 'Notes', type: 'text' },
        {
          id: 'status',
          name: 'Status',
          type: 'select',
          settings: { options: [{ id: 'new', name: 'New', color: 'blue' }] },
        },
      ],
    });
  return owner.mutation(api.databaseForms.save, {
    databaseId,
    formId,
    name: 'Contact us',
    fields: (extra.fields ?? ['title', 'email']).map((propertyId) => ({
      propertyId,
      label: propertyId,
      help: '',
      required: propertyId !== 'notes',
    })),
    defaults: { status: 'new' },
    thankYou: 'We will be in touch.',
    dailyLimit: extra.dailyLimit,
  });
};

test('an answer to a question the form no longer has is dropped, never a reason to refuse the rest', async () => {
  const { owner, databaseId, publish, post, count } = await fixture();
  const token = await publish();
  const reply = await post(token, { title: 'Acme', email: 'lead@example.com', phone: '123', status: 'hacked' });
  expect(reply.status).toBe(200);
  expect(await reply.text()).toContain('We will be in touch.');
  expect(await count()).toBe(1);
  const row = (await owner.query(api.databases.view, { databaseId, request: {} })).rows[0];
  expect(row.values).toMatchObject({ title: 'Acme', status: 'new' });
  expect(Object.keys(row.values)).not.toContain('phone');
});

test('a bot trap hit is counted on its own and never spends the budgets people share', async () => {
  const { t, formId, publish, post, count } = await fixture();
  const token = await publish();
  vi.spyOn(Date, 'now').mockReturnValue(Date.now());
  for (let i = 0; i < 120; i++) {
    const reply = await post(token, { title: 'Bot', email: 'x', _atlas_contact: 'bot' }, '192.0.2.1');
    expect(reply.status).toBe(200);
  }
  for (let i = 0; i < 10; i++)
    expect((await post(token, { title: `Real ${i}`, email: 'ok@example.com' }, '192.0.2.1')).status).toBe(200);
  expect(await count()).toBe(10);
  const trapped = await t.run((ctx) => formLimiter.getValue(ctx, 'formTrapped', { key: formId }));
  expect(trapped.config.rate - trapped.value).toBe(120);
  const budget = await t.run((ctx) => formLimiter.getValue(ctx, 'formTotal', { key: formId }));
  expect(budget.value).toBeGreaterThan(85);
});

test('a form takes its owner’s number of responses a day, then says so and keeps the answers', async () => {
  const f = await fixture();
  const { owner, databaseId, publish, post, count, form } = f;
  await anotherForm(f, { dailyLimit: 3 });
  expect((await form()).dailyLimit).toBe(3);
  const token = await publish();
  const now = Date.now();
  vi.spyOn(Date, 'now').mockReturnValue(now);
  // Refused answers do not use up the day.
  for (let i = 0; i < 3; i++)
    expect((await post(token, { title: 'Invalid', email: 'nope' }, '192.0.2.9')).status).toBe(422);
  for (let i = 0; i < 3; i++)
    expect((await post(token, { title: `Lead ${i}`, email: 'ok@example.com' }, `192.0.2.${10 + i}`)).status).toBe(200);
  const full = await post(token, { title: 'Lead 3', email: 'ok@example.com' }, '192.0.2.20');
  expect(full.status).toBe(429);
  const html = await full.text();
  expect(html).toContain('reached its limit for today');
  expect(html).toContain('value="Lead 3"');
  expect(html).not.toContain('We will be in touch.');
  expect(await count()).toBe(3);
  // A new number applies at once, up or down, to what has already been taken today.
  await anotherForm(f, { dailyLimit: 4 });
  expect((await post(token, { title: 'Lead 3', email: 'ok@example.com' }, '192.0.2.20')).status).toBe(200);
  expect((await post(token, { title: 'Lead 4', email: 'ok@example.com' }, '192.0.2.21')).status).toBe(429);
  expect(await count()).toBe(4);
  await anotherForm(f, { dailyLimit: 2 });
  expect((await post(token, { title: 'Lead 4', email: 'ok@example.com' }, '192.0.2.21')).status).toBe(429);
  await anotherForm(f, { dailyLimit: 4 });
  // Saving without a number keeps the one the form has.
  const kept = await owner.mutation(api.databaseForms.save, {
    databaseId,
    formId: f.formId,
    name: 'Contact us',
    fields: (await form()).fields,
    defaults: (await form()).defaults,
    thankYou: 'Thanks',
  });
  expect(kept).toBe(f.formId);
  expect((await form()).dailyLimit).toBe(4);
  expect((await post(token, { title: 'Lead 4', email: 'ok@example.com' }, '192.0.2.21')).status).toBe(429);
  // A new day starts a new count.
  vi.spyOn(Date, 'now').mockReturnValue(now + 25 * 60 * 60 * 1000);
  expect((await post(token, { title: 'Lead 4', email: 'ok@example.com' }, '192.0.2.21')).status).toBe(200);
  expect(await count()).toBe(5);
});

test('a response that fails to save does not use up the day, and the owner’s number is checked', async () => {
  const f = await fixture();
  const { t, owner, databaseId, publish, post, count } = f;
  await anotherForm(f, { dailyLimit: 1 });
  const token = await publish();
  await t.run((ctx) => ctx.db.patch('databases', databaseId, { rowCount: 50_000 }));
  expect((await post(token, { title: 'Full', email: 'ok@example.com' })).status).toBe(503);
  await t.run((ctx) => ctx.db.patch('databases', databaseId, { rowCount: 0 }));
  expect((await post(token, { title: 'Saved', email: 'ok@example.com' })).status).toBe(200);
  expect(await count()).toBe(1);
  expect((await post(token, { title: 'Too many', email: 'ok@example.com' })).status).toBe(429);
  for (const dailyLimit of [0, -1, 1.5, 10_001, Number.NaN])
    await expect(anotherForm(f, { dailyLimit })).rejects.toThrow();
  await expect(anotherForm(f, { dailyLimit: 10_000 })).resolves.toBeTruthy();
  expect((await owner.query(api.databaseForms.list, { databaseId }))[0].dailyLimit).toBe(10_000);
});

test('a form with no number set takes 500 responses a day', async () => {
  const f = await fixture();
  const { t, formId, publish, post, form } = f;
  const token = await publish();
  expect((await form()).dailyLimit).toBeUndefined();
  vi.spyOn(Date, 'now').mockReturnValue(Date.now());
  // 499 already taken today: one more fits, then the form is full.
  await t.run((ctx) => formLimiter.limit(ctx, 'formDaily', { key: formId, count: 499 }));
  expect((await post(token, { title: 'Last', email: 'ok@example.com' })).status).toBe(200);
  expect((await post(token, { title: 'Over', email: 'ok@example.com' })).status).toBe(429);
});

test('the server holds answers to the lengths the page promises', async () => {
  const f = await fixture();
  const { publish, post, count } = f;
  await anotherForm(f, { notes: true, fields: ['title', 'email', 'notes'] });
  const token = await publish();
  const base = { title: 'Long', email: 'ok@example.com' };
  const tooLong = await post(token, { ...base, notes: 'x'.repeat(20_001) });
  expect(tooLong.status).toBe(422);
  const html = await tooLong.text();
  expect(html).toContain('Use at most 20,000 characters.');
  expect(html).toContain('Please check the marked answers');
  expect((await post(token, { ...base, title: 'x'.repeat(2001) })).status).toBe(422);
  expect(await count()).toBe(0);
  expect((await post(token, { ...base, notes: 'x'.repeat(20_000) })).status).toBe(200);
  expect(await count()).toBe(1);
});

test('email addresses with markup, spaces or a broken domain are refused; ordinary ones are not', () => {
  for (const good of [
    'lead@example.com',
    'a.b+tag@sub.example.co.uk',
    "o'neil@example.com",
    'user@münchen.de',
    '名前@例え.jp',
    'x@xn--mnchen-3ya.de',
  ])
    expect(validEmail(good), good).toBe(true);
  for (const bad of [
    'a@b',
    'a@b.',
    'a@.b.com',
    'a b@example.com',
    'a@exa mple.com',
    'a@b.<script>',
    'a@b.c<img src=x>',
    'a@b.com>',
    '<a@b.com>',
    '"a"@example.com',
    'a,b@example.com',
    'a@@b.com',
    'a..b@example.com',
    '.a@example.com',
    'a@-b.com',
    'a@b-.com',
    'a@b.com\n',
    `${'x'.repeat(250)}@b.com`,
  ])
    expect(validEmail(bad), JSON.stringify(bad)).toBe(false);
});

test('the page carries the product’s name, not the old one', async () => {
  const { t, publish } = await fixture();
  const token = await publish();
  const html = await (await t.fetch(`/api/forms/${token}`)).text();
  expect(html).toContain('<title>Contact us · KRNL OS</title>');
  expect(html).toContain('<div class="brand">KRNL OS</div>');
  expect(html.toLowerCase()).not.toContain('atlas</');
  expect(await (await t.fetch('/api/forms/nope')).text()).toContain('· KRNL OS</title>');
});

const KEYS = { TURNSTILE_SITE_KEY: 'site-key-for-test', TURNSTILE_SECRET_KEY: 'secret-for-test' } as const;
const withTurnstile = (answer: () => Response | Promise<Response> = () => Response.json({ success: true })) => {
  for (const [name, value] of Object.entries(KEYS)) vi.stubEnv(name, value);
  const calls: { url: string; body: URLSearchParams }[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit) => {
      if (!(init.body instanceof URLSearchParams)) throw new Error('siteverify should send form fields');
      calls.push({ url, body: new URLSearchParams(init.body) });
      return answer();
    }),
  );
  return calls;
};

test('without Turnstile keys the page and the rules are as they were', async () => {
  const { t, publish, post, count } = await fixture();
  const token = await publish();
  const spy = vi.fn();
  vi.stubGlobal('fetch', spy);
  const page = await t.fetch(`/api/forms/${token}`);
  const html = await page.text();
  expect(html).not.toContain('turnstile');
  expect(html).not.toContain('cloudflare');
  expect(page.headers.get('content-security-policy')).not.toContain('cloudflare');
  expect((await post(token, { title: 'Plain', email: 'ok@example.com' })).status).toBe(200);
  expect(await count()).toBe(1);
  expect(spy).not.toHaveBeenCalled();
});

test('with Turnstile keys the page shows the check and answers are saved only after it passes', async () => {
  const { t, publish, post, count } = await fixture();
  const token = await publish();
  const calls = withTurnstile();
  const page = await t.fetch(`/api/forms/${token}`);
  const csp = page.headers.get('content-security-policy')!;
  for (const directive of ['script-src', 'frame-src', 'connect-src'])
    expect(csp).toContain(`${directive} https://challenges.cloudflare.com`);
  expect(csp).toContain("default-src 'none'");
  expect(csp).not.toContain("'unsafe-inline'; script");
  const html = await page.text();
  expect(html).toContain('class="cf-turnstile" data-sitekey="site-key-for-test"');
  expect(html).toContain('<script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script>');
  expect(html).not.toContain('secret-for-test');

  const missing = await post(token, { title: 'No check', email: 'ok@example.com' });
  expect(missing.status).toBe(400);
  const shown = await missing.text();
  expect(shown).toContain('Complete the check');
  expect(shown).toContain('value="No check"');
  expect(shown).toContain('cf-turnstile');
  expect(calls).toHaveLength(0);
  expect(await count()).toBe(0);

  const passed = await post(token, {
    'title': 'Checked',
    'email': 'ok@example.com',
    'cf-turnstile-response': 'proof-1',
  });
  expect(passed.status).toBe(200);
  expect(await passed.text()).toContain('We will be in touch.');
  expect(calls).toHaveLength(1);
  expect(calls[0].url).toBe('https://challenges.cloudflare.com/turnstile/v0/siteverify');
  expect(Object.fromEntries(calls[0].body)).toEqual({ secret: 'secret-for-test', response: 'proof-1' });
  expect(await count()).toBe(1);
});

test('a failed or unreachable Turnstile check saves nothing and says so, answers kept', async () => {
  const { publish, post, count } = await fixture();
  const token = await publish();
  let answer: () => Response | Promise<Response> = () =>
    Response.json({ 'success': false, 'error-codes': ['invalid-input-response'] });
  withTurnstile(() => answer());
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const body = { 'title': 'Kept', 'email': 'ok@example.com', 'cf-turnstile-response': 'proof' };
  const failed = await post(token, body);
  expect(failed.status).toBe(403);
  const html = await failed.text();
  expect(html).toContain('The check did not pass');
  // Cloudflare's reason goes to the log, so a refusal can be explained.
  expect(warn).toHaveBeenCalledWith('[turnstile] the check did not pass', { codes: ['invalid-input-response'], others: 0 });
  expect(html).toContain('value="Kept"');
  expect(html).toContain('cf-turnstile');
  for (const down of [
    () => new Response('bad gateway', { status: 502 }),
    () => Response.json({ 'success': false, 'error-codes': ['internal-error'] }),
    () => Promise.reject(new Error('network down')),
    () => new Response('not json'),
  ]) {
    answer = down;
    const reply = await post(token, body, '192.0.2.77');
    expect(reply.status).toBe(503);
    expect(await reply.text()).toContain('We could not run the check');
  }
  expect(await count()).toBe(0);
  answer = () => Response.json({ success: true });
  expect((await post(token, body)).status).toBe(200);
  expect(await count()).toBe(1);
});

test('a secret Cloudflare does not accept is logged loudly, and the visitor is not told their check failed', async () => {
  const { publish, post, count } = await fixture();
  const token = await publish();
  withTurnstile(() => Response.json({ 'success': false, 'error-codes': ['invalid-input-secret'] }));
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  const reply = await post(token, { 'title': 'Kept', 'email': 'ok@example.com', 'cf-turnstile-response': 'proof' });
  expect(reply.status).toBe(503);
  const html = await reply.text();
  expect(html).toContain('We could not run the check');
  expect(html).not.toContain('The check did not pass');
  expect(error).toHaveBeenCalledWith('[turnstile] Cloudflare does not accept TURNSTILE_SECRET_KEY', { codes: ['invalid-input-secret'], others: 0 });
  expect(await count()).toBe(0);
});

test('only codes Cloudflare documents reach the log, and every code it sends is read in full to decide', async () => {
  const { publish, post, count } = await fixture();
  const token = await publish();
  let codes: unknown[] = [];
  withTurnstile(() => Response.json({ 'success': false, 'error-codes': codes }));
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  const body = { 'title': 'Kept', 'email': 'ok@example.com', 'cf-turnstile-response': 'SYNTHETIC_TOKEN_DO_NOT_LOG' };
  const logged = () => JSON.stringify([...warn.mock.calls, ...error.mock.calls]);

  // An answer that echoes what was sent: none of it is copied, only counted.
  codes = ['secret-for-test', 'SYNTHETIC_TOKEN_DO_NOT_LOG', 'invalid-input-response', 'forged\nline\u001b[31m', 7, null];
  expect((await post(token, body)).status).toBe(403);
  expect(warn).toHaveBeenLastCalledWith('[turnstile] the check did not pass', { codes: ['invalid-input-response'], others: 5 });
  expect(logged()).not.toContain('secret-for-test');
  expect(logged()).not.toContain('SYNTHETIC');
  expect(logged()).not.toContain('forged');

  // A rejected secret or Cloudflare's own failure counts wherever it comes in the list.
  for (const ours of ['invalid-input-secret', 'internal-error']) {
    codes = [...Array(5).fill('invalid-input-response'), ours];
    const reply = await post(token, body, '192.0.2.78');
    expect(reply.status).toBe(503);
    expect(await reply.text()).toContain('We could not run the check');
  }
  expect(error).toHaveBeenLastCalledWith('[turnstile] Cloudflare does not accept TURNSTILE_SECRET_KEY', { codes: ['invalid-input-response', 'invalid-input-secret'], others: 0 });
  expect(warn).toHaveBeenLastCalledWith('[turnstile] Cloudflare could not run the check', { codes: ['invalid-input-response', 'internal-error'], others: 0 });

  // A made-up code that only looks like one is the visitor's failed check, not a rejected secret.
  error.mockClear();
  codes = ['x'.repeat(33) + '-secret-more', 'invalid-input-response'];
  expect((await post(token, body, '192.0.2.79')).status).toBe(403);
  expect(error).not.toHaveBeenCalled();
  expect(await count()).toBe(0);
});

test('the bot trap does not need the check, and a half-set pair of keys takes no answers', async () => {
  const { t, publish, post, count } = await fixture();
  const token = await publish();
  const calls = withTurnstile();
  expect((await post(token, { title: 'Bot', email: 'x', _atlas_contact: 'bot' })).status).toBe(200);
  expect(calls).toHaveLength(0);
  vi.unstubAllEnvs();
  vi.stubEnv('TURNSTILE_SECRET_KEY', 'secret-for-test');
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const page = await t.fetch(`/api/forms/${token}`);
  expect(page.status).toBe(503);
  expect(await page.text()).toContain('cannot take responses right now');
  const reply = await post(token, { 'title': 'Half', 'email': 'ok@example.com', 'cf-turnstile-response': 'proof' });
  expect(reply.status).toBe(503);
  expect(await reply.text()).toContain('cannot take responses right now');
  expect(calls).toHaveLength(0);
  expect(await count()).toBe(0);
});

test('a question named after the Turnstile response field saves its answer separately', async () => {
  const { t, owner, databaseId, formId, form, publish, post } = await fixture();
  const propertyId = 'cf-turnstile-response';
  await owner.mutation(api.databases.properties, {
    databaseId,
    properties: [...(await owner.query(api.databases.get, { databaseId })).database.properties,
      { id: propertyId, name: 'Notes', type: 'text' }],
  });
  await owner.mutation(api.databaseForms.save, {
    databaseId, formId, name: 'Contact us', defaults: {}, thankYou: 'Thanks',
    fields: [...(await form()).fields, { propertyId, label: 'Notes', required: true, help: '' }],
  });
  const token = await publish();
  const html = await (await t.fetch(`/api/forms/${token}`)).text();
  const name = html.match(/<textarea[^>]* name="([^"]+)"/)?.[1];
  const action = /action="\/api\/forms\/([^"]+)"/.exec(html)![1];
  expect(name).toBeTruthy();
  const body = new URLSearchParams({ title: 'Plain', email: 'ok@example.com', [name!]: 'Without proof' });
  expect((await post(action, body.toString(), '192.0.2.1', 'application/x-www-form-urlencoded')).status).toBe(200);
  expect(name).not.toBe(propertyId);
  const calls = withTurnstile();
  body.set(name!, 'With proof');
  body.set(propertyId, 'proof-1');
  expect((await post(action, body.toString(), '192.0.2.2', 'application/x-www-form-urlencoded')).status).toBe(200);
  expect(calls.map((call) => call.body.get('response'))).toEqual(['proof-1']);
  const { rows } = await owner.query(api.databases.view, { databaseId, request: {} });
  expect(rows.map((row) => row.values[propertyId])).toEqual(['Without proof', 'With proof']);
});

test('an old form preserves a response-field answer or asks the person to re-enter it', async () => {
  const { owner, databaseId, formId, form, publish, post } = await fixture();
  const propertyId = 'cf-turnstile-response';
  await owner.mutation(api.databases.properties, {
    databaseId,
    properties: [...(await owner.query(api.databases.get, { databaseId })).database.properties,
      { id: propertyId, name: 'Notes', type: 'text' }],
  });
  await owner.mutation(api.databaseForms.save, {
    databaseId, formId, name: 'Contact us', defaults: {}, thankYou: 'Thanks',
    fields: [...(await form()).fields, { propertyId, label: 'Notes', required: false, help: '' }],
  });
  const token = await publish();
  const kind = 'application/x-www-form-urlencoded';
  const body = new URLSearchParams({ title: 'Legacy', email: 'ok@example.com', [propertyId]: 'Kept answer' });
  expect((await post(token, body.toString(), '192.0.2.1', kind)).status).toBe(200);
  expect((await owner.query(api.databases.view, { databaseId, request: {} })).rows.map((row) => row.values[propertyId]))
    .toEqual(['Kept answer']);

  const calls = withTurnstile();
  body.append(propertyId, 'proof-1');
  const reply = await post(token, body.toString(), '192.0.2.2', kind);
  const html = await reply.text();
  expect(reply.status).toBe(400);
  expect(html).toContain('Re-enter the marked answer');
  expect(html).toContain('value="Legacy"');
  expect(html).toContain('name="answer.cf-turnstile-response"');
  expect(html).not.toContain('proof-1');
  expect(calls).toEqual([]);
  expect((await owner.query(api.databases.view, { databaseId, request: {} })).rows).toHaveLength(1);
});

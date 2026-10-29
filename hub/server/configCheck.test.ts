// The production config check (server/configCheck.ts): what it lets through and what it refuses, in
// words that name the variable. The same function runs before a deploy and in /api/health?deep=1.
import { exportJWK, generateKeyPair } from 'jose';
import { beforeAll, expect, test } from 'vitest';
import { checkConfig } from './configCheck';

let keys: string;
beforeAll(async () => {
  const { privateKey } = await generateKeyPair('ES256', { extractable: true });
  keys = JSON.stringify({ keys: [{ ...(await exportJWK(privateKey)), kid: 'k1' }] });
});

/** A complete production environment. Every value is made up. */
const production = (): Record<string, string> => ({
  ATLAS_DATABASE_URL: 'postgresql://atlas_app:secret@db.example.com:6543/postgres',
  ATLAS_TOPIC_SECRET: 'topic-secret',
  CRON_SECRET: 'cron-secret',
  WORKOS_CLIENT_ID: 'client_1',
  WORKOS_API_KEY: 'sk_test_1',
  SUPABASE_URL: 'https://project.supabase.co',
  SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_1',
  VITE_SUPABASE_URL: 'https://project.supabase.co',
  VITE_SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_1',
  ATLAS_REALTIME_JWT_SECRET: 'jwt-secret',
  ATLAS_PUBLIC_URL: 'https://os.krnl.studio',
  WHAT_CHANGED_ENCRYPTION_KEY: Buffer.alloc(32, 9).toString('base64'),
  ATLAS_DEVMODE_KEYS: keys,
});

const up: typeof fetch = async () => new Response('home', { status: 200 });
const addressOf = (input: Parameters<typeof fetch>[0]) =>
  typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
const asked: string[] = [];
const recording: typeof fetch = async (input) => {
  asked.push(addressOf(input));
  return up(input);
};

test('a complete production environment passes, and the built-in what changed? origin is the one asked', async () => {
  asked.length = 0;
  expect(await checkConfig(production(), { fetch: recording })).toEqual([]);
  expect(asked).toEqual(['https://changes.krnl.studio/']);
});

test('each missing variable is named, with what it is for', async () => {
  const env = production();
  delete env.CRON_SECRET;
  env.WORKOS_API_KEY = '  ';
  delete env.ATLAS_PUBLIC_URL;
  const problems = await checkConfig(env, { fetch: up });
  expect(problems).toHaveLength(3);
  expect(problems).toEqual(
    expect.arrayContaining([
      expect.stringMatching(/^CRON_SECRET is not set\. It is for /),
      expect.stringMatching(/^WORKOS_API_KEY is not set\./),
      expect.stringMatching(/^ATLAS_PUBLIC_URL is not set\./),
    ]),
  );
});

test('an empty key set for dev mode fails, whether the variable is missing, blank or holds no keys', async () => {
  for (const value of [undefined, '', '  ', '{"keys":[]}', '[]']) {
    const env = production();
    if (value === undefined) delete env.ATLAS_DEVMODE_KEYS;
    else env.ATLAS_DEVMODE_KEYS = value;
    const problems = await checkConfig(env, { fetch: up });
    expect(problems, JSON.stringify(value)).toHaveLength(1);
    expect(problems[0]).toMatch(
      /^ATLAS_DEVMODE_KEYS (is not set, so the published key set is empty|has no keys)\. Dev mode cannot sign anyone in\./,
    );
  }
});

test('a dev mode key that cannot be used fails, and the key is never printed', async () => {
  const broken = JSON.stringify({ keys: [{ kty: 'EC', crv: 'P-256', x: 'a', y: 'b', d: 'private-part', kid: 'k1' }] });
  const cases: [string, RegExp][] = [
    ['not json', /^ATLAS_DEVMODE_KEYS is not JSON\./],
    [
      '{"keys":[{"kty":"EC","crv":"P-256","x":"a","y":"b"}]}',
      /^ATLAS_DEVMODE_KEYS key 1 is not an ES256 \(P-256\) private key\./,
    ],
    [broken, /^ATLAS_DEVMODE_KEYS cannot be used \(its first key could not be loaded\)\./],
  ];
  for (const [value, message] of cases) {
    const env = production();
    env.ATLAS_DEVMODE_KEYS = value;
    const problems = await checkConfig(env, { fetch: up });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(message);
    expect(problems[0]).not.toContain('private-part');
  }
});

test('values that are present but wrong are named too', async () => {
  const env = production();
  env.ATLAS_DATABASE_URL = 'mysql://somewhere';
  env.ATLAS_PUBLIC_URL = 'http://os.krnl.studio';
  env.WHAT_CHANGED_ENCRYPTION_KEY = 'too-short';
  const problems = await checkConfig(env, { fetch: up });
  expect(problems).toEqual([
    expect.stringMatching(/^ATLAS_DATABASE_URL is not a Postgres address/),
    expect.stringMatching(/^ATLAS_PUBLIC_URL must be an https address/),
    expect.stringMatching(/^WHAT_CHANGED_ENCRYPTION_KEY is not 32 bytes/),
  ]);
  // Nothing printed is a value from the environment.
  expect(problems.join('\n')).not.toMatch(/mysql|too-short/);
});

test('a what changed? origin that does not answer fails, whatever way it fails', async () => {
  const cases: [string, typeof fetch, RegExp][] = [
    ['refused', async () => Promise.reject(new TypeError('fetch failed')), /could not be reached/],
    ['an error page', async () => new Response('bad gateway', { status: 502 }), /answered 502/],
    ['a missing page', async () => new Response('no', { status: 404 }), /answered 404/],
    [
      'too slow',
      (_input, init) =>
        new Promise((_, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal!.reason as Error))),
      /did not answer within 0\.05 seconds/,
    ],
  ];
  for (const [name, fetcher, message] of cases) {
    const problems = await checkConfig(production(), { fetch: fetcher, originTimeoutMs: 50 });
    expect(problems, name).toEqual([
      expect.stringMatching(/^The what changed\? service at https:\/\/changes\.krnl\.studio /),
    ]);
    expect(problems[0], name).toMatch(message);
  }
  // A redirect is an answer.
  expect(
    await checkConfig(production(), {
      fetch: async () => new Response(null, { status: 302, headers: { location: '/login' } }),
    }),
  ).toEqual([]);
});

test('origins added in WHAT_CHANGED_ORIGINS are checked as well, and the built-in one stays', async () => {
  const env = production();
  env.WHAT_CHANGED_ORIGINS = 'https://changes.example.com, https://changes.krnl.studio';
  asked.length = 0;
  expect(await checkConfig(env, { fetch: recording })).toEqual([]);
  expect(asked.sort()).toEqual(['https://changes.example.com/', 'https://changes.krnl.studio/']);

  const onlyDefaultDown: typeof fetch = async (input) =>
    new Response('', { status: addressOf(input).includes('example') ? 200 : 503 });
  expect(await checkConfig(env, { fetch: onlyDefaultDown })).toEqual([
    expect.stringContaining('https://changes.krnl.studio answered 503'),
  ]);
});

test('an added origin that could never be approved is reported and not asked', async () => {
  const env = production();
  env.WHAT_CHANGED_ORIGINS = 'http://changes.example.com,https://changes.example.com/path';
  asked.length = 0;
  const problems = await checkConfig(env, { fetch: recording });
  expect(problems).toEqual([
    expect.stringContaining('WHAT_CHANGED_ORIGINS has "http://changes.example.com", which is not an https origin'),
    expect.stringContaining('WHAT_CHANGED_ORIGINS has "https://changes.example.com/path"'),
  ]);
  expect(asked).toEqual(['https://changes.krnl.studio/']);
});

test('a preview deployment is not asked for what only production has', async () => {
  const env = production();
  for (const name of ['ATLAS_PUBLIC_URL', 'ATLAS_DEVMODE_KEYS', 'WHAT_CHANGED_ENCRYPTION_KEY']) delete env[name];
  expect(await checkConfig(env, { fetch: up })).toHaveLength(3);
  expect(await checkConfig({ ...env, VERCEL_ENV: 'preview' }, { fetch: up })).toEqual([]);
  delete env.CRON_SECRET;
  expect(await checkConfig({ ...env, VERCEL_ENV: 'preview' }, { fetch: up })).toEqual([
    expect.stringMatching(/^CRON_SECRET is not set/),
  ]);
});

/** The names are the point: WHAT_CHANGED_ORIGINS (the origins a project may link to) is a different variable. */
test('signing in to what changed? needs its origin and its secret together, or neither', async () => {
  const secret = Buffer.alloc(32, 7).toString('base64');
  const both = { ...production(), WHAT_CHANGED_ORIGIN: 'https://changes.krnl.studio', WHAT_CHANGED_SECRET: secret };
  expect(await checkConfig(both, { fetch: up })).toEqual([]);
  // Two secrets during a rotation, with the spaces people leave.
  expect(
    await checkConfig(
      { ...both, WHAT_CHANGED_SECRET: `${secret} , ${Buffer.alloc(32, 8).toString('base64')}` },
      { fetch: up },
    ),
  ).toEqual([]);

  const onlyOrigin = await checkConfig(
    { ...production(), WHAT_CHANGED_ORIGIN: 'https://changes.krnl.studio' },
    { fetch: up },
  );
  expect(onlyOrigin).toEqual([expect.stringMatching(/^WHAT_CHANGED_ORIGIN is set but WHAT_CHANGED_SECRET is not\./)]);
  const onlySecret = await checkConfig({ ...production(), WHAT_CHANGED_SECRET: secret }, { fetch: up });
  expect(onlySecret).toEqual([expect.stringMatching(/^WHAT_CHANGED_SECRET is set but WHAT_CHANGED_ORIGIN is not\./)]);
  expect(onlySecret.join('\n')).not.toContain(secret);
  // Blank is not set.
  expect(await checkConfig({ ...both, WHAT_CHANGED_ORIGIN: '  ', WHAT_CHANGED_SECRET: '' }, { fetch: up })).toEqual([]);
});

test('the hand-off origin must be an https origin that is approved', async () => {
  const secret = Buffer.alloc(32, 7).toString('base64');
  const check = (origin: string, extra?: string) =>
    checkConfig(
      {
        ...production(),
        WHAT_CHANGED_ORIGIN: origin,
        WHAT_CHANGED_SECRET: secret,
        ...(extra ? { WHAT_CHANGED_ORIGINS: extra } : {}),
      },
      { fetch: up },
    );
  for (const bad of [
    'http://leak-marker.example',
    'https://leak-marker.example/',
    'https://leak-marker.example/app',
    'leak-marker.example',
  ]) {
    const problems = await check(bad);
    expect(problems, bad).toEqual([expect.stringMatching(/^WHAT_CHANGED_ORIGIN is not an https origin/)]);
    expect(problems.join(''), bad).not.toContain('leak-marker');
  }
  // Another origin has to be one this deployment may call, as for linking.
  expect(await check('https://changes.example.com')).toEqual([
    expect.stringMatching(
      /^WHAT_CHANGED_ORIGIN is not one of the approved what changed\? origins\. Add it to WHAT_CHANGED_ORIGINS too\./,
    ),
  ]);
  expect(await check('https://changes.example.com', 'https://changes.example.com')).toEqual([]);
});

test('every listed hand-off secret must be at least 32 bytes, and the check never prints one', async () => {
  const good = Buffer.alloc(32, 7).toString('base64');
  const check = (secret: string) =>
    checkConfig(
      { ...production(), WHAT_CHANGED_ORIGIN: 'https://changes.krnl.studio', WHAT_CHANGED_SECRET: secret },
      { fetch: up },
    );
  expect(await check('x'.repeat(32))).toEqual([]);
  const short = await check('x'.repeat(31));
  expect(short).toEqual([expect.stringMatching(/^WHAT_CHANGED_SECRET is shorter than 32 bytes/)]);
  expect(short.join('')).not.toContain('xxxxxxxx');
  const second = await check(`${good},too-short-to-use`);
  expect(second).toEqual([expect.stringMatching(/^WHAT_CHANGED_SECRET \(the second one\) is shorter than 32 bytes/)]);
  expect(second.join('')).not.toContain('too-short-to-use');
  expect(second.join('')).not.toContain(good);
  expect(await check(' , ')).toEqual([expect.stringMatching(/^WHAT_CHANGED_SECRET has no secret in it/)]);
});

/* ---- what's true? ---- */

/** A production environment that uses what's true? as well, with its hand-off and its key. */
const withWhatsTrue = (over: Record<string, string> = {}): Record<string, string> => ({
  ...production(),
  WHATS_TRUE_ORIGIN: 'https://true.krnl.studio',
  WHATS_TRUE_SECRET: Buffer.alloc(32, 5).toString('base64'),
  WHATS_TRUE_ENCRYPTION_KEY: Buffer.alloc(32, 6).toString('base64'),
  ...over,
});

test("what's true? is not asked about until one of its variables is set, and then its service is asked too", async () => {
  asked.length = 0;
  expect(await checkConfig(production(), { fetch: recording })).toEqual([]);
  expect(asked).toEqual(['https://changes.krnl.studio/']);

  asked.length = 0;
  expect(await checkConfig(withWhatsTrue(), { fetch: recording })).toEqual([]);
  expect(asked.sort()).toEqual(['https://changes.krnl.studio/', 'https://true.krnl.studio/']);

  // Any one of them is enough to ask for its key on production, and to ask its service.
  for (const name of ['WHATS_TRUE_ORIGINS', 'WHATS_TRUE_ORIGIN', 'WHATS_TRUE_SECRET']) {
    const env = { ...production(), [name]: 'https://true.krnl.studio' };
    const problems = await checkConfig(env, {
      fetch: async (input) => new Response('', { status: addressOf(input).includes('true') ? 503 : 200 }),
    });
    expect(problems, name).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^WHATS_TRUE_ENCRYPTION_KEY is not set\. It is for keeping what's true\? tokens safe/),
        expect.stringMatching(
          /^The what's true\? service at https:\/\/true\.krnl\.studio answered 503, so linking docs/,
        ),
      ]),
    );
  }
  // A preview deployment does not need the key.
  const noKey = withWhatsTrue();
  delete noKey.WHATS_TRUE_ENCRYPTION_KEY;
  expect(await checkConfig({ ...noKey, VERCEL_ENV: 'preview' }, { fetch: up })).toEqual([]);
  expect(await checkConfig(noKey, { fetch: up })).toEqual([
    expect.stringMatching(/^WHATS_TRUE_ENCRYPTION_KEY is not set\./),
  ]);
});

test('WHATS_TRUE_ENCRYPTION_KEY must be 32 bytes in base64, and is never printed', async () => {
  const problems = await checkConfig(withWhatsTrue({ WHATS_TRUE_ENCRYPTION_KEY: 'leak-marker-key' }), { fetch: up });
  expect(problems).toEqual([expect.stringMatching(/^WHATS_TRUE_ENCRYPTION_KEY is not 32 bytes in base64\./)]);
  expect(problems.join('')).not.toContain('leak-marker');
});

test("signing in to what's true? needs its origin and its secret together, or neither", async () => {
  const secret = Buffer.alloc(32, 5).toString('base64');
  const onlyOrigin = await checkConfig(withWhatsTrue({ WHATS_TRUE_SECRET: '' }), { fetch: up });
  expect(onlyOrigin).toEqual([
    expect.stringMatching(
      /^WHATS_TRUE_ORIGIN is set but WHATS_TRUE_SECRET is not\. Set both, or neither, or people cannot sign in to what's true\? through KRNL OS, and Enable docs is off\./,
    ),
  ]);
  const onlySecret = await checkConfig(withWhatsTrue({ WHATS_TRUE_ORIGIN: ' ' }), { fetch: up });
  expect(onlySecret).toEqual([expect.stringMatching(/^WHATS_TRUE_SECRET is set but WHATS_TRUE_ORIGIN is not\./)]);
  expect(onlySecret.join('\n')).not.toContain(secret);
  // Neither is fine, with only the key set.
  expect(await checkConfig(withWhatsTrue({ WHATS_TRUE_ORIGIN: '', WHATS_TRUE_SECRET: '' }), { fetch: up })).toEqual([]);
});

test("the what's true? hand-off origin must be an https origin that is approved", async () => {
  const check = (origin: string, extra?: string) =>
    checkConfig(withWhatsTrue({ WHATS_TRUE_ORIGIN: origin, ...(extra ? { WHATS_TRUE_ORIGINS: extra } : {}) }), {
      fetch: up,
    });
  for (const bad of ['http://leak-marker.example', 'https://leak-marker.example/', 'leak-marker.example']) {
    const problems = await check(bad);
    expect(problems, bad).toEqual([
      expect.stringMatching(/^WHATS_TRUE_ORIGIN is not an https origin such as https:\/\/true\.krnl\.studio/),
    ]);
    expect(problems.join(''), bad).not.toContain('leak-marker');
  }
  expect(await check('https://true.example.com')).toEqual([
    expect.stringMatching(
      /^WHATS_TRUE_ORIGIN is not one of the approved what's true\? origins\. Add it to WHATS_TRUE_ORIGINS too\./,
    ),
  ]);
  // Approving what changed?'s origin does not approve it for what's true?.
  expect(
    await checkConfig(
      withWhatsTrue({
        WHATS_TRUE_ORIGIN: 'https://true.example.com',
        WHAT_CHANGED_ORIGINS: 'https://true.example.com',
      }),
      { fetch: up },
    ),
  ).toEqual([expect.stringMatching(/^WHATS_TRUE_ORIGIN is not one of the approved what's true\? origins/)]);
  expect(await check('https://true.example.com', 'https://true.example.com')).toEqual([]);
});

test("every listed what's true? secret must be at least 32 bytes, and the check never prints one", async () => {
  const good = Buffer.alloc(32, 5).toString('base64');
  const check = (secret: string) => checkConfig(withWhatsTrue({ WHATS_TRUE_SECRET: secret }), { fetch: up });
  expect(await check('y'.repeat(32))).toEqual([]);
  const short = await check('y'.repeat(31));
  expect(short).toEqual([expect.stringMatching(/^WHATS_TRUE_SECRET is shorter than 32 bytes/)]);
  expect(short.join('')).not.toContain('yyyyyyyy');
  const second = await check(`${good},too-short-to-use`);
  expect(second).toEqual([expect.stringMatching(/^WHATS_TRUE_SECRET \(the second one\) is shorter than 32 bytes/)]);
  expect(second.join('')).not.toContain('too-short-to-use');
  expect(await check(' , ')).toEqual([expect.stringMatching(/^WHATS_TRUE_SECRET has no secret in it/)]);
});

test('origins added in WHATS_TRUE_ORIGINS are checked, and one that could never be approved is reported and not asked', async () => {
  asked.length = 0;
  const problems = await checkConfig(
    withWhatsTrue({ WHATS_TRUE_ORIGINS: 'https://true.example.com,http://true.example.com' }),
    { fetch: recording },
  );
  expect(problems).toEqual([
    expect.stringContaining('WHATS_TRUE_ORIGINS has "http://true.example.com", which is not an https origin'),
  ]);
  expect(asked.sort()).toEqual([
    'https://changes.krnl.studio/',
    'https://true.example.com/',
    'https://true.krnl.studio/',
  ]);
});

test('the two apps may not share a secret, and the check never prints it', async () => {
  const shared = Buffer.alloc(32, 4).toString('base64');
  const env = withWhatsTrue({
    WHAT_CHANGED_ORIGIN: 'https://changes.krnl.studio',
    WHAT_CHANGED_SECRET: shared,
    WHATS_TRUE_SECRET: `${Buffer.alloc(32, 5).toString('base64')},${shared}`,
  });
  const problems = await checkConfig(env, { fetch: up });
  expect(problems).toEqual([
    expect.stringMatching(
      /^WHATS_TRUE_SECRET has a secret that is in WHAT_CHANGED_SECRET too\. Each app needs its own/,
    ),
  ]);
  expect(problems.join('')).not.toContain(shared);
  expect(
    await checkConfig({ ...env, WHATS_TRUE_SECRET: Buffer.alloc(32, 5).toString('base64') }, { fetch: up }),
  ).toEqual([]);
});

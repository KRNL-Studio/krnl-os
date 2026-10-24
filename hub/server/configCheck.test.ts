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

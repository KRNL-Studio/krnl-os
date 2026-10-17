import { expect, test } from 'vitest';
import { serverEnvironment } from '../../.claude/skills/verify/environment.mjs';

const settings = { database: 'postgres://postgres:postgres@127.0.0.1:54329/postgres', schema: 'atlas_verify_test', user: 'verify|test', port: 5512, key: 'test' };
const parent = {
  PATH: '/usr/bin', HOME: '/tmp/verify-home', CHOKIDAR_USEPOLLING: 'true',
  ATLAS_DATABASE_URL: 'postgres://production.invalid/live', R2_SECRET_ACCESS_KEY: 'sentinel',
  WORKOS_API_KEY: 'sentinel', SUPABASE_SERVICE_ROLE_KEY: 'sentinel', VITE_API_URL: 'https://live.invalid',
  GITHUB_APP_PRIVATE_KEY: 'sentinel', WHAT_CHANGED_ENCRYPTION_KEY: 'sentinel',
  GITHUB_TOKEN: 'sentinel', UNRECOGNISED_FUTURE_SERVICE_KEY: 'sentinel',
  NODE_OPTIONS: '--import=/tmp/do-not-load.mjs', CRON_SECRET: 'sentinel', VERCEL: '1',
};

test('the local API receives runtime settings and synthetic configuration, never inherited service credentials', () => {
  const env = serverEnvironment(parent, settings);
  expect(env).toEqual({
    PATH: parent.PATH, HOME: parent.HOME, CHOKIDAR_USEPOLLING: 'true',
    ATLAS_DATABASE_URL: settings.database, ATLAS_SCHEMA: settings.schema, ATLAS_TOPIC_SECRET: 'verify-test',
    ATLAS_REALTIME: 'off', ATLAS_DEV_AS: settings.user, ATLAS_PUBLIC_URL: 'http://127.0.0.1:5512', WORKOS_CLIENT_ID: 'client_verify',
  });
});

test('design preview inherits no credentials or backend configuration either', () => {
  expect(serverEnvironment(parent, { ...settings, schema: null })).toEqual({ PATH: parent.PATH, HOME: parent.HOME, CHOKIDAR_USEPOLLING: 'true' });
});

test('a non-loopback database cannot reach the verification server', () => {
  expect(() => serverEnvironment(parent, { ...settings, database: parent.ATLAS_DATABASE_URL })).toThrow(/loopback/);
});

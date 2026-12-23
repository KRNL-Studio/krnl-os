#!/usr/bin/env node
// Check a deployed KRNL Cloud control plane from outside, with public requests only.
//
//   node krnl/tools/cloud-smoke.mjs                       # https://app.krnlcloud.app and the wildcard
//   node krnl/tools/cloud-smoke.mjs --commit "$(git rev-parse HEAD)"
//   node krnl/tools/cloud-smoke.mjs --domain krnlcloud.app --skip-sign-in
//   node krnl/tools/cloud-smoke.mjs --connect 127.0.0.1:8080   # a local process or container, plain HTTP
//
// It sends no credentials and reads no workspace. Each check is one anonymous request a stranger
// could make. The sign-in check starts a sign-in attempt and stops at WorkOS: the control plane
// keeps that attempt for ten minutes. --skip-sign-in leaves it out.
//
// --connect sends every request over plain HTTP to that address with the real Host header, the
// way the edge would forward it. The HTTPS redirect check needs the edge and is skipped then.
//
// Exit status: 0 when every check passes, 1 when one fails, 2 for bad arguments.

import { randomBytes } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import { pathToFileURL } from 'node:url';

const TIMEOUT_MS = 15_000;
const WORKOS_AUTHORIZE = 'https://api.workos.com/user_management/authorize';

export function parseArgs(argv) {
  const options = { domain: 'krnlcloud.app', commit: null, connect: null, signIn: true, json: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = () => {
      const next = argv[++i];
      if (next === undefined || next.startsWith('--')) throw new Error(`${arg} needs a value`);
      return next;
    };
    if (arg === '--domain') options.domain = value();
    else if (arg === '--commit') options.commit = value();
    else if (arg === '--connect') options.connect = value();
    else if (arg === '--skip-sign-in') options.signIn = false;
    else if (arg === '--json') options.json = true;
    else if (arg === '--help' || arg === '-h') options.help = true;
    else throw new Error(`unknown argument ${arg}`);
  }
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(options.domain)) throw new Error('--domain must be a lowercase DNS name');
  if (options.connect !== null && !/^[^\s/:]+:\d{1,5}$|^\[[0-9a-f:.]+\]:\d{1,5}$/i.test(options.connect)) {
    throw new Error('--connect must be host:port');
  }
  if (options.commit !== null && !/^[0-9a-f]{7,64}$/.test(options.commit)) throw new Error('--commit must be a hex commit');
  return options;
}

// One request, never following redirects. Resolves with status, headers and up to 64 KiB of body.
export function request(url, { connect = null, method = 'GET' } = {}) {
  const target = new URL(url);
  let transport;
  let options;
  if (connect) {
    const at = connect.lastIndexOf(':');
    transport = http;
    options = {
      host: connect.slice(0, at).replace(/^\[|\]$/g, ''),
      port: Number(connect.slice(at + 1)),
      path: target.pathname + target.search,
      headers: { host: target.host },
    };
  } else {
    transport = target.protocol === 'https:' ? https : http;
    options = { host: target.hostname, port: target.port || undefined, path: target.pathname + target.search, headers: {} };
  }
  options.method = method;
  options.headers['user-agent'] = 'krnl-cloud-smoke';
  options.headers.accept = '*/*';
  return new Promise((resolve, reject) => {
    const req = transport.request(options, (res) => {
      const chunks = [];
      let size = 0;
      res.on('data', (chunk) => {
        size += chunk.length;
        if (size <= 64 * 1024) chunks.push(chunk);
      });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
      res.on('error', reject);
    });
    req.setTimeout(TIMEOUT_MS, () => req.destroy(new Error(`no answer within ${TIMEOUT_MS / 1000} s`)));
    req.on('error', reject);
    req.end();
  });
}

function expect(condition, message) {
  if (!condition) throw new Error(message);
}

function header(res, name) {
  const value = res.headers[name];
  return Array.isArray(value) ? value.join(', ') : value ?? '';
}

function json(res) {
  try {
    return JSON.parse(res.body);
  } catch {
    throw new Error(`expected JSON, got ${JSON.stringify(res.body.slice(0, 80))}`);
  }
}

export function checks(options, send = request) {
  const app = `https://app.${options.domain}`;
  const get = (url, method) => send(url, { connect: options.connect, method });
  // A random workspace host that no one has reserved. It proves the wildcard name and
  // certificate reach the gateway, and that the gateway does not answer for a workspace it lacks.
  const stranger = `https://smoke-${randomBytes(6).toString('hex')}.${options.domain}`;
  const list = [
    {
      name: 'health',
      async run() {
        const res = await get(`${app}/healthz`);
        expect(res.status === 200, `status ${res.status}, expected 200: ${res.body.slice(0, 120)}`);
        const body = json(res);
        expect(body.service === 'krnl-cloud', `service is ${JSON.stringify(body.service)}, expected "krnl-cloud"`);
        expect(body.ok === true && body.ready === true && body.database === 'ok', `not ready: ${res.body}`);
        expect(header(res, 'cache-control') === 'no-store', 'health is cacheable');
        if (options.commit) {
          expect(
            // The given commit is at least 7 characters. The running one must be it or start with it, so
            // a short or partial running commit never matches a longer SHA that happens to start with it.
            typeof body.commit === 'string' && body.commit.startsWith(options.commit),
            `running commit ${JSON.stringify(body.commit)}, expected ${options.commit}`,
          );
        }
        return `version ${body.version}, commit ${body.commit ?? 'not recorded'}`;
      },
    },
    {
      name: 'dashboard page',
      async run() {
        const res = await get(`${app}/`);
        expect(res.status === 200, `status ${res.status}, expected 200`);
        expect(header(res, 'content-type').startsWith('text/html'), `content type ${header(res, 'content-type')}`);
        for (const plan of ['Solo', 'Team']) {
          expect(res.body.includes(`href="/signup?plan=${plan.toLowerCase()}">Start with ${plan}`), `missing ${plan} sign-up`);
        }
        expect(res.body.includes('href="/login"'), 'the signed-out page has no sign-in link');
        for (const page of ['pricing', 'terms', 'privacy', 'refunds', 'contact', 'security', 'dpa']) {
          expect(res.body.includes(`href="/${page}"`), `the signed-out page has no link to /${page}`);
        }
        expect(header(res, 'cache-control') === 'no-store', 'the dashboard is cacheable');
        expect(header(res, 'x-content-type-options') === 'nosniff', 'no nosniff header');
        expect(header(res, 'referrer-policy') === 'same-origin', `referrer policy ${header(res, 'referrer-policy')}`);
        expect(header(res, 'content-security-policy').includes("frame-ancestors 'none'"), 'no frame-ancestors in the CSP');
        return 'signed-out page with security headers';
      },
    },
  ];
  if (options.signIn) {
    list.push({
      name: 'sign-in hands over to WorkOS',
      async run() {
        const res = await get(`${app}/login`);
        expect(res.status === 303, `status ${res.status}, expected 303`);
        const location = new URL(header(res, 'location'));
        expect(`${location.origin}${location.pathname}` === WORKOS_AUTHORIZE, `redirects to ${location.origin}${location.pathname}`);
        const args = location.searchParams;
        expect(args.get('redirect_uri') === `${app}/auth/callback`, `redirect_uri is ${args.get('redirect_uri')}`);
        expect(/^client_[A-Za-z0-9]+$/.test(args.get('client_id') ?? ''), 'no WorkOS client ID');
        expect(args.get('code_challenge_method') === 'S256', 'no PKCE challenge');
        const cookie = header(res, 'set-cookie');
        expect(/__Host-krnl_cloud_flow=/.test(cookie) && /Secure/.test(cookie) && /HttpOnly/.test(cookie), 'no secure sign-in cookie');
        return `client ${args.get('client_id')}`;
      },
    });
  }
  list.push(
    {
      name: 'operator routes need a token',
      async run() {
        const res = await get(`${app}/api/operator/ops`);
        expect(res.status === 401 || res.status === 404, `status ${res.status}, expected 401`);
        expect(!res.body.includes('"workspaces"'), 'operator data without a token');
        return res.status === 401 ? 'refused without a token' : 'not configured (404): KRNL_CLOUD_OPERATOR_TOKEN is unset';
      },
    },
    {
      name: 'unknown workspace host',
      async run() {
        const res = await get(`${stranger}/`);
        expect(res.status === 404, `status ${res.status}, expected 404`);
        expect(res.body === 'Workspace not found.', `body ${JSON.stringify(res.body.slice(0, 80))}`);
        const health = await get(`${stranger}/healthz`);
        expect(health.status === 404, `its /healthz answered ${health.status}, expected 404`);
        return `${new URL(stranger).host} reaches the gateway and is refused`;
      },
    },
  );
  if (!options.connect) {
    list.push({
      name: 'plain HTTP moves to HTTPS',
      async run() {
        const res = await get(`http://app.${options.domain}/healthz`);
        expect([301, 302, 307, 308].includes(res.status), `status ${res.status}, expected a redirect`);
        expect(header(res, 'location').startsWith(`https://app.${options.domain}/`), `redirects to ${header(res, 'location')}`);
        return `${res.status} to HTTPS`;
      },
    });
  }
  return list;
}

export async function run(options, send = request) {
  const results = [];
  for (const check of checks(options, send)) {
    const started = Date.now();
    try {
      const detail = await check.run();
      results.push({ name: check.name, ok: true, detail, ms: Date.now() - started });
    } catch (error) {
      results.push({ name: check.name, ok: false, detail: error.message, ms: Date.now() - started });
    }
  }
  return results;
}

async function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`cloud-smoke: ${error.message}. Run with --help.`);
    return 2;
  }
  if (options.help) {
    console.log('Usage: node krnl/tools/cloud-smoke.mjs [--domain krnlcloud.app] [--commit SHA] [--skip-sign-in] [--connect HOST:PORT] [--json]');
    return 0;
  }
  const results = await run(options);
  if (options.json) {
    console.log(JSON.stringify({ domain: options.domain, results }, null, 2));
  } else {
    for (const result of results) console.log(`${result.ok ? 'ok  ' : 'FAIL'}  ${result.name}: ${result.detail} (${result.ms} ms)`);
  }
  const failed = results.filter((result) => !result.ok).length;
  if (!options.json) console.log(failed ? `${failed} of ${results.length} checks failed` : `all ${results.length} checks passed`);
  return failed ? 1 : 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  process.exitCode = await main();
}

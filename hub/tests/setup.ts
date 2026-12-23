// One encrypted, disposable workspace store per test. The core serves real RPCs,
// including query dependencies and write notices for the browser cache tests.
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getFunctionName, type FunctionReference, type FunctionArgs, type FunctionReturnType } from 'convex/server';
import { ConvexError, convexToJson, jsonToConvex, type JSONValue } from 'convex/values';
import { onTestFinished } from 'vitest';
import { startCore } from '../scripts/localCore';
import { api } from '../shared/api';
import { core } from './core';

// happy-dom's browser fetch enforces CORS. This is the test runner's own HTTP client.
import { fetch as request, Headers, type RequestInit } from 'undici';
type Row = { table: string; fields?: Record<string, unknown>; patch?: string; delete?: string };
type Notice = { topic: string; tables: string[] };

export function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'krnl-hub-'));
  const key = randomBytes(32).toString('hex');
  const notices: Notice[] = [];
  let server: Awaited<ReturnType<typeof startCore>> | undefined;
  let owner = '';
  let settings: NodeJS.ProcessEnv = {};
  const stop = async () => {
    await server?.stop();
    server = undefined;
  };
  onTestFinished(async () => {
    await stop();
    rmSync(dir, { recursive: true, force: true });
  });
  async function fetch(path: string, init: RequestInit = {}, as = owner) {
    server ??= await startCore(dir, key, settings, owner);
    const headers = new Headers(init.headers);
    if (!headers.has('authorization')) headers.set('authorization', 'Bearer ' + server.token);
    if (as !== owner) headers.set('x-krnl-person', as.toLowerCase());
    return request(server.url + path, { ...init, headers });
  }
  async function batch(calls: unknown[], as = owner) {
    const res = await fetch(
      '/api/rpc',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ calls }),
      },
      as,
    );
    if (!res.ok) throw new Error('RPC failed with HTTP ' + res.status);
    return ((await res.json()) as { results: Array<{ status: string; errorData?: JSONValue; errorMessage?: string; value: JSONValue; writes?: Notice[] }> }).results;
  }
  function caller(name: string) {
    owner ||= name;
    function call<K extends 'query' | 'mutation' | 'action'>(kind: K) {
      return async <F extends FunctionReference<K>>(ref: F, args: FunctionArgs<F>): Promise<FunctionReturnType<F>> => {
        const path = getFunctionName(ref);
        const [r] = await batch([{ kind, path, args: convexToJson(args) }], name);
        if (r.status !== 'success') {
          if (r.errorData) throw new ConvexError(jsonToConvex(r.errorData));
          throw new Error(path + ': ' + r.errorMessage);
        }
        notices.push(...(r.writes ?? []));
        return jsonToConvex(r.value) as FunctionReturnType<F>;
      };
    }
    return { query: call('query'), mutation: call('mutation'), action: call('action') };
  }
  return {
    caller,
    notices,
    batch,
    fetch,
    async configure(env: NodeJS.ProcessEnv) {
      await stop();
      settings = env;
    },
    async seed(rows: Row[]): Promise<string[]> {
      await stop();
      return core('Seed', rows, dir, key);
    },
    async finishAllScheduledFunctions() {
      // Each response follows a read of the job queue. Keep draining it under
      // the test's own deadline, including jobs scheduled by the previous job.
      while (server) {
        const response = await fetch('/api/test/jobs');
        if (!response.ok) throw new Error('Build the core with test-identities');
        const { busy } = (await response.json()) as { busy: number };
        if (busy === 0) return;
        if (!Number.isInteger(busy) || busy < 0) throw new Error('Invalid job count');
      }
      throw new Error('The core stopped before the job queue drained');
    },
  };
}

export async function signIn(t: ReturnType<typeof setup>, name: string) {
  const person = t.caller(name);
  await person.mutation(api.users.ensure, { name });
  return person;
}

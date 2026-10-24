// What the Enable releases tests share: the settings of a KRNL OS that can enable releases, a stand-in for
// WorkOS's user endpoint, and a `fetch` that routes to it and to the what changed? stand-in
// (.claude/skills/verify/features/releases/provision-standin.mjs, which checks the assertion the way
// what changed? does, without sharing code with KRNL OS).
import { randomBytes } from 'node:crypto';
import { vi } from 'vitest';
import { createStandin, type Standin } from '../../../.claude/skills/verify/features/releases/provision-standin.mjs';

export const OS = 'https://os.krnl.studio';
export const CHANGES = 'https://changes.krnl.studio';
export const S1 = randomBytes(32).toString('hex');
export const S2 = randomBytes(32).toString('hex');
export const ENCRYPTION_KEY = Buffer.alloc(32, 8).toString('base64');

export type { Standin };
/** A what changed? that trusts this KRNL OS and accepts the secret(s) given. */
export const whatChanged = (secrets: string[] = [S1]): Standin => createStandin({ origin: CHANGES, krnlOrigin: OS, secrets });

export type WorkosUser = { email: string; email_verified?: unknown; first_name?: string | null; last_name?: string | null; id?: string };
/** WorkOS's `GET /user_management/users/{id}`, for the people a test names. */
export function workosStub() {
  const users = new Map<string, WorkosUser>();
  const stub = {
    users,
    calls: [] as string[],
    /** Make WorkOS answer this instead of the user: a status, or 'drop' for a dead connection. */
    fail: null as null | number | 'drop',
    person: (sub: string, user: WorkosUser) => users.set(sub, user),
    handle(request: Request): Response {
      const path = new URL(request.url).pathname;
      stub.calls.push(`${request.method} ${path}`);
      if (stub.fail === 'drop') throw new TypeError('fetch failed');
      if (stub.fail) return Response.json({ code: 'internal', message: 'WorkOS is unwell for asha@example.com' }, { status: stub.fail });
      const id = /^\/user_management\/users\/([^/]+)$/.exec(path)?.[1];
      const user = id ? users.get(decodeURIComponent(id)) : undefined;
      if (request.method !== 'GET' || !id || !user) return Response.json({ code: 'entity_not_found', message: 'No such user' }, { status: 404 });
      return Response.json({ object: 'user', id: user.id ?? decodeURIComponent(id), email_verified: true, first_name: null, last_name: null, ...user });
    },
  };
  return stub;
}

/** Every request the server made, as the stub saw it. */
export type Seen = { method: string; url: string; init: RequestInit | undefined };

/** A `fetch` for the tests: WorkOS and what changed? are stand-ins, and a request to anywhere else fails. */
export function routedFetch(parts: {
  workos: ReturnType<typeof workosStub>;
  whatChanged?: Standin;
  other?: (request: Request) => Response | Promise<Response>;
  /** Runs first for every request; throw to make the request fail like a network error. */
  before?: (request: Request) => void | Promise<void>;
}) {
  const seen: Seen[] = [];
  const fn = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input as string, init);
    seen.push({ method: request.method, url: request.url, init });
    await parts.before?.(request);
    const origin = new URL(request.url).origin;
    if (origin === 'https://api.workos.com') return parts.workos.handle(request);
    if (parts.whatChanged && origin === CHANGES) return parts.whatChanged.handle(request);
    if (parts.other) return parts.other(request);
    throw new TypeError(`The test closed the network: ${request.method} ${request.url}`);
  });
  return Object.assign(fn, { seen });
}

/** The settings of a KRNL OS that can enable releases. Pass overrides to break one. */
export function enableEnv(over: Record<string, string | undefined> = {}) {
  const env: Record<string, string | undefined> = {
    WORKOS_API_KEY: 'sk_test_key',
    WORKOS_CLIENT_ID: 'client_main',
    ATLAS_PUBLIC_URL: OS,
    WHAT_CHANGED_ORIGIN: CHANGES,
    WHAT_CHANGED_SECRET: S1,
    WHAT_CHANGED_ENCRYPTION_KEY: ENCRYPTION_KEY,
    ...over,
  };
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined) vi.stubEnv(name, '');
    else vi.stubEnv(name, value);
  }
  // An empty value is an unset one to the server; remove it so `undefined` really is.
  for (const [name, value] of Object.entries(env)) if (value === undefined) delete process.env[name];
}

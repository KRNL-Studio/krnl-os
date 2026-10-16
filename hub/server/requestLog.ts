// A correlation id for each request to /api. It comes from the caller's `x-request-id` when that
// looks like one, else Vercel's own id, else a new one. It is sent back in the response's
// `x-request-id`, and every console line written while the request runs (its functions, the
// engine, the background work it starts) begins with `[req <id>]`, so one request's logs can be
// found together.
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';

const store = new AsyncLocalStorage<string>();
const GOOD = /^[\w.:-]{8,100}$/;

export function requestIdOf(req: Request): string {
  const own = req.headers.get('x-request-id');
  if (own && GOOD.test(own)) return own;
  const vercel = req.headers.get('x-vercel-id');
  if (vercel && GOOD.test(vercel)) return vercel;
  return randomUUID();
}

/** The id of the request this code is running for, if any. */
export const currentRequestId = (): string | undefined => store.getStore();

const ours = new WeakSet<object>();
/** Wrap the console's writers, again if something has replaced one since (a test's spy). */
function install() {
  for (const level of ['log', 'info', 'warn', 'error'] as const) {
    const original = Reflect.get(console, level) as (...args: unknown[]) => void;
    if (ours.has(original)) continue;
    const write = (...args: unknown[]) => original.apply(console, args);
    const tagged = (...args: unknown[]) => {
      const id = store.getStore();
      if (id) write(`[req ${id}]`, ...args);
      else write(...args);
    };
    ours.add(tagged);
    console[level] = tagged;
  }
}

export function withRequestId<T>(id: string, run: () => Promise<T>): Promise<T> {
  install();
  return store.run(id, run);
}

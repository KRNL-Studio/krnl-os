// Error reports (KOB-39): the endpoint the browser's error boundaries send to, and the hook that
// reports an RPC call which failed with a server error. Both are recorded by convex/clientErrors.ts,
// which scrubs and counts them. Reporting never gets in the way: whatever goes wrong here is logged
// and dropped.
import type { Sql } from 'postgres';
import { identify } from './auth';
import { newRoot, runMutation } from './engine/runtime';
import { rpcCaller, takeRpcCalls } from './rpcLimit';
import { deployedCommit } from './version';

/** Reports per minute from one person (or one address, when signed out). */
export const CLIENT_ERRORS_PER_MINUTE = 10;
/** A report is a message and a path. Anything larger is not one. */
const BODY_LIMIT = 4096;

const empty = (status: number, headers: Record<string, string> = {}) =>
  new Response(null, { status, headers: { 'cache-control': 'no-store', ...headers } });
const record = (args: Record<string, unknown>, identity: Awaited<ReturnType<typeof identify>> = null) =>
  runMutation(newRoot(identity), { component: '', udfPath: 'clientErrors:record' }, args);

/** POST /api/client-error: `{ message, route, workspaceId? }` from the browser. Signed in or not (an
 *  error can happen on the sign-in page), but held to a small limit either way. */
export async function handleClientError(
  req: Request,
  ctx: { sql: Sql<any>; schema: string; ip: string | null },
): Promise<Response> {
  let identity = null;
  try {
    identity = await identify(req);
  } catch {
    // A token that no longer verifies is an anonymous report, not a refused one.
  }
  const allowed = await takeRpcCalls(
    ctx.sql,
    ctx.schema,
    `err:${rpcCaller(identity, ctx.ip)}`,
    1,
    Date.now(),
    CLIENT_ERRORS_PER_MINUTE,
  );
  if (!allowed.ok) return empty(429, { 'retry-after': String(allowed.retryAfter) });
  const text = await req.text();
  if (text.length > BODY_LIMIT) return empty(413);
  let body: { message?: unknown; route?: unknown; workspaceId?: unknown } | null = null;
  try {
    body = JSON.parse(text);
  } catch {
    // Handled below.
  }
  if (!body || typeof body.message !== 'string' || !body.message.trim() || typeof body.route !== 'string')
    return empty(400);
  try {
    await record(
      {
        source: 'browser',
        message: body.message,
        route: body.route,
        ...(typeof body.workspaceId === 'string' ? { workspaceId: body.workspaceId } : {}),
      },
      identity,
    );
  } catch (error) {
    console.error('[client-errors] could not record a report', error);
    return empty(500);
  }
  return empty(204);
}

// The same server error can happen on every request for a while. Each instance reports one in a
// while, with how many it held back, so a bad deploy writes a row a minute and not a row a request.
const HOLD_MS = 30_000;
const recent = new Map<string, { at: number; held: number }>();
// And however many different errors there are, an instance writes only so many a minute: a caller can
// make the message vary (the name of a field the call does not take), and each report is a write.
export const SERVER_REPORTS_PER_MINUTE = 30;
let minute = { from: 0, reported: 0 };

/** Whether a failed call is the caller's own doing and not ours to record: arguments the function does not take,
 *  sent with no sign-in. Anyone can send those, each report is a write, and they would use up the minute's
 *  reports that a real error needs (kob-499). The app's own wrong arguments, sent signed in, are still recorded. */
export function callersOwn(identity: unknown, error: unknown): boolean {
  return !identity && error instanceof Error && error.message.startsWith('ArgumentValidationError:');
}

/** Report an RPC call that failed with an error the function did not mean to throw. Resolves when it is
 *  recorded (or held back, or dropped), never rejects. */
export function reportServerError(udfPath: string, error: unknown, now = Date.now()): Promise<void> {
  const text =
    error instanceof Error
      ? error.name && error.name !== 'Error'
        ? `${error.name}: ${error.message}`
        : error.message
      : String(error);
  const key = `${udfPath}\n${text.replace(/\d+/g, '#')}`;
  const last = recent.get(key);
  if (last && now - last.at < HOLD_MS) {
    last.held++;
    return Promise.resolve();
  }
  if (now - minute.from >= 60_000) minute = { from: now, reported: 0 };
  if (minute.reported >= SERVER_REPORTS_PER_MINUTE) return Promise.resolve();
  minute.reported++;
  if (recent.size >= 200) recent.clear();
  recent.set(key, { at: now, held: 0 });
  const count = 1 + (last?.held ?? 0);
  return record({
    source: 'server',
    message: text,
    route: udfPath,
    count,
    ...(deployedCommit() ? { commit: deployedCommit() } : {}),
  }).then(
    () => undefined,
    (reason) => console.error('[client-errors] could not record a server error', reason),
  );
}

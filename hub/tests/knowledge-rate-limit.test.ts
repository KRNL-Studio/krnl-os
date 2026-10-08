import { afterEach, expect, test, vi } from 'vitest';
import http from '../convex/http';
import { dispatch } from '../convex/agentDispatch';
import { limiter } from '../convex/agentLimits';

afterEach(() => vi.restoreAllMocks());

test.each(['knowledge_export', 'file_read', 'knowledge_import'])('%s reports a standard Retry-After before executing a blocked call', async action => {
  vi.spyOn(limiter, 'limit').mockResolvedValue({ ok: false, retryAfter: 1250 });
  const blocked = vi.fn(async () => { throw new Error('A blocked call must not execute'); });
  const context = { runAction: blocked, runQuery: blocked, runMutation: blocked };
  // The route hands every agent call to the shared dispatch (also used by remote MCP agents)...
  const run = (dispatch as any)._handler;
  context.runAction = vi.fn((_ref: unknown, args: any) => run(context, args)) as typeof blocked;
  const route = http.lookup('/api/agent', 'POST');
  const handler = (route![0] as any)._handler;
  const response: Response = await handler(context, new Request('https://atlas.test/api/agent', {
    method: 'POST',
    headers: { authorization: 'Bearer test-key', 'content-type': 'application/json' },
    body: JSON.stringify({ agent: 'exporter', action, args: {} }),
  }));
  // ...which refuses before running anything.
  expect(response.status).toBe(429);
  expect(response.headers.get('retry-after')).toBe('2');
  expect(await response.json()).toMatchObject({ error: { code: 'rate_limited', message: expect.stringContaining('2s') } });
  expect(context.runAction).toHaveBeenCalledTimes(1);
  expect(blocked).not.toHaveBeenCalled();
});

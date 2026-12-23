/* The way from the open space to another of the person's on KRNL Cloud. The backend client talks to it as to any
   home, so the Inbox's own components run there unchanged. Each request goes to the open space's address, and the
   control plane passes it on (docs/spaces.md, "The joined Inbox"). It carries the Inbox's reads and answers only:
   no live updates, uploads or anything else. */
import { CALLS_AT_ONCE, type SpaceAnswer, type SpaceState } from '../../shared/spaces';
import { RESTING } from '../backend/client';
import type { HomeTransport } from '../homes/transport';
import { notDone } from './words';

type Call = { kind: string; path: string; args: unknown };
/** A write there makes everything shown from there be read again, as nothing else says what it changed. */
const ALL = [{ topic: 'space', tables: ['all'] }];

export function spaceTransport(
  open: HomeTransport,
  space: { id: string; name: string; address: string },
  /** `closed`: why the person's own AIs stay out of it, if they do. */
  heard: (state: SpaceState, closed: string | null) => void,
  /** The AI that `$ai` stands for in an argument. */
  about?: string,
): HomeTransport {
  const ask = async (calls: Call[], init: RequestInit): Promise<unknown[] | Response> => {
    const res = await open.fetch(`/api/spaces/${space.id}/rpc`, { ...init, body: JSON.stringify({ calls, about }) });
    // Asked for too often, or the way there is down: the client waits and asks again.
    if (res.status === 429 || res.status >= 500) return res;
    // The open space's own client finds out that the person is signed out, and asks them to sign in.
    if (!res.ok && res.status !== 401)
      return calls.map(() => ({ status: 'error', errorMessage: `Open ${space.name} to do this.` }));
    const answer: SpaceAnswer = res.ok ? await res.json() : { state: 'slow', sent: false };
    heard(answer.state, answer.state === 'ready' ? answer.closed : null);
    if (answer.state !== 'ready') {
      const errorMessage = notDone(space.name, answer.state, answer.sent);
      return calls.map(() => ({ status: 'error', errorMessage, code: RESTING }));
    }
    return answer.results.map((result, i) =>
      Object.assign({}, result, calls[i].kind === 'query' ? { deps: ALL } : { writes: ALL }),
    );
  };
  return {
    homeId: [open.homeId, space.id, about].filter(Boolean).join('.'),
    // Links to files there are read against its own address.
    remote: true,
    origin: space.address,
    async fetch(path, init = {}) {
      if (path === '/healthz') return open.fetch(open.remote ? path : '/api/config', init);
      if (path !== '/api/rpc') throw new TypeError(`Not offered from another space: ${path}`);
      const { calls } = JSON.parse(init.body as string) as { calls: (Call & { opId?: string })[] };
      const plain = calls.map(({ kind, path, args }) => ({ kind, path, args }));
      const parts = [];
      for (let i = 0; i < plain.length; i += CALLS_AT_ONCE) parts.push(ask(plain.slice(i, i + CALLS_AT_ONCE), init));
      const answers = await Promise.all(parts);
      const refused = answers.find((answer) => answer instanceof Response);
      return refused ?? Response.json({ results: answers.flat() });
    },
    // It has none, and must not listen where the build says the open one's are.
    realtime: () => ({ url: '', key: '' }),
  };
}

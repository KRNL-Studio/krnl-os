import type { RealtimeChannel, RealtimeClient } from '@supabase/realtime-js';
import type { HomeTransport } from '../homes/transport';

/** A page that closes can take its socket with it before its "bye" leaves, and then the others would see it for
 *  another 40 seconds. So the bye is also posted to Realtime's broadcast endpoint, in a request that outlives the
 *  page. Call it from `pagehide`, as well as sending on the channel.
 *
 *  It is signed with this page's Realtime pass, which is all the endpoint takes. A remote home's farewell goes
 *  through its transport's `broadcast` (on the desktop, the native side, which sends the pass and never the
 *  home's own token); the Local home's is the browser's own request, as it always was. */
export function postBye(
  rt: RealtimeClient,
  channel: RealtimeChannel,
  payload: Record<string, unknown>,
  transport?: Pick<HomeTransport, 'broadcast'>,
) {
  const pass = rt.accessTokenValue;
  if (!pass) return;
  const body = JSON.stringify({ messages: [{ topic: channel.subTopic, event: 'bye', payload, private: true }] });
  if (transport?.broadcast) {
    void transport.broadcast(pass, body).catch(() => {});
    return;
  }
  void fetch(channel.broadcastEndpointURL, {
    method: 'POST',
    keepalive: true,
    headers: { 'apikey': rt.apiKey ?? '', 'content-type': 'application/json', 'authorization': `Bearer ${pass}` },
    body,
  }).catch(() => {});
}

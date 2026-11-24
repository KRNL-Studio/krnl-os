import type { RealtimeChannel, RealtimeClient } from '@supabase/realtime-js';

/** A page that closes can take its socket with it before its "bye" leaves, and then the others would see it for
 *  another 40 seconds. So the bye is also posted to Realtime's broadcast endpoint, in a request that outlives the
 *  page. Call it from `pagehide`, as well as sending on the channel. `send` is the open home's own request
 *  (`ConvexReactClient.fetch`), so a remote home's farewell goes to that home. */
export function postBye(
  rt: RealtimeClient,
  channel: RealtimeChannel,
  payload: Record<string, unknown>,
  send: (url: string, init: RequestInit) => Promise<Response> = (url, init) => fetch(url, init),
) {
  if (!rt.accessTokenValue) return;
  void send(channel.broadcastEndpointURL, {
    method: 'POST',
    keepalive: true,
    headers: {
      'apikey': rt.apiKey ?? '',
      'content-type': 'application/json',
      'authorization': `Bearer ${rt.accessTokenValue}`,
    },
    body: JSON.stringify({ messages: [{ topic: channel.subTopic, event: 'bye', payload, private: true }] }),
  }).catch(() => {});
}

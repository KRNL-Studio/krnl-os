// KRNL Cloud's front door (docs/cloud-deploy.md, "The front door"). It runs in the city nearest the visitor, for
// every name on krnlcloud.app, and passes everything on down the tunnel the control plane keeps open.
const TUNNEL = 'way-in.krnlcloud.app';
const FLY = 'krnl-cloud.fly.dev';
const LEAVE_IT = 30_000;

let tunnelDownUntil = 0;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    // The tunnel's own name is on krnlcloud.app too.
    if (url.host === TUNNEL) return fetch(request);
    if (url.protocol === 'http:') return Response.redirect(`https://${url.host}${url.pathname}${url.search}`, 301);
    const headers = new Headers(request.headers);
    headers.set('x-krnl-door-key', env.DOOR_KEY);
    headers.set('x-krnl-door-host', url.host);
    headers.set('x-krnl-door-caller', request.headers.get('cf-connecting-ip') ?? '');
    const pass = (host) => {
      const to = new URL(url);
      to.host = host;
      return fetch(to, { method: request.method, headers, body: request.body, redirect: 'manual' });
    };
    if (Date.now() < tunnelDownUntil) return pass(FLY);
    const answer = await pass(TUNNEL).catch(() => new Response(null, { status: 502 }));
    // The control plane marks whatever comes down the tunnel. An answer without the mark is Cloudflare's own.
    if (answer.webSocket || answer.headers.has('x-krnl-door')) return answer;
    tunnelDownUntil = Date.now() + LEAVE_IT;
    // A body can only be sent once. Whoever sent one tries again, and goes the other way.
    return request.body ? answer : pass(FLY);
  },
};

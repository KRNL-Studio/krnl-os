/*
 * atlas-live: live subscriptions to Atlas for the agent kit (the runner and atlas-feed).
 *
 * Polling is what makes background agents expensive: every poll is a function call and
 * reads, even when nothing changed. A subscription costs nothing while idle; Atlas pushes
 * a new result only when something the query read changes.
 *
 * It uses Convex's own client when it is installed next to these scripts (setup.sh runs
 * `npm install convex` in ~/.atlas when npm is available). Without it, live() returns null
 * and the caller falls back to a slow poll.
 */

/** The deployment's client URL: the agent config holds the HTTP (.convex.site) one. */
export const cloudUrl = (cfg) => cfg.cloud || String(cfg.url).replace(/\.convex\.site\/*$/, '.convex.cloud');

/** A connection, or null when the Convex client is not installed or the runtime has no WebSocket. */
export async function live(cfg, log = () => {}) {
  if (typeof globalThis.WebSocket !== 'function') {
    log('no WebSocket in this Node (needs 22+); polling instead');
    return null;
  }
  let browser, server;
  try {
    browser = await import('convex/browser');
    server = await import('convex/server');
  } catch {
    log('the convex package is not installed next to this script; polling instead (npm install --prefix ~/.atlas convex)');
    return null;
  }
  const client = new browser.ConvexClient(cloudUrl(cfg), { unsavedChangesWarning: false });
  return {
    /** Call onUpdate with every new result of the query; returns a function that stops watching. */
    watch(name, args, onUpdate, onError) {
      return client.onUpdate(server.makeFunctionReference(name), args, onUpdate, onError);
    },
    close: () => client.close(),
  };
}

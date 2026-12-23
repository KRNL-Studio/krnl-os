/*
 * atlas-live: live queries for the agent kit (the runner and atlas-feed), with no dependencies.
 *
 * Polling is what makes background agents expensive: every poll is a call and reads,
 * even when nothing changed. A live query here costs nothing while idle: Atlas answers
 * a query with the Realtime topics it read, and this re-runs it only when a write is
 * announced on one of them (a message posted, a run queued).
 *
 * It speaks Supabase Realtime's websocket protocol directly (Node 22+ has WebSocket),
 * so nothing needs installing. Without WebSocket, live() returns null and the caller
 * falls back to a slow poll.
 */

import { setImmediate as turn } from 'node:timers/promises';

const WORKS = typeof globalThis.WebSocket === 'function';

/** Atlas's origin: agent.json's url (older kits pointed it at Convex; that is mapped here). */
export const apiBase = (cfg) => String(cfg.url).replace(/\/+$/, '');

/**
 * Whether a pass may go to the realtime server at `realtime`, which is told it in the socket's frames:
 * over https or wss always, and in the clear only to the host KRNL OS itself is reached at in the clear,
 * where the key already goes (KOB-505).
 */
export function maySendPass(hub, realtime) {
  let h, rt;
  try {
    h = new URL(hub);
    rt = new URL(realtime);
  } catch {
    return false;
  }
  if (rt.protocol === 'https:' || rt.protocol === 'wss:') return true;
  if (rt.protocol === 'http:' || rt.protocol === 'ws:') return h.protocol === 'http:' && h.hostname === rt.hostname;
  return false;
}

// No call here follows a redirect: it would send the key, or a query's arguments, on to wherever it pointed (KOB-505).
async function rpc(cfg, name, args) {
  const res = await fetch(`${apiBase(cfg)}/api/rpc`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ calls: [{ kind: 'query', path: name, args }] }),
    redirect: 'error',
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const r = (await res.json()).results?.[0];
  if (!r || r.status !== 'success') throw new Error(r?.errorData?.message || r?.errorMessage || 'Query failed');
  return r;
}

/** A connection, or null when live updates are unavailable here. */
export async function live(cfg, log = () => {}) {
  if (!WORKS) {
    log('no WebSocket in this Node (needs 22+); polling instead');
    return null;
  }
  let rt;
  try {
    const res = await fetch(`${apiBase(cfg)}/api/config`, { redirect: 'error', signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    rt = (await res.json()).realtime;
  } catch (e) {
    log(`could not reach KRNL OS for live updates (${e.message}); polling instead`);
    return null;
  }
  if (!rt?.url || !rt?.key) {
    log('this KRNL OS server has no live updates; polling instead');
    return null;
  }
  if (!maySendPass(apiBase(cfg), rt.url)) {
    log("this KRNL OS server's live updates are not over https; polling instead");
    return null;
  }
  // Channels are private: Realtime admits this device only with a pass from Atlas, which names
  // the key's workspace and lasts ten minutes. It is renewed before it runs out.
  let pass = null;
  let refreshing = null;
  const freshPass = async (force = false) => {
    if (!force && pass && pass.expiresAt - Date.now() > 120_000) return pass.token;
    refreshing ??= (async () => {
      const res = await fetch(`${apiBase(cfg)}/api/realtime-token`, {
        method: 'POST',
        headers: { authorization: `Bearer ${cfg.key}` },
        redirect: 'error',
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const next = (await res.json()).pass;
      if (!next?.token) throw new Error('no pass');
      pass = next;
      return pass.token;
    })().finally(() => { refreshing = null; });
    return refreshing;
  };
  try {
    await freshPass();
  } catch (e) {
    log(`could not get a live-updates pass (${e.message}); polling instead`);
    return null;
  }

  const watches = new Set();
  const topics = new Map();
  let ws = null;
  let readyToJoin = false;
  let ref = 0;
  let heartbeat = null;
  let reconnect = null;
  let backoff = 1000;
  let closed = false;

  const send = (msg) => {
    if (closed || ws?.readyState !== 1) return null;
    const sent = String(++ref);
    ws.send(JSON.stringify({ ...msg, ref: sent }));
    return sent;
  };
  function join(topic, state) {
    if (!readyToJoin) return;
    state.pending = send({
      topic: `realtime:${topic}`,
      event: 'phx_join',
      join_ref: String(ref + 1),
      payload: { config: { broadcast: { self: false }, presence: { key: '' }, private: true }, access_token: pass?.token },
    });
    if (state.pending) state.timer = setTimeout(() => retryJoin(topic, state), 10_000);
  }

  function retryJoin(topic, state) {
    clearTimeout(state.timer);
    state.pending = null;
    state.joined = null;
    const socket = ws;
    const delay = Math.min(60_000, 1000 * 2 ** Math.min(state.failures++, 6));
    state.timer = setTimeout(async () => {
      await renew(true);
      if (ws === socket && topics.get(topic) === state) join(topic, state);
    }, delay);
  }
  // A renewed pass goes to every channel, as Supabase's own client does.
  const renew = async (force = false) => {
    const before = pass?.token;
    try {
      const token = await freshPass(force);
      if (token !== before) for (const t of topics.keys()) send({ topic: `realtime:${t}`, event: 'access_token', payload: { access_token: token } });
    } catch {
      // Keep the current pass; the next heartbeat tries again.
    }
  };

  function connect() {
    if (closed) return;
    const socket = new WebSocket(`${rt.url.replace(/^http/, 'ws')}/realtime/v1/websocket?apikey=${encodeURIComponent(rt.key)}&vsn=1.0.0`);
    ws = socket;
    socket.onopen = async () => {
      backoff = 1000;
      await renew();
      if (ws !== socket || closed) return;
      readyToJoin = true;
      for (const [topic, state] of topics) join(topic, state);
      heartbeat = setInterval(() => {
        send({ topic: 'phoenix', event: 'heartbeat', payload: {} });
        void renew();
      }, 25_000);
      // Anything may have happened while disconnected.
      for (const w of watches) w.refresh();
    };
    socket.onmessage = (ev) => {
      if (ws !== socket || closed) return;
      let m;
      try {
        m = JSON.parse(ev.data);
      } catch {
        return;
      }
      const topic = String(m.topic).replace(/^realtime:/, '');
      const state = topics.get(topic);
      if (m.event === 'phx_error' || m.event === 'phx_close') {
        const ref = m.join_ref ?? m.ref;
        // The first Phoenix serializer can send a channel error without a reference.
        if (state && (ref == null ? state.joined !== null : String(ref) === (state.joined ?? state.pending)))
          retryJoin(topic, state);
        return;
      }
      if (m.event === 'phx_reply') {
        if (!state?.pending || state.pending !== String(m.ref)) return;
        if (m.payload?.status !== 'ok') return retryJoin(topic, state);
        clearTimeout(state.timer);
        state.joined = state.pending;
        state.pending = null;
        state.failures = 0;
        // A change may have landed after the query but before this subscription started.
        for (const w of watches) if (w.dependsOn(topic)) void w.refresh();
        return;
      }
      if (m.event !== 'broadcast' || m.payload?.event !== 'changed') return;
      const tables = m.payload.payload?.tables ?? [];
      for (const w of watches) if (w.hears(topic, tables)) w.refresh();
    };
    socket.onclose = () => {
      if (ws !== socket) return;
      ws = null;
      readyToJoin = false;
      clearInterval(heartbeat);
      for (const state of topics.values()) {
        clearTimeout(state.timer);
        state.joined = null;
        state.pending = null;
      }
      if (closed) return;
      reconnect = setTimeout(connect, backoff);
      backoff = Math.min(backoff * 2, 60_000);
    };
    socket.onerror = () => {};
  }
  connect();

  function track(deps, delta) {
    for (const d of deps) {
      const state = topics.get(d.topic);
      if (state && state.count + delta <= 0) {
        clearTimeout(state.timer);
        topics.delete(d.topic);
        send({ topic: `realtime:${d.topic}`, event: 'phx_leave', payload: {} });
      } else if (state) {
        state.count += delta;
      } else if (delta > 0) {
        const first = { count: 1, pending: null, joined: null, failures: 0, timer: null };
        topics.set(d.topic, first);
        join(d.topic, first);
      }
    }
  }

  return {
    /** Call onUpdate with every new result of the query; returns a function that stops watching. */
    watch(name, args, onUpdate, onError = () => {}) {
      let deps = [];
      let running = false;
      let again = false;
      let stopped = false;
      // A query that fails leaves the watch with no topics to hear, so it is asked again with backoff.
      // Until it succeeds once more, nothing else would wake it.
      let failures = 0;
      let retry = null;
      const w = {
        dependsOn: (topic) => deps.some((d) => d.topic === topic),
        hears: (topic, tables) => deps.some((d) => d.topic === topic && d.tables.some((t) => tables.includes(t))),
        refresh: async () => {
          if (stopped || closed) return;
          if (running) return void (again = true);
          running = true;
          do {
            again = false;
            try {
              const r = await rpc(cfg, name, args);
              // Node has the connection free again a turn after its answer. What the update sets going (a run to claim)
              // would open another if it were asked any sooner.
              await turn();
              failures = 0;
              clearTimeout(retry);
              retry = null;
              if (stopped || closed) break;
              const next = r.deps ?? [];
              // A broadcast on an already joined topic may have reached only other watches.
              if (next.some((d) => topics.get(d.topic)?.joined != null
                && d.tables.some((table) => !deps.some((old) => old.topic === d.topic && old.tables.includes(table)))))
                again = true;
              track(next, +1);
              track(deps, -1);
              deps = next;
              if (!stopped) onUpdate(r.value);
              // And it goes ahead of asking this again.
              if (again) await turn();
            } catch (e) {
              onError(e);
              if (!stopped && !closed && !retry) {
                failures += 1;
                const wait = Math.min(60_000, 1000 * 2 ** Math.min(failures, 6));
                retry = setTimeout(() => {
                  retry = null;
                  void w.refresh();
                }, wait);
              }
            }
          } while (again && !stopped);
          running = false;
        },
      };
      watches.add(w);
      void w.refresh();
      return () => {
        stopped = true;
        clearTimeout(retry);
        retry = null;
        watches.delete(w);
        track(deps, -1);
      };
    },
    close() {
      closed = true;
      clearInterval(heartbeat);
      clearTimeout(reconnect);
      for (const state of topics.values()) clearTimeout(state.timer);
      topics.clear();
      ws?.close();
    },
  };
}

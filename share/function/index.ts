/* Atlas — the `atlas-share` Supabase edge function.
 *
 * WHY verify_jwt IS OFF
 * ---------------------
 * Deploy this with `--no-verify-jwt` (or `verify_jwt = false` in config.toml).
 * That is deliberate, not an oversight. The people who open a share link are
 * strangers with no Supabase account and no JWT; requiring one would make the
 * whole feature impossible. Authorisation is instead:
 *
 *   • readers  — the share token itself: 192 bits from crypto.getRandomValues,
 *                unguessable, and the only thing that names a share. Every token
 *                that does not resolve gets the same 404, so the endpoint is not
 *                an oracle for which links exist or used to exist.
 *   • the owner — the `x-atlas-owner` header, compared as a SHA-256 hex digest
 *                against atlas.owners.key_hash with a constant-time compare.
 *
 * Nothing else is reachable. The tables have RLS on and no policies, the `atlas`
 * schema is not exposed through PostgREST, and this function is the only code
 * holding SUPABASE_DB_URL. Every query below is parameterised; no SQL is ever
 * built by string concatenation.
 *
 * The interesting code is NOT here. Validation, authorisation, rate limiting and
 * every response shape live in ./logic.js, which the Node dev server and the test
 * suite import unchanged — so what the tests exercise is what runs in production.
 * This file is the Postgres and object-storage half, and nothing more.
 *
 * Environment: SUPABASE_DB_URL, SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY,
 * and optionally ATLAS_VIEWER_BASE (default https://rohit3a.github.io/atlas-share/).
 *
 * Deploy: share/function/index.ts, share/function/logic.js AND
 * share/function/work-core.js together. work-core.js is a verbatim copy of
 * app/web/work-core.js (deploy.sh makes it) — the same reducer the app and the
 * MCP server run, so a project link replays the workspace exactly as they do.
 */

import postgres from "npm:postgres@3";
import { createClient } from "npm:@supabase/supabase-js@2";
import { CORS, errorBody, handle, LIMITS, MEDIA_NAME_RE } from "./logic.js";

const DB_URL = Deno.env.get("SUPABASE_DB_URL") ?? "";
const SUPABASE_URL = (Deno.env.get("SUPABASE_URL") ?? "").replace(/\/+$/, "");
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const VIEWER_BASE = Deno.env.get("ATLAS_VIEWER_BASE") ?? "https://rohit3a.github.io/atlas-share/";
const BUCKET = "atlas-share";

/* Supavisor in transaction mode does not keep prepared statements, and a handful
   of connections is plenty for a function that serves one person's share links. */
const sql = postgres(DB_URL, { prepare: false, max: 3, idle_timeout: 20, connect_timeout: 10 });

const storage = createClient(SUPABASE_URL, SERVICE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },
}).storage.from(BUCKET);

const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : v === null || v === undefined ? null : String(v));

// deno-lint-ignore no-explicit-any
const asShare = (r: any) => r && ({
  token: r.token, ownerId: Number(r.owner_id), kind: r.kind, ref: r.ref, title: r.title,
  payload: r.payload, createdAt: iso(r.created_at), updatedAt: iso(r.updated_at),
});

// deno-lint-ignore no-explicit-any
const asComment = (r: any) => r && ({
  id: r.id, token: r.token, author: r.author, body: r.body, anchor: r.anchor,
  parentId: r.parent_id, isOwner: r.is_owner, resolved: r.resolved, createdAt: iso(r.created_at),
});

const store = {
  async owners() {
    const rows = await sql`select id, name, key_hash from atlas.owners`;
    // deno-lint-ignore no-explicit-any
    return rows.map((r: any) => ({ id: Number(r.id), name: r.name, keyHash: r.key_hash }));
  },

  async getShare(token: string) {
    const rows = await sql`select * from atlas.shares where token = ${token}`;
    return rows.length ? asShare(rows[0]) : null;
  },

  async findShareByRef(ownerId: number, ref: string) {
    const rows = await sql`select * from atlas.shares where owner_id = ${ownerId} and ref = ${ref}`;
    return rows.length ? asShare(rows[0]) : null;
  },

  // deno-lint-ignore no-explicit-any
  async upsertShare(s: any) {
    const rows = await sql`
      insert into atlas.shares (token, owner_id, kind, ref, title, payload)
      values (${s.token}, ${s.ownerId}, ${s.kind}, ${s.ref}, ${s.title}, ${sql.json(s.payload)})
      on conflict (token) do update
        set kind = excluded.kind, ref = excluded.ref, title = excluded.title,
            payload = excluded.payload, updated_at = now()
      returning *`;
    return asShare(rows[0]);
  },

  async deleteShare(token: string) {
    // Comments go with it, by foreign key. Workspace events do not: they belong
    // to the owner, not to a link, and unpublishing must not erase history.
    await sql`delete from atlas.shares where token = ${token}`;
  },

  // ------------------------------------------------------------ storage

  mediaBase(token: string) {
    return `${SUPABASE_URL}/storage/v1/object/public/${BUCKET}/${token}`;
  },

  async listMedia(token: string) {
    const { data, error } = await storage.list(token, { limit: LIMITS.mediaPerShare + 100 });
    // A share with no folder yet is not an error, it is an empty list.
    if (error) return [];
    return (data ?? []).map(o => o.name).filter(n => MEDIA_NAME_RE.test(n));
  },

  // Uint8Array<ArrayBuffer>, not plain Uint8Array: Blob will not take a view
  // that might be over a SharedArrayBuffer, and logic.js hands us a plain one.
  async putMedia(token: string, name: string, bytes: Uint8Array<ArrayBuffer>, mime: string) {
    const { error } = await storage.upload(`${token}/${name}`, new Blob([bytes], { type: mime }), {
      contentType: mime,
      upsert: true,
      // Media names are content hashes, so a given URL never changes.
      cacheControl: "31536000",
    });
    if (error) throw new Error(`storage upload failed: ${error.message}`);
  },

  async deleteMedia(token: string) {
    const { data } = await storage.list(token, { limit: 1000 });
    const paths = (data ?? []).map(o => `${token}/${o.name}`);
    if (!paths.length) return;
    const { error } = await storage.remove(paths);
    if (error) throw new Error(`storage delete failed: ${error.message}`);
  },

  // ------------------------------------------------------------ comments

  async comments(token: string) {
    const rows = await sql`
      select * from atlas.comments
      where token = ${token} and deleted = false
      order by created_at asc, id asc`;
    return rows.map(asComment);
  },

  async getComment(id: string) {
    const rows = await sql`select * from atlas.comments where id = ${id}::uuid and deleted = false`;
    return rows.length ? asComment(rows[0]) : null;
  },

  // deno-lint-ignore no-explicit-any
  async insertComment(c: any) {
    const rows = await sql`
      insert into atlas.comments (token, author, body, anchor, parent_id, is_owner)
      values (${c.token}, ${c.author}, ${c.body}, ${c.anchor}, ${c.parentId ?? null}::uuid, ${!!c.isOwner})
      returning *`;
    return asComment(rows[0]);
  },

  async countComments(token: string, sinceMs: number) {
    const rows = await sql`
      select count(*)::int as n from atlas.comments
      where token = ${token} and created_at > ${new Date(sinceMs)}`;
    return Number(rows[0].n);
  },

  // ------------------------------------------------------------ workspace events (§6)

  /* One statement, so a batch is atomic, and `on conflict do nothing` on
     (owner_id, eid) so a client that retries a push it never saw the answer to
     changes nothing. */
  // deno-lint-ignore no-explicit-any
  async pushEvents(ownerId: number, rows: any[]) {
    let inserted = 0;
    if (rows.length) {
      const values = rows.map(r => ({
        owner_id: ownerId, eid: r.eid, t: r.t, by: r.by, ev: r.ev, body: sql.json(r.body),
      }));
      /* seq is handed out at insert and becomes visible at commit, so two pushes
         committing out of order would let a puller see 10, move its cursor past 9,
         and never be shown 9. One writer at a time per owner closes that gap; the
         lock is released with the transaction. */
      // deno-lint-ignore no-explicit-any
      const out = await sql.begin(async (tx: any) => {
        await tx`select pg_advisory_xact_lock(hashtext('atlas.events'), ${ownerId}::int)`;
        return tx`
          insert into atlas.events ${tx(values, 'owner_id', 'eid', 't', 'by', 'ev', 'body')}
          on conflict (owner_id, eid) do nothing
          returning seq`;
      });
      inserted = out.length;
    }
    return { seq: await store.maxSeq(ownerId), inserted };
  },

  async pullEvents(ownerId: number, sinceSeq: number, limit: number) {
    const rows = await sql`
      select seq, body from atlas.events
      where owner_id = ${ownerId} and seq > ${sinceSeq}
      order by seq asc limit ${limit}`;
    // deno-lint-ignore no-explicit-any
    return rows.map((r: any) => Object.assign({}, r.body, { seq: Number(r.seq) }));
  },

  async maxSeq(ownerId: number) {
    const rows = await sql`select coalesce(max(seq), 0)::bigint as seq from atlas.events where owner_id = ${ownerId}`;
    return Number(rows[0].seq);
  },

  async countCollabEvents(ownerId: number, sinceMs: number, ev: string, by: string) {
    const rows = await sql`
      select
        (count(*) filter (where "by" = ${by}))::int   as by_author,
        (count(*) filter (where "by" like '@%'))::int as by_all
      from atlas.events
      where owner_id = ${ownerId} and ev = ${ev} and created_at > ${new Date(sinceMs)}`;
    return { byAuthor: Number(rows[0].by_author), byAll: Number(rows[0].by_all) };
  },

  async setResolved(ownerId: number, commentId: string, resolved: boolean) {
    const rows = await sql`
      update atlas.comments c set resolved = ${resolved}
      from atlas.shares s
      where c.id = ${commentId}::uuid and c.token = s.token and s.owner_id = ${ownerId}
      returning c.id`;
    return rows.length > 0;
  },

  async inbox(ownerId: number, sinceIso: string | null) {
    const since = sinceIso ? new Date(sinceIso) : new Date(0);
    const comments = await sql`
      select c.id, c.token, c.author, c.body, c.anchor, c.parent_id, c.is_owner,
             c.resolved, c.created_at, s.title, s.kind, s.ref
      from atlas.comments c join atlas.shares s on s.token = c.token
      where s.owner_id = ${ownerId} and c.deleted = false and c.created_at > ${since}
      order by c.created_at asc limit 500`;
    return {
      // deno-lint-ignore no-explicit-any
      comments: comments.map((r: any) => ({
        id: r.id, token: r.token, title: r.title, kind: r.kind, ref: r.ref,
        author: r.author, body: r.body, anchor: r.anchor, parentId: r.parent_id,
        isOwner: r.is_owner, resolved: r.resolved, createdAt: iso(r.created_at),
      })),
    };
  },
};

// ---------------------------------------------------------------- transport

const JSON_HEADERS = { ...CORS, "content-type": "application/json; charset=utf-8", "cache-control": "no-store" };

const send = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  if (req.method !== "POST") {
    return send(405, { error: { code: "method_not_allowed", message: "Use POST" } });
  }

  // Refuse an oversized body before reading it, and again after, because
  // content-length is a claim rather than a fact.
  const declared = Number(req.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > LIMITS.body) {
    return send(413, { error: { code: "payload_too_large", message: "Request body is too large" } });
  }

  let input: unknown;
  try {
    const text = await req.text();
    if (text.length > LIMITS.body) {
      return send(413, { error: { code: "payload_too_large", message: "Request body is too large" } });
    }
    input = JSON.parse(text);
  } catch {
    return send(400, { error: { code: "bad_request", message: "Body must be JSON" } });
  }

  try {
    const out = await handle(input, {
      store,
      ownerKey: req.headers.get("x-atlas-owner"),
      viewerBase: VIEWER_BASE,
    });
    return send(out.status, out.body);
  } catch (err) {
    const shaped = errorBody(err);
    // Only unexpected failures are worth a log line; a 400 is the caller's business.
    if (shaped.status >= 500) console.error("atlas-share:", err);
    return send(shaped.status, shaped.body);
  }
});

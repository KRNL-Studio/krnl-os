# Atlas — sharing

The only internet-facing part of Atlas: share links, comments, and the cloud home
of the workspace log. Contract: `docs/WORKSPACE.md` §5 and §6.

## Architecture in ten lines

1. One Supabase **edge function** (`atlas-share`) is the only door. `verify_jwt` is
   off by design: readers have no account.
2. Auth is the **share token** (192 random bits) for readers and the **workspace
   key** (SHA-256, constant-time compare) for Rohit and his agents.
3. Postgres schema **`atlas`**: `owners`, `shares`, `comments`, `events`. RLS on,
   no policies, revoked from `anon`/`authenticated` — nothing is reachable except
   through the function, which connects as the service role.
4. Media lives in the public bucket **`atlas-share`** at `<token>/<name>`; raster
   only, magic-byte checked, no SVG.
5. **Board** and **note** shares are snapshots the app publishes, with comments.
6. **Project** shares are live: they store `{ projectId }`, and `get` replays the
   owner's `atlas.events` with the app's own `work-core.js`.
7. `events.push` / `events.pull` are the whole sync protocol; `eid` makes a push
   idempotent, `seq` is the order.
8. Every rule that is not I/O lives in **`function/logic.js`**, which the Deno
   function, the Node dev server and the tests all import unchanged.
9. **`dev-server.mjs`** is the same API over a JSON file and a folder, and serves
   the viewer, so everything can be built with no Supabase at all.
10. **`viewer/`** is a static page for GitHub Pages: `?s=<token>` to read a share,
    `?me` for Rohit's phone client.

```
share/
  sql/001_atlas_share.sql      schema, RLS, indexes, bucket
  function/index.ts            Postgres + storage; Deno
  function/logic.js            validation, auth, limits, every response shape
  function/work-core.js        copy of app/web/work-core.js (build artefact)
  dev-server.mjs               the same API, on a JSON file
  test.mjs                     the suite; runs against any endpoint
  seed.mjs                     one realistic share of each kind
  viewer/                      the static site (atlas.css, work-core.js copied in)
```

## Running it locally

```sh
node share/dev-server.mjs          # API + viewer on http://127.0.0.1:8787
node share/seed.mjs                # a board, a note and a live project; prints links
node share/test.mjs                # 192 checks; spawns its own server on a free port
```

Owner key for the dev server: `$ATLAS_OWNER_KEY`, default `dev-owner-key`.
State goes in `share/.dev/` — delete it to start over.

## Deploying

```sh
sh share/deploy.sh                 # copies atlas.css and work-core.js, prints the steps
```

1. `psql "$SUPABASE_DB_URL" -f share/sql/001_atlas_share.sql`, then insert the
   owner row at the bottom of that file with `sha256(<your workspace key>)`.
2. `supabase functions deploy atlas-share --no-verify-jwt --project-ref vbdsqeteqvsvvtgyqdkq`
   — uploads `function/index.ts`, `function/logic.js` and `function/work-core.js`.
   Secrets: `SUPABASE_DB_URL`, `ATLAS_VIEWER_BASE`. (`SUPABASE_URL` and
   `SUPABASE_SERVICE_ROLE_KEY` are provided by the platform.)
3. Put the function URL in `viewer/config.js`, push `viewer/` to the
   `rohit3a/atlas-share` Pages repo.
4. `node share/test.mjs <endpoint> <workspace key>` — the suite cleans up after
   itself, so it is safe to point at production.

## Things worth knowing before changing anything

- **Never widen the media allow-list to SVG.** The bucket is public and an SVG is
  a document that can carry script.
- **Board HTML runs in an iframe with no `allow-scripts`.** The sanitiser in
  `viewer.js` is the second lock, not the first; keep both.
- A token that does not resolve always gets the same bare 404. Do not add a
  friendlier "this was revoked" — it turns the endpoint into an oracle.
- `logic.js` must stay plain ESM with no imports beyond `./work-core.js`: Node and
  Deno both read it, unmodified, and that is what keeps the tested code and the
  deployed code the same thing.

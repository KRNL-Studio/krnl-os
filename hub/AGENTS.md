# Atlas hub: how the backend works

Atlas's server functions live in `convex/` and are written with Convex's function API
(`query`, `mutation`, `action`, `ctx.db`, `v` validators). They do **not** run on Convex.
`server/engine/` runs them on Postgres (Supabase, schema `atlas`), and `server/handler.ts`
serves them at `/api` from one Vercel function (`api/handler.js`, bundled by
`scripts/build-server.mjs`). Live updates go out on Supabase Realtime.

- Write functions as Convex documents them. `convex/_generated/ai/guidelines.md` still
  describes the API correctly: indexes rather than filters, validators on arguments and
  returns, no unbounded `.collect()`.
- Never run `npx convex` (`dev`, `deploy`, codegen): there is no Convex deployment. After
  adding, renaming or removing a file in `convex/`, run `npm run codegen` (it updates
  `convex/_generated/api.d.ts` and `server/modules.ts`; a test fails if they drift).
- New tables and indexes go in `convex/schema.ts`; `npm run db:migrate` creates them
  (needs `ATLAS_DATABASE_URL`), and `npm run deploy` runs it before deploying.
- Tests run the functions on the real engine against a real Postgres. Start one with
  `docker run -d --name atlas-test-pg -p 54329:5432 -e POSTGRES_PASSWORD=postgres postgres:17-alpine`,
  then `npm test`.
- The browser client is `src/backend/`: `convex/react`'s interface on `/api`, aliased in
  `vite.config.ts` (so libraries written for Convex keep working).
- Operations (deploys, secrets, devices, recovery): `../docs/go-live.md`.

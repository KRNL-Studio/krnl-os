# Going live at atlas.krnl.studio

Atlas launches first on the **development** WorkOS environment and the
**development** Convex deployment. Moving both to production is a later step,
listed at the end.

This assumes sign-in with WorkOS AuthKit (PR #6) and the landing page (PR #7)
are merged. Run the commands from `hub/`.

## 1. Merge what launch needs

- [ ] Merge PR #6 (sign in with WorkOS AuthKit).
- [ ] Merge PR #7 (landing page for signed-out visitors).
- [ ] Merge the launch readiness PR (lint, build and smoke check in CI).
- [ ] CI is green on `main` after the last merge.

## 2. Backend: the dev Convex deployment

- [ ] `npx convex dev --once` pushes the backend and sets up the AuthKit dev
      environment from `convex.json`. Say yes if it asks to set up AuthKit.
- [ ] `npx convex env list` shows `WORKOS_CLIENT_ID`. Without it nobody can
      sign in, but the backend still deploys, so check it.
- [ ] `convex.json` lists `https://atlas.krnl.studio/callback` under
      `authKit.dev.configure.redirectUris`, and the site under `corsOrigins`.
- [ ] Note the deployment's two addresses from `.env.local`:
      `VITE_CONVEX_URL` (ends in `.convex.cloud`) and `VITE_CONVEX_SITE_URL`
      (ends in `.convex.site`).

## 3. Site: Vercel

- [ ] The Vercel project's root directory is `hub/`.
- [ ] Environment variables for Production:
  - `VITE_CONVEX_URL` and `VITE_CONVEX_SITE_URL` from step 2
  - `VITE_WORKOS_CLIENT_ID`, the same value as `WORKOS_CLIENT_ID`
  - Leave `VITE_WORKOS_REDIRECT_URI` **unset**. The app then returns to
    `<whichever address you are on>/callback`, so both the custom domain and
    the `vercel.app` address keep working.
- [ ] `npm run deploy` pushes the backend and the site together.

## 4. Domain

- [ ] In Vercel, add `atlas.krnl.studio` to the project (Settings, Domains).
- [ ] At the DNS host for `krnl.studio`, add the record Vercel asks for
      (usually a `CNAME` from `atlas` to `cname.vercel-dns.com`).
- [ ] Vercel shows the domain as valid and has issued its certificate.

## 5. Check it

- [ ] `node scripts/smoke.mjs https://atlas.krnl.studio` passes. It checks the
      app shell, deep links, the board engine, the agent setup files, and that
      the bundle was built with a Convex address.
- [ ] By hand, in a private window:
  - [ ] The landing page loads at `/` and its sign-in button works.
  - [ ] Sign up with a new email, create a workspace, and land in it.
  - [ ] Open an invite code link (`/join/<code>`) while signed out: it asks
        you to sign in and then joins the room.
  - [ ] Create an issue, a doc and a board; reload and they are still there.
  - [ ] **Agents, Connect a device**: the setup command runs on a machine,
        the device shows up, and mentioning an agent in chat starts a run.
- [ ] Sign in again on `atlas-nine-eta.vercel.app` to confirm the fallback
      address still works.

## Later: move to production

Do this once the dev launch has settled. Data in the dev deployment does not
move on its own.

- [ ] Create the Convex production deployment and set up AuthKit's
      production environment for it (`authKit.prod` in `convex.json`).
      Check that its redirect and CORS entries resolve to
      `atlas.krnl.studio`, not only the `vercel.app` address.
- [ ] Copy data across if you want to keep it:
      `npx convex export` from dev, then `npx convex import --prod`.
- [ ] Change the `deploy` script in `package.json` from
      `npx convex dev --once` to `npx convex deploy -y`.
- [ ] In Vercel, replace `VITE_CONVEX_URL`, `VITE_CONVEX_SITE_URL` and
      `VITE_WORKOS_CLIENT_ID` with the production values, then redeploy.
- [ ] Devices paired against dev hold keys for the dev deployment. Pair them
      again from **Agents, Connect a device**.
- [ ] Run section 5 again against the production setup.

## Which deployment is live

atlas.krnl.studio talks to the **production** Convex deployment `disciplined-chipmunk-840`
(project `atlas-hub`), not the dev one in `.env.local`.

Ship with `npm run deploy` from `hub/`. It runs, in this order and stopping on the first failure:

1. `npx convex deploy --yes`, the backend first, because the new site may call a new function.
   It needs `npx convex login` (or `CONVEX_DEPLOY_KEY`) and `VERCEL_PROJECT_PRODUCTION_URL`
   (the script sets it to `atlas.krnl.studio`) and targets `prod:disciplined-chipmunk-840` itself
   (override with `ATLAS_CONVEX_PROD`). `convex.json` uses `VERCEL_PROJECT_PRODUCTION_URL` to resolve the AuthKit
   redirect URI; without it the deploy fails with "Cannot resolve template".
2. `vercel deploy --prod --yes`, the site (run `vercel link --project atlas` once first; `npm run deploy` refuses to run without that link, because `vercel deploy` would otherwise create a stray project).

`npm run deploy:dev` pushes only to your dev deployment (`npx convex dev --once`).

Old tabs: a tab opened before a deploy asks for hashed files the new deployment no longer has. The
app reloads itself once when a chunk fails to load (`src/lib/chunkReload.ts`). Do not write the
`__vdpl` Skew Protection cookie from JavaScript: the browser requests the entry script before an inline
script can set it, so the first load after a deploy used the old cookie and failed (tried and removed).
`vercel.json` clears any such cookie for now; delete that header once a few days have passed.

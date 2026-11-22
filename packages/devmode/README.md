# @krnl/devmode

The part of KRNL OS dev mode that lives in your app: one-click test identities, scenarios that put a test account in a known state, and an access check that tries every identity on every page. Only members holding a KRNL OS pass can reach it; for everyone else every route is a plain 404.

The pencil, pins and screenshots are the overlay, one file KRNL OS serves that never changes. The package has two parts: a loader for your pages, which adds that file when someone opens dev mode, and a handler for your server. Each works without the other.

## The loader

The loader is part of your app, so the code that runs for every visitor is the version of this package you installed. It adds the overlay with the file's hash (`integrity`), so the browser runs exactly the bytes this version names, or nothing: a bad deploy of KRNL OS can stop dev mode loading, but cannot change what runs on your pages.

With a bundler, once, where your app starts (a root layout, `main.tsx`):

```ts
import { startDevmode } from '@krnl/devmode/loader';

startDevmode({ site: 'SITE_ID' }); // from KRNL OS: the project's Dev mode page
```

It returns a function that stops it listening, so a React effect can use it: `useEffect(() => startDevmode({ site }), [])`. It does nothing on the server. Options: `build` (the commit, shown on pins), `mount` (where your handler is, default `/krnl-devmode`) and `origin` (another KRNL OS, such as a test instance; the file is checked against the same hash).

Without a bundler, copy the prebuilt file into your public folder and include it on your pages:

```sh
cp node_modules/@krnl/devmode/dist/devmode-loader.js public/
```

```html
<script src="/devmode-loader.js" data-site="SITE_ID"></script>
```

It takes `data-build`, `data-mount` and `data-origin` too. Copy it again when you update the package, so the file and the overlay it names stay together.

Until someone opens dev mode, the loader reads nothing from your page, sends nothing and adds nothing to it. It only listens for the shortcut and for the address changing. Dev mode opens with:

- `#krnl` in the address, on a full load or when only the hash changes (the Dev mode page's **Open with dev mode** link does this);
- Alt+Shift+K, or Option+Shift+K on a Mac, which also closes it.

An open dev mode stays open for the tab, so a redirect that drops the `#krnl` does not lose it, until it is closed from its bar. If the file does not arrive (offline, blocked by your policy, or it does not match its hash) the loader forgets the request, and asking again tries again.

A single-page app that moves to `#krnl` with `history.pushState` raises no `hashchange`, and the loader cannot see it; use the shortcut, or a link that sets `location.hash`.

### Connect to a member's home device

With the member tunnel enabled in KRNL OS, use the publication origin shown in the project's Dev mode page.

```ts
startDevmode({ site: 'SITE_ID', memberOrigin: 'https://home.example.test' });
```

For the standalone loader, set `data-member-origin="https://home.example.test"`. The pinned overlay still
loads from the asset origin. In your policy, `script-src` permits the loader and overlay, and `frame-src`
permits the home device origin. Set the handler's `krnl.issuer` to the same home device origin so it
checks passes against that device's public JWKS.

Open Dev mode on the site, select **Connect to KRNL OS**, then enter the displayed code on the home
device's Dev mode page. Check the site and exact address before approving.

### Content-Security-Policy

While dev mode is closed your app needs nothing from KRNL OS. While it is open, add these to your policy's matching directives (the Dev mode page shows them with your KRNL OS's address):

```
script-src https://os.krnl.studio
frame-src https://os.krnl.studio
connect-src 'self'
style-src 'unsafe-inline'
img-src data:
```

`script-src` is the one pinned overlay file. `frame-src` is the frame that holds your connection to KRNL OS. `connect-src 'self'` is your own `/krnl-devmode` route, which the Test panel calls. `style-src 'unsafe-inline'` is the toolbar's own styles (it lives in a shadow root). `img-src data:` is the screenshots it takes. A policy that blocks either breaks that part of dev mode, and the browser's console says which directive did it.

### Moving from the hosted script

If your pages include `<script src="https://os.krnl.studio/devmode.js" data-site="…" async>`:

1. Install this package and start the loader as above, with the same site id and `data-build` as `build`.
2. Remove the hosted script tag. Do not run both: they would each open dev mode.
3. Check your policy against the list above. The hosted script needed `script-src` and `frame-src` for KRNL OS too; the rest are `style-src`, `img-src` and `connect-src` entries your policy may have already.

The hosted `/devmode.js` and `/devmode-overlay.js` keep working while apps move, but they are rebuilt on every KRNL OS deploy and are not pinned, which is what this package replaces.

## The handler

```ts
import { createDevmodeHandler } from '@krnl/devmode';

export const devmode = createDevmodeHandler({
  origin: 'https://app.example.com',
  site: 'site_…', // from KRNL OS, project settings, Sites
  krnl: { issuer: 'https://os.krnl.studio' },
  identities: [
    { id: 'user_test_new', label: 'New user' },
    { id: 'user_test_admin', label: 'Admin' },
  ],
  // The hard guard. Read the account's own record; never trust a name or label.
  isTestAccount: async (id) => (await db.user(id))?.isTest === true,
  signInAs: async (account) => [['set-cookie', await sessionCookieFor(account.id)]],
  scenarios: [{ id: 'reset', label: 'Reset to scratch', run: (account) => wipe(account.id) }],
  access: {
    pages: ['/', '/app', '/admin'],
    expect: (identity, page) => (page === '/admin' && identity?.id !== 'user_test_admin' ? 'deny' : 'allow'),
    sessionFor: async (account) => ({ cookie: await sessionCookieFor(account.id) }),
  },
});

// Next.js: app/krnl-devmode/[[...path]]/route.ts
export { devmode as GET, devmode as POST };
```

`scenario.run` and `signInAs` only ever receive a `TestAccount`, which only this package can make, after `isTestAccount` says yes on that request.

### More than one origin

`origin` takes a list when the same app runs at more than one address (production, staging, a preview address):

```ts
origin: ['https://app.example.com', 'https://staging.example.com'],
```

A pass names one origin, and the handler matches it exactly against each one in the list: no wildcards, no trailing slash, no other port or scheme. A request that changes something (sign in, a scenario) must come from the origin its pass names, and the access check visits that origin's pages. Register each address on the site in KRNL OS too.

### Each pass is used once

KRNL OS gives every pass its own random `jti`, and the handler refuses a `jti` it has already seen until that pass expires (at most 300 seconds). A pass copied from a log or a proxy is worth nothing once the real one has been used, and a pass without a `jti` is refused. The overlay asks for a new pass for every call it makes to your app, so this never gets in its way.

The handler remembers the ids it has seen in a store. The default is this server's memory, which holds at most 10 000 passes that are still valid and refuses the next one when it is full, rather than forget one: a flood can lock dev mode for a few minutes but cannot open a replay.

**If your app runs on more than one server or serverless instance** (Vercel functions, AWS Lambda, Cloudflare Workers), each instance has its own memory, so a pass can be used once on every instance. Give them a store they all share with `replay`. It has one method, `seen(jti, expiresAt)`, which records the id until `expiresAt` and answers `true` if it was already there. Make the check and the write one atomic step. For example, with Redis (Upstash shown):

```ts
import { Redis } from '@upstash/redis';

const redis = Redis.fromEnv();

createDevmodeHandler({
  // …
  replay: {
    // SET … NX answers null when the key was already there.
    seen: async (jti, expiresAt) =>
      (await redis.set(`krnl-devmode:${jti}`, 1, { nx: true, exat: Math.ceil(expiresAt.getTime() / 1000) })) === null,
  },
});
```

A store that throws fails the request with that error. It never lets the pass through.

### The access check

`access.sessionFor(account)` is called once for each test account in a run, one account at a time, and its answer is used for every page. Each page is asked for with `redirect: 'manual'`, and only its status and `Location` are read: the body is never read, and nothing waits on it. `classify` gets that response: read its status and headers, not its body.

## The pass

KRNL OS signs an ES256 JWT for one member, one site and one exact origin, and the overlay sends it as `Authorization: Bearer …`. The app checks it against `{issuer}/.well-known/devmode-jwks.json` (or `krnl.key`) and holds no KRNL OS secret.

| Claim | Value |
| --- | --- |
| `iss` | the KRNL OS origin |
| `aud` | the app's origin, exactly (one string, one of your `origin`s) |
| `sub` | the member's id |
| `site` | the dev mode site id |
| `scope` | `devmode` |
| `jti` | the pass's own random id; a pass without one is refused |
| `iat`, `exp` | at most 300 seconds apart |

KRNL OS issues them to a member's connected browser (dev mode's site connections), and the overlay's **Test as** panel asks for a new one for every call it makes. It calls the handler at `/krnl-devmode` on the page's origin; if you mount it elsewhere, say so on the snippet with `data-mount="/your/path"`. How KRNL OS signs and rotates its keys: [docs/devmode.md](../../docs/devmode.md#the-pass).

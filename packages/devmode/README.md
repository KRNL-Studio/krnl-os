# @krnl/devmode

The part of KRNL OS dev mode that lives in your app: one-click test identities, scenarios that put a test account in a known state, and an access check that tries every identity on every page. Only members holding a KRNL OS pass can reach it; for everyone else every route is a plain 404.

The pencil, pins and screenshots are the overlay script KRNL OS serves (dev mode Phase 0). This package needs none of that to work, and the overlay doesn't need this package.

## Use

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

## The pass

KRNL OS signs an ES256 JWT for one member, one site and one exact origin, and the overlay sends it as `Authorization: Bearer …`. The app checks it against `{issuer}/.well-known/devmode-jwks.json` (or `krnl.key`) and holds no KRNL OS secret.

| Claim | Value |
| --- | --- |
| `iss` | the KRNL OS origin |
| `aud` | the app's origin, exactly |
| `sub` | the member's id |
| `site` | the dev mode site id |
| `scope` | `devmode` |
| `iat`, `exp` | at most 300 seconds apart |

KRNL OS issues them to a member's connected browser (dev mode's site connections), and the overlay's **Test as** panel sends one with every call. It calls the handler at `/krnl-devmode` on the page's origin; if you mount it elsewhere, say so on the snippet with `data-mount="/your/path"`. How KRNL OS signs and rotates its keys: [docs/devmode.md](../../docs/devmode.md#the-pass).

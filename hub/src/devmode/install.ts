/** What an app's Content-Security-Policy needs for dev mode, with the reason for each. The Dev mode page shows
 *  these; tests/devmode-install.test.ts and the verify skill (features/devmode/open.mjs, snippet.mjs) check what it
 *  shows. `script-src` is needed on every page, for the snippet's file; the rest only while dev mode is open. `os` is
 *  KRNL OS's own origin. */
export const policy = (os: string, member?: string) =>
  [
    { directive: 'script-src', value: member ? `'self' ${os}` : os, why: 'the snippet, and the overlay it adds when dev mode opens' },
    { directive: 'frame-src', value: member ?? os, why: 'the frame that holds your connection to KRNL OS' },
    { directive: 'connect-src', value: "'self'", why: 'your own /krnl-devmode route, for the Test panel' },
    { directive: 'style-src', value: "'unsafe-inline'", why: "the toolbar's own styles" },
    { directive: 'img-src', value: 'data:', why: 'the screenshots it takes' },
  ] as const;

/** The directives to add, one a line. */
export const policyText = (os: string, member?: string) =>
  policy(os, member)
    .map((p) => `${p.directive} ${p.value}`)
    .join('\n');

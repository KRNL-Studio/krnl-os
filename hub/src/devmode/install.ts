/** What an app adds to use dev mode. The Dev mode page shows these; tests/devmode-install.test.ts and the verify
 *  skill (features/devmode/open.mjs, snippet.mjs) check what it shows against the package and a real app. */

export const INSTALL = 'npm install @krnl/devmode';

/** With a bundler: the loader is part of the app's own code, at the version the app installed. */
export const bundlerSnippet = (site: string) =>
  `import { startDevmode } from '@krnl/devmode/loader';\n\nstartDevmode({ site: '${site}' });`;

/** Without one: the package's prebuilt file, copied into the app's public folder and served by the app. */
export const COPY_LOADER = 'cp node_modules/@krnl/devmode/dist/devmode-loader.js public/';
export const scriptSnippet = (site: string) => `<script src="/devmode-loader.js" data-site="${site}"></script>`;

/** What an app's Content-Security-Policy needs added while dev mode is open, with the reason for each. When dev mode
 *  is closed the app needs nothing from KRNL OS. `os` is KRNL OS's own origin. */
export const policy = (os: string) =>
  [
    { directive: 'script-src', value: os, why: 'the one overlay file, which the loader checks against its hash' },
    { directive: 'frame-src', value: os, why: 'the frame that holds your connection to KRNL OS' },
    { directive: 'connect-src', value: "'self'", why: 'your own /krnl-devmode route, for the Test panel' },
    { directive: 'style-src', value: "'unsafe-inline'", why: "the toolbar's own styles" },
    { directive: 'img-src', value: 'data:', why: 'the screenshots it takes' },
  ] as const;

/** The directives to add, one a line. */
export const policyText = (os: string) =>
  policy(os)
    .map((p) => `${p.directive} ${p.value}`)
    .join('\n');

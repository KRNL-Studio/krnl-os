import { defineConfig, type Alias, type ConfigEnv, type UserConfig } from 'vite';
import fs from 'fs';
import path from 'path';
import base from './vite.config';

/* The app with its backend and sign-in swapped for sample data, so every
   screen can be opened and screenshotted without a backend or WorkOS.
   npm run preview:design, then open / (add ?out for the signed-out pages). */
const p = (f: string) => path.resolve(import.meta.dirname, 'preview', f);

export default defineConfig((env) => {
  // As a build, so .env.local is not loaded: sample data needs no server settings.
  const b = (base as (e: ConfigEnv) => UserConfig)({ ...env, command: 'build' });
  // The sample-data stand-ins replace the real backend's aliases, so they must come first.
  const mocks: Alias[] = [
    { find: /^convex\/react$/, replacement: p('convex-react.tsx') },
    { find: /^@\/auth$/, replacement: p('authkit.tsx') },
    { find: /^@convex-dev\/presence\/react$/, replacement: p('presence.ts') },
    // The shell's own presence hook calls the real client, so it needs the same stand-in.
    { find: /^@\/backend\/presence$/, replacement: p('presence.ts') },
    { find: /^@convex-dev\/prosemirror-sync\/blocknote$/, replacement: p('prosemirror-sync.ts') },
    // The sample data's ids are short and readable, not the 32 characters a real id has (preview/ids.ts).
    { find: /^@\/lib\/ids$/, replacement: p('ids.ts') },
  ];
  const rest = ((b.resolve?.alias ?? []) as Alias[]).filter((a) => !mocks.some((m) => String(m.find) === String(a.find)));
  // Worktrees often link node_modules to the main checkout's: its fonts must still be served.
  const allow = [import.meta.dirname, fs.realpathSync(path.join(import.meta.dirname, 'node_modules'))];
  return {
    ...b,
    // Vite's own client env loading must not expose local credentials to a design preview.
    envDir: false,
    // No /api here: the sample data stands in for it.
    plugins: (b.plugins ?? []).filter((p) => !(p && typeof p === 'object' && 'name' in p && p.name === 'atlas-api')),
    server: { ...b.server, fs: { allow } },
    define: { 'import.meta.env.VITE_ATLAS_API_URL': JSON.stringify('http://localhost:3058') },
    resolve: { ...b.resolve, alias: [...mocks, ...rest] },
  };
});

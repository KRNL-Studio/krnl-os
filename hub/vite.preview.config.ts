import { defineConfig, type Alias, type ConfigEnv, type UserConfig } from 'vite';
import path from 'path';
import base from './vite.config';

/* The app with its backend and sign-in swapped for sample data, so every
   screen can be opened and screenshotted without a backend or WorkOS.
   npm run preview:design, then open / (add ?out for the signed-out pages). */
const p = (f: string) => path.resolve(import.meta.dirname, 'preview', f);

export default defineConfig((env) => {
  const b = (base as (e: ConfigEnv) => UserConfig)(env);
  // The sample-data stand-ins replace the real backend's aliases, so they must come first.
  const mocks: Alias[] = [
    { find: /^convex\/react$/, replacement: p('convex-react.tsx') },
    { find: /^@workos-inc\/authkit-react$/, replacement: p('authkit.tsx') },
    { find: /^@convex-dev\/presence\/react$/, replacement: p('presence.ts') },
    // The shell's own presence hook calls the real client, so it needs the same stand-in.
    { find: /^@\/backend\/presence$/, replacement: p('presence.ts') },
    { find: /^@convex-dev\/prosemirror-sync\/blocknote$/, replacement: p('prosemirror-sync.ts') },
  ];
  const rest = ((b.resolve?.alias ?? []) as Alias[]).filter((a) => !mocks.some((m) => String(m.find) === String(a.find)));
  return {
    ...b,
    define: { 'import.meta.env.VITE_ATLAS_API_URL': JSON.stringify('http://localhost:3058') },
    resolve: { ...b.resolve, alias: [...mocks, ...rest] },
  };
});

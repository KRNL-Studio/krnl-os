import { defineConfig, type Alias } from 'vite';
import path from 'path';
import base from './vite.config';

/* The UI for the desktop app: the same app, served by the Rust core (../krnl) on 127.0.0.1 and
   talking to it on the page's own origin. Sign-in is swapped for desktop/authkit.tsx, which takes
   the token the core gives its window. Built to dist-desktop by `npm run build:desktop`. */
export default defineConfig((env) => {
  // As a build, so the base config does not load .env.local: nothing of a hosted deployment's
  // settings belongs in the desktop bundle.
  const b = base({ ...env, command: 'build' });
  const signIn: Alias = { find: /^@\/auth$/, replacement: path.resolve(import.meta.dirname, 'desktop', 'authkit.tsx') };
  return {
    ...b,
    envDir: false,
    define: {
      ...b.define,
      // The API and the live updates are the page's own origin, whatever port the core picked.
      'import.meta.env.VITE_ATLAS_API_URL': JSON.stringify(''),
      'import.meta.env.VITE_SUPABASE_URL': 'window.location.origin',
      'import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY': JSON.stringify('local'),
      // The sidebar's homes (src/homes): this machine's core beside VPS and KRNL Cloud ones.
      'import.meta.env.VITE_KRNL_HOMES': JSON.stringify('1'),
    },
    resolve: { ...b.resolve, alias: [signIn, ...((b.resolve?.alias ?? []) as Alias[])] },
    build: { ...b.build, outDir: 'dist-desktop', emptyOutDir: true },
  };
});

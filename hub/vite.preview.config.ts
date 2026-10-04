import { defineConfig, mergeConfig } from 'vite';
import path from 'path';
import base from './vite.config';

/* The app with its backend and sign-in swapped for sample data, so every
   screen can be opened and screenshotted without Convex or WorkOS.
   npm run preview:design, then open / (add ?out for the signed-out pages). */
const p = (f: string) => path.resolve(import.meta.dirname, 'preview', f);

export default mergeConfig(
  base,
  defineConfig({
    define: { 'import.meta.env.VITE_CONVEX_SITE_URL': JSON.stringify('http://localhost:3058') },
    resolve: {
      alias: [
        { find: /^convex\/react$/, replacement: p('convex-react.tsx') },
        { find: /^@workos-inc\/authkit-react$/, replacement: p('authkit.tsx') },
        { find: /^@convex-dev\/presence\/react$/, replacement: p('presence.ts') },
        { find: /^@convex-dev\/prosemirror-sync\/blocknote$/, replacement: p('prosemirror-sync.ts') },
      ],
    },
  }),
);

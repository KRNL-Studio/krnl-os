import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import path from 'path';
import type { Plugin } from 'vite';

/** Vercel Skew Protection routes a request to the deployment named in the `__vdpl` cookie. Writing
 *  this build's id before any chunk is requested keeps a tab opened before a deploy loading its own
 *  files (the app also reloads itself if a chunk is missing: src/lib/chunkReload.ts). */
function skewCookie(): Plugin {
  const id = process.env.VERCEL_DEPLOYMENT_ID;
  return {
    name: 'atlas-skew-cookie',
    transformIndexHtml: () =>
      id ? [{ tag: 'script', children: `document.cookie='__vdpl=${id};path=/;max-age=43200;SameSite=Lax;Secure'`, injectTo: 'head-prepend' as const }] : [],
  };
}

// https://vite.dev/config/
export default defineConfig({
  plugins: [react(), tailwindcss(), skewCookie()],
  resolve: {
    alias: {
      '@': path.resolve(import.meta.dirname, './src'),
    },
  },
});

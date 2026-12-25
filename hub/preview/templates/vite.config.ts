import path from 'path';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { defineConfig } from 'vite';

/* Every shipped template with its example rows: see main.tsx. */
const hub = path.resolve(import.meta.dirname, '../..');

export default defineConfig({
  // Tailwind looks for classes from here.
  root: hub,
  envDir: false,
  publicDir: false,
  plugins: [react(), tailwindcss()],
  define: { 'import.meta.env.VITE_ATLAS_API_URL': '""' },
  server: { fs: { allow: [path.resolve(hub, '..')] }, open: false },
  resolve: { alias: [{ find: '@', replacement: path.join(hub, 'src') }, { find: /^convex\/react$/, replacement: path.join(hub, 'preview/convex-react.tsx') }] },
});

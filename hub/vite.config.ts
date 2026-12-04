import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import path from 'path';
import { atlasApi, canvasVersions, devmodeScripts } from './server/vite';
import { agentKitManifest } from './scripts/kit-build.ts';

// https://vite.dev/config/
export default defineConfig(({ mode, command }) => {
  // `npm run dev` serves /api too: give it the server's settings from .env.local.
  if (command === 'serve') Object.assign(process.env, loadEnv(mode, process.cwd(), ''));
  return {
    plugins: [react(), tailwindcss(), atlasApi(), devmodeScripts(), canvasVersions(), agentKitManifest({ desktop: false })],
    resolve: {
      alias: [
        { find: '@', replacement: path.resolve(import.meta.dirname, './src') },
        // The backend is Atlas's own (server/), with Convex's client interface: these two
        // imports, in the app and in libraries written for Convex, resolve to it.
        { find: /^convex\/react$/, replacement: path.resolve(import.meta.dirname, './src/backend/react.tsx') },
        {
          find: /^@convex-dev\/presence\/react$/,
          replacement: path.resolve(import.meta.dirname, './src/backend/presence.ts'),
        },
      ],
    },
  };
});

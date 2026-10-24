import { defineConfig, loadEnv, searchForWorkspaceRoot } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import path from 'path';
import { atlasApi, devmodeScripts } from './server/vite';

/** The @krnl/devmode package's source (packages/devmode), which the hub imports the loader from. */
export const DEVMODE_SRC = path.resolve(import.meta.dirname, '../packages/devmode/src');

// https://vite.dev/config/
export default defineConfig(({ mode, command }) => {
  // `npm run dev` serves /api too: give it the server's settings from .env.local.
  if (command === 'serve') Object.assign(process.env, loadEnv(mode, process.cwd(), ''));
  return {
    plugins: [react(), tailwindcss(), atlasApi(), devmodeScripts()],
    // The dev server serves the loader from the package's source (see the alias below), which is outside this folder.
    server: { fs: { allow: [searchForWorkspaceRoot(process.cwd()), DEVMODE_SRC] } },
    resolve: {
      alias: [
        { find: '@', replacement: path.resolve(import.meta.dirname, './src') },
        // KRNL OS uses dev mode on itself, with the loader from source: the same import an app would write.
        { find: /^@krnl\/devmode\/loader$/, replacement: path.join(DEVMODE_SRC, 'loader.ts') },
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

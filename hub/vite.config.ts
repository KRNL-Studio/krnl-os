import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import path from 'path';
import { canvasVersions, devmodeScripts, securityHeaders, startFiles } from './scripts/vite';
import { localProxy } from './scripts/localProxy';
import { agentKitManifest } from './scripts/kit-build.ts';
import { homePage } from './scripts/homePage.ts';
import { startBudget } from './scripts/startBudget.ts';
import { startChunks } from './scripts/startChunks.ts';
import { iconImports } from './scripts/ownIcons.ts';
import { classMerge } from './scripts/classMerge.ts';

// https://vite.dev/config/
export default defineConfig(({ command, isPreview }) => {
  const local = command === 'serve' && !isPreview;
  return {
    envDir: false,
    define: {
      'import.meta.env.VITE_ATLAS_API_URL': JSON.stringify(''),
      'import.meta.env.VITE_SUPABASE_URL': 'window.location.origin',
      'import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY': JSON.stringify('local'),
    },
    plugins: [
      react(),
      tailwindcss(),
      iconImports(),
      classMerge(import.meta.dirname),
      local && localProxy(),
      local && securityHeaders(),
      devmodeScripts(),
      startFiles(),
      canvasVersions(),
      agentKitManifest(),
      homePage({ atRoot: isPreview }),
      startBudget(),
      {
        name: 'retry-failed-stylesheets',
        apply: 'build',
        transform(code, id) {
          if (id !== '\0vite/preload-helper.js') return;
          // Vite remembers both the URL and the link after a CSS error. Forget both so the next
          // import, including a different page sharing this stylesheet, makes its own request.
          const retry = code
            .replace(/seen\[href\] = void 0;\s*throw err;/, 'delete seen[href]; throw err;')
            .replace('if (e.type === "error") rej(', 'if (e.type === "error") link.remove(), rej(');
          if (!retry.includes('delete seen[href]') || !retry.includes('link.remove()'))
            this.error('Check the Vite stylesheet retry');
          return retry;
        },
      },
    ],
    build: {
      // One file fewer to wait for. A browser too old to load ahead still loads.
      modulePreload: { polyfill: false },
      rolldownOptions: { output: { codeSplitting: startChunks(import.meta.dirname) } },
    },
    resolve: {
      alias: [
        {
          find: /^@\/auth$/,
          replacement: path.resolve(import.meta.dirname, local ? 'verify/authkit.tsx' : 'desktop/authkit.tsx'),
        },
        { find: '@', replacement: path.resolve(import.meta.dirname, './src') },
        // The Rust core speaks the Convex client protocol. These two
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

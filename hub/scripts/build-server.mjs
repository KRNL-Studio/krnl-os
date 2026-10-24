// Bundle the backend (server/handler.ts and every Convex module it can run) into one
// ES module for Vercel's function, api/handler.js. One file means no ESM resolution
// surprises at runtime, and a single cold start to load.
import { build } from 'esbuild';
import { buildCommit } from './build-commit.mjs';

await build({
  entryPoints: ['server/handler.ts'],
  outfile: 'api/_server.mjs',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  sourcemap: 'linked',
  logLevel: 'warning',
  // Some dependencies still call require(); give the ES module one.
  banner: { js: "import { createRequire as __atlasRequire } from 'node:module'; const require = __atlasRequire(import.meta.url);" },
  loader: { '.css': 'empty' },
  // Which commit this is, for /api/health (server/version.ts). Empty when it cannot be known.
  define: { __BUILD_COMMIT__: JSON.stringify(buildCommit()) },
  // The test harness is never shipped.
  external: ['convex-test', 'vitest'],
});
console.log('server bundle: api/_server.mjs');

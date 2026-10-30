import { defineConfig, type Alias, type ConfigEnv, type UserConfig } from 'vite';
import fs from 'fs';
import path from 'path';
import base from './vite.config';
import { securityHeaders } from './server/vite';
import { workosStandIn } from './verify/workosStandin';
import { realtimeStandIn } from './verify/realtimeStandin';

/* The real app and its /api on a local Postgres, signed in without WorkOS: sign-in is swapped for
   a stand-in that sends the token "dev", which the server accepts only when ATLAS_DEV_AS is set and
   it is not on Vercel. Started by the verify skill (.claude/skills/verify), not by hand. */
export default defineConfig((env) => {
  // As a build, so the base config does not load .env.local: its database and R2 settings may be
  // production's. The server sees only what the verify skill passes it.
  const b = (base as (e: ConfigEnv) => UserConfig)({ ...env, command: 'build' });
  const signIn: Alias = { find: /^@\/auth$/, replacement: path.resolve(import.meta.dirname, 'verify', 'authkit.tsx') };
  // Worktrees often link node_modules to the main checkout's: its fonts must still be served.
  const allow = [import.meta.dirname, fs.realpathSync(path.join(import.meta.dirname, 'node_modules'))];
  // Vite also loads client env files after this callback. Keep the browser on this local API.
  // The headers production sends, so the pages checked here meet its Content-Security-Policy too.
  // Live updates come from this server's Realtime stand-in (verify/realtimeStandin.ts), when the skill turns it on.
  const realtime = process.env.ATLAS_REALTIME === 'local' && process.env.ATLAS_PUBLIC_URL;
  const define = realtime
    ? {
        ...b.define,
        'import.meta.env.VITE_SUPABASE_URL': JSON.stringify(realtime),
        'import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY': JSON.stringify('verify'),
      }
    : b.define;
  return { ...b, define, plugins: [...(b.plugins ?? []), securityHeaders(), workosStandIn(), realtimeStandIn()], envDir: false, resolve: { ...b.resolve, alias: [signIn, ...((b.resolve?.alias ?? []) as Alias[])] }, server: { ...b.server, fs: { allow } } };
});

import { defineApp } from 'convex/server';
import { v } from 'convex/values';
import rateLimiter from '@convex-dev/rate-limiter/convex.config';
import presence from '@convex-dev/presence/convex.config';
import prosemirrorSync from '@convex-dev/prosemirror-sync/convex.config';
import staticHosting from '@convex-dev/static-hosting/convex.config';

const app = defineApp({
  env: {
    WORKOS_CLIENT_ID: v.optional(v.string()),
    // 32-byte key, base64, for encrypting workspace model API keys at rest.
    SECRETS_KEY: v.optional(v.string()),
  },
});
app.use(rateLimiter);
app.use(presence);
app.use(prosemirrorSync);
app.use(staticHosting); // serves the web app itself from <deployment>.convex.site
export default app;

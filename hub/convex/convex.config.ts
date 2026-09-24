import { defineApp } from 'convex/server';
import rateLimiter from '@convex-dev/rate-limiter/convex.config';
import presence from '@convex-dev/presence/convex.config';
import prosemirrorSync from '@convex-dev/prosemirror-sync/convex.config';

const app = defineApp();
app.use(rateLimiter);
app.use(presence);
app.use(prosemirrorSync);
export default app;

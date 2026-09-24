import type { AuthConfig } from 'convex/server';

// Convex Auth signs its own tokens; this deployment is the issuer.
export default {
  providers: [{ domain: process.env.CONVEX_SITE_URL!, applicationID: 'convex' }],
} satisfies AuthConfig;

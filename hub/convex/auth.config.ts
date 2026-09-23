import { AuthConfig } from 'convex/server';

// Set by WorkOS AuthKit provisioning (`npx convex dev`), or by hand for a
// self-hosted deployment. Without it nobody can sign in, but the backend still
// deploys, so a fresh clone can push before auth is wired.
const clientId = process.env.WORKOS_CLIENT_ID;

export default {
  providers: clientId
    ? [
        {
          type: 'customJwt',
          issuer: 'https://api.workos.com/',
          algorithm: 'RS256',
          jwks: `https://api.workos.com/sso/jwks/${clientId}`,
          applicationID: clientId,
        },
        {
          type: 'customJwt',
          issuer: `https://api.workos.com/user_management/${clientId}`,
          algorithm: 'RS256',
          jwks: `https://api.workos.com/sso/jwks/${clientId}`,
        },
      ]
    : [],
} satisfies AuthConfig;

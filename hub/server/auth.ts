// Who is calling: a WorkOS AuthKit access token, verified against WorkOS's keys.
//
// The identity has the shape Convex gave functions, so `users.tokenIdentifier`
// ("<issuer>|<subject>") matches the rows made while Atlas ran on Convex.
import { compactVerify, createRemoteJWKSet, decodeJwt, jwtVerify, type JWTPayload } from 'jose';
import type { Identity } from './engine/runtime';

const clientIds = () =>
  (process.env.WORKOS_CLIENT_ID ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

const jwks = new Map<string, ReturnType<typeof createRemoteJWKSet>>();
const keysFor = (clientId: string) => {
  let k = jwks.get(clientId);
  if (!k) jwks.set(clientId, (k = createRemoteJWKSet(new URL(`https://api.workos.com/sso/jwks/${clientId}`))));
  return k;
};

function identityOf(p: JWTPayload): Identity {
  const claim = (k: string) => (typeof p[k] === 'string' ? p[k] : undefined);
  return {
    tokenIdentifier: `${p.iss}|${p.sub}`,
    subject: String(p.sub),
    issuer: String(p.iss),
    email: claim('email'),
    // Only set when the token says so: the access token's template adds it (see users.ensure).
    emailVerified: p.email_verified === true,
    name: claim('name'),
    givenName: claim('given_name'),
    familyName: claim('family_name'),
    pictureUrl: claim('picture'),
    // The WorkOS session: the same across refreshes, new at each sign-in (convex/lib/signIns.ts).
    sessionId: claim('sid'),
  };
}

/** The caller's identity from `Authorization: Bearer <token>`, or null when there is none. Throws on a bad token. */
export async function identify(req: Request): Promise<Identity | null> {
  const token = /^Bearer\s+(\S+)$/i.exec(req.headers.get('authorization') ?? '')?.[1];
  if (!token) return null;
  // Local development only: `ATLAS_DEV_AS=<tokenIdentifier>` signs the token "dev" in as that
  // user, so the app can be tried without WorkOS. Never honoured on Vercel.
  const devAs = process.env.ATLAS_DEV_AS;
  const other = /^dev:([a-z]{1,20})$/.exec(token)?.[1];
  if (devAs && (token === 'dev' || other) && !process.env.VERCEL) {
    // "dev:bea" is a second person, Bea, for checks that need two people on one board (KOB-107, KOB-109).
    const tokenIdentifier = other ? `${devAs}-${other}` : devAs;
    const [issuer, subject] = tokenIdentifier.split('|');
    // One session for as long as the server runs, so a check can note when it began (deleting asks for a recent one).
    return {
      tokenIdentifier,
      issuer,
      subject: subject ?? tokenIdentifier,
      sessionId: 'dev',
      ...(other ? { name: other[0].toUpperCase() + other.slice(1) } : {}),
    };
  }
  let lastError: unknown = null;
  for (const clientId of clientIds()) {
    for (const opts of [{ issuer: `https://api.workos.com/user_management/${clientId}` }, { issuer: 'https://api.workos.com/', audience: clientId }]) {
      try {
        const { payload } = await jwtVerify(token, keysFor(clientId), { ...opts, algorithms: ['RS256'] });
        if (!payload.sub) throw new Error('Token has no subject');
        return identityOf(payload);
      } catch (e) {
        lastError = e;
      }
    }
  }
  throw Object.assign(new Error('Invalid or expired sign-in'), { status: 401, cause: lastError });
}

/** The WorkOS session an access token names, when WorkOS signed the token for one of our client ids, or null. An
 *  expired token still names its session, so a tab left open past its token's life can still sign out. */
export async function signedSessionId(token: string): Promise<string | null> {
  for (const clientId of clientIds()) {
    try {
      await compactVerify(token, keysFor(clientId), { algorithms: ['RS256'] });
    } catch {
      continue;
    }
    const p = decodeJwt(token);
    const aud = Array.isArray(p.aud) ? p.aud : [p.aud];
    const ours = p.iss === `https://api.workos.com/user_management/${clientId}` || (p.iss === 'https://api.workos.com/' && aud.includes(clientId));
    if (ours && typeof p.sid === 'string') return p.sid;
  }
  return null;
}

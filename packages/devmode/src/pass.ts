import { createRemoteJWKSet, errors, jwtVerify, type JWK, type JWTPayload } from 'jose';

/**
 * A dev mode pass: a short-lived token KRNL OS signs for one member, one site and one exact
 * origin. The app checks it on every dev mode request and holds no KRNL OS secret itself.
 *
 * The contract KRNL OS signs to (ES256 JWT):
 *   iss   the KRNL OS origin, e.g. https://os.krnl.studio
 *   aud   the app's origin, exactly as the browser sends it (one string)
 *   sub   the KRNL OS member's id
 *   site  the KRNL OS dev mode site id
 *   scope "devmode"
 *   jti   the pass's own random id: the app accepts each pass once (see ReplayStore)
 *   iat, exp  at most MAX_PASS_SECONDS apart
 */
export interface Pass {
  member: string;
  site: string;
  /** The app origin this pass was signed for: one of the handler's `origin`s, exactly. */
  origin: string;
  /** The pass's own id. A pass without one is refused. */
  jti: string;
  expiresAt: Date;
}

/** Passes live for minutes, not hours, so a leaked one is soon worthless. */
export const MAX_PASS_SECONDS = 300;

export interface PassIssuer {
  /** The KRNL OS origin that signs passes. */
  issuer: string;
  /** Where KRNL OS publishes its signing keys. Defaults to `${issuer}/.well-known/devmode-jwks.json`. */
  jwksUrl?: string;
  /** A fixed public key instead of the key set, for tests and air-gapped setups. */
  key?: CryptoKey | JWK;
}

export interface PassCheck {
  krnl: PassIssuer;
  /** The app origin a pass may name, or a list of them, each matched exactly against its `aud`. */
  origin: string | readonly string[];
  site: string;
}

/** How far ahead of this app's clock KRNL OS's may be when it signs a pass. */
const MAX_CLOCK_AHEAD_SECONDS = 60;

/** A pass id is a random UUID; this only keeps a stored one from being unbounded. */
const MAX_JTI_LENGTH = 200;

type KeyInput = Parameters<typeof jwtVerify>[1];

export function passVerifier(check: PassCheck): (token: string) => Promise<Pass | null> {
  const origins = typeof check.origin === 'string' ? [check.origin] : check.origin;
  const key: KeyInput =
    check.krnl.key ??
    createRemoteJWKSet(new URL(check.krnl.jwksUrl ?? '/.well-known/devmode-jwks.json', check.krnl.issuer));
  return async (token) => {
    let payload: JWTPayload;
    try {
      // `aud` is checked below, against the list: exactly one string, never an array that merely contains one.
      ({ payload } = await jwtVerify(token, key, {
        issuer: check.krnl.issuer,
        algorithms: ['ES256'],
        requiredClaims: ['sub', 'iat', 'exp', 'aud', 'jti'],
      }));
    } catch (error) {
      if (error instanceof errors.JOSEError) return null;
      throw error;
    }
    if (payload.scope !== 'devmode' || payload.site !== check.site) return null;
    if (typeof payload.aud !== 'string' || !origins.includes(payload.aud)) return null;
    if (typeof payload.jti !== 'string' || payload.jti === '' || payload.jti.length > MAX_JTI_LENGTH) return null;
    if (payload.exp! - payload.iat! > MAX_PASS_SECONDS) return null;
    // A pass is signed when it is asked for. One that says it was signed later than now (beyond
    // a minute of clock difference) could stay good far longer than MAX_PASS_SECONDS from now.
    if (payload.iat! > Date.now() / 1000 + MAX_CLOCK_AHEAD_SECONDS) return null;
    return { member: payload.sub!, site: check.site, origin: payload.aud, jti: payload.jti, expiresAt: new Date(payload.exp! * 1000) };
  };
}

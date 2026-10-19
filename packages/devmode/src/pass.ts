import { createRemoteJWKSet, errors, jwtVerify, type JWK, type JWTPayload } from 'jose';

/**
 * A dev mode pass: a short-lived token KRNL OS signs for one member, one site and one exact
 * origin. The app checks it on every dev mode request and holds no KRNL OS secret itself.
 *
 * The contract KRNL OS signs to (ES256 JWT):
 *   iss   the KRNL OS origin, e.g. https://os.krnl.studio
 *   aud   the app's origin, exactly as the browser sends it
 *   sub   the KRNL OS member's id
 *   site  the KRNL OS dev mode site id
 *   scope "devmode"
 *   iat, exp  at most MAX_PASS_SECONDS apart
 */
export interface Pass {
  member: string;
  site: string;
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
  origin: string;
  site: string;
}

type KeyInput = Parameters<typeof jwtVerify>[1];

export function passVerifier(check: PassCheck): (token: string) => Promise<Pass | null> {
  const key: KeyInput =
    check.krnl.key ??
    createRemoteJWKSet(new URL(check.krnl.jwksUrl ?? '/.well-known/devmode-jwks.json', check.krnl.issuer));
  return async (token) => {
    let payload: JWTPayload;
    try {
      ({ payload } = await jwtVerify(token, key, {
        issuer: check.krnl.issuer,
        audience: check.origin,
        algorithms: ['ES256'],
        requiredClaims: ['sub', 'iat', 'exp'],
      }));
    } catch (error) {
      if (error instanceof errors.JOSEError) return null;
      throw error;
    }
    if (payload.scope !== 'devmode' || payload.site !== check.site) return null;
    if (payload.exp! - payload.iat! > MAX_PASS_SECONDS) return null;
    return { member: payload.sub!, site: check.site, expiresAt: new Date(payload.exp! * 1000) };
  };
}

/* Dev mode passes (docs/devmode.md, "Testing as"): the short-lived token an app's own dev mode
   (@krnl/devmode, packages/devmode) asks for before it signs anyone in as a test account.

   KRNL OS signs each pass with ES256 for one member, one site and one exact origin. The app checks
   it against the public keys at /.well-known/devmode-jwks.json and holds no KRNL OS secret.

   The keys come from ATLAS_DEVMODE_KEYS: a JWK set of ES256 private keys, each with its own `kid`.
   The first one signs; all of them are published. To rotate, put a new key first, and drop the old
   one once its last passes have expired (PASS_SECONDS) and apps have fetched the new set. */
import { importJWK, SignJWT, type CryptoKey, type JWK } from 'jose';

/** The package refuses a pass that lives longer (MAX_PASS_SECONDS in packages/devmode/src/pass.ts). */
export const PASS_SECONDS = 300;

export type DevmodeKeys = {
  /** The key passes are signed with now. */
  signing: { kid: string; key: CryptoKey };
  /** What /.well-known/devmode-jwks.json serves: the public half of every key. */
  jwks: { keys: JWK[] };
};

export class DevmodeKeysError extends Error {}

let cached: { raw: string; keys: Promise<DevmodeKeys> } | null = null;

/** The configured keys, or null when this KRNL OS issues no passes. Throws when they are set but unusable. */
export function devmodeKeys(raw = process.env.ATLAS_DEVMODE_KEYS): Promise<DevmodeKeys | null> {
  if (!raw?.trim()) return Promise.resolve(null);
  if (cached?.raw !== raw) cached = { raw, keys: parseKeys(raw) };
  return cached.keys;
}

async function parseKeys(raw: string): Promise<DevmodeKeys> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // Never the value itself: it is a private key.
    throw new DevmodeKeysError('ATLAS_DEVMODE_KEYS is not JSON');
  }
  const list: unknown[] = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === 'object' && Array.isArray((parsed as { keys?: unknown }).keys)
      ? (parsed as { keys: unknown[] }).keys
      : [parsed];
  if (!list.length) throw new DevmodeKeysError('ATLAS_DEVMODE_KEYS has no keys');
  const kids = new Set<string>();
  const published: JWK[] = [];
  for (const [i, k] of list.entries()) {
    const jwk = k as JWK;
    if (!jwk || jwk.kty !== 'EC' || jwk.crv !== 'P-256' || !jwk.x || !jwk.y || !jwk.d)
      throw new DevmodeKeysError(`ATLAS_DEVMODE_KEYS key ${i + 1} is not an ES256 (P-256) private key`);
    if (typeof jwk.kid !== 'string' || !jwk.kid.trim())
      throw new DevmodeKeysError(`ATLAS_DEVMODE_KEYS key ${i + 1} has no kid`);
    if (kids.has(jwk.kid)) throw new DevmodeKeysError(`ATLAS_DEVMODE_KEYS has two keys named ${jwk.kid}`);
    kids.add(jwk.kid);
    published.push({ kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y, kid: jwk.kid, alg: 'ES256', use: 'sig' });
  }
  const first = list[0] as JWK;
  const key = await importJWK({ ...first, alg: 'ES256' }, 'ES256');
  return { signing: { kid: first.kid!, key: key as CryptoKey }, jwks: { keys: published } };
}

export type PassFor = {
  /** The KRNL OS origin, e.g. https://os.krnl.studio. */
  issuer: string;
  /** The app's origin, exactly: the address the member's browser was approved on. */
  audience: string;
  member: string;
  site: string;
};

/** A signed pass, and when it stops working (ms). */
export async function mintPass(keys: DevmodeKeys, p: PassFor, now = Date.now()) {
  const iat = Math.floor(now / 1000);
  const exp = iat + PASS_SECONDS;
  const token = await new SignJWT({ scope: 'devmode', site: p.site })
    .setProtectedHeader({ alg: 'ES256', kid: keys.signing.kid, typ: 'JWT' })
    .setIssuer(p.issuer)
    .setAudience(p.audience)
    .setSubject(p.member)
    .setIssuedAt(iat)
    .setExpirationTime(exp)
    .setJti(crypto.randomUUID())
    .sign(keys.signing.key);
  return { token, expiresAt: exp * 1000 };
}

/** Who signs passes: the configured public address of KRNL OS, or the one this request came to. */
export function passIssuer(req: Request) {
  return new URL(process.env.ATLAS_PUBLIC_URL ?? req.url).origin;
}

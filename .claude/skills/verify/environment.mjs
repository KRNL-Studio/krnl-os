import { createECDH, createHash, X509Certificate } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';

/** The secret KRNL OS and the fixture what changed? share, made from the fixture's address, so a journey can make the
 *  same one. 64 hex characters. */
export const fixtureSecret = (origin) => createHash('sha256').update(`atlas-verify synthetic what-changed secret\n${origin}`).digest('hex');

/** Opt-in trust for the release journey's disposable HTTPS fixture, never a live service. */
function whatChangedFixture(parent) {
  const origin = parent.ATLAS_VERIFY_WHAT_CHANGED_ORIGIN;
  const ca = parent.ATLAS_VERIFY_WHAT_CHANGED_CA;
  if (origin === undefined && ca === undefined) return {};
  if (!origin || !ca) throw new Error('verification fixture needs both origin and CA');
  let url;
  try { url = new URL(origin); } catch { throw new Error('verification fixture requires a canonical loopback HTTPS origin'); }
  if (url.protocol !== 'https:' || url.hostname !== '127.0.0.1' || origin !== url.origin ||
      !/^\d+$/.test(url.port) || Number(url.port) < 3050 || Number(url.port) > 65535) {
    throw new Error('verification fixture requires a canonical loopback HTTPS origin on port 3050..65535');
  }
  if (!path.isAbsolute(ca)) throw new Error('verification fixture CA must be an absolute certificate path');
  try {
    const file = statSync(ca);
    if (!file.isFile() || file.size > 16_384) throw new Error();
    const pem = readFileSync(ca, 'utf8');
    // Node trusts every certificate in this file: permit exactly one, with no private key or bundle.
    if (!/^\s*-----BEGIN CERTIFICATE-----\r?\n[A-Za-z0-9+/=\r\n]+-----END CERTIFICATE-----\s*$/.test(pem)) throw new Error();
    const cert = new X509Certificate(pem);
    const names = cert.subjectAltName?.split(',').map((name) => name.trim()) ?? [];
    if (cert.subject !== cert.issuer || !cert.verify(cert.publicKey) || !cert.checkIP('127.0.0.1') ||
        names.some((name) => !['IP Address:127.0.0.1', 'DNS:localhost'].includes(name)) ||
        Date.now() < Date.parse(cert.validFrom) || Date.now() > Date.parse(cert.validTo)) throw new Error();
  } catch {
    throw new Error('verification fixture CA must contain one current self-signed loopback-only certificate');
  }
  return {
    WHAT_CHANGED_ORIGINS: origin,
    // Enable releases (KOB-8): the same fixture is the what changed? KRNL OS signs people in to and provisions
    // against, with a synthetic shared secret. WorkOS is answered in the server process for the dev user only
    // (hub/verify/workosStandin.ts); the key is not one, and nothing is ever sent with it.
    WHAT_CHANGED_ORIGIN: origin,
    WHAT_CHANGED_SECRET: fixtureSecret(origin),
    WORKOS_API_KEY: 'sk_verify_fixture_not_a_key',
    ATLAS_VERIFY_WORKOS_EMAIL: 'verify.owner@example.com',
    WHAT_CHANGED_ENCRYPTION_KEY: createHash('sha256').update(`atlas-verify synthetic what-changed fixture\n${origin}`).digest('base64'),
    NODE_EXTRA_CA_CERTS: ca,
  };
}

/** The secret KRNL OS and the fixture what's true? share (events and Enable docs), made from its address. */
export const whatsTrueSecret = (origin) => createHash('sha256').update(`atlas-verify synthetic whats-true secret\n${origin}`).digest('hex');

/** Opt-in settings for the Product docs journey's stand-in what's true? (features/product-docs.md), never a live
 *  service. It is served with the what changed? fixture's certificate, which names 127.0.0.1 on any port, so that
 *  fixture must be on too: its checks are the ones this trust rests on. */
function whatsTrueFixture(parent) {
  const origin = parent.ATLAS_VERIFY_WHATS_TRUE_ORIGIN;
  if (origin === undefined) return {};
  if (!parent.ATLAS_VERIFY_WHAT_CHANGED_ORIGIN || !parent.ATLAS_VERIFY_WHAT_CHANGED_CA)
    throw new Error("the what's true? fixture uses the what changed? fixture's certificate: set both");
  let url;
  try { url = new URL(origin); } catch { throw new Error("the what's true? fixture requires a canonical loopback HTTPS origin"); }
  if (url.protocol !== 'https:' || url.hostname !== '127.0.0.1' || origin !== url.origin || !/^\d+$/.test(url.port) ||
      Number(url.port) < 3050 || Number(url.port) > 65535 || origin === parent.ATLAS_VERIFY_WHAT_CHANGED_ORIGIN) {
    throw new Error("the what's true? fixture requires its own canonical loopback HTTPS origin on port 3050..65535");
  }
  return {
    WHATS_TRUE_ORIGINS: origin,
    WHATS_TRUE_ORIGIN: origin,
    WHATS_TRUE_SECRET: whatsTrueSecret(origin),
    WHATS_TRUE_ENCRYPTION_KEY: createHash('sha256').update(`atlas-verify synthetic whats-true fixture\n${origin}`).digest('base64'),
  };
}

/** A dev mode pass signing key for this checkout's instance only, derived from its key so restarts
 *  keep it. Never the real ATLAS_DEVMODE_KEYS, which the allowlist below keeps out anyway. */
function devmodeKeys(key) {
  const d = createHash('sha256').update(`atlas-verify synthetic devmode key\n${key}`).digest();
  const ecdh = createECDH('prime256v1');
  ecdh.setPrivateKey(d);
  const point = ecdh.getPublicKey();
  const b64 = (b) => b.toString('base64url');
  const jwk = { kty: 'EC', crv: 'P-256', d: b64(d), x: b64(point.subarray(1, 33)), y: b64(point.subarray(33)), kid: `verify-${key}` };
  return JSON.stringify({ keys: [jwk] });
}

/** Verification must not inherit credentials or service configuration from the caller. */
export function serverEnvironment(parent, { database, schema, user, port, key }) {
  const env = Object.fromEntries(Object.entries(parent).filter(([name]) =>
    /^(PATH|HOME|USER|LOGNAME|SHELL|TMPDIR|TMP|TEMP|LANG|LANGUAGE|TZ|SYSTEMROOT|WINDIR|CHOKIDAR_USEPOLLING|CHOKIDAR_INTERVAL|VITE_CONFIG_NATIVE_IGNORE_WARNING)$/.test(name) || name.startsWith('LC_'),
  ));
  if (!schema) return env;
  const host = new URL(database).hostname;
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(host)) throw new Error('verification requires a loopback database');
  return {
    ...env,
    ATLAS_DATABASE_URL: database,
    ATLAS_SCHEMA: schema,
    ATLAS_TOPIC_SECRET: `verify-${key}`,
    // Live updates through the stand-in in hub/verify/realtimeStandin.ts, with passes signed by a key of its own.
    ATLAS_REALTIME: 'local',
    ATLAS_REALTIME_JWT_SECRET: createHash('sha256').update(`atlas-verify synthetic realtime secret\n${key}`).digest('hex'),
    ATLAS_DEV_AS: user,
    ATLAS_PUBLIC_URL: `http://127.0.0.1:${port}`,
    WORKOS_CLIENT_ID: 'client_verify',
    ATLAS_DEVMODE_KEYS: devmodeKeys(key),
    ...whatChangedFixture(parent),
    ...whatsTrueFixture(parent),
  };
}

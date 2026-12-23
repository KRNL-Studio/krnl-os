import { createECDH, createHash } from 'node:crypto';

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
export function serverEnvironment(parent, { preview, port, key }) {
  // Windows writes these as Path and SystemRoot.
  const env = Object.fromEntries(Object.entries(parent).filter(([name]) =>
    /^(PATH|HOME|USER|LOGNAME|SHELL|TMPDIR|TMP|TEMP|LANG|LANGUAGE|TZ|SYSTEMROOT|WINDIR|CHOKIDAR_USEPOLLING|CHOKIDAR_INTERVAL|VITE_CONFIG_NATIVE_IGNORE_WARNING)$/i.test(name) || name.startsWith('LC_'),
  ));
  if (preview) return env;
  if (Object.keys(parent).some((name) => /^ATLAS_VERIFY_WHAT/.test(name))) {
    throw new Error('The companion app fixtures need a local Rust test adapter. Start without ATLAS_VERIFY_WHAT settings.');
  }
  return {
    ...env,
    ATLAS_VERIFY: '1',
    // Hosted MCP requires HTTPS. Leave ATLAS_PUBLIC_URL unset for local registration.
    ATLAS_MCP_DEV_ORIGIN: `http://127.0.0.1:${port}`,
    KRNL_PUBLIC_ORIGIN: `http://127.0.0.1:${port}`,
    ATLAS_DEVMODE_KEYS: devmodeKeys(key),
    // Every test and journey is one person, often several at once. Ten times what one person may ask in a minute.
    ATLAS_RPC_LIMIT: '12000',
  };
}

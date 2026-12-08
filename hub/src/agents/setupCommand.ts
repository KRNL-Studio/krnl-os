import { isLoopbackHost } from '@/homes/endpoint';

/** Whether two addresses are the same origin, ignoring a trailing slash. An address that is not a URL is never the same. */
function sameOrigin(a: string, b: string): boolean {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}

/** Whether an address is this computer's own (127.0.0.1, localhost or [::1]). */
export function isLoopbackOrigin(origin: string): boolean {
  try {
    return isLoopbackHost(new URL(origin).hostname);
  } catch {
    return false;
  }
}

/** An ed25519 public key as base64 SPKI DER: what a core on this computer serves at /agent/kit-local.pub. */
export const KIT_KEY = /^MCowBQYDK2VwAyEA[A-Za-z0-9+/]{43}=$/;

/**
 * The command that connects a device. The web app and its API share one address, so the command
 * names it once. Only a build pointed at an API somewhere else (VITE_ATLAS_API_URL) names both, which
 * setup.sh and setup.ps1 still accept in that order: <site> <api> <code>.
 *
 * A KRNL OS on this computer signs the kit it ships with a key of its own (docs/agent-api.md, "How a
 * device trusts its kit"). Its public half goes in the command, so the device checks the kit against
 * the key the person was shown, never against whatever answers on that port. Only for a loopback
 * address: a hosted site's kit carries KRNL OS's own signature, and the scripts refuse a key there.
 */
export function setupCommand({
  origin,
  api,
  code,
  os,
  kitKey,
}: {
  origin: string;
  api: string;
  code: string;
  os: 'unix' | 'windows';
  kitKey?: string | null;
}): string {
  let args = sameOrigin(origin, api) ? `${origin} ${code}` : `${origin} ${api} ${code}`;
  if (kitKey && KIT_KEY.test(kitKey) && isLoopbackOrigin(origin)) args += os === 'windows' ? ` -KitKey ${kitKey}` : ` --kit-key ${kitKey}`;
  return os === 'windows'
    ? `& ([scriptblock]::Create((irm ${origin}/agent/setup.ps1))) ${args}`
    : `curl -fsSL ${origin}/agent/setup.sh | sh -s -- ${args}`;
}

/**
 * The command that pairs krnld, the runner, with this KRNL OS: it trades the code for the device's key at the
 * agent API's address (`api`) and keeps the key in a file only that account can read. krnld has builds for macOS
 * and Linux; Windows has none yet, so it gets no krnld command (the device kit is its way in).
 */
export function krnldPairCommand({ api, code, os }: { api: string; code: string; os: 'unix' | 'windows' }): string | null {
  if (os === 'windows') return null;
  return `krnld pair ${api.replace(/\/+$/, '')} ${code} && krnld service install --runner`;
}

/** The command that brings a connected device's kit up to date from the KRNL OS it is paired with:
 *  this one, at `origin`. A device set up with a kit key keeps checking the kit against it. */
export function kitUpdateCommand({ origin, os }: { origin: string; os: 'unix' | 'windows' }): string {
  return os === 'windows'
    ? `& ([scriptblock]::Create((irm ${origin}/agent/setup.ps1))) -Update ${origin}`
    : `curl -fsSL ${origin}/agent/update.sh | sh -s -- ${origin}`;
}

/** Where this KRNL OS publishes the kit's manifest: its own signed one on this computer, KRNL OS's otherwise. */
export const kitManifestPath = (origin: string) => (isLoopbackOrigin(origin) ? '/agent/kit-local.json' : '/agent/kit.json');

/**
 * The newest kit this KRNL OS offers its devices, or null when it offers none. On this computer that is the
 * core's own kit-local.json. Where that is not a manifest (the dev server on localhost answers with the app
 * page), the published kit.json is the next best answer.
 */
export async function latestKitVersion(origin: string, fetchImpl: typeof fetch = fetch): Promise<string | null> {
  for (const path of new Set([kitManifestPath(origin), '/agent/kit.json'])) {
    try {
      const res = await fetchImpl(path, { cache: 'no-store' });
      const doc = res.ok ? ((await res.json()) as { version?: unknown }) : null;
      if (typeof doc?.version === 'string') return doc.version;
    } catch {
      // Not JSON, or not reachable: try the next.
    }
  }
  return null;
}

/**
 * Whether Connect a device can show its command yet. A hosted site always can. On this computer the command
 * is only any use with the core's kit key in it, so it waits for the key (`undefined` while asking) and is
 * withheld when there is none (`null`): a command without it is sure to fail.
 */
export function setupCommandState(origin: string, kitKey: string | null | undefined): 'ready' | 'loading' | 'unvouched' {
  if (!isLoopbackOrigin(origin) || kitKey) return 'ready';
  return kitKey === undefined ? 'loading' : 'unvouched';
}

/** This computer's KRNL OS's kit key, from `origin`; null on a hosted site, or when the core has none (an older one). */
export async function fetchKitKey(origin: string, fetchImpl: typeof fetch = fetch): Promise<string | null> {
  if (!isLoopbackOrigin(origin)) return null;
  try {
    const res = await fetchImpl(`${origin}/agent/kit-local.pub`, { cache: 'no-store' });
    const text = res.ok ? (await res.text()).trim() : '';
    return KIT_KEY.test(text) ? text : null;
  } catch {
    return null;
  }
}

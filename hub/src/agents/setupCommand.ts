import { isLoopbackHost } from '@/homes/endpoint';
import { activeHomeOrigin } from '@/homes/active';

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

/** The system of the device being connected. krnld reaches each one differently, and Windows has no krnld. */
export type DeviceSystem = 'mac' | 'linux' | 'windows';

/** The system a browser runs on, as the first guess for the device being connected. */
export function systemOf(userAgent: string): DeviceSystem {
  if (/Windows/i.test(userAgent)) return 'windows';
  if (/Mac/i.test(userAgent)) return 'mac';
  return 'linux';
}

/** Where the desktop app keeps krnld on a Mac: beside the app's own program (docs/krnld.md, the desktop release). */
export const MAC_APP_KRNLD = '/Applications/KRNL OS.app/Contents/MacOS/krnld';

/**
 * The command that pairs krnld, the runner, with this KRNL OS: it trades the code for the device's key at the
 * agent API's address (`api`), keeps the key in a file only that account can read, and starts the runner at login.
 *
 * On a Mac, krnld comes inside the KRNL OS app, which puts nothing on PATH. The command copies it out to
 * ~/.local/bin, where krnld's own install script puts it, and runs it from there. A login service run from inside
 * the app would update itself into the signed app and break its signature. A krnld already there is kept: it may
 * be newer than the app's (krnld updates itself), and its service may be running sessions. On Linux the app's .deb
 * puts krnld on PATH. Windows has no krnld build yet, so it gets no command (the device kit is its way in).
 */
export function krnldPairCommand({ api, code, system }: { api: string; code: string; system: DeviceSystem }): string | null {
  const home = api.replace(/\/+$/, '');
  if (system === 'windows') return null;
  if (system === 'linux') return `krnld pair ${home} ${code} && krnld service install --runner`;
  const krnld = '~/.local/bin/krnld';
  // No grouping, which fish cannot read: && and || go left to right in sh, zsh, bash and fish alike, so the copy is
  // skipped when a krnld is there and the rest runs either way.
  const copy = `test -x ${krnld} || install -m 755 '${MAC_APP_KRNLD}' ${krnld}`;
  return `mkdir -p ~/.local/bin && ${copy} && ${krnld} pair ${home} ${code} && ${krnld} service install --runner`;
}

/**
 * The open home's addresses: `site` serves the page and the device kit, `api` the agent API and MCP. A remote home
 * in the desktop window is its own address, not the window's (127.0.0.1). A build pointed at an API somewhere else
 * (VITE_ATLAS_API_URL) names it as `api`.
 */
export function homeAddress(): { site: string; api: string } {
  const remote = activeHomeOrigin();
  if (remote) return { site: remote, api: remote };
  const site = window.location.origin;
  return { site, api: (import.meta.env.VITE_ATLAS_API_URL || site).replace(/\/+$/, '') };
}

/** The address an MCP client connects to. */
export const mcpServerUrl = (api: string) => `${api.replace(/\/+$/, '')}/api/mcp`;

/** The name KRNL OS has in an MCP client, so Claude shows "krnl-os: issue" (hub/AGENTS.md, The name). */
export const MCP_NAME = 'krnl-os';

/** The environment variable Codex reads a key from: Codex keeps the name in its config, never the key. */
export const KEY_ENV = 'KRNL_OS_KEY';

/**
 * Adds KRNL OS to Claude Code for every project (`--scope user`; Claude Code's default is this folder only). With
 * no key, Claude Code signs in through KRNL OS in the browser the first time (claude mcp login). With a key, it sends it as a
 * Bearer header and needs no sign-in. Checked against `claude mcp add --help` (Claude Code 2.1).
 */
export function claudeMcpCommand({ url, key }: { url: string; key?: string }): string {
  const add = `claude mcp add --transport http --scope user ${MCP_NAME} ${url}`;
  return key ? `${add} --header "Authorization: Bearer ${key}"` : `${add} && claude mcp login ${MCP_NAME}`;
}

/**
 * Adds KRNL OS to Codex as a streamable HTTP server. With no key Codex signs in through KRNL OS in the browser
 * (`codex mcp login` asks again). With a key it reads it from KEY_ENV. Checked against `codex mcp add --help`
 * (Codex CLI 0.177).
 */
export function codexMcpCommand({ url, key }: { url: string; key?: boolean }): string {
  const add = `codex mcp add ${MCP_NAME} --url ${url}`;
  return key ? `${add} --bearer-token-env-var ${KEY_ENV}` : add;
}

type CursorServer = { url: string; key?: string };
const cursorServer = ({ url, key }: CursorServer) => ({
  url,
  ...(key && { headers: { Authorization: `Bearer ${key}` } }),
});

/** Cursor's own settings with KRNL OS in them. With no key, Cursor signs in through KRNL OS in the browser. */
export const cursorMcpFile = (server: CursorServer) =>
  JSON.stringify({ mcpServers: { [MCP_NAME]: cursorServer(server) } });

/** Opens Cursor with KRNL OS filled in, for the person to agree to. The scheme kept its name when Cursor became Grok Build:
 *  docs.grok.com/build/agents-window/mcp/install-links, read 22 December 2026. */
export const cursorInstallLink = (server: CursorServer) =>
  `cursor://anysphere.cursor-deeplink/mcp/install?name=${MCP_NAME}&config=${encodeURIComponent(btoa(JSON.stringify(cursorServer(server))))}`;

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

// The sidecar's configuration: `<dataDir>/connectors/<workspaceId>/config.json` (0600). It holds no
// secret — the workspace key lives in the vault as `krnl/workspace-key`.

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ensureWorkspaceDir, workspaceDir, writeFileAtomic } from './fs-secure.js';

/** The largest webhook body accepted, and the smallest cap that may be configured. */
export const MAX_WEBHOOK_BODY = 256 * 1024;
export const MIN_WEBHOOK_BODY = 1024;

export const WORKSPACE_KEY_REF = { connector: 'krnl', name: 'workspace-key' } as const;
/** No connector may use this id: its vault namespace holds the sidecar's own credentials. */
export const RESERVED_CONNECTOR_ID = 'krnl';

export interface ConnectorEntry {
  enabled?: boolean;
  config?: unknown;
}

export interface SidecarConfig {
  workspaceId: string;
  krnlUrl: string;
  agent?: string;
  /** Who burn alerts are addressed to (a member handle). */
  owner?: string;
  project?: string;
  alertsChannel?: string;
  template?: string;
  /** Explicit database ids by target; otherwise the burn tracker (BURN_TRACKER_TEMPLATE) is installed (idempotently). */
  targets?: Record<string, string>;
  connectors: Record<string, ConnectorEntry>;
  /** maxBodyBytes is clamped to [1 KiB, 256 KiB]. */
  webhook?: { host?: string; port?: number; maxBodyBytes?: number };
  admin?: { port?: number; secretsWrite?: boolean };
  /** Plain HTTP to loopback hosts from connectors — tests and explicit local setups only. */
  allowLoopbackHttp?: boolean;
}

/** Every top-level key a config may have. Anything else is refused, never ignored. */
const CONFIG_KEYS = new Set(['workspaceId', 'krnlUrl', 'agent', 'owner', 'project', 'alertsChannel', 'template', 'targets', 'connectors', 'webhook', 'admin', 'allowLoopbackHttp']);

/**
 * Refuses a top-level key the config does not know. A connector's settings written at the top level
 * (`{ "github": { ... } }` instead of `{ "connectors": { "github": { ... } } }`) used to be dropped
 * without a word, and the connector never ran. `known` names the connector ids, for a clearer message.
 */
export function checkConfigKeys(raw: Record<string, unknown>, known: readonly string[] = []): void {
  for (const key of Object.keys(raw)) {
    if (CONFIG_KEYS.has(key)) continue;
    // Only a short, plain key is quoted back: a value pasted as a key is never echoed.
    const shown = /^[A-Za-z0-9_.-]{1,40}$/.test(key) ? `"${key}"` : 'a key';
    if (known.includes(key)) {
      throw new Error(`Config has ${shown} at the top level: connector settings go under "connectors", as { "connectors": { ${shown}: { "config": { ... } } } }`);
    }
    throw new Error(`Config has ${shown}, which is not a setting. Settings are: ${[...CONFIG_KEYS].join(', ')}`);
  }
}

export function parseConfig(raw: unknown, known: readonly string[] = []): SidecarConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Config must be an object');
  const c = raw as Record<string, unknown>;
  checkConfigKeys(c, known);
  if (typeof c.workspaceId !== 'string') throw new Error('Config needs a workspaceId');
  if (typeof c.krnlUrl !== 'string') throw new Error('Config needs a krnlUrl');
  const connectors = (c.connectors ?? {}) as Record<string, ConnectorEntry>;
  if (typeof connectors !== 'object' || Array.isArray(connectors)) throw new Error('connectors must be an object');
  if (RESERVED_CONNECTOR_ID in connectors) throw new Error(`"${RESERVED_CONNECTOR_ID}" is not a connector id`);
  for (const [id, entry] of Object.entries(connectors)) {
    const shown = /^[A-Za-z0-9_.-]{1,40}$/.test(id) ? `The "${id}" connector` : 'A connector';
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error(`${shown} must be an object, as { "enabled": true, "config": { ... } }`);
    const extra = Object.keys(entry).filter((k) => k !== 'enabled' && k !== 'config');
    // The same trap one level down: a connector's settings beside "config" instead of inside it.
    if (extra.length) throw new Error(`${shown} has settings outside "config": put them in { "enabled": true, "config": { ... } }`);
    if (entry.enabled !== undefined && typeof entry.enabled !== 'boolean') throw new Error(`${shown} has an "enabled" that is not true or false`);
  }
  const port = (v: unknown, what: string) => {
    if (v === undefined) return;
    if (!Number.isInteger(v) || (v as number) < 0 || (v as number) > 65535) throw new Error(`${what} must be a port number`);
  };
  const webhook = { ...((c.webhook ?? {}) as Record<string, unknown>) };
  port(webhook.port, 'webhook.port');
  port((c.admin as Record<string, unknown> | undefined)?.port, 'admin.port');
  if (webhook.maxBodyBytes !== undefined) {
    const n = webhook.maxBodyBytes;
    if (typeof n !== 'number' || !Number.isInteger(n)) throw new Error('webhook.maxBodyBytes must be a whole number of bytes');
    webhook.maxBodyBytes = Math.min(MAX_WEBHOOK_BODY, Math.max(MIN_WEBHOOK_BODY, n));
  }
  const out = { ...(c as unknown as SidecarConfig), connectors };
  if (c.webhook !== undefined) out.webhook = webhook as SidecarConfig['webhook'];
  return out;
}

export const configPath = (dataDir: string, workspaceId: string) => join(workspaceDir(dataDir, workspaceId), 'config.json');

export function loadConfig(dataDir: string, workspaceId: string): SidecarConfig {
  const path = configPath(dataDir, workspaceId);
  if (!existsSync(path)) throw new Error('This workspace is not linked: run `krnl-connectors link`');
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch (e) {
    // Never the parser's own message: it quotes the text it choked on.
    const code = (e as NodeJS.ErrnoException)?.code;
    throw new Error(code ? `Failed to read the workspace config (${code})` : 'The workspace config is not valid JSON');
  }
  const cfg = parseConfig(raw);
  if (cfg.workspaceId !== workspaceId) throw new Error('The config belongs to another workspace');
  return cfg;
}

export function saveConfig(dataDir: string, cfg: SidecarConfig): void {
  ensureWorkspaceDir(dataDir, cfg.workspaceId);
  writeFileAtomic(configPath(dataDir, cfg.workspaceId), JSON.stringify(parseConfig(cfg), null, 2) + '\n', 0o600);
}

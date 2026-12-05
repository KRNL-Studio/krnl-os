// `krnl-connectors host --data-dir <dir>`: the sidecar as a child of a host app (the KRNL OS desktop
// app, krnl/crates/krnl-desktop/src/connectors). The host keeps everything in the OS keychain and
// hands it over on stdin, as one JSON line, so no secret is ever an argument, an environment
// variable or a file a person writes:
//
//   { "masterKey": "<64 hex>", "workspaceId": "...", "krnlUrl": "http://127.0.0.1:<port>",
//     "workspaceKey": "...", "adminToken": "...", "project": "...", "owner": "...",
//     "connectors": { "github": { "enabled": true, "config": { ... } } },
//     "secrets": { "github": { "pat": "..." } } }
//
// The host's secrets replace the vault's for every connector named in "connectors": the keychain is
// the one source, and the vault (encrypted under the master key, which also lives only there) is a
// copy the runtime reads. The webhook and admin listeners take free loopback ports. Once they are up,
// one line goes to stdout: {"ready":true,"admin":<port>,"webhook":<port>}. The process stops when
// stdin closes (the host quit or crashed), or on SIGINT or SIGTERM.

import { builtinConnectors } from './connectors/index.js';
import { parseConfig, saveConfig, WORKSPACE_KEY_REF, type ConnectorEntry, type SidecarConfig } from './runtime/config.js';
import type { KeyProvider } from './runtime/keys.js';
import { Redactor } from './runtime/redact.js';
import { Sidecar } from './runtime/sidecar.js';
import { Vault } from './runtime/vault.js';
import type { CliIO } from './cli.js';

/** The bootstrap line is small: a few keys and settings. Anything longer is refused unread. */
export const MAX_BOOTSTRAP = 64 * 1024;

export interface HostOptions {
  /** Resolves when the host asks the sidecar to stop, besides stdin closing. Defaults to SIGINT/SIGTERM. */
  untilSignalled?: () => Promise<void>;
}

export interface HostBootstrap {
  masterKey: string;
  workspaceId: string;
  krnlUrl: string;
  workspaceKey: string;
  adminToken: string;
  project?: string;
  owner?: string;
  connectors: Record<string, ConnectorEntry>;
  secrets?: Record<string, Record<string, string>>;
}

/** An error whose text is fixed here, so it never repeats a value from the bootstrap. */
class BootstrapError extends Error {}

/** Reads stdin up to the first newline, leaving the stream open: its end later means "stop". */
export function readLine(stdin: NodeJS.ReadableStream, max = MAX_BOOTSTRAP): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const finish = (error: Error | null, line?: string) => {
      stdin.off('data', onData);
      stdin.off('end', onEnd);
      stdin.off('error', onError);
      stdin.pause();
      if (error) reject(error);
      else resolve(line!);
    };
    const onData = (chunk: Buffer | string) => {
      const b = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      const nl = b.indexOf(0x0a);
      const part = nl === -1 ? b : b.subarray(0, nl);
      size += part.length;
      if (size > max) return finish(new BootstrapError('The settings on stdin are too long'));
      chunks.push(part);
      if (nl !== -1) finish(null, Buffer.concat(chunks).toString('utf8').replace(/\r$/, ''));
    };
    const onEnd = () => finish(new BootstrapError('No settings were given on stdin'));
    const onError = () => finish(new BootstrapError('stdin could not be read'));
    stdin.on('data', onData);
    stdin.on('end', onEnd);
    stdin.on('error', onError);
    stdin.resume();
  });
}

const str = (v: unknown, what: string, test: (s: string) => boolean = (s) => s.length > 0): string => {
  if (typeof v !== 'string' || !test(v)) throw new BootstrapError(`The settings need ${what}`);
  return v;
};

/** Checks the bootstrap's shape. Its messages name fields only, never values. */
export function parseBootstrap(line: string): HostBootstrap {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    throw new BootstrapError('The settings on stdin are not valid JSON');
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new BootstrapError('The settings on stdin must be a JSON object');
  const o = raw as Record<string, unknown>;
  const known = new Set(['masterKey', 'workspaceId', 'krnlUrl', 'workspaceKey', 'adminToken', 'project', 'owner', 'connectors', 'secrets']);
  for (const k of Object.keys(o)) if (!known.has(k)) throw new BootstrapError('The settings have a field the sidecar does not know');
  const secrets = o.secrets ?? {};
  if (!secrets || typeof secrets !== 'object' || Array.isArray(secrets)) throw new BootstrapError('The settings need secrets as an object');
  for (const v of Object.values(secrets as Record<string, unknown>)) {
    if (!v || typeof v !== 'object' || Array.isArray(v) || Object.values(v).some((s) => typeof s !== 'string')) {
      throw new BootstrapError('The settings need each connector\'s secrets as names and text');
    }
  }
  const connectors = o.connectors;
  if (!connectors || typeof connectors !== 'object' || Array.isArray(connectors)) throw new BootstrapError('The settings need connectors as an object');
  return {
    masterKey: str(o.masterKey, 'a masterKey of 64 hex characters', (s) => /^[0-9a-fA-F]{64}$/.test(s)),
    workspaceId: str(o.workspaceId, 'a workspaceId'),
    krnlUrl: str(o.krnlUrl, 'a krnlUrl'),
    workspaceKey: str(o.workspaceKey, 'a workspaceKey', (s) => s.length >= 6),
    adminToken: str(o.adminToken, 'an adminToken of at least 32 characters', (s) => s.length >= 32),
    ...(o.project === undefined ? {} : { project: str(o.project, 'a project name') }),
    ...(o.owner === undefined ? {} : { owner: str(o.owner, 'an owner handle') }),
    connectors: connectors as Record<string, ConnectorEntry>,
    secrets: secrets as Record<string, Record<string, string>>,
  };
}

/** The sidecar's config for a host: loopback listeners on free ports, nothing else exposed. */
export function hostConfig(b: HostBootstrap): SidecarConfig {
  return parseConfig(
    {
      workspaceId: b.workspaceId,
      krnlUrl: b.krnlUrl,
      ...(b.project ? { project: b.project } : {}),
      ...(b.owner ? { owner: b.owner } : {}),
      connectors: b.connectors,
      webhook: { host: '127.0.0.1', port: 0 },
      admin: { port: 0 },
    },
    builtinConnectors.map((f) => f.id),
  );
}

/** A key provider that hands out a fresh copy each time: the vault zeroes the key it is given. */
const hostKey = (hex: string): KeyProvider => ({ name: 'host', getKey: async () => Buffer.from(hex, 'hex') });

/**
 * Makes the vault match the host: the workspace key, and for each configured connector exactly the
 * secrets the host gave (any other the connector declares is removed). A connector whose config does
 * not build is left alone here; the sidecar reports it as not loaded.
 */
async function seedVault(vault: Vault, b: HostBootstrap): Promise<void> {
  await vault.set(WORKSPACE_KEY_REF.connector, WORKSPACE_KEY_REF.name, b.workspaceKey);
  // A connector the host no longer names was removed there: its keys go from the vault too.
  for (const ref of vault.refs()) {
    const [connector, name] = ref.split('/');
    if (connector === WORKSPACE_KEY_REF.connector || connector in b.connectors) continue;
    await vault.delete(connector!, name!);
  }
  for (const [id, entry] of Object.entries(b.connectors)) {
    const factory = builtinConnectors.find((f) => f.id === id);
    if (!factory) continue;
    let declared: readonly string[];
    try {
      declared = factory.create(entry.config).secrets;
    } catch {
      continue;
    }
    const given = b.secrets?.[id] ?? {};
    await vault.setMany(id, Object.fromEntries(declared.map((name) => [name, given[name] || null])));
  }
}

function signalled(): Promise<void> {
  return new Promise((resolve) => {
    const stop = () => {
      process.off('SIGINT', stop);
      process.off('SIGTERM', stop);
      resolve();
    };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
  });
}

/** Resolves when stdin ends or fails: the host has gone. */
function stdinClosed(stdin: NodeJS.ReadableStream): Promise<void> {
  return new Promise((resolve) => {
    const done = () => resolve();
    stdin.once('end', done);
    stdin.once('close', done);
    stdin.once('error', done);
    // Flowing, so 'end' is seen; anything more the host writes is ignored.
    stdin.on('data', () => {});
    stdin.resume();
  });
}

export async function host(dataDir: string, io: CliIO): Promise<number> {
  let b: HostBootstrap;
  let cfg: SidecarConfig;
  try {
    b = parseBootstrap(await readLine(io.stdin));
    cfg = hostConfig(b);
  } catch (e) {
    // Config errors name fields and connector ids only; bootstrap errors are fixed text.
    io.stderr.write(`krnl-connectors: ${e instanceof Error ? e.message : 'The settings could not be read'}\n`);
    return 2;
  }
  const keyProvider = hostKey(b.masterKey);
  const redactor = new Redactor();
  redactor.add(b.workspaceKey);
  redactor.add(b.adminToken);
  for (const group of Object.values(b.secrets ?? {})) for (const v of Object.values(group)) if (v) redactor.add(v);
  try {
    const vault = await Vault.open({ dataDir, workspaceId: b.workspaceId, keyProvider, redactor });
    try {
      await seedVault(vault, b);
    } finally {
      vault.close();
    }
    saveConfig(dataDir, cfg);
  } catch (e) {
    io.stderr.write(`krnl-connectors: ${redactor.message(e)}\n`);
    return 1;
  }
  const sidecar = await Sidecar.open({
    dataDir,
    config: cfg,
    keyProvider,
    adminToken: b.adminToken,
    registry: io.registry,
    logSink: (line) => void io.stderr.write(line + '\n'),
    ...io.sidecar,
  }).catch((e: unknown) => {
    io.stderr.write(`krnl-connectors: ${redactor.message(e)}\n`);
    return null;
  });
  if (!sidecar) return 1;
  try {
    const { webhook, admin } = await sidecar.start();
    io.stdout.write(JSON.stringify({ ready: true, admin: admin.port, webhook: webhook.port }) + '\n');
    await Promise.race([stdinClosed(io.stdin), (io.host?.untilSignalled ?? signalled)()]);
    return 0;
  } catch (e) {
    io.stderr.write(`krnl-connectors: ${redactor.message(e)}\n`);
    return 1;
  } finally {
    await sidecar.close();
  }
}

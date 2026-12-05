// krnl-connectors — the sidecar's command line.
//
//   link --workspace <id> --url <krnl url> [--owner <handle>] [--project <name>] [--config <file.json>]
//        The workspace key is read from stdin (or typed, hidden). It is never an argument.
//   secret set <connector> <name>   The value is read from stdin (or typed, hidden), never argv.
//   run                             Scheduler + webhook and admin listeners, until SIGINT/SIGTERM.
//   sync --once                     Every stream once, now; exit 1 if any failed.
//   status                          Health, the webhook spool and which secrets are set (never values).
//   events replay [--endpoint <id>] Requeue webhook events that failed for good.
//   oauth google [--scopes gmail,calendar] [--client-file <client_secret.json>]
//        Signs in to Google (loopback PKCE) with your own OAuth client and stores the refresh token
//        for each connector named. The client comes from the downloaded client JSON file, or from
//        `<connector>/client_id` (and client_secret) already in the vault.
//   host --data-dir <dir>           Run for a host app (the KRNL OS desktop app): everything comes
//        from one JSON line on stdin (src/host.ts), and the process stops when stdin closes.
//
// Errors never repeat what was typed: a secret pasted in the wrong place is never printed back.
//
// Common: --data-dir <dir> (or KRNL_CONNECTORS_DATA_DIR, default ~/.krnl), --workspace <id> (or
// KRNL_WORKSPACE_ID). The vault key comes from KRNL_CONNECTORS_KEY_FILE, CREDENTIALS_DIRECTORY or
// KRNL_CONNECTORS_KEY_HEX.

import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { builtinConnectors, type ConnectorFactory } from './connectors/index.js';
import type { Resolver } from './runtime/egress.js';
import { GOOGLE_CONNECTOR_SCOPES, GOOGLE_SCOPES, startGooglePkceFlow, type GoogleConnectorId, type PkceFlowOptions, type PkceFlowResult } from './runtime/google-oauth.js';
import { configPath, loadConfig, saveConfig, parseConfig, WORKSPACE_KEY_REF, type SidecarConfig } from './runtime/config.js';
import { resolveKeyProvider, type KeyProvider } from './runtime/keys.js';
import { agentEndpoint } from './runtime/krnl-client.js';
import { Redactor } from './runtime/redact.js';
import { Sidecar, type SidecarOptions } from './runtime/sidecar.js';
import { Vault } from './runtime/vault.js';
import { host, type HostOptions } from './host.js';

export interface CliIO {
  stdin: NodeJS.ReadableStream & { isTTY?: boolean; setRawMode?(mode: boolean): unknown };
  stdout: { write(s: string): unknown };
  stderr: { write(s: string): unknown };
  env: NodeJS.ProcessEnv;
  keyProvider?: KeyProvider;
  registry?: readonly ConnectorFactory[];
  sidecar?: Partial<SidecarOptions>;
  /** Resolves when `run` should stop. Defaults to SIGINT/SIGTERM. */
  untilStopped?: () => Promise<void>;
  /** Overrides for `host` (tests): the signals it stops on besides stdin closing. */
  host?: HostOptions;
  /** Overrides for `oauth google` (tests): the flow itself, or its transport. */
  oauth?: { flow?: (opts: PkceFlowOptions) => Promise<PkceFlowResult>; fetchImpl?: typeof fetch; resolve?: Resolver; timeoutMs?: number };
}

class UsageError extends Error {}

/**
 * What the CLI may print for an error. Usage errors are fixed text already. File-system errors and
 * JSON syntax errors are reduced to a fixed sentence (they quote paths and file contents), and any
 * other message has every argument value removed — a secret pasted into the wrong place, or a path
 * typed on the command line, is never printed back.
 */
function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function safeErrorMessage(e: unknown, argv: readonly string[]): string {
  if (e instanceof UsageError) return e.message;
  const code = (e as NodeJS.ErrnoException)?.code;
  if (typeof code === 'string' && /^E[A-Z0-9]+$/.test(code) && code !== 'ERR_SQLITE_ERROR') return `A file or directory could not be used (${code})`;
  if (e instanceof SyntaxError) return 'A file is not valid JSON';
  let message = e instanceof Error ? e.message : 'Unknown error';
  const values = new Set<string>();
  let positionalIndex = 0;
  let afterDoubleDash = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (!afterDoubleDash && a === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && a.startsWith('--')) {
      const [name, inline] = a.slice(2).split(/=(.*)/s, 2) as [string, string | undefined];
      if (inline !== undefined) {
        if (inline.length > 0) values.add(inline);
      } else if (VALUE_FLAGS.has(name) && i + 1 < argv.length) {
        const next = argv[++i]!;
        if (next.length > 0) values.add(next);
      }
      continue;
    }
    // Skip only command words in command position; every flag value and extra argument is scrubbed.
    const isCommandSlot = !afterDoubleDash && positionalIndex < 2 && COMMAND_WORDS.has(a);
    positionalIndex++;
    if (!isCommandSlot && a.length > 0) values.add(a);
  }
  for (const v of [...values].sort((a, b) => b.length - a.length)) {
    if (v.length >= 3 && !COMMAND_WORDS.has(v)) {
      message = message.split(v).join('[argument]');
    } else {
      // Short or command-word values: replace on identifier boundaries so unrelated words stay intact.
      message = message.replace(new RegExp(`(?<![A-Za-z0-9_])${escapeRegExp(v)}(?![A-Za-z0-9_])`, 'g'), '[argument]');
    }
  }
  return message;
}

const COMMAND_WORDS = new Set(['link', 'secret', 'set', 'run', 'sync', 'status', 'events', 'replay', 'oauth', 'google', 'host']);

const MAX_SECRET = 16 * 1024;
const BOOLEAN_FLAGS = new Set(['once', 'help']);
const VALUE_FLAGS = new Set(['data-dir', 'workspace', 'url', 'owner', 'project', 'config', 'endpoint', 'scopes', 'client-file']);

function parseArgs(argv: string[]): { positional: string[]; flags: Map<string, string | true> } {
  const positional: string[] = [];
  const flags = new Map<string, string | true>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--') {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (!a.startsWith('--')) {
      positional.push(a);
      continue;
    }
    const [name, inline] = a.slice(2).split(/=(.*)/s, 2) as [string, string | undefined];
    if (BOOLEAN_FLAGS.has(name)) {
      if (inline !== undefined) throw new UsageError(`--${name} takes no value`);
      flags.set(name, true);
    } else if (VALUE_FLAGS.has(name)) {
      const v = inline ?? argv[++i];
      if (v === undefined) throw new UsageError(`--${name} needs a value`);
      flags.set(name, v);
    } else {
      // Unknown flags are refused rather than ignored — and never echoed, as one may hold a secret.
      throw new UsageError('Unknown option');
    }
  }
  return { positional, flags };
}

/** Reads one secret: hidden typing on a terminal, otherwise all of stdin (one trailing newline dropped). */
export async function readSecret(io: CliIO, prompt: string): Promise<string> {
  const { stdin } = io;
  let value: string;
  if (stdin.isTTY && typeof stdin.setRawMode === 'function') {
    io.stderr.write(prompt);
    value = await new Promise<string>((resolve, reject) => {
      let buf = '';
      stdin.setRawMode!(true);
      stdin.resume();
      const done = (err?: Error) => {
        stdin.setRawMode!(false);
        stdin.pause();
        stdin.removeListener('data', onData);
        io.stderr.write('\n');
        if (err) reject(err);
        else resolve(buf);
      };
      const onData = (chunk: Buffer | string) => {
        for (const ch of chunk.toString('utf8')) {
          if (ch === '\r' || ch === '\n' || ch === '\u0004') return done();
          if (ch === '\u0003') return done(new UsageError('Cancelled'));
          if (ch === '\u007f' || ch === '\b') buf = buf.slice(0, -1);
          else buf += ch;
          if (buf.length > MAX_SECRET) return done(new UsageError('That value is too long'));
        }
      };
      stdin.on('data', onData);
    });
  } else {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const c of stdin as AsyncIterable<Buffer | string>) {
      const b = typeof c === 'string' ? Buffer.from(c) : c;
      size += b.length;
      if (size > MAX_SECRET) throw new UsageError('That value is too long');
      chunks.push(b);
    }
    value = Buffer.concat(chunks).toString('utf8').replace(/\r?\n$/, '');
  }
  if (!value) throw new UsageError('No value was given on stdin');
  if (/[\r\n]/.test(value)) throw new UsageError('A secret must be a single line');
  return value;
}

function where(flags: Map<string, string | true>, env: NodeJS.ProcessEnv): { dataDir: string; workspaceId: string } {
  const dataDir = (flags.get('data-dir') as string | undefined) ?? env.KRNL_CONNECTORS_DATA_DIR ?? join(homedir(), '.krnl');
  const workspaceId = (flags.get('workspace') as string | undefined) ?? env.KRNL_WORKSPACE_ID;
  if (!workspaceId) throw new UsageError('Which workspace? Pass --workspace <id> or set KRNL_WORKSPACE_ID');
  return { dataDir, workspaceId };
}

const keyOf = (io: CliIO) => io.keyProvider ?? resolveKeyProvider(io.env);

async function openSidecar(io: CliIO, dataDir: string, workspaceId: string): Promise<Sidecar> {
  return Sidecar.open({
    dataDir,
    config: loadConfig(dataDir, workspaceId),
    keyProvider: keyOf(io),
    registry: io.registry,
    logSink: (line) => void io.stderr.write(line + '\n'),
    ...io.sidecar,
  });
}

const USAGE = `Usage: krnl-connectors <command> [--data-dir <dir>] [--workspace <id>]
  link --url <krnl url> [--owner <handle>] [--project <name>] [--config <file.json>]   (workspace key on stdin)
  secret set <connector> <name>                                                       (value on stdin)
  run
  sync --once
  status
  events replay [--endpoint <id>]
  oauth google [--scopes gmail,calendar] [--client-file <client_secret.json>]
  host                                                                                (for the KRNL OS app: settings on stdin)
`;

export async function main(argv: string[], io: CliIO): Promise<number> {
  try {
    const { positional, flags } = parseArgs(argv);
    const [cmd, ...rest] = positional;
    if (!cmd || flags.has('help')) {
      io.stdout.write(USAGE);
      return cmd ? 0 : 2;
    }
    switch (cmd) {
      case 'link':
        return await link(rest, flags, io);
      case 'secret':
        return await secret(rest, flags, io);
      case 'run':
        return await run(rest, flags, io);
      case 'sync':
        return await sync(rest, flags, io);
      case 'status':
        return await status(rest, flags, io);
      case 'events':
        return await events(rest, flags, io);
      case 'oauth':
        return await oauth(rest, flags, io);
      case 'host': {
        if (rest.length) throw new UsageError('host takes no arguments: its settings are read from stdin');
        const dataDir = flags.get('data-dir');
        if (typeof dataDir !== 'string') throw new UsageError('host needs --data-dir <dir>');
        return await host(dataDir, io);
      }
      default:
        throw new UsageError('Unknown command');
    }
  } catch (e) {
    io.stderr.write(`krnl-connectors: ${safeErrorMessage(e, argv)}\n`);
    if (e instanceof UsageError) {
      io.stderr.write(USAGE);
      return 2;
    }
    return 1;
  }
}

async function link(rest: string[], flags: Map<string, string | true>, io: CliIO): Promise<number> {
  if (rest.length) throw new UsageError('link takes no arguments: the workspace key is read from stdin');
  if (flags.has('endpoint')) throw new UsageError('Unknown option');
  const { dataDir, workspaceId } = where(flags, io.env);
  const url = flags.get('url') as string | undefined;
  const existing: Partial<SidecarConfig> = existsSync(configPath(dataDir, workspaceId)) ? loadConfig(dataDir, workspaceId) : {};
  const extra = flags.get('config') ? readConfigFile(flags.get('config') as string) : {};
  const krnlUrl = url ?? extra.krnlUrl ?? existing.krnlUrl;
  if (!krnlUrl) throw new UsageError('link needs --url <krnl url>');
  agentEndpoint(krnlUrl);
  const registry = io.registry ?? builtinConnectors;
  const cfg = parseConfig(
    {
      connectors: { github: { enabled: false }, 'burn-alerts': {} },
      ...existing,
      ...extra,
      workspaceId,
      krnlUrl,
      ...(flags.get('owner') ? { owner: flags.get('owner') } : {}),
      ...(flags.get('project') ? { project: flags.get('project') } : {}),
    },
    registry.map((f) => f.id),
  );
  // A connector that would not load is refused now, with its reason, not skipped later in a log.
  checkConnectors(cfg, registry);
  const vault = await Vault.open({ dataDir, workspaceId, keyProvider: keyOf(io), redactor: new Redactor() });
  try {
    const key = await readSecret(io, 'Workspace key: ');
    await vault.set(WORKSPACE_KEY_REF.connector, WORKSPACE_KEY_REF.name, key);
  } finally {
    vault.close();
  }
  saveConfig(dataDir, cfg);
  io.stdout.write(`Linked workspace ${workspaceId} to ${new URL(krnlUrl).origin}\n`);
  return 0;
}

/**
 * Builds every enabled connector from its config, as the sidecar will, and throws one error naming
 * each that would not load and why. Connector errors are written by their parsers and never quote a
 * value back.
 */
export function checkConnectors(cfg: SidecarConfig, registry: readonly ConnectorFactory[] = builtinConnectors): void {
  const problems: string[] = [];
  for (const [id, entry] of Object.entries(cfg.connectors)) {
    if (entry.enabled === false) continue;
    const factory = registry.find((f) => f.id === id);
    if (!factory) {
      problems.push(`there is no connector called "${/^[A-Za-z0-9_.-]{1,40}$/.test(id) ? id : '?'}" (built in: ${registry.map((f) => f.id).join(', ')})`);
      continue;
    }
    try {
      factory.create(entry.config).config(entry.config);
    } catch (e) {
      problems.push(e instanceof Error ? e.message : `${id}: its config is not valid`);
    }
  }
  if (problems.length) throw new Error(`A connector would not load: ${problems.join('; ')}`);
}

/** A `--config` file, with fixed errors that never repeat its path or its contents. */
function readConfigFile(path: string): Partial<SidecarConfig> {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (e) {
    throw new UsageError(`Failed to read the --config file (${(e as NodeJS.ErrnoException)?.code ?? 'error'})`);
  }
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    throw new UsageError('The --config file is not valid JSON');
  }
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new UsageError('The --config file must hold a JSON object');
  return v as Partial<SidecarConfig>;
}

async function secret(rest: string[], flags: Map<string, string | true>, io: CliIO): Promise<number> {
  const [sub, connector, name, ...extra] = rest;
  if (sub !== 'set') throw new UsageError('Usage: secret set <connector> <name>');
  if (extra.length) throw new UsageError('Secret values are read from stdin, never from the command line');
  if (!connector || !name) throw new UsageError('Usage: secret set <connector> <name>');
  // Fixed messages from here on: either word might be a misplaced secret.
  const { dataDir, workspaceId } = where(flags, io.env);
  const cfg = existsSync(configPath(dataDir, workspaceId)) ? loadConfig(dataDir, workspaceId) : null;
  const factory = (io.registry ?? builtinConnectors).find((f) => f.id === connector);
  if (!factory) throw new UsageError(`Unknown connector (built in: ${(io.registry ?? builtinConnectors).map((f) => f.id).join(', ')})`);
  const declared = factory.create(cfg?.connectors[connector]?.config).secrets;
  if (!declared.includes(name)) {
    throw new UsageError(`That connector has no secret by that name${declared.length ? ` (it has: ${declared.join(', ')})` : ' (it uses none)'}`);
  }
  const vault = await Vault.open({ dataDir, workspaceId, keyProvider: keyOf(io), redactor: new Redactor() });
  try {
    const value = await readSecret(io, `${connector}/${name}: `);
    await vault.set(connector, name, value);
  } finally {
    vault.close();
  }
  io.stdout.write(`Stored ${connector}/${name}\n`);
  return 0;
}

async function run(rest: string[], flags: Map<string, string | true>, io: CliIO): Promise<number> {
  if (rest.length) throw new UsageError('run takes no arguments');
  const { dataDir, workspaceId } = where(flags, io.env);
  const sidecar = await openSidecar(io, dataDir, workspaceId);
  // Whatever happens after opening — a port in use, a signal — the vault and state.db are closed.
  try {
    const { webhook, admin } = await sidecar.start();
    io.stdout.write(`Webhooks on ${webhook.address}:${webhook.port}, admin on 127.0.0.1:${admin.port}\n`);
    await (io.untilStopped ?? signalled)();
    return 0;
  } finally {
    await sidecar.close();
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

async function sync(rest: string[], flags: Map<string, string | true>, io: CliIO): Promise<number> {
  if (rest.length || !flags.has('once')) throw new UsageError('Usage: sync --once');
  const { dataDir, workspaceId } = where(flags, io.env);
  const sidecar = await openSidecar(io, dataDir, workspaceId);
  try {
    const results = await sidecar.syncOnce();
    io.stdout.write(JSON.stringify(results, null, 2) + '\n');
    // A configured connector that did not load ran nothing, which is a failure, not a quiet success.
    for (const [id, error] of sidecar.loadErrors) io.stderr.write(`krnl-connectors: ${id} did not load: ${error}\n`);
    return results.every((r) => r.ok) && sidecar.loadErrors.size === 0 ? 0 : 1;
  } finally {
    await sidecar.close();
  }
}

async function status(rest: string[], flags: Map<string, string | true>, io: CliIO): Promise<number> {
  if (rest.length) throw new UsageError('status takes no arguments');
  const { dataDir, workspaceId } = where(flags, io.env);
  const sidecar = await openSidecar(io, dataDir, workspaceId);
  try {
    io.stdout.write(JSON.stringify(sidecar.status(), null, 2) + '\n');
    return 0;
  } finally {
    await sidecar.close();
  }
}

async function events(rest: string[], flags: Map<string, string | true>, io: CliIO): Promise<number> {
  if (rest.length !== 1 || rest[0] !== 'replay') throw new UsageError('Usage: events replay [--endpoint <id>]');
  const { dataDir, workspaceId } = where(flags, io.env);
  const sidecar = await openSidecar(io, dataDir, workspaceId);
  try {
    const endpoint = flags.get('endpoint') as string | undefined;
    const n = await sidecar.replayFailedEvents(endpoint);
    const left = sidecar.state.eventCounts();
    io.stdout.write(`Replayed ${n} failed event${n === 1 ? '' : 's'}; ${left.failed} still failed, ${left.pending} pending\n`);
    return left.failed ? 1 : 0;
  } finally {
    await sidecar.close();
  }
}

/** Google's downloaded OAuth client file (`{"installed": {...}}`), with fixed errors that never quote it. */
function readClientFile(path: string): { clientId: string; clientSecret?: string } {
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (e) {
    throw new UsageError(`Failed to read the --client-file (${(e as NodeJS.ErrnoException)?.code ?? 'error'})`);
  }
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    throw new UsageError('The --client-file is not valid JSON');
  }
  const root = v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  const c = (root.installed ?? root.web ?? root) as Record<string, unknown>;
  if (!c || typeof c !== 'object' || typeof c.client_id !== 'string' || !c.client_id) throw new UsageError('The --client-file has no client_id (download it from Google Cloud → Credentials → your Desktop OAuth client)');
  return { clientId: c.client_id, clientSecret: typeof c.client_secret === 'string' && c.client_secret ? c.client_secret : undefined };
}

async function oauth(rest: string[], flags: Map<string, string | true>, io: CliIO): Promise<number> {
  if (rest.length !== 1 || rest[0] !== 'google') throw new UsageError('Usage: oauth google [--scopes gmail,calendar] [--client-file <client_secret.json>]');
  const { dataDir, workspaceId } = where(flags, io.env);
  const asked = ((flags.get('scopes') as string | undefined) ?? 'gmail,calendar').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (asked.length === 0 || !asked.every((s) => s in GOOGLE_SCOPES)) throw new UsageError('--scopes takes gmail, calendar, or both (gmail,calendar)');
  const targets = [...new Set(asked)] as GoogleConnectorId[];
  const vault = await Vault.open({ dataDir, workspaceId, keyProvider: keyOf(io), redactor: new Redactor() });
  try {
    let client: { clientId: string; clientSecret?: string } | undefined;
    if (flags.get('client-file')) client = readClientFile(flags.get('client-file') as string);
    else {
      for (const c of targets) {
        const clientId = await vault.get(c, 'client_id');
        if (clientId) {
          client = { clientId, clientSecret: await vault.get(c, 'client_secret') };
          break;
        }
      }
    }
    if (!client) {
      throw new UsageError(
        'No Google OAuth client: pass --client-file <client_secret.json> (Google Cloud → Credentials → OAuth client → Desktop app), or store it first with `secret set gmail client_id` and `secret set gmail client_secret`',
      );
    }
    const flow = io.oauth?.flow ?? startGooglePkceFlow;
    // One sign-in per connector, each for that connector's scope alone: a Gmail token can never
    // touch Calendar, nor the other way round.
    for (const c of targets) {
      const result = await flow({
        clientId: client.clientId,
        clientSecret: client.clientSecret,
        scopes: [...GOOGLE_CONNECTOR_SCOPES[c]],
        fetchImpl: io.oauth?.fetchImpl,
        resolve: io.oauth?.resolve,
        timeoutMs: io.oauth?.timeoutMs,
        openUrl: (url) => void io.stderr.write(`Open this URL in your browser and allow ${c} access (waiting up to 5 minutes):\n\n  ${url}\n\n`),
      });
      // One write for the whole credential: never a new token with an old client, and a stale
      // client_secret is removed when relinking with a client that has none.
      await vault.setMany(c, { client_id: client.clientId, client_secret: client.clientSecret ?? null, refresh_token: result.refreshToken });
      io.stdout.write(`Stored the Google refresh token for ${c}.\n`);
    }
  } finally {
    vault.close();
  }
  io.stdout.write('If your OAuth consent screen is still in "Testing", Google expires these tokens after 7 days: set it to "In production".\n');
  return 0;
}

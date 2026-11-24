import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ManualClock } from '../../src/runtime/clock.js';
import type { SidecarConfig } from '../../src/runtime/config.js';
import { WORKSPACE_KEY_REF } from '../../src/runtime/config.js';
import type { Faults } from '../../src/runtime/context.js';
import { envKeyProvider } from '../../src/runtime/keys.js';
import type { Resolver } from '../../src/runtime/egress.js';
import { Redactor } from '../../src/runtime/redact.js';
import { Sidecar } from '../../src/runtime/sidecar.js';
import { Vault } from '../../src/runtime/vault.js';
import type { ConnectorFactory } from '../../src/connectors/index.js';
import type { MockKrnl } from './mock-krnl.js';

export const MASTER_HEX = 'a1'.repeat(32);
export const keyProvider = (hex = MASTER_HEX) => envKeyProvider({ env: { KRNL_CONNECTORS_KEY_HEX: hex } });

export function tempDir(): { dir: string; cleanup(): void } {
  const dir = mkdtempSync(join(tmpdir(), 'krnl-connectors-'));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

export async function seedVault(dataDir: string, workspaceId: string, secrets: Record<string, string>, hex = MASTER_HEX): Promise<Vault> {
  const vault = await Vault.open({ dataDir, workspaceId, keyProvider: keyProvider(hex), redactor: new Redactor() });
  for (const [ref, value] of Object.entries(secrets)) {
    const [c, n] = ref.split('/') as [string, string];
    await vault.set(c, n, value);
  }
  return vault;
}

export interface Harness {
  sidecar: Sidecar;
  logs: string[];
}

export async function openSidecar(opts: {
  dataDir: string;
  krnl: MockKrnl;
  clock: ManualClock;
  connectors: SidecarConfig['connectors'];
  workspaceId?: string;
  egressFetch?: typeof fetch;
  registry?: readonly ConnectorFactory[];
  faults?: Faults;
  logs?: string[];
  config?: Partial<SidecarConfig>;
  wakeJitterMs?: number | [number, number];
  sleep?: (ms: number) => Promise<void>;
  egressResolve?: Resolver;
  adminToken?: string;
  krnlFetch?: typeof fetch;
}): Promise<Harness> {
  const workspaceId = opts.workspaceId ?? 'ws_test';
  const vault = await seedVault(opts.dataDir, workspaceId, {});
  if (!vault.has(WORKSPACE_KEY_REF.connector, WORKSPACE_KEY_REF.name)) {
    await vault.set(WORKSPACE_KEY_REF.connector, WORKSPACE_KEY_REF.name, opts.krnl.workspaceKey);
  }
  const logs = opts.logs ?? [];
  const sidecar = await Sidecar.open({
    dataDir: opts.dataDir,
    keyProvider: keyProvider(),
    config: { workspaceId, krnlUrl: opts.krnl.url, owner: 'rohit', project: 'Finance', connectors: opts.connectors, ...opts.config },
    clock: opts.clock,
    logSink: (l) => logs.push(l),
    egressFetch: opts.egressFetch,
    // Fake hosts resolve to a public documentation-free address; the address check still runs.
    egressResolve: opts.egressResolve ?? (async () => [{ address: '93.184.216.34', family: 4 }]),
    adminToken: opts.adminToken,
    krnlFetch: opts.krnlFetch,
    registry: opts.registry,
    faults: opts.faults,
    wakeJitterMs: opts.wakeJitterMs ?? 0,
    sleep: opts.sleep ?? (async () => {}),
    random: () => 0.5,
  });
  return { sidecar, logs };
}

export interface FakeGithub {
  fetch: typeof fetch;
  calls: Array<{ url: string; auth: string | null }>;
  usage: Map<string, unknown[]>;
  /** When set, answers every call with this. */
  override?: (url: URL, auth: string | null) => Response | Promise<Response> | undefined;
}

/** api.github.com's billing usage endpoint, by `YYYY-MM`. */
export function fakeGithub(usage: Record<string, unknown[]> = {}): FakeGithub {
  const fake: FakeGithub = {
    calls: [],
    usage: new Map(Object.entries(usage)),
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      const auth = new Headers(init?.headers).get('authorization');
      fake.calls.push({ url: url.toString(), auth });
      const o = await fake.override?.(url, auth);
      if (o) return o;
      if (url.hostname !== 'api.github.com') return new Response('nope', { status: 404 });
      const m = /^\/(users|organizations)\/[^/]+\/settings\/billing\/usage$/.exec(url.pathname);
      if (!m) return new Response('not found', { status: 404 });
      const month = `${url.searchParams.get('year')}-${String(url.searchParams.get('month')).padStart(2, '0')}`;
      return Response.json({ usageItems: fake.usage.get(month) ?? [] });
    }) as typeof fetch,
  };
  return fake;
}

export const item = (date: string, product: string, netAmount: number, extra: Record<string, unknown> = {}) => ({
  date: `${date}T00:00:00Z`,
  product,
  sku: `${product}_sku`,
  quantity: 1,
  unitType: 'units',
  grossAmount: netAmount,
  discountAmount: 0,
  netAmount,
  ...extra,
});

export { ManualClock };

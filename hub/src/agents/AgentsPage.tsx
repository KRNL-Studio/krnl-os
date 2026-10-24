import { lazy, Suspense, useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery } from 'convex/react';
import { Link, useSearchParams } from 'react-router';
import { formatDistanceToNowStrict } from 'date-fns';
import { Info, Laptop, MoreHorizontal, Play, Plus, RefreshCw, Square, Terminal } from 'lucide-react';
import { toast } from 'sonner';
import type { FunctionReturnType } from 'convex/server';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Badge, type BadgeTone } from '@/components/ui/badge';
import { Empty, PageHeader } from '@/shell/PageHeader';
import { Avatar } from '@/shell/Avatar';
import { atLeast, isAdmin, useWorkspace } from '@/shell/workspace';
import { errorText } from '@/lib/errors';
import { cn } from '@/lib/utils';
import { useIsMobile } from '@/hooks/use-mobile';
import { SummonDialog } from './SummonDialog';
import { ConnectDevice } from './ConnectDevice';
import { NewAgent } from './NewAgent';
import { DeviceRunLimits } from './DeviceRunLimits';
import { useQuotaClock, useRunAvailability } from './useRunAvailability';
import { rowAction } from '@/lib/labels';

const McpConnections = lazy(() => import('./ConnectMcp').then((m) => ({ default: m.McpConnections })));

type Member = FunctionReturnType<typeof api.members.list>[number];
type Run = FunctionReturnType<typeof api.runs.list>[number];

const ONLINE_MS = 3 * 60_000;
// How long "Updating…" shows after Update is pressed, if the device never reports the new kit.
const UPDATE_WAIT_MS = 10 * 60_000;

export function agentState(m: Member, now: number) {
  const s = m.status;
  const online = !!s && now - s.lastSeen < ONLINE_MS;
  return {
    label: online
      ? s.doing || 'online'
      : s
        ? `seen ${formatDistanceToNowStrict(s.lastSeen, { addSuffix: true })}`
        : 'never connected',
    online,
    summonable: !!s?.runner,
  };
}

/** " · runs as claude-code@rog": the device agent a named agent works through. A guest is not shown device agents they were not let into, so a missing one is left unsaid for them, not called removed. */
function runsAs(agents: Member[], hostId: Id<'members'>, guest: boolean) {
  const host = agents.find((h) => h.member._id === hostId);
  return host ? ` · runs as ${host.member.name}` : guest ? '' : ' · runs as a removed agent';
}

/** Why nobody can be started from the header's Start a run, or null when someone can. */
function whyNoRun(agents: Member[], availability: ReturnType<typeof useRunAvailability>, now: number): string | null {
  if (!availability) return 'Checking run access';
  const startable = agents.filter((m) => agentState(m, now).summonable);
  const access = (m: Member) => availability.find((a) => a.agentId === m.member._id)?.access;
  if (startable.some((m) => access(m)?.allowed)) return null;
  if (!agents.length) return 'There are no agents yet. Connect a device and its agents join here.';
  if (!startable.length) return "No agent's device has its runner on. Runs start once a connected device's runner is on.";
  return (
    startable.map((m) => access(m)?.reason).find(Boolean) ??
    'You cannot start runs on these agents. Ask the owner of their device to allow you on the Agents page.'
  );
}

export function AgentsPage() {
  const w = useWorkspace();
  const members = useQuery(api.members.list, { workspaceId: w.workspace._id });
  const runs = useQuery(api.runs.list, { workspaceId: w.workspace._id });
  const availability = useRunAvailability();
  const refreshAt = useQuotaClock();
  const policies = useQuery(api.runLimits.devices, { workspaceId: w.workspace._id, refreshAt });
  const [summon, setSummon] = useState<Id<'members'> | null | 'pick'>(null);
  const [connect, setConnect] = useState(false);
  const [creating, setCreating] = useState(false);
  const [params] = useSearchParams();
  const focusRun = params.get('run');
  const canUse = atLeast(w.perms.agents, 'edit');
  const now = refreshAt * 60_000;
  const agents = useMemo(() => (members ?? []).filter((m) => m.member.kind === 'agent'), [members]);
  const devices = useMemo(() => devicesOf(agents), [agents]);
  const latestKit = useLatestKit();
  const runBlocked = whyNoRun(agents, availability, now);

  return (
    <>
      <PageHeader title="Agents">
        {isAdmin(w) && (
          <Button
            variant="outline"
            size="sm"
            aria-haspopup="dialog"
            onClick={() => setConnect(true)}
            aria-label="Connect a device"
          >
            <Laptop /> <span className="max-md:sr-only">Connect a device</span>
          </Button>
        )}
        {canUse && (
          <>
            <Button
              variant="outline"
              size="sm"
              aria-haspopup="dialog"
              onClick={() => setCreating(true)}
              aria-label="New agent"
            >
              <Plus /> <span className="max-md:sr-only">New agent</span>
            </Button>
            <Button
              size="sm"
              aria-label="Start a run"
              aria-haspopup="dialog"
              onClick={() => setSummon('pick')}
              disabled={runBlocked !== null}
              title={runBlocked ?? 'Start a run'}
              aria-describedby={runBlocked && availability ? 'run-unavailable' : undefined}
            >
              <Play />
              <span data-mobile-hide>Start a run</span>
              <span data-mobile-only className="hidden">
                Run
              </span>
            </Button>
          </>
        )}
      </PageHeader>
      <div className="mx-auto grid w-full max-w-6xl grid-cols-1 gap-6 px-3 py-4 lg:grid-cols-[320px_1fr]">
        {canUse && runBlocked && availability && (
          <p id="run-unavailable" className="flex items-start gap-2 text-xs text-muted-foreground lg:col-span-2">
            <Info className="mt-px size-3.5 shrink-0" aria-hidden />
            <span>
              <span className="font-medium text-foreground">Start a run is unavailable.</span> {runBlocked}
            </span>
          </p>
        )}
        <section className="min-w-0" aria-label="Agents">
          <h2 className="mb-2 text-base font-semibold">Agents</h2>
          {members && !agents.length ? (
            <div className="rounded-xl bg-card p-4 text-base shadow-raised">
              <p className="font-medium">No agents yet</p>
              <p className="mt-1 text-muted-foreground">
                Connect a device and its Claude Code and Codex join here, running on your own subscription. Then make
                named agents with standing instructions that run through them.
              </p>
            </div>
          ) : (
            <ul className="animate-rise divide-y divide-border/70 overflow-hidden rounded-xl bg-card shadow-raised">
              {agents.map((m) => {
                const st = agentState(m, now);
                const access = availability?.find((a) => a.agentId === m.member._id)?.access;
                return (
                  <li key={m.member._id} className="agent-list-row flex items-center gap-3 px-3 py-2.5">
                    <span className="relative">
                      <Avatar name={m.member.name} agent size={30} />
                      <span
                        className={cn(
                          'absolute -right-0.5 -bottom-0.5 size-2.5 rounded-full ring-2 ring-background',
                          st.online ? 'bg-emerald-500' : 'bg-muted-foreground/40',
                        )}
                        role="img"
                        aria-label={st.online ? 'online' : 'offline'}
                      />
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="agent-list-title block truncate text-base font-medium">{m.member.name}</span>
                      <span className="block truncate text-xs text-muted-foreground">
                        {st.label}
                        {m.member.agent?.hostId
                          ? runsAs(agents, m.member.agent.hostId, w.me.role === 'guest')
                          : m.status?.runner && ' · can be started'}
                      </span>
                      {st.summonable && access?.reason && (
                        <span className="mt-1 block text-xs text-muted-foreground">{access.reason}</span>
                      )}
                    </span>
                    {canUse && st.summonable && (
                      <Button
                        className="phone-agent-run"
                        variant="ghost"
                        size="icon-sm"
                        aria-label={`Start a run with ${m.member.name}`}
                        title={access?.reason ?? 'Start a run'}
                        disabled={!access?.allowed}
                        aria-haspopup="dialog"
                        onClick={() => setSummon(m.member._id)}
                      >
                        <Play />
                        <span data-mobile-only className="hidden">
                          Run
                        </span>
                      </Button>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
          <p className="mt-3 text-xs text-muted-foreground">
            Mention an agent in chat or assign it an issue to hand it work. It starts on its device when that device's
            runner is on. Only orchestrator sessions keep a board watcher running; other agents finish and wait to be
            summoned.
          </p>
          {(devices.length > 0 || !!policies?.length) && (
            <>
              <h2 className="mt-6 mb-2 text-base font-semibold">Devices</h2>
              <ul className="animate-rise divide-y divide-border/70 overflow-hidden rounded-xl bg-card shadow-raised">
                {devices.map((d) => {
                  const policy = policies?.find((p) => p.keyId === d.keyId);
                  return (
                    <li key={d.keyId}>
                      <DeviceRow
                        device={d}
                        latest={latestKit}
                        now={now}
                        canUpdate={isAdmin(w) || policy?.ownerId === w.me._id}
                      />
                      {policy && <DeviceRunLimits device={policy} members={members ?? []} />}
                    </li>
                  );
                })}
                {policies
                  ?.filter((p) => !devices.some((d) => d.keyId === p.keyId))
                  .map((policy) => (
                    <li key={policy.keyId}>
                      <p className="px-3 py-2.5 text-base font-medium">{policy.label}</p>
                      <DeviceRunLimits device={policy} members={members ?? []} />
                    </li>
                  ))}
              </ul>
              <p className="mt-3 text-xs text-muted-foreground">
                Each device's runner keeps its agent kit up to date by itself, between runs. Update asks it to do so
                now.
              </p>
            </>
          )}
        </section>

        <section className="min-w-0" aria-label="Runs">
          <h2 className="mb-2 text-base font-semibold">Runs</h2>
          {runs && !runs.length ? (
            <Empty title="No runs yet">
              Every time an agent is started, by you, a mention or another agent, it shows up here live.
            </Empty>
          ) : (
            <ul className="space-y-2">
              {runs?.map((r) => (
                <RunRow key={r.run._id} r={r} open={r.run._id === focusRun} canUse={canUse} />
              ))}
            </ul>
          )}
        </section>
        <div className="border-t pt-6 lg:col-span-2">
          <Suspense fallback={<p className="text-base text-muted-foreground">Loading MCP connections…</p>}>
            <McpConnections workspaceId={w.workspace._id} />
          </Suspense>
        </div>
      </div>
      {summon && <SummonDialog agentId={summon === 'pick' ? undefined : summon} onClose={() => setSummon(null)} />}
      {connect && <ConnectDevice onClose={() => setConnect(false)} />}
      {creating && (
        <NewAgent
          onClose={() => setCreating(false)}
          onConnect={() => {
            setCreating(false);
            setConnect(true);
          }}
        />
      )}
    </>
  );
}

type Device = { keyId: Id<'apiKeys'>; name: string; hosts: Member[]; status: NonNullable<Member['status']> };

/** Devices with a runner: one per key, from its own agents (claude-code@rog, codex@rog), not the named agents they host. */
function devicesOf(agents: Member[]): Device[] {
  const byKey = new Map<Id<'apiKeys'>, Member[]>();
  for (const m of agents) {
    const keyId = m.member.agent?.keyId;
    if (!keyId || m.member.agent?.hostId || !m.status?.runner) continue;
    byKey.set(keyId, [...(byKey.get(keyId) ?? []), m]);
  }
  return [...byKey].map(([keyId, hosts]) => {
    const status = hosts.map((h) => h.status!).sort((a, b) => b.lastSeen - a.lastSeen)[0];
    return { keyId, hosts, status, name: status.device ?? hosts[0].member.name.split('@').pop()! };
  });
}

/** The newest agent kit, as published next to the site at deploy (scripts/kit-sign.mjs); null until known. */
function useLatestKit() {
  const [latest, setLatest] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    fetch('/agent/kit.json', { cache: 'no-store' })
      .then((r) => (r.ok ? (r.json() as Promise<{ version?: unknown }>) : null))
      .then((k) => {
        if (live && typeof k?.version === 'string') setLatest(k.version);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, []);
  return latest;
}

const UPDATE_SH = 'curl -fsSL https://os.krnl.studio/agent/update.sh | sh';
const UPDATE_PS1 = '& ([scriptblock]::Create((irm https://os.krnl.studio/agent/setup.ps1))) -Update';
const Command = ({ text }: { text: string }) => <code className="font-mono break-all text-foreground">{text}</code>;

function DeviceRow({
  device,
  latest,
  now,
  canUpdate,
}: {
  device: Device;
  latest: string | null;
  now: number;
  canUpdate: boolean;
}) {
  const request = useMutation(api.agents.requestKitUpdate);
  const { status: s } = device;
  const online = now - s.lastSeen < ONLINE_MS;
  const behind = !!s.kit && !!latest && s.kit !== latest;
  const updating = behind && !!s.updateRequestedAt && now - s.updateRequestedAt < UPDATE_WAIT_MS;
  const update = () => void request({ memberId: device.hosts[0].member._id }).catch((e) => toast.error(errorText(e)));
  return (
    <div className="agent-list-row flex items-center gap-3 px-3 py-2.5">
      <span className="min-w-0 flex-1">
        <span className="agent-list-title block truncate text-base font-medium">{device.name}</span>
        {s.kit ? (
          <span className="block text-xs text-muted-foreground">
            Kit <span className="font-mono">{s.kit}</span>
            {latest && ` · ${updating ? 'Updating…' : behind ? 'Update available' : 'Up to date'}`}
            {!online && ` · seen ${formatDistanceToNowStrict(s.lastSeen, { addSuffix: true })}`}
          </span>
        ) : (
          <span className="block text-xs text-muted-foreground">
            Kit too old to update itself:{' '}
            {s.platform === 'win32' ? (
              <>
                in PowerShell, run <Command text={UPDATE_PS1} /> once
              </>
            ) : (
              <>
                run <Command text={UPDATE_SH} /> once
              </>
            )}
            {/* Runners this old do not say which platform they are on, so name both. */}
            {!s.platform && (
              <>
                {' '}
                (on Windows, in PowerShell: <Command text={UPDATE_PS1} />)
              </>
            )}
          </span>
        )}
      </span>
      {canUpdate && behind && (online || updating) && (
        <Button
          className="phone-agent-run"
          variant="outline"
          size="sm"
          onClick={update}
          disabled={updating}
          aria-label={updating ? `Updating ${device.name}` : `Update ${device.name}`}
        >
          <RefreshCw className={cn(updating && 'animate-spin')} /> {updating ? 'Updating…' : 'Update'}
        </Button>
      )}
    </div>
  );
}

const RUN_TONE: Record<string, BadgeTone> = {
  queued: 'neutral',
  running: 'progress',
  done: 'done',
  failed: 'blocked',
  cancelled: 'backlog',
};

// How many times a chain of agents may hand off (convex/runs.ts, MAX_HANDOFFS).
const MAX_HANDOFFS = 3;

/** For a run another agent started: who handed it off, from which run, and how deep the chain is. */
function Chain({ r }: { r: Run }) {
  const { run } = r;
  if (!run.depth) return null;
  return (
    <>
      Handed off by {r.requestedBy}
      {run.parentRunId && (
        <>
          {' '}
          from{' '}
          <Link className="font-medium text-primary hover:underline" to={{ search: `?run=${run.parentRunId}` }}>
            its run
          </Link>
        </>
      )}{' '}
      · hand-off {run.depth} of {MAX_HANDOFFS}
    </>
  );
}

function RunRow({ r, open, canUse }: { r: Run; open: boolean; canUse: boolean }) {
  const cancel = useMutation(api.runs.cancel);
  const mobile = useIsMobile();
  const [expanded, setExpanded] = useState(open);
  const { run } = r;
  const live = run.status === 'queued' || run.status === 'running';
  const ask = run.prompt.split('\n\n').slice(1).join('\n\n').trim() || run.prompt;
  const stop = () => void cancel({ runId: run._id }).catch((e) => toast.error(errorText(e)));
  // A run has no title of its own: the agent and what it was asked say which row a button is for.
  const runName = `${r.agent.name}, ${ask}`;
  return (
    <li
      className={cn(
        'agent-run-row animate-rise overflow-hidden rounded-xl bg-card shadow-raised',
        open && 'ring-2 ring-primary/40',
      )}
    >
      {mobile ? (
        <div className="flex items-center gap-2 px-3 py-2">
          <Avatar name={r.agent.name} agent size={26} />
          <div className="min-w-0 flex-1">
            <p className="phone-list-title">{ask}</p>
            <p className="mt-0.5 truncate text-xs text-muted-foreground">
              <span className="font-medium text-foreground">{r.agent.name}</span> · {run.status} ·{' '}
              {formatDistanceToNowStrict(run._creationTime, { addSuffix: true })}
            </p>
          </div>
          <DropdownMenu>
            <DropdownMenuTrigger render={<Button variant="ghost" size="icon-sm" aria-label={`Run actions: ${ask}`} />}>
              <MoreHorizontal />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem onClick={() => setExpanded((e) => !e)}>
                {expanded ? 'Hide details' : run.tail ? 'Show output' : 'Show details'}
              </DropdownMenuItem>
              {canUse && live && (
                <DropdownMenuItem onClick={stop}>
                  <Square /> Stop run
                </DropdownMenuItem>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      ) : (
        <div className="flex items-start gap-3 p-3">
          <Avatar name={r.agent.name} agent size={26} />
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2 text-base">
              <span className="font-medium">{r.agent.name}</span>
              <Badge tone={RUN_TONE[run.status] ?? 'neutral'} dot={run.status === 'running' ? false : undefined} className="capitalize">
                {run.status === 'running' && (
                  <span className="size-1.5 animate-pulse rounded-full bg-current" aria-hidden />
                )}
                {run.status}
              </Badge>
              <span className="text-xs text-muted-foreground">
                {run.device ? (
                  <>
                    <Terminal className="inline size-3" aria-hidden /> {run.device}
                  </>
                ) : (
                  (run.status === 'queued' && run.waiting) || 'waiting for its device'
                )}{' '}
                · {r.requestedBy} · {formatDistanceToNowStrict(run._creationTime, { addSuffix: true })}
                {r.resumed && ' · continues its conversation'}
                {run.exit !== undefined && ` · exit ${run.exit}`}
              </span>
            </div>
            <p className="mt-1 line-clamp-2 text-base text-muted-foreground">{ask}</p>
            {!!run.depth && (
              <p className="mt-1 text-xs text-muted-foreground">
                <Chain r={r} />
              </p>
            )}
            {run.tail && (
              <button
                type="button"
                className="mt-1 text-xs font-medium text-primary hover:underline"
                onClick={() => setExpanded((e) => !e)}
                aria-expanded={expanded}
                aria-label={rowAction(expanded ? 'Hide output' : 'Show output', runName)}
              >
                {expanded ? 'Hide output' : 'Show output'}
              </button>
            )}
          </div>
          {canUse && live && (
            <Button variant="ghost" size="sm" onClick={stop} aria-label={rowAction('Stop', runName)}>
              <Square /> Stop
            </Button>
          )}
        </div>
      )}
      {expanded && (run.tail || mobile) && (
        <div className="border-t">
          {mobile && (
            <p className="px-3 pt-2 text-xs text-muted-foreground">
              {run.device ?? ((run.status === 'queued' && run.waiting) || 'Waiting for its device')} · Requested by{' '}
              {r.requestedBy}
              {r.resumed && ' · continues its conversation'}
              {run.exit !== undefined && ` · exit ${run.exit}`}
            </p>
          )}
          {mobile && !!run.depth && (
            <p className="px-3 pt-1 text-xs text-muted-foreground">
              <Chain r={r} />
            </p>
          )}
          {run.tail && (
            <pre className="max-h-72 overflow-auto bg-muted/50 p-3 font-mono text-xs leading-relaxed whitespace-pre-wrap">
              {run.tail}
            </pre>
          )}
        </div>
      )}
    </li>
  );
}

import { lazy, Suspense, useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery } from 'convex/react';
import { Link, useSearchParams } from 'react-router';
import { formatDistanceToNowStrict } from 'date-fns';
import { Archive, ArchiveRestore, ChevronRight, Info, Laptop, MoreHorizontal, Play, Plus, RefreshCw, RotateCcw, Square, Terminal } from 'lucide-react';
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
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import { Empty, PageHeader } from '@/shell/PageHeader';
import { Avatar } from '@/shell/Avatar';
import { atLeast, isAdmin, useWorkspace } from '@/shell/workspace';
import { errorText } from '@/lib/errors';
import { cn } from '@/lib/utils';
import { useIsMobile } from '@/hooks/use-mobile';
import { SummonDialog } from './SummonDialog';
import { ConnectDevice } from './ConnectDevice';
import { kitManifestPath, kitUpdateCommand } from './setupCommand';
import { NewAgent } from './NewAgent';
import { DeviceRunLimits, HeldRuns } from './DeviceRunLimits';
import { useQuotaClock, useRunAvailability } from './useRunAvailability';
import { rowAction } from '@/lib/labels';
import { SelectCheck, SelectCheckSpace, SelectionDock } from '@/components/SelectionBar';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { manyToast, plural, useChecked, useEscapeClears } from '@/lib/selection';
import { isAgent } from '@/lib/members';
import { foldIdle, IDLE_DAYS, RUNNER_UPDATE_REQUIRED } from '../../shared/agents';
import { askAgainFor, useSkippedAgents } from '@/chat/confirmAgents';
import { Card } from '@/components/ui/card';

const McpConnections = lazy(() => import('./ConnectMcp').then((m) => ({ default: m.McpConnections })));

type Member = FunctionReturnType<typeof api.members.list>[number];
type Run = FunctionReturnType<typeof api.runs.list>[number];
type Archived = FunctionReturnType<typeof api.agents.archived>[number];
type Session = FunctionReturnType<typeof api.liveSessions.mine>[number];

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
  // Runs still going are ticked to stop several at once (KOB-147).
  const { checked: checkedRuns, toggle: toggleRun, clear: clearRuns } = useChecked();
  useEscapeClears(checkedRuns.size > 0, clearRuns);
  const liveRuns = useMemo(() => (runs ?? []).filter((r) => isLive(r.run)).map((r) => r.run._id as string), [runs]);
  const now = refreshAt * 60_000;
  const agents = useMemo(() => (members ?? []).filter((m) => isAgent(m.member)), [members]);
  const devices = useMemo(() => devicesOf(agents), [agents]);
  const latestKit = useLatestKit();
  const runBlocked = whyNoRun(agents, availability, now);
  const { active, idle } = useMemo(() => foldIdle(agents, now), [agents, now]);
  const [idleOpen, setIdleOpen] = useState(false);
  const admin = isAdmin(w);
  const archived = useQuery(api.agents.archived, admin ? { workspaceId: w.workspace._id } : 'skip');
  // Your own devices' Claude Code and Codex sessions, under the agent they run as (KOB-13). Nobody else's are shown.
  const sessions = useQuery(api.liveSessions.mine, { workspaceId: w.workspace._id });
  const archive = useMutation(api.agents.archiveAgent);
  const restore = useMutation(api.agents.restoreAgent);
  const restoreOne = (id: Id<'members'>, name: string) =>
    void restore({ memberId: id }).then(
      () => toast.success(`${name} is back on the Agents page`),
      (e) => toast.error(errorText(e)),
    );
  const archiveOne = (m: Member) =>
    void archive({ memberId: m.member._id }).then(
      () =>
        toast.success(`${m.member.name} is archived`, {
          action: { label: 'Undo', onClick: () => restoreOne(m.member._id, m.member.name) },
        }),
      (e) => toast.error(errorText(e)),
    );
  const row = (m: Member) => (
    <AgentRow
      key={m.member._id}
      m={m}
      agents={agents}
      now={now}
      guest={w.me.role === 'guest'}
      canUse={canUse}
      access={availability?.find((a) => a.agentId === m.member._id)?.access}
      sessions={sessions?.filter((x) => x.agentId === m.member._id) ?? []}
      onSummon={() => setSummon(m.member._id)}
      onArchive={admin ? () => archiveOne(m) : undefined}
    />
  );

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
      <div className="mx-auto grid w-full max-w-6xl grid-cols-1 gap-6 px-4 py-6 sm:px-6 lg:grid-cols-[320px_1fr]">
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
            <Card variant="padded" className="text-base">
              <p className="font-medium">No agents yet</p>
              <p className="mt-1 text-muted-foreground">
                Connect a device and its Claude Code and Codex join here, running on your own subscription. Then make
                named agents with standing instructions that run through them.
              </p>
            </Card>
          ) : (
            <>
              {active.length > 0 && <Card render={<ul />} variant="list" className="animate-rise">{active.map(row)}</Card>}
              {members && !active.length && (
                <Card render={<p />} variant="padded" className="text-base text-muted-foreground">
                  No agent has been about in the last {IDLE_DAYS} days.
                </Card>
              )}
              {idle.length > 0 && (
                <Collapsible open={idleOpen} onOpenChange={setIdleOpen} className="mt-3">
                  <CollapsibleTrigger className="flex min-h-8 items-center gap-1.5 rounded-md text-sm font-medium text-muted-foreground hover:text-foreground">
                    <ChevronRight className={cn('size-3.5 transition-transform', idleOpen && 'rotate-90')} aria-hidden />
                    Idle ({idle.length})
                  </CollapsibleTrigger>
                  <CollapsibleContent>
                    <p className="mt-1 mb-2 text-xs text-muted-foreground">Not about in the last {IDLE_DAYS} days.</p>
                    <Card render={<ul />} variant="list" className="animate-rise">{idle.map(row)}</Card>
                  </CollapsibleContent>
                </Collapsible>
              )}
            </>
          )}
          {!!archived?.length && <ArchivedAgents rows={archived} restore={restoreOne} />}
          <NotAsked agents={agents} />
          <p className="mt-3 text-xs text-muted-foreground">
            Mention an agent in chat or assign it an issue to hand it work. It starts on its device when that device's
            runner is on. Only orchestrator sessions keep a board watcher running; other agents finish and wait to be
            summoned.
          </p>
          <HeldRuns key={w.workspace._id} workspaceId={w.workspace._id} />
          {(devices.length > 0 || !!policies?.length) && (
            <>
              <h2 className="mt-6 mb-2 text-base font-semibold">Devices</h2>
              <Card render={<ul />} variant="list" className="animate-rise">
                {devices.map((d) => {
                  const policy = policies?.find((p) => p.keyId === d.keyId);
                  return (
                    <li key={d.keyId}>
                      <DeviceRow
                        device={d}
                        latest={latestKit}
                        now={now}
                        canUpdate={isAdmin(w) || policy?.ownerId === w.me._id}
                        own={policy?.ownerId === w.me._id}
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
              </Card>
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
            <ul className="space-y-2" data-selecting={checkedRuns.size > 0 || undefined}>
              {runs?.map((r) => (
                <RunRow key={r.run._id} r={r} open={r.run._id === focusRun} canUse={canUse} checked={checkedRuns.has(r.run._id)} onCheck={(range) => toggleRun(liveRuns, liveRuns.indexOf(r.run._id), range)} />
              ))}
            </ul>
          )}
          <RunsBar chosen={(runs ?? []).filter((r) => isLive(r.run) && checkedRuns.has(r.run._id))} onClear={clearRuns} />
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


function AgentRow({
  m,
  agents,
  now,
  guest,
  canUse,
  access,
  sessions,
  onSummon,
  onArchive,
}: {
  m: Member;
  agents: Member[];
  now: number;
  guest: boolean;
  canUse: boolean;
  access: { allowed: boolean; reason?: string } | undefined;
  sessions: Session[];
  onSummon: () => void;
  /** Owners and admins only. */
  onArchive?: () => void;
}) {
  const st = agentState(m, now);
  return (
    <li className="agent-list-row flex items-center gap-3 px-3 py-2.5">
      <span className="relative">
        <Avatar name={m.member.name} agent size={30} />
        <span
          className={cn(
            'absolute -right-0.5 -bottom-0.5 size-2.5 rounded-full ring-2 ring-background',
            st.online ? 'bg-success-fg' : 'bg-muted-foreground/40',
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
            ? runsAs(agents, m.member.agent.hostId, guest)
            : m.status?.runner && ' · can be started'}
        </span>
        {st.summonable && access?.reason && (
          <span className="mt-1 block text-xs text-muted-foreground">{access.reason}</span>
        )}
        {sessions.length > 0 && <Sessions agent={m.member.name} sessions={sessions} now={now} />}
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
          onClick={onSummon}
        >
          <Play />
          <span data-mobile-only className="hidden">
            Run
          </span>
        </Button>
      )}
      {onArchive && (
        <DropdownMenu>
          <DropdownMenuTrigger render={<Button variant="ghost" size="icon-sm" aria-label={rowAction('Agent actions', m.member.name)} />}>
            <MoreHorizontal />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem onClick={onArchive}>
              <Archive /> Archive
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </li>
  );
}

const SHOWN_SESSIONS = 5;

/** A device agent's sessions this week, newest first: claude-code@rog#7f3a, the folder it is in, the issue it holds,
 *  and when it last called. */
function Sessions({ agent, sessions, now }: { agent: string; sessions: Session[]; now: number }) {
  const w = useWorkspace();
  const shown = sessions.slice(0, SHOWN_SESSIONS);
  return (
    <ul className="mt-1.5 space-y-0.5 text-xs text-muted-foreground" aria-label={`Sessions of ${agent}`}>
      {shown.map((x) => (
        <li key={x._id} className="flex min-w-0 items-center gap-1.5">
          <span className="font-mono text-foreground">#{x.handle}</span>
          {x.cwd && <span className="truncate">{x.cwd}</span>}
          {x.issue && (
            <Link
              to={`/w/${w.workspace._id}/p/${x.issue.projectId}/issues/${x.issue._id}`}
              title={x.issue.title}
              aria-label={`#${x.handle} is working on ${x.issue.key}: ${x.issue.title}`}
              className="shrink-0 font-medium text-foreground hover:underline"
            >
              {x.issue.key}
            </Link>
          )}
          <span className="shrink-0">
            · {now - x.lastSeenAt < ONLINE_MS ? 'active' : `seen ${formatDistanceToNowStrict(x.lastSeenAt, { addSuffix: true })}`}
          </span>
        </li>
      ))}
      {sessions.length > shown.length && <li>and {sessions.length - shown.length} more this week</li>}
    </ul>
  );
}

/** Archived agents, for owners and admins to bring back. Folded away until opened. */
function ArchivedAgents({ rows, restore }: { rows: Archived[]; restore: (id: Id<'members'>, name: string) => void }) {
  const [open, setOpen] = useState(false);
  return (
    <Collapsible open={open} onOpenChange={setOpen} className="mt-3">
      <CollapsibleTrigger className="flex min-h-8 items-center gap-1.5 rounded-md text-sm font-medium text-muted-foreground hover:text-foreground">
        <ChevronRight className={cn('size-3.5 transition-transform', open && 'rotate-90')} aria-hidden />
        Archived ({rows.length})
      </CollapsibleTrigger>
      <CollapsibleContent>
        <p className="mt-1 mb-2 text-xs text-muted-foreground">
          Off the pickers, and a device calling with one of these names is refused. Their posts keep their names.
        </p>
        <Card render={<ul />} variant="list" className="animate-rise">
          {rows.map((a) => (
            <li key={a.id} className="flex items-center gap-3 px-3 py-2.5">
              <Avatar name={a.name} agent size={30} />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-base font-medium">{a.name}</span>
                <span className="block truncate text-xs text-muted-foreground">
                  Archived {formatDistanceToNowStrict(a.archivedAt, { addSuffix: true })}
                  {a.by && ` by ${a.by}`}
                  {a.runsAs && ` · runs as ${a.runsAs}`}
                </span>
              </span>
              <Button variant="outline" size="sm" aria-label={rowAction('Restore', a.name)} onClick={() => restore(a.id, a.name)}>
                <ArchiveRestore /> <span className="max-sm:sr-only">Restore</span>
              </Button>
            </li>
          ))}
        </Card>
      </CollapsibleContent>
    </Collapsible>
  );
}

/** The agents this browser starts runs of without asking first, after "Don't ask again" on a mention
 *  or an assignment, each with a way to be asked again (KOB-66). */
function NotAsked({ agents }: { agents: Member[] }) {
  const [open, setOpen] = useState(false);
  const skipped = useSkippedAgents();
  const rows = agents.filter((m) => skipped.has(m.member._id));
  if (!rows.length) return null;
  return (
    <Collapsible open={open} onOpenChange={setOpen} className="mt-3">
      <CollapsibleTrigger className="flex min-h-8 items-center gap-1.5 rounded-md text-sm font-medium text-muted-foreground hover:text-foreground">
        <ChevronRight className={cn('size-3.5 transition-transform', open && 'rotate-90')} aria-hidden />
        Started without asking ({rows.length})
      </CollapsibleTrigger>
      <CollapsibleContent>
        <p className="mt-1 mb-2 text-xs text-muted-foreground">
          In this browser, mentioning one of these agents or assigning it an issue starts a run straight away.
        </p>
        <Card render={<ul />} variant="list" className="animate-rise">
          {rows.map((m) => (
            <li key={m.member._id} className="flex items-center gap-3 px-3 py-2.5">
              <Avatar name={m.member.name} agent size={30} />
              <span className="min-w-0 flex-1 truncate text-base font-medium">{m.member.name}</span>
              <Button
                variant="outline"
                size="sm"
                aria-label={rowAction('Ask again', m.member.name)}
                onClick={() => {
                  askAgainFor(m.member._id);
                  toast.success(`You will be asked before ${m.member.name} starts a run`);
                }}
              >
                <RotateCcw /> <span className="max-sm:sr-only">Ask again</span>
              </Button>
            </li>
          ))}
        </Card>
      </CollapsibleContent>
    </Collapsible>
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

/** The newest agent kit, as published next to the site at deploy (scripts/kit-sign.mjs), or as a core on this
 *  computer signs the kit it ships (kit-local.json); null until known. */
function useLatestKit() {
  const [latest, setLatest] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    fetch(kitManifestPath(window.location.origin), { cache: 'no-store' })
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

const PROJECTS_SH = 'node ~/.atlas/atlas-runner.mjs --projects <folder>';
const PROJECTS_PS1 = 'node "$env:USERPROFILE\\.atlas\\atlas-runner.mjs" --projects <folder>';
const Command = ({ text }: { text: string }) => <code className="font-mono break-all text-foreground">{text}</code>;

function DeviceRow({
  device,
  latest,
  now,
  canUpdate,
  own,
}: {
  device: Device;
  latest: string | null;
  now: number;
  canUpdate: boolean;
  own: boolean;
}) {
  const request = useMutation(api.agents.requestKitUpdate);
  const { status: s } = device;
  const online = now - s.lastSeen < ONLINE_MS;
  const needsUpdate = s.doing === RUNNER_UPDATE_REQUIRED;
  const behind = needsUpdate || (!!s.kit && !!latest && s.kit !== latest);
  const updating = behind && !!s.updateRequestedAt && now - s.updateRequestedAt < UPDATE_WAIT_MS;
  const update = () => void request({ memberId: device.hosts[0].member._id }).catch((e) => toast.error(errorText(e)));
  // A device is paired with the KRNL OS whose Agents page lists it: this one, whatever its address.
  const updateSh = kitUpdateCommand({ origin: window.location.origin, os: 'unix' });
  const updatePs1 = kitUpdateCommand({ origin: window.location.origin, os: 'windows' });
  return (
    <div className="agent-list-row flex items-center gap-3 px-3 py-2.5">
      <span className="min-w-0 flex-1">
        <span className="agent-list-title block truncate text-base font-medium">{device.name}</span>
        {s.kit ? (
          <span className="block text-xs text-muted-foreground">
            Kit <span className="font-mono">{s.kit}</span>
            {(latest || needsUpdate) && ` · ${updating ? 'Updating…' : behind ? 'Update available' : 'Up to date'}`}
            {!online && ` · seen ${formatDistanceToNowStrict(s.lastSeen, { addSuffix: true })}`}
          </span>
        ) : (
          <span className="block text-xs text-muted-foreground">
            To update the kit manually,{' '}
            {s.platform === 'win32' ? (
              <>
                in PowerShell, run <Command text={updatePs1} /> once
              </>
            ) : (
              <>
                run <Command text={updateSh} /> once
              </>
            )}
            {/* Runners this old do not say which platform they are on, so name both. */}
            {!s.platform && (
              <>
                {' '}
                (on Windows, in PowerShell: <Command text={updatePs1} />)
              </>
            )}
          </span>
        )}
        {needsUpdate && <span className="block text-xs text-muted-foreground">{RUNNER_UPDATE_REQUIRED}</span>}
        {/* Its owner is asked for a projects folder (KOB-11). A runner from before says nothing about one. */}
        {own && s.projects === false && (
          <span className="block text-xs text-muted-foreground">
            No projects folder, so every run here works in an empty folder of its own. To let edit runs work on your
            projects, run this on {device.name} with the folder they are in:
            <code className="mt-0.5 block font-mono wrap-anywhere text-foreground">{s.platform === 'win32' ? PROJECTS_PS1 : PROJECTS_SH}</code>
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

const isLive = (run: Run['run']) => run.status === 'queued' || run.status === 'running';

/** Stop for the ticked runs (KOB-147), after one confirm: waiting ones never start, going ones stop where they are. */
function RunsBar({ chosen, onClear }: { chosen: Run[]; onClear: () => void }) {
  const w = useWorkspace();
  const cancelMany = useMutation(api.runs.cancelMany);
  // Which runs the dialog is about, fixed when Stop is pressed.
  const [stopping, setStopping] = useState<{ runs: Run[]; open: boolean } | null>(null);
  return (
    <>
      {chosen.length > 0 && (
        <SelectionDock count={chosen.length} label="Selected runs" onClear={onClear}>
          <Button size="sm" variant="ghost" className="text-destructive" aria-haspopup="dialog" onClick={() => setStopping({ runs: chosen, open: true })}>
            <Square className="fill-current" />
            Stop
          </Button>
        </SelectionDock>
      )}
      <ConfirmDialog
        open={!!stopping?.open}
        onOpenChange={(open) => !open && setStopping((s) => s && { ...s, open: false })}
        title={`Stop ${plural(stopping?.runs.length ?? 0, 'run')}?`}
        description="Runs still waiting for their device never start, and runs going stop where they are. Whoever asked for each is told."
        confirmLabel="Stop"
        destructive
        onConfirm={async () => {
          if (!stopping) return;
          try {
            const r = await cancelMany({ workspaceId: w.workspace._id, runIds: stopping.runs.map((x) => x.run._id) });
            const nameOf = (id: string) => {
              const run = stopping.runs.find((x) => x.run._id === id);
              return run ? `${run.agent.name} (${formatDistanceToNowStrict(run.run._creationTime, { addSuffix: true })})` : 'one';
            };
            manyToast(r, r.done ? `${plural(r.done, 'run')} stopped` : 'No runs stopped', nameOf);
            onClear();
          } catch (e) {
            toast.error(errorText(e));
          }
        }}
      />
    </>
  );
}

function RunRow({ r, open, canUse, checked, onCheck }: { r: Run; open: boolean; canUse: boolean; checked: boolean; onCheck: (range: boolean) => void }) {
  const cancel = useMutation(api.runs.cancel);
  const mobile = useIsMobile();
  const [expanded, setExpanded] = useState(open);
  const { run } = r;
  const live = isLive(run);
  // A run queued before requests were kept apart has its fixed words in front of the request.
  const ask = (run.preamble === undefined ? run.prompt.split('\n\n').slice(1).join('\n\n').trim() : run.prompt) || run.prompt;
  const stop = () => void cancel({ runId: run._id }).catch((e) => toast.error(errorText(e)));
  // A run has no title of its own: the agent and what it was asked say which row a button is for.
  const runName = `${r.agent.name}, ${ask}`;
  // A finished run cannot be ticked, but keeps the tick column, so every row's avatar lines up.
  const tick = !canUse ? null : live ? (
    <SelectCheck label={rowAction('Select', runName)} checked={checked} onCheck={onCheck} />
  ) : (
    <SelectCheckSpace />
  );
  return (
    <Card
      render={<li />}
      data-select-row
      className={cn('agent-run-row animate-rise overflow-hidden', open && 'ring-2 ring-primary/40', checked && 'bg-accent')}
    >
      {mobile ? (
        <div className="flex items-center gap-2 px-3 py-2">
          {tick}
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
                  <Square className="fill-current" /> Stop run
                </DropdownMenuItem>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      ) : (
        <div className="flex items-start gap-3 p-3">
          {tick && <span className="flex h-[26px] items-center">{tick}</span>}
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
              <Square className="fill-current" /> Stop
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
    </Card>
  );
}

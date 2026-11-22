import { Fragment, useState } from 'react';
import { useMutation, useQuery } from 'convex/react';
import type { FunctionReturnType } from 'convex/server';
import { toast } from 'sonner';
import { formatDistanceToNowStrict } from 'date-fns';
import { ChevronRight } from 'lucide-react';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Card } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { OptionSelect } from '@/components/OptionSelect';
import { useWorkspace } from '@/shell/workspace';
import { errorText } from '@/lib/errors';
import { rowAction } from '@/lib/labels';
import { confirmAction } from '@/lib/confirm';

type Device = FunctionReturnType<typeof api.runLimits.devices>[number];
type Member = FunctionReturnType<typeof api.members.list>[number];

type Level = 'chat' | 'edit';
/** A person's level on this device: `level` for every agent not named in `agents` (convex/schema.ts runSettings). */
type PersonLevel = { level: Level; agents: Record<string, Level> };
const LEVELS = [
  { value: 'chat', label: 'Chat only: no shell or files' },
  { value: 'edit', label: 'Edit: shell and project files' },
];
const SHORT: Record<Level, string> = { chat: 'chat only', edit: 'edit' };

function usageText(a: Device['access']) {
  return `${a.used}${a.usageCapped ? '+' : ''} used · ${a.limit === null ? 'unlimited' : `${a.remaining} of ${a.limit} left`}`;
}

export function DeviceRunLimits({ device, members }: { device: Device; members: Member[] }) {
  const w = useWorkspace();
  if (!device.settings) {
    return <div className="px-3 pb-3 text-xs text-muted-foreground">
      <p>Owned by {device.ownerName} · {usageText(device.access)} in the last 24 hours</p>
      <p className="mt-1">{device.access.reason ?? 'You may start runs on this device where you have agent access.'}</p>
    </div>;
  }
  return <OwnerLimits key={JSON.stringify(device.settings)} device={device} people={members.filter((m) => m.member.kind === 'human' && m.member._id !== w.me._id)} />;
}

const RELEASE_WARNING = 'Confirm that nothing started by the selected runs is still going on this device. Releasing lifts the limits those runs put on the device.';
type Hold = FunctionReturnType<typeof api.runLimits.releaseHolds>['runs'][number];

export function HeldRuns({ workspaceId }: { workspaceId: Id<'workspaces'> }) {
  const [pages, setPages] = useState<string[]>([]);
  const page = useQuery(api.runLimits.releaseHolds, { workspaceId, cursor: pages[pages.length - 1] });
  if (!pages.length && !page?.runs.length && !page?.cursor) return null;
  const devices = new Map<Id<'apiKeys'>, Hold[]>();
  for (const run of page?.runs ?? []) {
    const holds = devices.get(run.keyId);
    if (holds) holds.push(run);
    else devices.set(run.keyId, [run]);
  }
  const next = page?.cursor;
  return <section className="mt-6" aria-label="Held runs">
    <h2 className="mb-2 text-base font-semibold">Held runs</h2>
    <p className="mb-2 text-xs text-muted-foreground">Only release a run once everything it started has stopped.</p>
    {!page ? <p role="status" className="text-xs text-muted-foreground">Loading held runs…</p> :
      !page.runs.length ? <p className="text-xs text-muted-foreground">No releasable runs on this page.</p> : null}
    {[...devices].map(([key, runs]) => <DeviceHolds key={key} runs={runs} />)}
    {(pages.length > 0 || next) ? <div className="mt-2 flex gap-2">
      {pages.length > 0 && <Button type="button" variant="outline" size="sm" onClick={() => setPages((p) => p.slice(0, -1))}>Previous</Button>}
      {next && <Button type="button" variant="outline" size="sm" onClick={() => setPages((p) => [...p, next])}>Next</Button>}
    </div> : null}
  </section>;
}

function DeviceHolds({ runs }: { runs: Hold[] }) {
  const release = useMutation(api.runs.release);
  const releaseAll = useMutation(api.runs.releaseDevice);
  const { keyId, device, disconnected } = runs[0];
  const ask = (what: string) =>
    confirmAction({ title: `Release ${what}?`, description: RELEASE_WARNING, confirmLabel: 'Release', destructive: true });
  return <Card className="mb-2 space-y-2 px-3 py-3 text-xs">
    <h3 className="text-base font-medium">{device}{disconnected && ' · Disconnected'}</h3>
    <ul className="divide-y divide-border/70">
      {runs.map((r) => <li key={r.runId} className="flex items-center gap-2 py-2">
        <span className="min-w-0 flex-1">
          <span className="block truncate font-medium">{r.agent}</span>
          <span className="block text-muted-foreground">
            <Facts items={[
              `started by ${r.startedBy}`,
              r.status,
              r.quiet && `runner quiet since ${formatDistanceToNowStrict(r.heardAt, { addSuffix: true })}`,
              r.foreign && 'narrows this device',
            ]} />
          </span>
        </span>
        <Button type="button" variant="outline" size="sm" onClick={async () => {
          if (await ask(`${r.agent}'s run, started by ${r.startedBy}`)) void release({ runId: r.runId }).then(() => toast.success('Run released'), (e) => toast.error(errorText(e)));
        }} aria-label={rowAction('Release', `${r.agent}, started by ${r.startedBy}`)}>Release</Button>
      </li>)}
    </ul>
    {runs.length > 1 && <Button type="button" variant="outline" size="sm" onClick={async () => {
      const runIds = runs.map((r) => r.runId);
      if (await ask(`these ${runIds.length} runs on ${device}`)) void releaseAll({ keyId, runIds }).then((n) => toast.success(`${n} ${n === 1 ? 'run' : 'runs'} released`), (e) => toast.error(errorText(e)));
    }}>Release all shown</Button>}
  </Card>;
}

/** Short facts joined by middle dots, each kept whole, so a line never starts with a dot. */
function Facts({ items }: { items: (string | false)[] }) {
  const shown = items.filter((x): x is string => !!x);
  return <>{shown.map((x, i) => <Fragment key={x}>{i > 0 && ' '}<span className="whitespace-nowrap">{x}{i < shown.length - 1 && ' ·'}</span></Fragment>)}</>;
}

function OwnerLimits({ device, people }: { device: Device; people: Member[] }) {
  const update = useMutation(api.runLimits.update);
  const [allowed, setAllowed] = useState(device.settings!.allowed);
  const [push, setPush] = useState(device.settings!.push ?? []);
  const [daily, setDaily] = useState(String(device.settings!.dailyLimit));
  const [agents, setAgents] = useState(String(device.settings!.agentDailyLimit ?? 30));
  const [overrides, setOverrides] = useState<Record<string, string>>(() => Object.fromEntries(device.settings!.overrides.map((o) => [o.memberId, o.limit === null ? 'unlimited' : String(o.limit)])));
  const [levels, setLevels] = useState<Record<string, PersonLevel>>(() => Object.fromEntries((device.settings!.levels ?? []).map((l) => [l.memberId, { level: l.level, agents: Object.fromEntries((l.agents ?? []).map((a) => [a.agentId, a.level])) }])));
  const [saving, setSaving] = useState(false);
  const agentsHere = device.agents ?? [];
  // Someone newly allowed starts at chat (KOB-11).
  const levelOf = (id: Id<'members'>): PersonLevel => levels[id] ?? { level: 'chat', agents: {} };
  const toggle = (id: Id<'members'>, yes: boolean) => {
    setAllowed((ids) => yes ? [...ids, id] : ids.filter((x) => x !== id));
    if (!yes) setOverrides((prev) => { const next = { ...prev }; delete next[id]; return next; });
    if (!yes) setLevels((prev) => { const next = { ...prev }; delete next[id]; return next; });
  };
  return <details className="group border-t border-border/70 px-3 py-3">
    <summary className="flex cursor-pointer items-center gap-1.5 text-base font-medium" aria-label={rowAction('Who can start runs', device.label)}>
      <ChevronRight className="size-4 text-muted-foreground transition-transform group-open:rotate-90" aria-hidden />
      Who can start runs
    </summary>
    <form className="mt-3 space-y-3" onSubmit={async (e) => {
      e.preventDefault();
      setSaving(true);
      try {
        const currentAllowed = allowed.filter((id) => people.some((p) => p.member._id === id));
        await update({ keyId: device.keyId, settings: { allowed: currentAllowed, push: push.filter((id) => people.some((p) => p.member._id === id)), dailyLimit: Number(daily), agentDailyLimit: Number(agents), overrides: currentAllowed.flatMap((memberId) => {
          const value = overrides[memberId];
          return value === undefined ? [] : [{ memberId, limit: value === 'unlimited' ? null : Number(value) }];
        }), levels: currentAllowed.map((memberId) => {
          const { level, agents: byAgent } = levelOf(memberId);
          const named = agentsHere.flatMap((a) => (byAgent[a.agentId] ? [{ agentId: a.agentId, level: byAgent[a.agentId] }] : []));
          return { memberId, level, ...(named.length ? { agents: named } : {}) };
        }) } });
        toast.success('Run limits saved');
      } catch (err) { toast.error(errorText(err)); }
      finally { setSaving(false); }
    }}>
      <p className="text-xs text-muted-foreground">You always have unlimited runs yourself. Limits count runs started in the last 24 hours, including runs your agents start.</p>
      <p className="text-xs">You · {usageText(device.access)}</p>
      <label className="block space-y-1 text-xs">
        <span>Default daily limit</span>
        <Input type="number" min={0} step={1} required value={daily} onChange={(e) => setDaily(e.target.value)} aria-label={`Default daily limit on ${device.label}`} />
      </label>
      <fieldset className="space-y-2">
        <legend className="mb-2 text-xs font-medium">Allow people</legend>
        <p className="mb-2 text-xs text-muted-foreground">At chat only, someone's runs here have the KRNL OS tools and nothing else: no shell, and no files on this device. At edit, they also get a shell and can change files in your projects folder, working as your user account, so they could read your files, this device's KRNL OS key and your browser's sign-ins. Only let people edit whom you would hand this machine to.</p>
        {people.length === 0 && <p className="text-xs text-muted-foreground">Invite people to this workspace to allow them here.</p>}
        {people.length > 0 && <ul className="divide-y divide-border/70 border-y border-border/70">{people.map(({ member: person }) => {
          const checked = allowed.includes(person._id);
          const value = overrides[person._id];
          const usage = device.usage.find((u) => u.memberId === person._id)?.access;
          return <li key={person._id} className="space-y-2 py-2">
            <label className="flex min-h-8 items-center gap-2 text-base">
              <Checkbox className="max-md:size-6" checked={checked} onCheckedChange={(yes) => toggle(person._id, yes)} />
              {/* The label names the box; an aria-label on it as well would say the name twice. */}
              <span className="min-w-0 break-words">{person.name}<span className="sr-only"> on {device.label}</span></span>
            </label>
            {checked && <>
              <OptionSelect className="w-full" aria-label={`Run limit for ${person.name} on ${device.label}`} value={value === undefined ? 'default' : value === 'unlimited' ? 'unlimited' : 'custom'}
                onChange={(mode) => setOverrides((prev) => { const next = { ...prev }; if (mode === 'default') delete next[person._id]; else next[person._id] = mode === 'unlimited' ? 'unlimited' : daily; return next; })}
                options={[{ value: 'default', label: `Default (${daily} per day)` }, { value: 'custom', label: 'Custom daily limit' }, { value: 'unlimited', label: 'Unlimited' }]} />
              {value !== undefined && value !== 'unlimited' && <Input type="number" min={0} step={1} required value={value} aria-label={`Custom daily limit for ${person.name} on ${device.label}`}
                onChange={(e) => setOverrides((prev) => ({ ...prev, [person._id]: e.target.value }))} />}
              {usage && <p className="text-xs text-muted-foreground">{usageText(usage)} today (rolling 24 hours)</p>}
              <PersonLevels name={person.name} device={device.label} agents={agentsHere} value={levelOf(person._id)} onChange={(next) => setLevels((prev) => ({ ...prev, [person._id]: next }))} />
            </>}
          </li>;
        })}</ul>}
      </fieldset>
      <fieldset className="space-y-2">
        <legend className="mb-2 text-xs font-medium">Who can message your running sessions</legend>
        <p className="mb-2 text-xs text-muted-foreground">Your messages, and your own agents', reach a Claude Code session running on {device.label} as soon as they are sent, when they are meant for it. A session works as you, so someone else's message could steer it. Messages from anyone not ticked here wait in its inbox until it checks in.</p>
        {people.map(({ member: person }) => (
          <label key={person._id} className="flex min-h-8 items-center gap-2 text-base">
            <Checkbox className="max-md:size-6" checked={push.includes(person._id)} onCheckedChange={(yes) => setPush((ids) => (yes ? [...ids, person._id] : ids.filter((x) => x !== person._id)))} />
            <span className="min-w-0 break-words">{person.name}<span className="sr-only"> can message your running sessions on {device.label}</span></span>
          </label>
        ))}
      </fieldset>
      <label className="block space-y-1 text-xs">
        <span>Runs agents on {device.label} may start a day</span>
        <Input type="number" min={0} max={1000} step={1} required value={agents} onChange={(e) => setAgents(e.target.value)} aria-label={`Daily limit for agents on ${device.label}`} />
        <span className="block text-muted-foreground">Every run an agent here starts, by a mention, an issue or summon, counts, your own agents' too, so a run that goes wrong cannot spend your subscription. A person's mention never counts.{device.agentRuns && ` ${device.agentRuns.used} of ${device.agentRuns.limit} used in the last 24 hours.`}</span>
      </label>
      <Button type="submit" size="sm" disabled={saving}>{saving ? 'Saving…' : 'Save run limits'}</Button>
    </form>
  </details>;
}

/** A person's level on a device, and per agent when it has more than one: Default follows their level. */
function PersonLevels({ name, device, agents, value, onChange }: { name: string; device: string; agents: NonNullable<Device['agents']>; value: PersonLevel; onChange: (next: PersonLevel) => void }) {
  return <>
    <OptionSelect className="w-full" aria-label={`Level for ${name} on ${device}`} value={value.level} onChange={(level) => onChange({ ...value, level: level as Level })} options={LEVELS} />
    {agents.length > 1 && <div className="space-y-1">
      {agents.map((a) => (
        <div key={a.agentId} className="flex min-h-8 items-center gap-2 text-xs">
          <span className="min-w-0 flex-1 truncate">{a.name}</span>
          <OptionSelect aria-label={`${name}'s level for ${a.name}`} value={value.agents[a.agentId] ?? 'default'}
            onChange={(mode) => {
              const next = { ...value.agents };
              if (mode === 'default') delete next[a.agentId];
              else next[a.agentId] = mode as Level;
              onChange({ ...value, agents: next });
            }}
            options={[{ value: 'default', label: `Default (${SHORT[value.level]})` }, { value: 'chat', label: 'Chat only' }, { value: 'edit', label: 'Edit' }]} />
        </div>
      ))}
    </div>}
  </>;
}

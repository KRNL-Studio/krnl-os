import { useState } from 'react';
import { useMutation, useQuery } from 'convex/react';
import type { FunctionReturnType } from 'convex/server';
import { toast } from 'sonner';
import { stamp } from '@/lib/dates';
import { CircleHelp, Unlock } from 'lucide-react';
import { api } from '../../shared/api';
import type { Id } from '../../shared/api';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { List, ListGroup, ListRow } from '@/components/ui/list-row';
import { Hint } from '@/components/Hint';
import { OptionSelect } from '@/components/OptionSelect';
import { PageSection } from '@/shell/PageBody';
import { useWorkspace } from '@/shell/workspace';
import { errorText } from '@/lib/errors';
import { rowAction } from '@/lib/labels';
import { confirmAction } from '@/lib/confirm';
import { LEAD, type Member } from './model';

export type DevicePolicy = FunctionReturnType<typeof api.runLimits.devices>[number];

type Level = 'chat' | 'edit';
/** A person's level on this device: `level` for every agent not named in `agents` (convex/schema.ts runSettings). */
type PersonLevel = { level: Level; agents: Record<string, Level> };
const LEVELS = [
  { value: 'chat', label: 'Chat only: no shell or files' },
  { value: 'edit', label: 'Edit: shell and project files' },
];
const SHORT: Record<Level, string> = { chat: 'chat only', edit: 'edit' };

function usageText(a: DevicePolicy['access']) {
  return `${a.used}${a.usageCapped ? '+' : ''} used · ${a.limit === null ? 'unlimited' : `${a.remaining} of ${a.limit} left`}`;
}

/** A 14 px help mark whose Hint carries what a setting means (spec 6.2): the screen itself stays quiet. */
function Help({ children }: { children: string }) {
  return (
    <Hint label={children}>
      <Button type="button" variant="ghost" size="icon-xs" aria-label={children} className="text-faint-foreground">
        <CircleHelp className="size-3.5" />
      </Button>
    </Hint>
  );
}

/**
 * Who can start runs on one device. Its owner gets the form (daily limits, who is allowed and at what level, who may
 * message its running sessions); anyone else sees whose device it is and what they have left today.
 */
export function RunLimitsDialog({
  device,
  members,
  onClose,
}: {
  device: DevicePolicy;
  members: Member[];
  onClose: () => void;
}) {
  const w = useWorkspace();
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent data-guard size="md">
        <DialogHeader>
          <DialogTitle>Who can start runs on {device.label}</DialogTitle>
        </DialogHeader>
        {device.settings ? (
          <OwnerLimits
            key={JSON.stringify(device.settings)}
            device={device}
            people={members.filter((m) => m.member.kind === 'human' && m.member._id !== w.me._id)}
            onDone={onClose}
          />
        ) : (
          <>
            <div className="space-y-1 text-base">
              <p>
                Owned by {device.ownerName} · {usageText(device.access)} in the last 24 hours
              </p>
              <p className="text-muted-foreground">
                {device.access.reason ?? 'You may start runs here where you have agent access.'}
              </p>
            </div>
            <DialogFooter>
              <Button variant="ghost" onClick={onClose}>
                Close
              </Button>
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}

const RELEASE_WARNING =
  'Only release a run once everything it started on the device has stopped. Releasing lifts the limits it puts on the device.';
type Hold = FunctionReturnType<typeof api.runLimits.releaseHolds>['runs'][number];

/** Runs still holding a device after they ended, for the device's owner to release (grouped by device). */
export function HeldRuns({ workspaceId }: { workspaceId: Id<'workspaces'> }) {
  const [pages, setPages] = useState<string[]>([]);
  const page = useQuery(api.runLimits.releaseHolds, { workspaceId, cursor: pages[pages.length - 1] });
  const release = useMutation(api.runs.release);
  const releaseAll = useMutation(api.runs.releaseDevice);
  // Releasing the last run on a later page left that page empty, with no rows and no way on but Previous. Step back
  // to the page before it, which still lists the rest (or hides the section when nothing is held any more). A page
  // can also be empty and still have a cursor, when every run the server read was on a device this person cannot
  // release: that page is a step on the way to later ones, so it stays.
  if (pages.length > 0 && page !== undefined && !page.runs.length && !page.cursor) setPages(pages.slice(0, -1));
  if (!pages.length && !page?.runs.length && !page?.cursor) return null;
  const devices = new Map<Id<'apiKeys'>, Hold[]>();
  for (const run of page?.runs ?? []) {
    const holds = devices.get(run.keyId);
    if (holds) holds.push(run);
    else devices.set(run.keyId, [run]);
  }
  const next = page?.cursor;
  const ask = (what: string) =>
    confirmAction({
      title: `Release ${what}?`,
      description: RELEASE_WARNING,
      confirmLabel: 'Release',
      destructive: true,
    });
  const releaseOne = async (r: Hold) => {
    if (await ask(`${r.agent}'s run`))
      void release({ runId: r.runId }).then(
        () => toast.success('Run released'),
        (e) => toast.error(errorText(e)),
      );
  };
  const releaseDevice = async (runs: Hold[]) => {
    const { keyId, device } = runs[0];
    const runIds = runs.map((r) => r.runId);
    if (await ask(`${runIds.length} runs on ${device}`))
      void releaseAll({ keyId, runIds }).then(
        (n) => toast.success(`${n} ${n === 1 ? 'run' : 'runs'} released`),
        (e) => toast.error(errorText(e)),
      );
  };
  return (
    <PageSection
      title="Held runs"
      count={page?.runs.length}
      action={
        (pages.length > 0 || next) && (
          <span className="flex gap-1">
            {pages.length > 0 && (
              <Button variant="ghost" size="sm" onClick={() => setPages((p) => p.slice(0, -1))}>
                Previous
              </Button>
            )}
            {next && (
              <Button variant="ghost" size="sm" onClick={() => setPages((p) => [...p, next])}>
                Next
              </Button>
            )}
          </span>
        )
      }
    >
      <List aria-label="Held runs" density="two-line" columns={LEAD}>
        {[...devices].map(([key, runs]) => [
          <ListGroup
            key={`g-${key}`}
            label={`${runs[0].device}${runs[0].disconnected ? ' · Disconnected' : ''}`}
            count={runs.length}
          />,
          ...runs.map((r) => (
            <ListRow
              key={r.runId}
              title={r.agent}
              secondary={[
                `started by ${r.startedBy}`,
                r.status,
                r.quiet && `runner quiet since ${stamp(r.heardAt)}`,
                r.foreign && 'narrows this device',
              ]
                .filter(Boolean)
                .join(' · ')}
              lead={[<Unlock key="i" className="size-4 text-faint-foreground" aria-hidden />]}
              menu={[
                { id: 'release', label: 'Release', icon: Unlock, onSelect: () => void releaseOne(r) },
                ...(runs.length > 1
                  ? [{ id: 'all', label: `Release all on ${r.device}`, onSelect: () => void releaseDevice(runs) }]
                  : []),
              ]}
              menuLabel={rowAction('Actions', `${r.agent}, started by ${r.startedBy}`)}
            />
          )),
        ])}
      </List>
    </PageSection>
  );
}

function OwnerLimits({ device, people, onDone }: { device: DevicePolicy; people: Member[]; onDone: () => void }) {
  const update = useMutation(api.runLimits.update);
  const [allowed, setAllowed] = useState(device.settings!.allowed);
  const [push, setPush] = useState(device.settings!.push ?? []);
  const [daily, setDaily] = useState(String(device.settings!.dailyLimit));
  const [agents, setAgents] = useState(String(device.settings!.agentDailyLimit ?? 30));
  const [overrides, setOverrides] = useState<Record<string, string>>(() =>
    Object.fromEntries(
      device.settings!.overrides.map((o) => [o.memberId, o.limit === null ? 'unlimited' : String(o.limit)]),
    ),
  );
  const [levels, setLevels] = useState<Record<string, PersonLevel>>(() =>
    Object.fromEntries(
      (device.settings!.levels ?? []).map((l) => [
        l.memberId,
        { level: l.level, agents: Object.fromEntries((l.agents ?? []).map((a) => [a.agentId, a.level])) },
      ]),
    ),
  );
  const [saving, setSaving] = useState(false);
  const agentsHere = device.agents ?? [];
  // Someone newly allowed starts at chat (KOB-11).
  const levelOf = (id: Id<'members'>): PersonLevel => levels[id] ?? { level: 'chat', agents: {} };
  const toggle = (id: Id<'members'>, yes: boolean) => {
    setAllowed((ids) => (yes ? [...ids, id] : ids.filter((x) => x !== id)));
    if (!yes)
      setOverrides((prev) => {
        const next = { ...prev };
        delete next[id];
        return next;
      });
    if (!yes)
      setLevels((prev) => {
        const next = { ...prev };
        delete next[id];
        return next;
      });
  };
  return (
    <form
      className="grid gap-5"
      aria-label={rowAction('Who can start runs', device.label)}
      onSubmit={async (e) => {
        e.preventDefault();
        setSaving(true);
        try {
          const currentAllowed = allowed.filter((id) => people.some((p) => p.member._id === id));
          await update({
            keyId: device.keyId,
            settings: {
              allowed: currentAllowed,
              push: push.filter((id) => people.some((p) => p.member._id === id)),
              dailyLimit: Number(daily),
              agentDailyLimit: Number(agents),
              overrides: currentAllowed.flatMap((memberId) => {
                const value = overrides[memberId];
                return value === undefined ? [] : [{ memberId, limit: value === 'unlimited' ? null : Number(value) }];
              }),
              levels: currentAllowed.map((memberId) => {
                const { level, agents: byAgent } = levelOf(memberId);
                const named = agentsHere.flatMap((a) =>
                  byAgent[a.agentId] ? [{ agentId: a.agentId, level: byAgent[a.agentId] }] : [],
                );
                return { memberId, level, ...(named.length ? { agents: named } : {}) };
              }),
            },
          });
          toast.success('Run limits saved');
          onDone();
        } catch (err) {
          toast.error(errorText(err));
        } finally {
          setSaving(false);
        }
      }}
    >
      <p className="text-xs text-subtle-foreground">You · {usageText(device.access)} · always unlimited</p>
      <div className="grid grid-cols-2 items-start gap-3">
        <div className="grid gap-1.5">
          <Label htmlFor={`daily-${device.keyId}`} className="flex items-center gap-1">
            People's daily limit
            <Help>Counts runs started in the last 24 hours, including runs their agents start.</Help>
          </Label>
          <Input
            id={`daily-${device.keyId}`}
            type="number"
            min={0}
            step={1}
            required
            value={daily}
            onChange={(e) => setDaily(e.target.value)}
          />
        </div>
        <div className="grid gap-1.5">
          <Label htmlFor={`agents-${device.keyId}`} className="flex items-center gap-1">
            Agents' daily limit
            <Help>
              Every run an agent here starts counts, your own agents' too, so a run that goes wrong cannot spend your
              subscription. A person's mention never counts.
            </Help>
          </Label>
          <Input
            id={`agents-${device.keyId}`}
            type="number"
            min={0}
            max={1000}
            step={1}
            required
            value={agents}
            onChange={(e) => setAgents(e.target.value)}
          />
          {device.agentRuns && (
            <p className="text-xs text-subtle-foreground">
              {device.agentRuns.used} of {device.agentRuns.limit} used today
            </p>
          )}
        </div>
      </div>
      <fieldset className="grid gap-2">
        <legend className="mb-2 flex items-center gap-1 type-label">
          Allow people
          <Help>
            At chat only, their runs have the KRNL OS tools and nothing else. At edit, they also get a shell and can
            change files in your projects folder as your user account, so they could read your files, this device's key
            and your browser's sign-ins.
          </Help>
        </legend>
        <p className="text-sm text-muted-foreground">
          People you allow can start runs on this device without asking, using your Claude Code or Codex sign-in.
          A personal plan is for your own use, so only allow others if this device uses an API key or a plan that permits sharing.
          Otherwise, leave this empty and approve requests one at a time.
        </p>
        {people.length === 0 && <p className="text-base text-muted-foreground">Nobody else is in this workspace yet</p>}
        {people.map(({ member: person }) => {
          const checked = allowed.includes(person._id);
          const value = overrides[person._id];
          const usage = device.usage.find((u) => u.memberId === person._id)?.access;
          return (
            <div key={person._id} className="grid gap-2">
              <label className="flex min-h-8 items-center gap-2 text-base">
                <Checkbox checked={checked} onCheckedChange={(yes) => toggle(person._id, yes)} />
                {/* The label names the box; an aria-label on it as well would say the name twice. */}
                <span className="min-w-0 break-words">
                  {person.name}
                  <span className="sr-only"> on {device.label}</span>
                </span>
                {checked && usage && <span className="ml-auto text-xs text-subtle-foreground">{usageText(usage)}</span>}
              </label>
              {checked && (
                <div className="grid gap-2 pl-6 sm:grid-cols-2">
                  <OptionSelect
                    className="w-full"
                    aria-label={`Run limit for ${person.name} on ${device.label}`}
                    value={value === undefined ? 'default' : value === 'unlimited' ? 'unlimited' : 'custom'}
                    onChange={(mode) =>
                      setOverrides((prev) => {
                        const next = { ...prev };
                        if (mode === 'default') delete next[person._id];
                        else next[person._id] = mode === 'unlimited' ? 'unlimited' : daily;
                        return next;
                      })
                    }
                    options={[
                      { value: 'default', label: `Default (${daily} a day)` },
                      { value: 'custom', label: 'Custom daily limit' },
                      { value: 'unlimited', label: 'Unlimited' },
                    ]}
                  />
                  <PersonLevels
                    name={person.name}
                    device={device.label}
                    agents={agentsHere}
                    value={levelOf(person._id)}
                    onChange={(next) => setLevels((prev) => ({ ...prev, [person._id]: next }))}
                  />
                  {value !== undefined && value !== 'unlimited' && (
                    <Input
                      type="number"
                      min={0}
                      step={1}
                      required
                      value={value}
                      aria-label={`Custom daily limit for ${person.name} on ${device.label}`}
                      onChange={(e) => setOverrides((prev) => ({ ...prev, [person._id]: e.target.value }))}
                    />
                  )}
                </div>
              )}
            </div>
          );
        })}
      </fieldset>
      {people.length > 0 && (
        <fieldset className="grid gap-2">
          <legend className="mb-2 flex items-center gap-1 type-label">
            Who can message your running sessions
            <Help>
              {`A ticked person's messages reach a Claude Code session running on ${device.label} at once. A session works as you, so their message could steer it. Others wait in its inbox until it checks in.`}
            </Help>
          </legend>
          {people.map(({ member: person }) => (
            <label key={person._id} className="flex min-h-8 items-center gap-2 text-base">
              <Checkbox
                checked={push.includes(person._id)}
                onCheckedChange={(yes) =>
                  setPush((ids) => (yes ? [...ids, person._id] : ids.filter((x) => x !== person._id)))
                }
              />
              <span className="min-w-0 break-words">
                {person.name}
                <span className="sr-only"> can message your running sessions on {device.label}</span>
              </span>
            </label>
          ))}
        </fieldset>
      )}
      <DialogFooter>
        <Button type="button" variant="ghost" onClick={onDone}>
          Cancel
        </Button>
        <Button type="submit" variant="primary" disabled={saving}>
          Save
        </Button>
      </DialogFooter>
    </form>
  );
}

/** A person's level on a device, and per agent when it has more than one: Default follows their level. */
function PersonLevels({
  name,
  device,
  agents,
  value,
  onChange,
}: {
  name: string;
  device: string;
  agents: NonNullable<DevicePolicy['agents']>;
  value: PersonLevel;
  onChange: (next: PersonLevel) => void;
}) {
  return (
    <>
      <OptionSelect
        className="w-full"
        aria-label={`Level for ${name} on ${device}`}
        value={value.level}
        onChange={(level) => onChange({ ...value, level: level as Level })}
        options={LEVELS}
      />
      {agents.length > 1 && (
        <div className="grid gap-1 sm:col-span-2">
          {agents.map((a) => (
            <div key={a.agentId} className="flex min-h-8 items-center gap-2 text-base">
              <span className="min-w-0 flex-1 truncate text-muted-foreground">{a.name}</span>
              <OptionSelect
                aria-label={`${name}'s level for ${a.name}`}
                value={value.agents[a.agentId] ?? 'default'}
                onChange={(mode) => {
                  const next = { ...value.agents };
                  if (mode === 'default') delete next[a.agentId];
                  else next[a.agentId] = mode as Level;
                  onChange({ ...value, agents: next });
                }}
                options={[
                  { value: 'default', label: `Default (${SHORT[value.level]})` },
                  { value: 'chat', label: 'Chat only' },
                  { value: 'edit', label: 'Edit' },
                ]}
              />
            </div>
          ))}
        </div>
      )}
    </>
  );
}

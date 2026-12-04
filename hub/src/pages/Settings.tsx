import { useLayoutEffect, useRef, useState } from 'react';
import { useMutation, useQuery } from 'convex/react';
import { NavLink, useNavigate, useParams } from 'react-router';
import { formatDistanceToNowStrict } from 'date-fns';
import { Copy, KeyRound, Monitor, Moon, Plus, Sun, UserCog, UserMinus } from 'lucide-react';
import { toast } from 'sonner';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import type { FunctionReturnType } from 'convex/server';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { Badge } from '@/components/ui/badge';
import { Checkbox } from '@/components/ui/checkbox';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import { OptionSelect } from '@/components/OptionSelect';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { SelectCheck, SelectCheckSpace, SelectionDock } from '@/components/SelectionBar';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { PageHeader } from '@/shell/PageHeader';
import { Avatar } from '@/shell/Avatar';
import { InviteDialog } from '@/shell/InviteDialog';
import { PermsEditor } from '@/shell/PermsEditor';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { confirmAction } from '@/lib/confirm';
import { FEATURE_LABELS, LEVEL_LABELS, PRESETS, presetOf, type Perms } from '@/shell/access';
import { isAdmin, useWorkspace } from '@/shell/workspace';
import { ExportCard } from '@/export/ExportCard';
import { ImportCard } from '@/export/ImportCard';
import { SettingsArchive } from '@/pages/SettingsArchive';
import { WorkspaceRules } from '@/rules/WorkingRules';
import { DeleteAccount, DeleteWorkspace } from '@/pages/SettingsDeletion';
import { errorText } from '@/lib/errors';
import { useTheme } from '@/lib/theme';
import { cn } from '@/lib/utils';
import { rowAction } from '@/lib/labels';
import { reveal } from '@/lib/reveal';
import { manyToast, plural, useChecked, useEscapeClears } from '@/lib/selection';
import { isAgent } from '@/lib/members';
import { KEY_DAYS, KEY_DAY, keyDay } from '../../shared/workspaceKeys';
import { Card } from '@/components/ui/card';
import { SettingsSection as Section } from '@/pages/SettingsSection';

const TABS = [
  { key: 'general', label: 'General' },
  { key: 'members', label: 'Members & access' },
  { key: 'rules', label: 'Working rules' },
  { key: 'codes', label: 'Room codes', admin: true },
  { key: 'agents', label: 'Devices', admin: true },
  { key: 'archive', label: 'Archive', admin: true },
  { key: 'export', label: 'Export' },
];

export function Settings() {
  const { tab = 'general' } = useParams();
  const activeTab = useRef<HTMLAnchorElement>(null);
  const w = useWorkspace();
  const base = `/w/${w.workspace._id}/settings`;
  useLayoutEffect(() => {
    const link = activeTab.current;
    const nav = link?.parentElement;
    if (!link || !nav) return;
    // As far in from the bar's edge as its scroll padding (16px on a phone, 24px from 640px).
    const show = () => reveal(link, parseFloat(getComputedStyle(nav).scrollPaddingLeft) || 0);
    show();
    const observer = new ResizeObserver(show);
    observer.observe(nav);
    observer.observe(link);
    return () => observer.disconnect();
  }, [tab]);
  return (
    <>
      <PageHeader trail={[{ label: w.workspace.name, to: `/w/${w.workspace._id}/inbox` }, { label: 'Settings' }]} />
      <div className="mx-auto flex w-full max-w-5xl flex-col gap-6 px-4 py-6 sm:px-6 md:flex-row">
        <nav
          aria-label="Settings sections"
          className="-mx-4 flex shrink-0 gap-1 overflow-x-auto scroll-px-4 px-4 [scrollbar-width:none] sm:-mx-6 sm:scroll-px-6 sm:px-6 md:mx-0 md:w-48 md:flex-col md:overflow-visible md:px-0"
        >
          {TABS.filter((t) => !t.admin || isAdmin(w)).map((t) => (
            <NavLink
              key={t.key}
              ref={t.key === tab ? activeTab : undefined}
              to={t.key === 'general' ? base : `${base}/${t.key}`}
              end
              className={({ isActive }) =>
                cn(
                  'inline-flex shrink-0 items-center rounded-md px-3 py-1.5 text-base whitespace-nowrap hover:bg-muted',
                  (isActive || (t.key === 'general' && tab === 'general')) && 'bg-muted font-medium',
                )
              }
            >
              {t.label}
            </NavLink>
          ))}
        </nav>
        <section className="min-w-0 flex-1">
          {tab === 'general' && <General />}
          {tab === 'members' && <Members />}
          {tab === 'rules' && <WorkspaceRules />}
          {tab === 'codes' && isAdmin(w) && <Codes />}
          {tab === 'agents' && isAdmin(w) && <Keys />}
          {tab === 'archive' && isAdmin(w) && <SettingsArchive />}
          {tab === 'export' && <Exports />}
        </section>
      </div>
    </>
  );
}

function General() {
  const w = useWorkspace();
  const update = useMutation(api.workspaces.update);
  const rename = useMutation(api.users.rename);
  const [name, setName] = useState(w.workspace.name);
  const [myName, setMyName] = useState(w.me.name);
  const save = async (fn: () => Promise<unknown>) => {
    try {
      await fn();
      toast.success('Saved');
    } catch (e) {
      toast.error(errorText(e));
    }
  };
  return (
    <>
      <Section title="Your name" desc="How people and agents see you in every workspace.">
        <Card variant="padded">
          <form
            className="flex max-w-md gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              void save(() => rename({ name: myName }));
            }}
          >
            <Label htmlFor="my-name" className="sr-only">
              Your name
            </Label>
            <Input id="my-name" value={myName} onChange={(e) => setMyName(e.target.value)} />
            <Button type="submit" variant="outline" disabled={!myName.trim() || myName === w.me.name}>
              Save
            </Button>
          </form>
        </Card>
      </Section>
      <Appearance />
      {isAdmin(w) && (
        <Section title="Workspace name">
          <Card variant="padded">
            <form
              className="flex max-w-md gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                void save(() => update({ workspaceId: w.workspace._id, name }));
              }}
            >
              <Label htmlFor="ws-name" className="sr-only">
                Workspace name
              </Label>
              <Input id="ws-name" value={name} onChange={(e) => setName(e.target.value)} />
              <Button type="submit" variant="outline" disabled={!name.trim() || name === w.workspace.name}>
                Save
              </Button>
            </form>
          </Card>
        </Section>
      )}
      {isAdmin(w) && <AgentTriage />}
      <LeaveWorkspace />
      <DeleteWorkspace />
      <DeleteAccount />
    </>
  );
}

function AgentTriage() {
  const w = useWorkspace();
  const set = useMutation(api.workspaces.setAgentTriage);
  return (
    <Section
      title="Triage"
      desc="When this is on, an issue an agent files with no assignee waits in Triage until a person accepts, closes or declines it, and other agents can't move it. When it's off (the default), agents' issues go straight to the board and any agent can move an issue out of Triage."
    >
      <Card variant="padded" className="flex items-center gap-3">
        <Switch
          id="agent-triage"
          checked={w.workspace.agentTriage === true}
          onCheckedChange={(on) =>
            void set({ workspaceId: w.workspace._id, on }).catch((e) => toast.error(errorText(e)))
          }
        />
        <Label htmlFor="agent-triage">Require a person to accept agents' issues</Label>
      </Card>
    </Section>
  );
}

function LeaveWorkspace() {
  const w = useWorkspace();
  const rows = useQuery(api.members.list, { workspaceId: w.workspace._id });
  const leave = useMutation(api.members.leave);
  const navigate = useNavigate();
  const [asking, setAsking] = useState(false);
  const name = w.workspace.name;
  const owners = rows?.filter((r) => r.member.kind === 'human' && r.member.role === 'owner').length ?? 0;
  const soleOwner = w.me.role === 'owner' && owners <= 1;
  return (
    <Section
      title="Leave workspace"
      desc={
        soleOwner
          ? `You are the only owner of ${name}. Make someone else an owner in Members & access first.`
          : `You lose access to ${name} and everything in it. What you wrote stays, under your name.`
      }
    >
      <Button variant="outline" aria-haspopup="dialog" disabled={!rows || soleOwner} onClick={() => setAsking(true)}>
        Leave workspace
      </Button>
      <ConfirmDialog
        open={asking}
        onOpenChange={setAsking}
        title={`Leave ${name}?`}
        description={`You lose access to ${name} and everything in it. Devices you connected to it are disconnected, and their agents leave with you. Your MCP connections and dev mode sign-ins for it stop working, and runs you asked for that have not started are cancelled. What you wrote stays, under your name. To come back, you need a new room code.`}
        confirmLabel="Leave"
        destructive
        onConfirm={async () => {
          await leave({ workspaceId: w.workspace._id });
          toast.success(`You left ${name}`);
          navigate('/', { replace: true });
        }}
      />
    </Section>
  );
}

const THEMES = [
  { key: 'system', label: 'Same as this device', icon: Monitor },
  { key: 'light', label: 'Light', icon: Sun },
  { key: 'dark', label: 'Dark', icon: Moon },
] as const;

function Appearance() {
  const { theme, setTheme } = useTheme();
  return (
    <Section title="Appearance" desc="Kept on this device, so each of your devices can differ.">
      <Card className="p-1.5">
        <RadioGroup
          value={theme ?? 'system'}
          onValueChange={(next) => setTheme(String(next))}
          aria-label="Appearance"
          className="grid gap-0.5"
        >
          {THEMES.map(({ key, label, icon: Icon }) => (
            <label
              key={key}
              className="flex min-h-9 cursor-pointer items-center gap-3 rounded-lg px-2.5 text-base hover:bg-muted"
            >
              <RadioGroupItem value={key} aria-label={label} />
              <Icon className="size-4 text-muted-foreground" aria-hidden />
              <span>{label}</span>
            </label>
          ))}
        </RadioGroup>
      </Card>
    </Section>
  );
}

type Row = FunctionReturnType<typeof api.members.list>[number];

/** What a change to several returns (lib/many.ts). */
type Many = { done: number; skipped: { id: string; reason: string }[] };
/** Ticking rows of a list on this page: the ticked ones, and how a row is ticked (Shift for a range). */
type Ticks = { checked: ReadonlySet<string>; onCheck: (id: string, range: boolean) => void };

function Members() {
  const w = useWorkspace();
  const rows = useQuery(api.members.list, { workspaceId: w.workspace._id });
  const [editing, setEditing] = useState<Row | null>(null);
  const admin = isAdmin(w);
  const humans = rows?.filter((r) => r.member.kind === 'human') ?? [];
  const agents = rows?.filter((r) => isAgent(r.member)) ?? [];
  // An owner or admin ticks people and agents to change their role or remove them together (KOB-147); never
  // themselves, who leave from General.
  const { checked, toggle, clear } = useChecked();
  useEscapeClears(checked.size > 0, clear);
  const ticks = (list: Row[]): Ticks | undefined => {
    if (!admin) return undefined;
    const ids = list.filter((r) => r.member._id !== w.me._id).map((r) => r.member._id as string);
    return { checked, onCheck: (id, range) => toggle(ids, ids.indexOf(id), range) };
  };
  return (
    <>
      <Section
        title="People"
        desc={admin ? 'Change roles, and what each person can reach. Tick several to change them together.' : undefined}
      >
        <MemberList rows={humans} onEdit={admin ? setEditing : undefined} ticks={ticks(humans)} />
      </Section>
      <Section
        title="Agents"
        desc="Agents are members too: they can be mentioned, assigned issues and given access like anyone else."
      >
        {agents.length ? (
          <MemberList rows={agents} onEdit={admin ? setEditing : undefined} ticks={ticks(agents)} />
        ) : (
          <Card variant="padded" className="text-base text-muted-foreground">
            No agents yet.
          </Card>
        )}
      </Section>
      {admin && <MembersBar chosen={(rows ?? []).filter((r) => checked.has(r.member._id))} onClear={clear} />}
      {editing && <AccessDialog row={editing} onClose={() => setEditing(null)} />}
    </>
  );
}

/** A row's tick box, for a list on this page: the same box every list uses (SelectCheck). */
function Tick({ ticks, id, name }: { ticks: Ticks; id: string; name: string }) {
  return <SelectCheck name={name} checked={ticks.checked.has(id)} onCheck={(range) => ticks.onCheck(id, range)} />;
}

/** Role and Remove for the ticked people and agents (KOB-147). */
function MembersBar({ chosen, onClear }: { chosen: Row[]; onClear: () => void }) {
  const w = useWorkspace();
  const setRoleMany = useMutation(api.members.setRoleMany);
  const removeMany = useMutation(api.members.removeMany);
  const [busy, setBusy] = useState(false);
  // Which members the remove dialog is about, fixed when Remove is pressed.
  const [removing, setRemoving] = useState<{ rows: Row[]; open: boolean } | null>(null);
  const nameOf = (rows: Row[]) => (id: string) => rows.find((r) => r.member._id === id)?.member.name ?? 'one';
  const act = async (rows: Row[], change: () => Promise<Many>, title: (r: Many) => string) => {
    setBusy(true);
    try {
      const r = await change();
      manyToast(r, title(r), nameOf(rows));
      onClear();
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  const memberIds = chosen.map((r) => r.member._id);
  const roles = (
    [
      ['owner', 'Owner'],
      ['admin', 'Admin'],
      ['member', 'Member'],
      ['guest', 'Guest'],
    ] as const
  ).filter(([role]) => role !== 'owner' || w.me.role === 'owner');
  const names = removing?.rows.map((r) => r.member.name) ?? [];
  return (
    <>
      {chosen.length > 0 && (
        <SelectionDock count={chosen.length} label="Selected members" onClear={onClear}>
          <DropdownMenu>
            <DropdownMenuTrigger render={<Button size="sm" variant="ghost" disabled={busy} />}>
              <UserCog />
              Role
            </DropdownMenuTrigger>
            <DropdownMenuContent align="center" side="top">
              {roles.map(([role, label]) => (
                <DropdownMenuItem
                  key={role}
                  onClick={() =>
                    void act(
                      chosen,
                      () => setRoleMany({ workspaceId: w.workspace._id, memberIds, role }),
                      (r) => (r.done ? `${plural(r.done, 'member')} made ${label.toLowerCase()}` : 'No roles changed'),
                    )
                  }
                >
                  {label}
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
          <Button
            size="sm"
            variant="ghost"
            className="text-destructive"
            disabled={busy}
            aria-haspopup="dialog"
            onClick={() => setRemoving({ rows: chosen, open: true })}
          >
            <UserMinus />
            Remove
          </Button>
        </SelectionDock>
      )}
      <ConfirmDialog
        open={!!removing?.open}
        onOpenChange={(open) => !open && setRemoving((r) => r && { ...r, open: false })}
        title={`Remove ${names.length === 1 ? names[0] : plural(names.length, 'member')} from ${w.workspace.name}?`}
        description={`${names.slice(0, 5).join(', ')}${names.length > 5 ? ` and ${names.length - 5} more` : ''} lose access to ${w.workspace.name} and everything in it. Devices people connected are disconnected, and their agents leave too. What they wrote stays under their names. A person comes back only with a new room code.`}
        confirmLabel="Remove"
        destructive
        onConfirm={() =>
          removing &&
          act(
            removing.rows,
            () => removeMany({ workspaceId: w.workspace._id, memberIds: removing.rows.map((r) => r.member._id) }),
            (r) => (r.done ? `${plural(r.done, 'member')} removed` : 'Nobody removed'),
          )
        }
      />
    </>
  );
}

function MemberList({ rows, onEdit, ticks }: { rows: Row[]; onEdit?: (r: Row) => void; ticks?: Ticks }) {
  const w = useWorkspace();
  return (
    <Card
      render={<ul />}
      variant="list"
      className="animate-rise"
      data-selecting={(ticks && ticks.checked.size > 0) || undefined}
    >
      {rows.map((r) => {
        const ticked = !!ticks?.checked.has(r.member._id);
        return (
          <li
            key={r.member._id}
            data-select-row
            className={cn('member-list-row flex items-center gap-3 px-3 py-2.5', ticked && 'bg-accent')}
          >
            {ticks &&
              (r.member._id === w.me._id ? (
                <SelectCheckSpace />
              ) : (
                <Tick ticks={ticks} id={r.member._id} name={r.member.name} />
              ))}
            <Avatar name={r.member.name} url={r.avatarUrl} agent={r.member.kind === 'agent'} size={30} />
            <div className="min-w-0 flex-1">
              <p className="member-list-title truncate text-base font-medium">
                {r.member.name}
                {r.member._id === w.me._id && <span className="text-muted-foreground"> (you)</span>}
              </p>
              <p className="truncate text-xs text-muted-foreground">
                <span className="member-role-inline hidden capitalize">{r.member.role} · </span>
                {r.email ?? summarize(r, w)}
              </p>
            </div>
            {/* The role pill's fill is the selection's, so on a ticked row it takes the card's to stay a pill. */}
            <Badge className={cn('member-list-role capitalize', ticked && 'bg-card')}>{r.member.role}</Badge>
            {onEdit && !(r.member._id === w.me._id && (r.member.role === 'owner' || r.member.role === 'admin')) && (
              <Button
                variant="ghost"
                size="sm"
                aria-haspopup="dialog"
                onClick={() => onEdit(r)}
                aria-label={`Edit access for ${r.member.name}`}
              >
                Access
              </Button>
            )}
          </li>
        );
      })}
    </Card>
  );
}

function summarize(r: Row, w: ReturnType<typeof useWorkspace>) {
  if (r.member.role === 'owner' || r.member.role === 'admin') return 'Everything';
  if (r.workspaceKey) return `Workspace key · ${keyReach(r.workspaceKey, w)}`;
  if (!r.grants.length) return r.member.kind === 'agent' ? 'Agent' : '';
  return r.grants
    .map((g) =>
      g.projectId
        ? (w.projects.find((p) => p.project._id === g.projectId)?.project.name ?? 'A project')
        : 'Whole workspace',
    )
    .join(', ');
}

function AccessDialog({ row, onClose }: { row: Row; onClose: () => void }) {
  const w = useWorkspace();
  const setRole = useMutation(api.members.setRole);
  const setAccess = useMutation(api.members.setAccess);
  const [role, setRoleState] = useState(row.member.role);
  const [room, setRoom] = useState<string>('workspace');
  const grantFor = (r: string) => row.grants.find((g) => (r === 'workspace' ? !g.projectId : g.projectId === r));
  const [perms, setPerms] = useState<Perms | null>(grantFor('workspace')?.perms ?? null);
  const elevated = role === 'owner' || role === 'admin';
  const isAgent = row.member.kind === 'agent';
  const keys = useQuery(api.keys.list, isAgent ? { workspaceId: w.workspace._id } : 'skip');
  const deviceKey = keys?.find((k) => k.agents.includes(row.member.name));

  const pickRoom = (r: string) => {
    setRoom(r);
    setPerms(grantFor(r)?.perms ?? null);
  };
  const run = async (fn: () => Promise<unknown>, ok: string) => {
    try {
      await fn();
      toast.success(ok);
    } catch (e) {
      toast.error(errorText(e));
    }
  };
  const projectId = room === 'workspace' ? undefined : (room as Id<'projects'>);

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{row.member.name}</DialogTitle>
          <DialogDescription>
            {row.workspaceKey
              ? 'An agent on a workspace API key.'
              : isAgent
                ? 'Decide what this agent reaches in each room.'
                : 'Role sets the baseline. Access decides what they reach in each room.'}
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-6 py-2">
          {isAgent && deviceKey && (
            <p className="rounded-md bg-muted px-3 py-2 text-base text-muted-foreground">
              Never more than its device, {deviceKey.label}, allows: {describePerms(deviceKey.perms)}.
            </p>
          )}
          {row.workspaceKey && (
            <p className="rounded-md bg-muted px-3 py-2 text-base text-muted-foreground">
              Its workspace API key decides what it reaches: {keyReach(row.workspaceKey, w)}, until{' '}
              {keyDay(row.workspaceKey.expiresAt)}. To change that, an owner makes a new key under Devices.
            </p>
          )}
          <div className={isAgent ? 'hidden' : 'flex items-center justify-between gap-3'}>
            <Label htmlFor="member-role">Role</Label>
            {/* As wide as the Room select below, so the two start on one line. */}
            <div className="flex w-56 items-center gap-2">
              <OptionSelect
                id="member-role"
                aria-label="Role"
                className="min-w-0 flex-1"
                value={role}
                onChange={(v) => setRoleState(v as typeof role)}
                options={[
                  ...(w.me.role === 'owner' ? [{ value: 'owner', label: 'Owner' }] : []),
                  { value: 'admin', label: 'Admin' },
                  { value: 'member', label: 'Member' },
                  { value: 'guest', label: 'Guest' },
                ]}
                disabled={row.member.role === 'owner' && w.me.role !== 'owner'}
              />
              <Button
                variant="outline"
                size="sm"
                disabled={role === row.member.role}
                onClick={() => void run(() => setRole({ memberId: row.member._id, role }), 'Role changed')}
              >
                Save
              </Button>
            </div>
          </div>
          {role === 'guest' && grantFor('workspace') && (
            <p role="note" className="rounded-md bg-warning-bg px-3 py-2 text-base text-warning-fg">
              This guest still has access to the whole workspace, so they see every project as a member would. Pick
              Whole workspace below and remove it to keep them to their projects.
            </p>
          )}
          {row.workspaceKey ? null : elevated ? (
            <p className="rounded-md bg-muted px-3 py-2 text-base text-muted-foreground">
              Owners and admins can do everything, in every room.
            </p>
          ) : (
            <div className="space-y-4 border-t pt-5">
              <div className="flex items-center justify-between gap-3">
                <Label htmlFor="member-room">Room</Label>
                <OptionSelect
                  id="member-room"
                  aria-label="Room"
                  className="w-56"
                  value={room}
                  onChange={pickRoom}
                  options={[
                    { value: 'workspace', label: 'Whole workspace' },
                    ...w.projects.map((p) => ({ value: p.project._id, label: p.project.name })),
                  ]}
                />
              </div>
              {perms ? (
                <>
                  <PermsEditor idPrefix="member" value={perms} onChange={setPerms} />
                  <div className="flex justify-between gap-2">
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() =>
                        void run(async () => {
                          await setAccess({ memberId: row.member._id, projectId, perms: null });
                          setPerms(null);
                        }, 'Access removed')
                      }
                    >
                      Remove from this room
                    </Button>
                    <Button
                      size="sm"
                      onClick={() =>
                        void run(() => setAccess({ memberId: row.member._id, projectId, perms }), 'Access saved')
                      }
                    >
                      Save access
                    </Button>
                  </div>
                </>
              ) : (
                <div className="flex items-center justify-between gap-3">
                  <p className="text-base text-muted-foreground">No access to this room.</p>
                  <Button size="sm" variant="outline" onClick={() => setPerms(PRESETS[1].perms)}>
                    Give access
                  </Button>
                </div>
              )}
            </div>
          )}
        </div>
        <DialogFooter className="sm:justify-between">
          {row.member._id !== w.me._id ? <RemoveMember row={row} onRemoved={onClose} /> : <span />}
          <Button variant="ghost" onClick={onClose}>
            Close
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Removing someone cuts off their access at once, so it asks first, naming who and from what. */
function RemoveMember({ row, onRemoved }: { row: Row; onRemoved: () => void }) {
  const w = useWorkspace();
  const remove = useMutation(api.members.remove);
  const [asking, setAsking] = useState(false);
  const { name, kind } = row.member;
  return (
    <>
      <Button variant="destructive" aria-haspopup="dialog" onClick={() => setAsking(true)}>
        Remove from workspace
      </Button>
      <ConfirmDialog
        open={asking}
        onOpenChange={setAsking}
        title={`Remove ${name} from ${w.workspace.name}?`}
        description={
          kind === 'agent'
            ? `${name} loses access to ${w.workspace.name}. What it wrote stays under its name.`
            : `${name} loses access to ${w.workspace.name} and everything in it. Devices they connected to it are disconnected, and their agents leave too. What they wrote stays under their name. They can come back only with a new room code.`
        }
        confirmLabel="Remove"
        destructive
        onConfirm={async () => {
          await remove({ memberId: row.member._id });
          toast.success(`${name} removed`);
          onRemoved();
        }}
      />
    </>
  );
}

function Codes() {
  const w = useWorkspace();
  const codes = useQuery(api.rooms.listCodes, { workspaceId: w.workspace._id });
  const revoke = useMutation(api.rooms.revokeCode);
  const [invite, setInvite] = useState(false);
  const now = Date.now();
  return (
    <Section
      title="Room codes"
      desc="Anyone who enters a live code joins that room with its access. Revoke a code to close it; people already in stay in."
      action={
        <Button size="sm" aria-haspopup="dialog" onClick={() => setInvite(true)}>
          <Plus /> New code
        </Button>
      }
    >
      <Card className="animate-rise @container overflow-hidden">
        <Table>
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              <TableHead>Code</TableHead>
              <TableHead className="@max-xl:hidden">Room</TableHead>
              <TableHead className="@max-xl:hidden">Access</TableHead>
              <TableHead className="text-right @max-xl:hidden">Used</TableHead>
              <TableHead className="@max-xl:hidden">Expires</TableHead>
              <TableHead>
                <span className="sr-only">Revoke</span>
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {codes?.map((c) => {
              const dead =
                c.revoked ||
                (c.expiresAt !== undefined && c.expiresAt < now) ||
                (c.maxUses !== undefined && c.uses >= c.maxUses);
              const room = c.projectName ?? 'Whole workspace';
              const used = `${c.uses}${c.maxUses ? `/${c.maxUses}` : ''}`;
              const ends = c.revoked
                ? 'Revoked'
                : c.expiresAt
                  ? c.expiresAt < now
                    ? 'Expired'
                    : `Expires ${formatDistanceToNowStrict(c.expiresAt, { addSuffix: true })}`
                  : 'Never expires';
              return (
                <TableRow key={c._id} className={cn(dead && 'text-muted-foreground')}>
                  <TableCell className="py-2">
                    <code className="font-mono text-sm font-semibold tracking-widest">{c.display}</code>
                    {/* A narrow page has no room for the columns, so the row says them in one line. */}
                    <span className="block text-xs text-muted-foreground @xl:hidden">
                      {room} · {describePerms(c.perms)} · used {used} · {ends}
                    </span>
                  </TableCell>
                  <TableCell className="@max-xl:hidden">{room}</TableCell>
                  <TableCell className="text-muted-foreground @max-xl:hidden">{describePerms(c.perms)}</TableCell>
                  <TableCell className="text-right @max-xl:hidden">{used}</TableCell>
                  <TableCell className="whitespace-nowrap text-muted-foreground @max-xl:hidden">{ends}</TableCell>
                  <TableCell className="w-0 text-right">
                    {!dead && (
                      <Button
                        variant="ghost"
                        size="sm"
                        className="text-destructive"
                        aria-haspopup="dialog"
                        aria-label={rowAction('Revoke', `code ${c.display}`)}
                        onClick={() =>
                          void askThenRevoke(
                            `code ${c.display}`,
                            'Nobody can join with it any more. People already in stay in.',
                            () => revoke({ codeId: c._id }),
                            'Code revoked',
                          )
                        }
                      >
                        Revoke
                      </Button>
                    )}
                  </TableCell>
                </TableRow>
              );
            })}
            {codes && !codes.length && (
              <TableRow className="hover:bg-transparent">
                <TableCell colSpan={6} className="py-6 text-center text-muted-foreground">
                  No codes yet.
                </TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
      </Card>
      <InviteDialog open={invite} onOpenChange={setInvite} />
    </Section>
  );
}

function Exports() {
  const w = useWorkspace();
  const userId = w.me.userId;
  return (
    <>
      {isAdmin(w) && (
        <Section
          title="Export workspace"
          desc="A ZIP of this workspace: a JSON file for every table, Markdown for pages, issues and channels, and the attached files. It holds what you can open in the app and no keys or other secrets. Your browser builds the file; nothing is kept on our servers."
        >
          <Card variant="padded">
            <ExportCard target={{ scope: 'workspace', workspaceId: w.workspace._id }} action="Export workspace" />
          </Card>
        </Section>
      )}
      {userId && (
        <Section
          title="Export my data"
          desc="A ZIP of your profile, your places in workspaces, your History, and the messages and comments you wrote where you can still read them."
        >
          <Card variant="padded">
            <ExportCard target={{ scope: 'personal', userId }} action="Export my data" />
          </Card>
        </Section>
      )}
      <Section
        title="Import a workspace export"
        desc="Make a new workspace from a ZIP that Export workspace made, here or on another computer. You become its owner. Everyone else comes in as a former member, and keys, codes, connections and other secrets stay out."
      >
        <Card variant="padded">
          <ImportCard />
        </Card>
      </Section>
    </>
  );
}

/** What a workspace API key lets its agent do, and where: "read only in Vale, Launch". */
function keyReach(k: { level: 'read' | 'write'; projects: Id<'projects'>[] }, w: ReturnType<typeof useWorkspace>) {
  const names = k.projects.map((id) => w.projects.find((p) => p.project._id === id)?.project.name).filter(Boolean);
  return `${k.level === 'read' ? 'read only' : 'read and write'} in ${names.length ? names.join(', ') : 'no project left'}`;
}

function describePerms(p: Perms) {
  const key = presetOf(p);
  if (key !== 'custom') return PRESETS.find((x) => x.key === key)!.label;
  return (Object.keys(p) as (keyof Perms)[]).map((f) => `${FEATURE_LABELS[f]}: ${LEVEL_LABELS[p[f]]}`).join(', ');
}

/** Device keys, and for an owner workspace API keys, ticked together to revoke several at once (KOB-147). */
function Keys() {
  const w = useWorkspace();
  const devices = useQuery(api.keys.list, { workspaceId: w.workspace._id });
  const owner = w.me.role === 'owner';
  const scoped = useQuery(api.keys.workspaceKeys, owner ? { workspaceId: w.workspace._id } : 'skip');
  const { checked, toggle, clear } = useChecked();
  useEscapeClears(checked.size > 0, clear);
  const ticks = (live: string[]): Ticks => ({ checked, onCheck: (id, range) => toggle(live, live.indexOf(id), range) });
  const named = [
    ...(devices ?? []).map((k) => ({ id: k._id, name: k.label, live: !k.revoked })),
    ...(scoped ?? []).map((k) => ({ id: k._id, name: k.name, live: !k.revoked })),
  ];
  return (
    <>
      <AgentKeys keys={devices} ticks={ticks((devices ?? []).filter((k) => !k.revoked).map((k) => k._id))} />
      {owner && (
        <WorkspaceKeys keys={scoped} ticks={ticks((scoped ?? []).filter((k) => !k.revoked).map((k) => k._id))} />
      )}
      <KeysBar chosen={named.filter((k) => k.live && checked.has(k.id))} onClear={clear} />
    </>
  );
}

/** Revoke for the ticked keys (KOB-147), after one confirm. */
function KeysBar({ chosen, onClear }: { chosen: { id: string; name: string }[]; onClear: () => void }) {
  const w = useWorkspace();
  const revokeMany = useMutation(api.keys.revokeMany);
  // Which keys the dialog is about, fixed when Revoke is pressed.
  const [revoking, setRevoking] = useState<{ keys: { id: string; name: string }[]; open: boolean } | null>(null);
  const names = revoking?.keys.map((k) => k.name) ?? [];
  return (
    <>
      {chosen.length > 0 && (
        <SelectionDock count={chosen.length} label="Selected keys" onClear={onClear}>
          <Button
            size="sm"
            variant="ghost"
            className="text-destructive"
            aria-haspopup="dialog"
            onClick={() => setRevoking({ keys: chosen, open: true })}
          >
            <KeyRound />
            Revoke
          </Button>
        </SelectionDock>
      )}
      <ConfirmDialog
        open={!!revoking?.open}
        onOpenChange={(open) => !open && setRevoking((r) => r && { ...r, open: false })}
        title={`Revoke ${names.length === 1 ? names[0] : plural(names.length, 'key')}?`}
        description={revokeText(names)}
        confirmLabel="Revoke"
        destructive
        onConfirm={async () => {
          if (!revoking) return;
          try {
            const r = await revokeMany({
              workspaceId: w.workspace._id,
              keyIds: revoking.keys.map((k) => k.id as Id<'apiKeys'>),
            });
            manyToast(
              r,
              r.done ? `${plural(r.done, 'key')} revoked` : 'No keys revoked',
              (id) => revoking.keys.find((k) => k.id === id)?.name ?? 'one',
            );
            onClear();
          } catch (e) {
            toast.error(errorText(e));
          }
        }}
      />
    </>
  );
}

/** What revoking keys does, said before it happens, the same for one key in its row and for several ticked. */
function revokeText(names: string[]) {
  const one = names.length === 1;
  const them = one ? 'it' : 'them';
  return `${names.slice(0, 5).join(', ')}${names.length > 5 ? ` and ${names.length - 5} more` : ''} ${one ? 'stops' : 'stop'} working at once: every agent on ${them} is cut off, and runs waiting for ${them} end. This can’t be undone; a device connects again with a new key.`;
}

/** Revoking a code or a key cannot be undone, so its row asks first, as the bulk Revoke does. */
async function askThenRevoke(name: string, description: string, revoke: () => Promise<unknown>, done: string) {
  if (!(await confirmAction({ title: `Revoke ${name}?`, description, confirmLabel: 'Revoke', destructive: true })))
    return;
  try {
    await revoke();
    toast.success(done);
  } catch (e) {
    toast.error(errorText(e));
  }
}

/** A key row's Revoke: asks, then revokes that one key. */
function RevokeKey({ name, onRevoke }: { name: string; onRevoke: () => Promise<unknown> }) {
  return (
    <Button
      variant="ghost"
      size="sm"
      className="text-destructive"
      aria-haspopup="dialog"
      aria-label={rowAction('Revoke', name)}
      onClick={() => void askThenRevoke(name, revokeText([name]), onRevoke, 'Key revoked')}
    >
      Revoke
    </Button>
  );
}

/** The tick box column of a keys table: empty for a revoked key, which has nothing left to do. */
function TickCell({ ticks, id, name, live }: { ticks: Ticks; id: string; name: string; live: boolean }) {
  return (
    <TableCell className="w-0 pr-0">
      {live ? <Tick ticks={ticks} id={id} name={name} /> : <SelectCheckSpace />}
    </TableCell>
  );
}

/** A key's name and the last characters of its secret, the way a person tells two keys apart. */
function KeyName({ name, hint }: { name: string; hint: string }) {
  return (
    <span className="block font-medium">
      {name} <span className="font-mono text-xs font-normal text-muted-foreground">…{hint}</span>
    </span>
  );
}

function AgentKeys({ keys, ticks }: { keys: FunctionReturnType<typeof api.keys.list> | undefined; ticks: Ticks }) {
  const revoke = useMutation(api.keys.revoke);
  return (
    <Section
      title="Device keys"
      desc="Each device's agents use its key. Revoking one cuts every agent on that device off at once."
    >
      <Card className="animate-rise @container overflow-hidden" data-selecting={ticks.checked.size > 0 || undefined}>
        <Table>
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              <TableHead className="w-0 pr-0">
                <span className="sr-only">Select</span>
              </TableHead>
              <TableHead>Device</TableHead>
              <TableHead className="@max-xl:hidden">Last used</TableHead>
              <TableHead className="@max-xl:hidden">Agents</TableHead>
              <TableHead>
                <span className="sr-only">Revoke</span>
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {keys?.map((k) => {
              const used = k.revoked
                ? 'Revoked'
                : k.lastUsedAt
                  ? `Used ${formatDistanceToNowStrict(k.lastUsedAt, { addSuffix: true })}`
                  : 'Never used';
              return (
                <TableRow
                  key={k._id}
                  data-select-row
                  data-state={ticks.checked.has(k._id) ? 'selected' : undefined}
                  className={cn(k.revoked && 'text-muted-foreground')}
                >
                  <TickCell ticks={ticks} id={k._id} name={k.label} live={!k.revoked} />
                  <TableCell className="py-2">
                    <KeyName name={k.label} hint={k.hint} />
                    <span className="block text-xs text-muted-foreground @xl:hidden">
                      {used}
                      {k.agents.length ? ` · ${k.agents.join(', ')}` : ''}
                    </span>
                  </TableCell>
                  <TableCell className="whitespace-nowrap text-muted-foreground @max-xl:hidden">{used}</TableCell>
                  <TableCell className="font-mono text-xs text-muted-foreground @max-xl:hidden">
                    {k.agents.join(', ')}
                  </TableCell>
                  <TableCell className="w-0 text-right">
                    {!k.revoked && <RevokeKey name={k.label} onRevoke={() => revoke({ keyId: k._id })} />}
                  </TableCell>
                </TableRow>
              );
            })}
            {keys && !keys.length && (
              <TableRow className="hover:bg-transparent">
                <TableCell colSpan={5} className="py-6 text-center text-muted-foreground">
                  No device keys. Agents → Connect a device makes one.
                </TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
      </Card>
    </Section>
  );
}

/** Keys for an agent that runs off any device, such as a bot or a script (KOB-144). Owners only. */
function WorkspaceKeys({
  keys,
  ticks,
}: {
  keys: FunctionReturnType<typeof api.keys.workspaceKeys> | undefined;
  ticks: Ticks;
}) {
  const revoke = useMutation(api.keys.revoke);
  const [making, setMaking] = useState(false);
  const now = Date.now();
  return (
    <Section
      title="Workspace API keys"
      desc="A key for one agent that runs off any device, such as a bot or a script. It reaches only the projects you choose, read only or read and write, and stops on the day it expires, a year at most. It makes no owner's decisions and starts no runs."
      action={
        <Button size="sm" aria-haspopup="dialog" onClick={() => setMaking(true)}>
          <Plus /> New key
        </Button>
      }
    >
      <Card className="animate-rise @container overflow-hidden" data-selecting={ticks.checked.size > 0 || undefined}>
        <Table>
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              <TableHead className="w-0 pr-0">
                <span className="sr-only">Select</span>
              </TableHead>
              <TableHead>Agent</TableHead>
              <TableHead className="@max-xl:hidden">Access</TableHead>
              <TableHead className="@max-xl:hidden">Expires</TableHead>
              <TableHead className="@max-xl:hidden">Last used</TableHead>
              <TableHead>
                <span className="sr-only">Revoke</span>
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {keys?.map((k) => {
              const expired = k.expiresAt <= now;
              const reach = `${k.level === 'read' ? 'Read only' : 'Read and write'} in ${k.projects.map((p) => p.name).join(', ') || 'no project left'}`;
              const ends = k.revoked ? 'Revoked' : `${expired ? 'Expired' : 'Expires'} on ${keyDay(k.expiresAt)}`;
              const used = k.lastUsedAt
                ? `Used ${formatDistanceToNowStrict(k.lastUsedAt, { addSuffix: true })}`
                : 'Never used';
              return (
                <TableRow
                  key={k._id}
                  data-select-row
                  data-state={ticks.checked.has(k._id) ? 'selected' : undefined}
                  className={cn((k.revoked || expired) && 'text-muted-foreground')}
                >
                  <TickCell ticks={ticks} id={k._id} name={k.name} live={!k.revoked} />
                  <TableCell className="py-2">
                    <KeyName name={k.name} hint={k.hint} />
                    <span className="block text-xs text-muted-foreground @xl:hidden">{reach}</span>
                    <span className="block text-xs text-muted-foreground @xl:hidden">
                      {ends} · {used}
                    </span>
                  </TableCell>
                  <TableCell className="@max-xl:hidden">{reach}</TableCell>
                  <TableCell className="whitespace-nowrap text-muted-foreground @max-xl:hidden">{ends}</TableCell>
                  <TableCell className="whitespace-nowrap text-muted-foreground @max-xl:hidden">{used}</TableCell>
                  <TableCell className="w-0 text-right">
                    {!k.revoked && <RevokeKey name={k.name} onRevoke={() => revoke({ keyId: k._id })} />}
                  </TableCell>
                </TableRow>
              );
            })}
            {keys && !keys.length && (
              <TableRow className="hover:bg-transparent">
                <TableCell colSpan={6} className="py-6 text-center text-muted-foreground">
                  No workspace API keys.
                </TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
      </Card>
      {making && <NewWorkspaceKey onClose={() => setMaking(false)} />}
    </Section>
  );
}

/** Make a workspace API key, then show it once. */
function NewWorkspaceKey({ onClose }: { onClose: () => void }) {
  const w = useWorkspace();
  const create = useMutation(api.keys.createWorkspaceKey);
  const projects = w.projects.filter((p) => p.project.status !== 'archived');
  const [name, setName] = useState('');
  const [picked, setPicked] = useState<Set<Id<'projects'>>>(new Set());
  const [level, setLevel] = useState<'read' | 'write'>('read');
  const [days, setDays] = useState('30');
  const [busy, setBusy] = useState(false);
  const [made, setMade] = useState<{ key: string; name: string; until: number } | null>(null);
  const ready = !!name.trim() && picked.size > 0 && !busy;

  const make = async () => {
    setBusy(true);
    try {
      const n = Number(days);
      const { key } = await create({
        workspaceId: w.workspace._id,
        name: name.trim(),
        projectIds: [...picked],
        level,
        days: n,
      });
      setMade({ key, name: name.trim(), until: Date.now() + n * KEY_DAY });
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{made ? `Key for ${made.name}` : 'New workspace API key'}</DialogTitle>
          <DialogDescription>
            {made
              ? `Copy it now: it is shown once. It works until ${keyDay(made.until)}.`
              : 'For one agent that runs off any device. It reaches only what you choose here.'}
          </DialogDescription>
        </DialogHeader>
        {made ? (
          <div className="flex items-center gap-2 py-2">
            <Input
              readOnly
              value={made.key}
              aria-label="The new key"
              className="font-mono text-sm"
              onFocus={(e) => e.currentTarget.select()}
            />
            <Button
              variant="outline"
              size="sm"
              onClick={() =>
                void navigator.clipboard.writeText(made.key).then(
                  () => toast.success('Key copied'),
                  () => toast.error('Copy it by hand'),
                )
              }
            >
              <Copy /> Copy
            </Button>
          </div>
        ) : (
          <div className="space-y-5 py-2">
            <div className="space-y-2">
              <Label htmlFor="key-name">Agent name</Label>
              <Input
                id="key-name"
                value={name}
                maxLength={60}
                placeholder="release-bot"
                onChange={(e) => setName(e.target.value)}
              />
            </div>
            <fieldset className="space-y-1">
              <legend className="mb-1 text-base font-medium">Projects</legend>
              <ul className="-mx-1 max-h-56 overflow-y-auto">
                {projects.map(({ project: p }) => (
                  <li key={p._id}>
                    <label className="flex min-h-10 cursor-pointer items-center gap-3 rounded-lg px-2 hover:bg-muted/60">
                      <Checkbox
                        checked={picked.has(p._id)}
                        onCheckedChange={(on) => {
                          const next = new Set(picked);
                          if (on) next.add(p._id);
                          else next.delete(p._id);
                          setPicked(next);
                        }}
                        aria-label={p.name}
                      />
                      <span className="min-w-0 flex-1 truncate text-base">{p.name}</span>
                    </label>
                  </li>
                ))}
              </ul>
            </fieldset>
            <fieldset>
              <legend className="mb-2 text-base font-medium">Access</legend>
              <RadioGroup value={level} onValueChange={(v) => setLevel(v as 'read' | 'write')} className="gap-2">
                <label className="flex items-center gap-3 text-base">
                  <RadioGroupItem value="read" /> Read only
                </label>
                <label className="flex items-center gap-3 text-base">
                  <RadioGroupItem value="write" /> Read and write
                </label>
              </RadioGroup>
            </fieldset>
            <div className="flex items-center justify-between gap-3">
              <Label htmlFor="key-days">Expires after</Label>
              <OptionSelect
                id="key-days"
                aria-label="Expires after"
                className="w-40"
                value={days}
                onChange={setDays}
                options={KEY_DAYS.map((d) => ({ value: String(d), label: d === 365 ? '1 year' : `${d} days` }))}
              />
            </div>
          </div>
        )}
        <DialogFooter>
          {made ? (
            <Button onClick={onClose}>Done</Button>
          ) : (
            <>
              <Button variant="ghost" onClick={onClose}>
                Cancel
              </Button>
              <Button disabled={!ready} onClick={() => void make()}>
                Make key
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

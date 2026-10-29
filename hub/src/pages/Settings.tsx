import { useLayoutEffect, useRef, useState } from 'react';
import { useMutation, useQuery } from 'convex/react';
import { NavLink, useNavigate, useParams } from 'react-router';
import { formatDistanceToNowStrict } from 'date-fns';
import { Monitor, Moon, Plus, Sun } from 'lucide-react';
import { toast } from 'sonner';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import type { FunctionReturnType } from 'convex/server';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Badge } from '@/components/ui/badge';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import { NativeSelect } from '@/components/NativeSelect';
import { PageHeader } from '@/shell/PageHeader';
import { Avatar } from '@/shell/Avatar';
import { InviteDialog } from '@/shell/InviteDialog';
import { PermsEditor } from '@/shell/PermsEditor';
import { ConfirmDialog } from '@/databases/Confirm';
import { FEATURE_LABELS, LEVEL_LABELS, PRESETS, presetOf, type Perms } from '@/shell/access';
import { isAdmin, useWorkspace } from '@/shell/workspace';
import { ExportCard } from '@/export/ExportCard';
import { SettingsArchive } from '@/pages/SettingsArchive';
import { WorkspaceRules } from '@/rules/WorkingRules';
import { DeleteAccount, DeleteWorkspace } from '@/pages/SettingsDeletion';
import { errorText } from '@/lib/errors';
import { useTheme } from '@/lib/theme';
import { cn } from '@/lib/utils';
import { rowAction } from '@/lib/labels';
import { reveal } from '@/lib/reveal';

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
    // 16px is the bar's scroll-px-4.
    const show = () => reveal(link, 16);
    show();
    const observer = new ResizeObserver(show);
    observer.observe(nav);
    observer.observe(link);
    return () => observer.disconnect();
  }, [tab]);
  return (
    <>
      <PageHeader trail={[{ label: w.workspace.name, to: `/w/${w.workspace._id}/inbox` }, { label: 'Settings' }]} />
      <div className="mx-auto flex w-full max-w-5xl flex-col gap-6 px-4 py-6 md:flex-row">
        <nav aria-label="Settings sections" className="-mx-4 flex shrink-0 gap-1 overflow-x-auto scroll-px-4 px-4 [scrollbar-width:none] md:mx-0 md:w-48 md:flex-col md:overflow-visible md:px-0">
          {TABS.filter((t) => !t.admin || isAdmin(w)).map((t) => (
            <NavLink
              key={t.key}
              ref={t.key === tab ? activeTab : undefined}
              to={t.key === 'general' ? base : `${base}/${t.key}`}
              end
              className={({ isActive }) =>
                cn('inline-flex shrink-0 items-center rounded-md px-3 py-1.5 text-base whitespace-nowrap hover:bg-muted', (isActive || (t.key === 'general' && tab === 'general')) && 'bg-muted font-medium')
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
          {tab === 'agents' && isAdmin(w) && <AgentKeys />}
          {tab === 'archive' && isAdmin(w) && <SettingsArchive />}
          {tab === 'export' && <Exports />}
        </section>
      </div>
    </>
  );
}

function Section({ title, children, desc }: { title: string; desc?: string; children: React.ReactNode }) {
  return (
    <div className="mb-10">
      <h2 className="text-md font-semibold">{title}</h2>
      {desc && <p className="mt-1 text-base text-muted-foreground">{desc}</p>}
      <div className="mt-4">{children}</div>
    </div>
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
        <form className="flex max-w-md gap-2" onSubmit={(e) => { e.preventDefault(); void save(() => rename({ name: myName })); }}>
          <Label htmlFor="my-name" className="sr-only">Your name</Label>
          <Input id="my-name" value={myName} onChange={(e) => setMyName(e.target.value)} />
          <Button type="submit" variant="outline" disabled={!myName.trim() || myName === w.me.name}>Save</Button>
        </form>
      </Section>
      <Appearance />
      {isAdmin(w) && (
        <Section title="Workspace name">
          <form className="flex max-w-md gap-2" onSubmit={(e) => { e.preventDefault(); void save(() => update({ workspaceId: w.workspace._id, name })); }}>
            <Label htmlFor="ws-name" className="sr-only">Workspace name</Label>
            <Input id="ws-name" value={name} onChange={(e) => setName(e.target.value)} />
            <Button type="submit" variant="outline" disabled={!name.trim() || name === w.workspace.name}>Save</Button>
          </form>
        </Section>
      )}
      <LeaveWorkspace />
      <DeleteWorkspace />
      <DeleteAccount />
    </>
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
      <RadioGroup value={theme ?? 'system'} onValueChange={(next) => setTheme(String(next))} aria-label="Appearance" className="grid max-w-md gap-1">
        {THEMES.map(({ key, label, icon: Icon }) => (
          <label key={key} className="flex min-h-10 cursor-pointer items-center gap-3 rounded-lg px-2 hover:bg-muted/60">
            <RadioGroupItem value={key} aria-label={label} />
            <Icon className="size-4 text-muted-foreground" aria-hidden />
            <span>{label}</span>
          </label>
        ))}
      </RadioGroup>
    </Section>
  );
}

type Row = FunctionReturnType<typeof api.members.list>[number];

function Members() {
  const w = useWorkspace();
  const rows = useQuery(api.members.list, { workspaceId: w.workspace._id });
  const [editing, setEditing] = useState<Row | null>(null);
  const admin = isAdmin(w);
  const humans = rows?.filter((r) => r.member.kind === 'human') ?? [];
  const agents = rows?.filter((r) => r.member.kind === 'agent') ?? [];
  return (
    <>
      <Section title="People" desc={admin ? 'Change roles, and what each person can reach.' : undefined}>
        <MemberList rows={humans} onEdit={admin ? setEditing : undefined} />
      </Section>
      <Section title="Agents" desc="Agents are members too: they can be mentioned, assigned issues and given access like anyone else.">
        {agents.length ? <MemberList rows={agents} onEdit={admin ? setEditing : undefined} /> : <p className="text-base text-muted-foreground">No agents yet.</p>}
      </Section>
      {editing && <AccessDialog row={editing} onClose={() => setEditing(null)} />}
    </>
  );
}

function MemberList({ rows, onEdit }: { rows: Row[]; onEdit?: (r: Row) => void }) {
  const w = useWorkspace();
  return (
    <ul className="animate-rise divide-y divide-border/70 overflow-hidden rounded-xl bg-card shadow-raised">
      {rows.map((r) => (
        <li key={r.member._id} className="member-list-row flex items-center gap-3 px-3 py-2.5">
          <Avatar name={r.member.name} url={r.avatarUrl} agent={r.member.kind === 'agent'} size={30} />
          <div className="min-w-0 flex-1">
            <p className="member-list-title truncate text-base font-medium">
              {r.member.name}
              {r.member._id === w.me._id && <span className="text-muted-foreground"> (you)</span>}
            </p>
            <p className="truncate text-xs text-muted-foreground"><span className="member-role-inline hidden capitalize">{r.member.role} · </span>{r.email ?? summarize(r, w)}</p>
          </div>
          <Badge className="member-list-role capitalize">{r.member.role}</Badge>
          {onEdit && !(r.member._id === w.me._id && (r.member.role === 'owner' || r.member.role === 'admin')) && (
            <Button variant="ghost" size="sm" aria-haspopup="dialog" onClick={() => onEdit(r)} aria-label={`Edit access for ${r.member.name}`}>
              Access
            </Button>
          )}
        </li>
      ))}
    </ul>
  );
}

function summarize(r: Row, w: ReturnType<typeof useWorkspace>) {
  if (r.member.role === 'owner' || r.member.role === 'admin') return 'Everything';
  if (!r.grants.length) return r.member.kind === 'agent' ? 'Agent' : '';
  return r.grants
    .map((g) => (g.projectId ? w.projects.find((p) => p.project._id === g.projectId)?.project.name ?? 'A project' : 'Whole workspace'))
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
            {isAgent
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
          <div className={isAgent ? 'hidden' : 'flex items-center justify-between gap-3'}>
            <Label htmlFor="member-role">Role</Label>
            <div className="flex items-center gap-2">
              <NativeSelect
                id="member-role"
                className="w-40"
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
          {elevated ? (
            <p className="rounded-md bg-muted px-3 py-2 text-base text-muted-foreground">Owners and admins can do everything, in every room.</p>
          ) : (
            <div className="space-y-4 rounded-xl bg-card p-4 shadow-raised">
              <div className="flex items-center justify-between gap-3">
                <Label htmlFor="member-room">Room</Label>
                <NativeSelect
                  id="member-room"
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
                    <Button variant="ghost" size="sm" onClick={() => void run(async () => { await setAccess({ memberId: row.member._id, projectId, perms: null }); setPerms(null); }, 'Access removed')}>
                      Remove from this room
                    </Button>
                    <Button size="sm" onClick={() => void run(() => setAccess({ memberId: row.member._id, projectId, perms }), 'Access saved')}>
                      Save access
                    </Button>
                  </div>
                </>
              ) : (
                <div className="flex items-center justify-between gap-3">
                  <p className="text-base text-muted-foreground">No access to this room.</p>
                  <Button size="sm" variant="outline" onClick={() => setPerms(PRESETS[1].perms)}>Give access</Button>
                </div>
              )}
            </div>
          )}
        </div>
        <DialogFooter className="sm:justify-between">
          {row.member._id !== w.me._id ? (
            <RemoveMember row={row} onRemoved={onClose} />
          ) : <span />}
          <Button variant="ghost" onClick={onClose}>Close</Button>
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
    <Section title="Room codes" desc="Anyone who enters a live code joins that room with its access. Revoke a code to close it; people already in stay in.">
      <Button size="sm" aria-haspopup="dialog" onClick={() => setInvite(true)}>
        <Plus /> New code
      </Button>
      <ul className="animate-rise mt-4 divide-y divide-border/70 overflow-hidden rounded-xl bg-card shadow-raised">
        {codes?.map((c) => {
          const dead = c.revoked || (c.expiresAt !== undefined && c.expiresAt < now) || (c.maxUses !== undefined && c.uses >= c.maxUses);
          return (
            <li key={c._id} className={cn('flex flex-wrap items-center gap-3 px-3 py-2.5', dead && 'opacity-60')}>
              <code className="font-mono text-base font-semibold tracking-widest">{c.display}</code>
              <span className="min-w-0 flex-1 text-base">
                {c.projectName ?? 'Whole workspace'}
                <span className="text-muted-foreground"> · {describePerms(c.perms)} · used {c.uses}{c.maxUses ? `/${c.maxUses}` : ''}</span>
                <span className="block text-xs text-muted-foreground">
                  {c.revoked ? 'Revoked' : c.expiresAt ? (c.expiresAt < now ? 'Expired' : `Expires ${formatDistanceToNowStrict(c.expiresAt, { addSuffix: true })}`) : 'Never expires'}
                </span>
              </span>
              {!dead && (
                <Button variant="ghost" size="sm" aria-label={rowAction('Revoke', `code ${c.display}`)} onClick={() => void revoke({ codeId: c._id }).then(() => toast.success('Code revoked'), (e) => toast.error(errorText(e)))}>
                  Revoke
                </Button>
              )}
            </li>
          );
        })}
        {codes && !codes.length && <li className="px-3 py-6 text-center text-base text-muted-foreground">No codes yet.</li>}
      </ul>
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
          <ExportCard target={{ scope: 'workspace', workspaceId: w.workspace._id }} action="Export workspace" />
        </Section>
      )}
      {userId && (
        <Section
          title="Export my data"
          desc="A ZIP of your profile, your places in workspaces, your History, and the messages and comments you wrote where you can still read them."
        >
          <ExportCard target={{ scope: 'personal', userId }} action="Export my data" />
        </Section>
      )}
    </>
  );
}

function describePerms(p: Perms) {
  const key = presetOf(p);
  if (key !== 'custom') return PRESETS.find((x) => x.key === key)!.label;
  return (Object.keys(p) as (keyof Perms)[]).map((f) => `${FEATURE_LABELS[f]}: ${LEVEL_LABELS[p[f]]}`).join(', ');
}

function AgentKeys() {
  const w = useWorkspace();
  const keys = useQuery(api.keys.list, { workspaceId: w.workspace._id });
  const revoke = useMutation(api.keys.revoke);
  return (
    <>
      <Section title="Device keys" desc="Each device's agents use its key. Revoking one cuts every agent on that device off at once.">
        <ul className="animate-rise divide-y divide-border/70 overflow-hidden rounded-xl bg-card shadow-raised">
          {keys?.map((k) => (
            <li key={k._id} className={cn('device-list-row flex flex-wrap items-center gap-3 px-3 py-2.5', k.revoked && 'opacity-60')}>
              <span className="min-w-0 flex-1">
                <span className="block text-base font-medium">{k.label} <span className="font-mono text-xs text-muted-foreground">…{k.hint}</span></span>
                <span className="block text-xs text-muted-foreground">
                  {k.revoked ? 'Revoked' : k.lastUsedAt ? `Used ${formatDistanceToNowStrict(k.lastUsedAt, { addSuffix: true })}` : 'Never used'}
                  {k.agents.length ? ` · ${k.agents.join(', ')}` : ''}
                </span>
              </span>
              {!k.revoked && (
                <Button variant="ghost" size="sm" aria-label={rowAction('Revoke', k.label)} onClick={() => void revoke({ keyId: k._id }).then(() => toast.success('Key revoked'), (e) => toast.error(errorText(e)))}>
                  Revoke
                </Button>
              )}
            </li>
          ))}
          {keys && !keys.length && <li className="px-3 py-6 text-center text-base text-muted-foreground">No device keys. Agents → Connect a device makes one.</li>}
        </ul>
      </Section>
    </>
  );
}

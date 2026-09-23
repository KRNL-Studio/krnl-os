import { useState } from 'react';
import { useMutation, useQuery } from 'convex/react';
import { NavLink, useParams } from 'react-router';
import { formatDistanceToNowStrict } from 'date-fns';
import { Plus } from 'lucide-react';
import { toast } from 'sonner';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import type { FunctionReturnType } from 'convex/server';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Badge } from '@/components/ui/badge';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { NativeSelect } from '@/components/NativeSelect';
import { PageHeader } from '@/shell/PageHeader';
import { Avatar } from '@/shell/Avatar';
import { InviteDialog } from '@/shell/InviteDialog';
import { PermsEditor } from '@/shell/PermsEditor';
import { FEATURE_LABELS, LEVEL_LABELS, PRESETS, presetOf, type Perms } from '@/shell/access';
import { isAdmin, useWorkspace } from '@/shell/workspace';
import { errorText } from '@/lib/errors';
import { cn } from '@/lib/utils';

const TABS = [
  { key: 'general', label: 'General' },
  { key: 'members', label: 'Members & access' },
  { key: 'codes', label: 'Room codes', admin: true },
  { key: 'agents', label: 'Agents & keys', admin: true },
];

export function Settings() {
  const { tab = 'general' } = useParams();
  const w = useWorkspace();
  const base = `/w/${w.workspace._id}/settings`;
  return (
    <>
      <PageHeader title="Settings" />
      <div className="mx-auto flex w-full max-w-5xl flex-col gap-6 px-4 py-6 md:flex-row">
        <nav aria-label="Settings sections" className="flex shrink-0 gap-1 md:w-48 md:flex-col">
          {TABS.filter((t) => !t.admin || isAdmin(w)).map((t) => (
            <NavLink
              key={t.key}
              to={t.key === 'general' ? base : `${base}/${t.key}`}
              end
              className={({ isActive }) =>
                cn('rounded-md px-3 py-1.5 text-sm hover:bg-muted', (isActive || (t.key === 'general' && tab === 'general')) && 'bg-muted font-medium')
              }
            >
              {t.label}
            </NavLink>
          ))}
        </nav>
        <section className="min-w-0 flex-1">
          {tab === 'general' && <General />}
          {tab === 'members' && <Members />}
          {tab === 'codes' && isAdmin(w) && <Codes />}
          {tab === 'agents' && isAdmin(w) && <AgentKeys />}
        </section>
      </div>
    </>
  );
}

function Section({ title, children, desc }: { title: string; desc?: string; children: React.ReactNode }) {
  return (
    <div className="mb-10">
      <h2 className="text-base font-semibold">{title}</h2>
      {desc && <p className="mt-1 text-sm text-muted-foreground">{desc}</p>}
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
      {isAdmin(w) && (
        <Section title="Workspace name">
          <form className="flex max-w-md gap-2" onSubmit={(e) => { e.preventDefault(); void save(() => update({ workspaceId: w.workspace._id, name })); }}>
            <Label htmlFor="ws-name" className="sr-only">Workspace name</Label>
            <Input id="ws-name" value={name} onChange={(e) => setName(e.target.value)} />
            <Button type="submit" variant="outline" disabled={!name.trim() || name === w.workspace.name}>Save</Button>
          </form>
        </Section>
      )}
    </>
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
        {agents.length ? <MemberList rows={agents} onEdit={admin ? setEditing : undefined} /> : <p className="text-sm text-muted-foreground">No agents yet.</p>}
      </Section>
      {editing && <AccessDialog row={editing} onClose={() => setEditing(null)} />}
    </>
  );
}

function MemberList({ rows, onEdit }: { rows: Row[]; onEdit?: (r: Row) => void }) {
  const w = useWorkspace();
  return (
    <ul className="divide-y rounded-lg border">
      {rows.map((r) => (
        <li key={r.member._id} className="flex items-center gap-3 px-3 py-2.5">
          <Avatar name={r.member.name} url={r.avatarUrl} agent={r.member.kind === 'agent'} size={30} />
          <div className="min-w-0 flex-1">
            <p className="truncate text-sm font-medium">
              {r.member.name}
              {r.member._id === w.me._id && <span className="text-muted-foreground"> (you)</span>}
            </p>
            <p className="truncate text-xs text-muted-foreground">{r.email ?? summarize(r, w)}</p>
          </div>
          <Badge variant="secondary" className="capitalize">{r.member.role}</Badge>
          {onEdit && (
            <Button variant="ghost" size="sm" onClick={() => onEdit(r)} aria-label={`Edit access for ${r.member.name}`}>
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
  const remove = useMutation(api.members.remove);
  const [role, setRoleState] = useState(row.member.role);
  const [room, setRoom] = useState<string>('workspace');
  const grantFor = (r: string) => row.grants.find((g) => (r === 'workspace' ? !g.projectId : g.projectId === r));
  const [perms, setPerms] = useState<Perms | null>(grantFor('workspace')?.perms ?? null);
  const elevated = role === 'owner' || role === 'admin';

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
          <DialogDescription>Role sets the baseline. Access decides what they reach in each room.</DialogDescription>
        </DialogHeader>
        <div className="space-y-6 py-2">
          <div className="flex items-center justify-between gap-3">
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
          {elevated ? (
            <p className="rounded-md bg-muted px-3 py-2 text-sm text-muted-foreground">Owners and admins can do everything, in every room.</p>
          ) : (
            <div className="space-y-4 rounded-lg border p-3">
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
                  <p className="text-sm text-muted-foreground">No access to this room.</p>
                  <Button size="sm" variant="outline" onClick={() => setPerms(PRESETS[1].perms)}>Give access</Button>
                </div>
              )}
            </div>
          )}
        </div>
        <DialogFooter className="sm:justify-between">
          {row.member._id !== w.me._id ? (
            <Button
              variant="destructive"
              onClick={() => void run(async () => { await remove({ memberId: row.member._id }); onClose(); }, `${row.member.name} removed`)}
            >
              Remove from workspace
            </Button>
          ) : <span />}
          <Button variant="ghost" onClick={onClose}>Close</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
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
      <Button size="sm" onClick={() => setInvite(true)}>
        <Plus /> New code
      </Button>
      <ul className="mt-4 divide-y rounded-lg border">
        {codes?.map((c) => {
          const dead = c.revoked || (c.expiresAt !== undefined && c.expiresAt < now) || (c.maxUses !== undefined && c.uses >= c.maxUses);
          return (
            <li key={c._id} className={cn('flex flex-wrap items-center gap-3 px-3 py-2.5', dead && 'opacity-60')}>
              <code className="font-mono text-sm font-semibold tracking-widest">{c.display}</code>
              <span className="min-w-0 flex-1 text-sm">
                {c.projectName ?? 'Whole workspace'}
                <span className="text-muted-foreground"> · {describePerms(c.perms)} · used {c.uses}{c.maxUses ? `/${c.maxUses}` : ''}</span>
                <span className="block text-xs text-muted-foreground">
                  {c.revoked ? 'Revoked' : c.expiresAt ? (c.expiresAt < now ? 'Expired' : `Expires ${formatDistanceToNowStrict(c.expiresAt, { addSuffix: true })}`) : 'Never expires'}
                </span>
              </span>
              {!dead && (
                <Button variant="ghost" size="sm" onClick={() => void revoke({ codeId: c._id }).then(() => toast.success('Code revoked'), (e) => toast.error(errorText(e)))}>
                  Revoke
                </Button>
              )}
            </li>
          );
        })}
        {codes && !codes.length && <li className="px-3 py-6 text-center text-sm text-muted-foreground">No codes yet.</li>}
      </ul>
      <InviteDialog open={invite} onOpenChange={setInvite} />
    </Section>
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
  const secrets = useQuery(api.secrets.list, { workspaceId: w.workspace._id });
  const revoke = useMutation(api.keys.revoke);
  const setSecret = useMutation(api.secrets.set);
  const [draft, setDraft] = useState<Record<string, string>>({});
  const providers = [
    { id: 'anthropic' as const, label: 'Anthropic', hint: 'sk-ant-…' },
    { id: 'openai' as const, label: 'OpenAI', hint: 'sk-…' },
  ];
  return (
    <>
      <Section title="Model keys" desc="Cloud agents think with these. Each is encrypted before it is stored and never shown again; only its last four characters are.">
        <div className="space-y-3">
          {providers.map((p) => {
            const have = secrets?.find((x) => x.provider === p.id);
            return (
              <form
                key={p.id}
                className="flex flex-wrap items-center gap-2"
                onSubmit={async (e) => {
                  e.preventDefault();
                  try {
                    await setSecret({ workspaceId: w.workspace._id, provider: p.id, key: draft[p.id] ?? '' });
                    setDraft((d) => ({ ...d, [p.id]: '' }));
                    toast.success(`${p.label} key saved`);
                  } catch (err) {
                    toast.error(errorText(err));
                  }
                }}
              >
                <Label htmlFor={`secret-${p.id}`} className="w-24">{p.label}</Label>
                <Input
                  id={`secret-${p.id}`}
                  type="password"
                  autoComplete="off"
                  className="w-72"
                  placeholder={have ? `Saved · ends in ${have.hint}` : p.hint}
                  value={draft[p.id] ?? ''}
                  onChange={(e) => setDraft((d) => ({ ...d, [p.id]: e.target.value }))}
                />
                <Button type="submit" variant="outline" size="sm" disabled={!draft[p.id]?.trim()}>{have ? 'Replace' : 'Save'}</Button>
                {have && (
                  <Button type="button" variant="ghost" size="sm" onClick={() => void setSecret({ workspaceId: w.workspace._id, provider: p.id, key: null }).then(() => toast.success('Removed'))}>
                    Remove
                  </Button>
                )}
              </form>
            );
          })}
        </div>
      </Section>
      <Section title="Device keys" desc="Each device's agents use its key. Revoking one cuts every agent on that device off at once.">
        <ul className="divide-y rounded-lg border">
          {keys?.map((k) => (
            <li key={k._id} className={cn('flex flex-wrap items-center gap-3 px-3 py-2.5', k.revoked && 'opacity-60')}>
              <span className="min-w-0 flex-1">
                <span className="block text-sm font-medium">{k.label} <span className="font-mono text-xs text-muted-foreground">…{k.hint}</span></span>
                <span className="block text-xs text-muted-foreground">
                  {k.revoked ? 'Revoked' : k.lastUsedAt ? `Used ${formatDistanceToNowStrict(k.lastUsedAt, { addSuffix: true })}` : 'Never used'}
                  {k.agents.length ? ` · ${k.agents.join(', ')}` : ''}
                </span>
              </span>
              {!k.revoked && (
                <Button variant="ghost" size="sm" onClick={() => void revoke({ keyId: k._id }).then(() => toast.success('Key revoked'), (e) => toast.error(errorText(e)))}>
                  Revoke
                </Button>
              )}
            </li>
          ))}
          {keys && !keys.length && <li className="px-3 py-6 text-center text-sm text-muted-foreground">No device keys. Agents → Connect a device makes one.</li>}
        </ul>
      </Section>
    </>
  );
}

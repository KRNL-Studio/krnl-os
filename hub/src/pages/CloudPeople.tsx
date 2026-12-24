import { useState } from 'react';
import { useConvex, useMutation } from 'convex/react';
import { toast } from 'sonner';
import type { FunctionReturnType } from 'convex/server';
import { api, type Id, type ShareLevel, type ShareWord } from '../../shared/api';
import { OptionSelect } from '@/components/OptionSelect';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { LEVEL_LABELS, shareWord } from '@/shell/access';
import { useWorkspace } from '@/shell/workspace';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { ListSkeleton } from '@/components/ui/skeleton';
import { SegmentedControl } from '@/components/ui/segmented';
import { changePeople, useCloudPeople, type GuestPlaces, type PeopleChange } from '@/lib/cloudPeople';
import { confirmAction } from '@/lib/confirm';
import { readableError } from '@/lib/errors';
import { SettingsGroup, SettingsRow } from './SettingsSection';

type Member = FunctionReturnType<typeof api.members.list>[number];
type Person = {
  id: string;
  member: string | null;
  role: 'admin' | 'member' | 'guest';
  email: string;
  me: boolean;
  /** What a change under way or an open invitation gives. For anyone else, their grants say it. */
  projects: string[];
  /** The levels of those projects. One that is not here is View. */
  levels?: Record<string, ShareLevel>;
  state: 'pending' | 'applying' | 'active' | 'checking' | 'removing';
};
type People = {
  people: Person[];
  used: number;
  seats: number;
  owner: boolean;
  ownerEmail: string | null;
  /** Missing from a control plane that knows only View guests, as `levels` is. */
  guests?: GuestPlaces;
  /** What a project can be shared at here. Empty on a Solo workspace that needs an update first. */
  levels?: ShareLevel[];
};
/** The projects picked for a guest, each with its level. */
type Picked = Record<string, ShareWord>;

const roles = [
  { value: 'member', label: 'Member' },
  { value: 'guest', label: 'Guest' },
  { value: 'admin', label: 'Admin' },
];

const Retry = ({ retry, retrying }: { retry: () => void; retrying: boolean }) => (
  <Button requiresServer variant="secondary" disabled={retrying} onClick={retry}>
    {retrying ? 'Checking…' : 'Retry people'}
  </Button>
);

const levelLabel = (word: ShareWord) => (word === 'custom' ? 'Custom' : LEVEL_LABELS[word]);
const LEVEL_HINTS: Record<ShareLevel, string> = {
  view: 'They can read these projects and change nothing.',
  comment: 'They can read these projects, post in chat, comment and review.',
  edit: 'They can read and change these projects.',
};

/** The least that covers every project picked. View goes without saying. */
const highest = (picked: Picked): ShareLevel | undefined => {
  const words = new Set(Object.values(picked));
  return words.has('edit') || words.has('custom') ? 'edit' : words.has('comment') ? 'comment' : undefined;
};

/** One level for every project picked. Nothing to choose where there is only View. */
function LevelPicker({
  levels = [],
  value,
  change,
}: {
  levels?: ShareLevel[];
  value: ShareLevel;
  change: (level: ShareLevel) => void;
}) {
  if (levels.length < 2) return null;
  return (
    <div className="space-y-2">
      <SegmentedControl<ShareLevel>
        aria-label="Access"
        block
        value={value}
        onValueChange={change}
        items={levels.map((level) => ({ value: level, label: LEVEL_LABELS[level] }))}
      />
      <p className="text-sm text-muted-foreground">{LEVEL_HINTS[value]}</p>
    </div>
  );
}

function useProjects() {
  return useWorkspace()
    .projects.map(({ project }) => project)
    .filter((p) => p.status !== 'archived' && !p.deletingAt);
}

/** `levels` gives each project picked its own level. */
function ProjectPicker({
  picked,
  change,
  levels = [],
}: {
  picked: Picked;
  change: (picked: Picked) => void;
  levels?: ShareLevel[];
}) {
  const projects = useProjects();
  const toggle = (id: string, on: boolean) => {
    const { [id]: _, ...rest } = picked;
    change(on ? { ...rest, [id]: 'view' } : rest);
  };
  return (
    <fieldset className="space-y-2">
      <legend className="text-sm font-medium">Projects</legend>
      {projects.length ? (
        <div className="max-h-52 overflow-y-auto rounded-lg border p-1">
          {projects.map(({ _id, name, key }) => (
            <div key={_id} className="flex items-center gap-2 rounded-md pr-1 hover:bg-fill-hover">
              <Label className="flex min-h-9 min-w-0 flex-1 items-center gap-3 px-2 max-md:min-h-11">
                <Checkbox checked={_id in picked} onCheckedChange={(checked) => toggle(_id, !!checked)} />
                <span className="min-w-0 flex-1 truncate">{name}</span>
                <span className="font-mono text-xs text-subtle-foreground">{key}</span>
              </Label>
              {levels.length > 1 && _id in picked && (
                <OptionSelect
                  aria-label={`Access to ${name}`}
                  size="sm"
                  className="w-28"
                  value={picked[_id]}
                  options={[...levels, ...(picked[_id] === 'custom' ? (['custom'] as const) : [])].map((level) => ({
                    value: level,
                    label: levelLabel(level),
                  }))}
                  onChange={(level) => change({ ...picked, [_id]: level as ShareWord })}
                />
              )}
            </div>
          ))}
        </div>
      ) : (
        <p className="text-sm text-muted-foreground">Create or restore a project before inviting a guest.</p>
      )}
    </fieldset>
  );
}

export function CloudInvite({ close }: { close: () => void }) {
  const client = useConvex();
  const { cloudPlan } = useWorkspace();
  const { data, failed, retry, retrying } = useCloudPeople<People>('');
  const [picked, setPicked] = useState<Picked>({});
  const [level, setLevel] = useState<ShareLevel>('view');
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<'member' | 'guest'>(cloudPlan === 'solo' ? 'guest' : 'member');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  if (failed) return <Retry retry={retry} retrying={retrying} />;
  if (!data) return <ListSkeleton rows={3} density="two-line" />;
  const guest = role === 'guest';
  // Solo has only guests, and an older workspace can have none until it is updated.
  if (cloudPlan === 'solo' && !data.levels?.length)
    return (
      <p className="text-sm text-muted-foreground">
        This workspace needs an update before it can have guests. Contact support@krnl.studio.
      </p>
    );
  const projects = Object.keys(picked);
  const ready = !busy && !!email.trim() && (!guest || projects.length > 0);
  const send = async () => {
    setBusy(true);
    try {
      const mailed = await changePeople(client, {
        action: 'invite',
        email: email.trim(),
        role,
        projects: guest ? projects : undefined,
        level: guest && level !== 'view' ? level : undefined,
      });
      toast.success(mailed ? 'Invitation sent' : 'Invitation updated. The email they have still works.');
      close();
    } catch (e) {
      setError(readableError(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <form
      className="space-y-4"
      onSubmit={(event) => {
        event.preventDefault();
        if (ready) void send();
      }}
    >
      <div className="space-y-2">
        <Label htmlFor="team-email">Email address</Label>
        <Input
          id="team-email"
          type="email"
          required
          autoFocus
          maxLength={254}
          value={email}
          onChange={(e) => setEmail(e.target.value)}
        />
      </div>
      {cloudPlan !== 'solo' && (
        <SegmentedControl<'member' | 'guest'>
          aria-label="Workspace role"
          block
          value={role}
          onValueChange={(next) => {
            setRole(next);
            setError('');
          }}
          items={[
            { value: 'member', label: 'Member' },
            { value: 'guest', label: 'Guest' },
          ]}
        />
      )}
      <p className="text-sm text-muted-foreground">
        {guest
          ? 'Guests see only the projects you choose, and are free. The invitation expires in seven days.'
          : 'Members can edit the whole workspace. The invitation reserves one paid seat for seven days.'}
        {guest && data.guests && ` ${guestPlaces(data.guests)}.`}
      </p>
      {guest && <ProjectPicker picked={picked} change={setPicked} />}
      {guest && <LevelPicker levels={data.levels} value={level} change={setLevel} />}
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      <DialogFooter>
        <Button type="button" variant="ghost" onClick={close}>
          Cancel
        </Button>
        <Button type="submit" disabled={!ready}>
          Send invitation
        </Button>
      </DialogFooter>
    </form>
  );
}

const guestPlaces = ({ used, limit }: NonNullable<People['guests']>) =>
  `${used} of ${limit} guest places in use or reserved`;

export function CloudPeople({ humans }: { humans: Member[] }) {
  const client = useConvex();
  const available = useProjects();
  const solo = useWorkspace().cloudPlan === 'solo';
  const setProjects = useMutation(api.sharing.setProjects);
  const [editing, setEditing] = useState<{
    action: Exclude<PeopleChange, { action: 'remove' }>;
    email: string;
    demote?: boolean;
    /** A guest who is in: the workspace keeps their projects, so the change goes there. */
    member?: Id<'members'>;
  }>();
  const [picked, setPicked] = useState<Picked>({});
  const [level, setLevel] = useState<ShareLevel>('view');
  const [addresses, setAddresses] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const { data, failed, retry, retrying } = useCloudPeople<People>('', JSON.stringify(humans.map(({ member }) => [member._id, member.role])));
  if (failed) return <Retry retry={retry} retrying={retrying} />;
  if (!data) return <ListSkeleton rows={3} density="two-line" />;
  const act = async (action: PeopleChange, title: string, description: string, label: string) => {
    if (!(await confirmAction({ title, description, confirmLabel: label, destructive: action.action === 'remove' })))
      return;
    setBusy(true);
    try {
      await changePeople(client, action);
    } catch (e) {
      toast.error(readableError(e));
    } finally {
      setBusy(false);
    }
  };
  // Only a workspace that takes every level keeps a guest's projects itself.
  const leveled = (data.levels?.length ?? 0) > 1;
  const held = (id: string | null): Picked => {
    const grants = humans.find((r) => r.member._id === id)?.grants ?? [];
    return Object.fromEntries(
      available.flatMap((p) => {
        const grant = grants.find((g) => g.projectId === p._id && Object.values(g.perms).some((v) => v !== 'none'));
        return grant ? [[p._id, shareWord(grant.perms)]] : [];
      }),
    );
  };
  const projectNames = (projects: Picked) =>
    available
      .filter((project) => project._id in projects)
      .map(({ _id, name }) => `${name} (${levelLabel(projects[_id])})`)
      .join(', ') || 'No projects shared';
  const open = (next: NonNullable<typeof editing>, projects: Picked) => {
    setPicked(projects);
    setLevel('view');
    setEditing(next);
  };
  const edit = (person: Person) => {
    const demote = person.role !== 'guest';
    open(
      {
        action: { action: 'role', id: person.id, role: 'guest' },
        email: person.email,
        demote,
        member: leveled && !demote && person.member ? (person.member as Id<'members'>) : undefined,
      },
      demote ? {} : held(person.member),
    );
  };
  const save = async () => {
    const projects = Object.keys(picked);
    if (!editing || busy || !projects.length) return;
    setBusy(true);
    try {
      if (editing.member)
        await setProjects({
          memberId: editing.member,
          projects: Object.entries(picked).map(([projectId, word]) => ({
            projectId: projectId as Id<'projects'>,
            // A mixed set stays as it is until a level is picked.
            level: word === 'custom' || word === 'none' ? undefined : word,
          })),
        });
      else await changePeople(client, { ...editing.action, projects, level: level === 'view' ? undefined : level });
      setEditing(undefined);
    } catch (e) {
      toast.error(readableError(e));
    } finally {
      setBusy(false);
    }
  };
  const owner = humans.find((r) => r.member.role === 'owner');
  const former = humans.filter((r) => r.member.role !== 'owner' && !data.people.some((p) => p.member === r.member._id));
  return (
    <>
      {editing && (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open) setEditing(undefined);
          }}
        >
          <DialogContent data-guard size="md">
            <DialogHeader>
              <DialogTitle>
                {editing.demote
                  ? 'Change role to guest'
                  : editing.action.action === 'invite'
                    ? 'Invite back'
                    : 'Guest projects'}
              </DialogTitle>
              <DialogDescription>
                {editing.email} will see only the selected projects.
                {editing.demote &&
                  ' They will lose their access to the rest of the workspace, and their device keys will stop working.'}
                {editing.action.action === 'invite' &&
                  ' They will inherit the original account history. Check the address first.'}
              </DialogDescription>
            </DialogHeader>
            <ProjectPicker picked={picked} change={setPicked} levels={editing.member && data.levels} />
            {!editing.member && <LevelPicker levels={data.levels} value={level} change={setLevel} />}
            <DialogFooter>
              <Button variant="ghost" onClick={() => setEditing(undefined)}>
                Cancel
              </Button>
              <Button requiresServer onClick={() => void save()} disabled={busy || !Object.keys(picked).length}>
                {editing.demote
                  ? 'Change role'
                  : editing.action.action === 'invite'
                    ? 'Send invitation'
                    : 'Save projects'}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
      <SettingsGroup
        title="People"
        action={
          <span className="text-xs text-muted-foreground">
            {!solo && `${data.used} of ${data.seats} seats ${data.guests ? 'and ' : 'in use or reserved'}`}
            {data.guests && guestPlaces(data.guests)}
          </span>
        }
      >
        <SettingsRow title={owner?.member.name ?? 'Owner'} description={data.ownerEmail}>
          <span className="text-sm">Owner</span>
        </SettingsRow>
        {data.people.map((p) => {
          const pending = p.state === 'pending';
          const label = pending ? 'Revoke' : 'Remove';
          const name = humans.find((r) => r.member._id === p.member)?.member.name;
          const projects: Picked =
            pending || p.state === 'applying'
              ? Object.fromEntries((p.projects ?? []).map((id) => [id, p.levels?.[id] ?? 'view']))
              : held(p.member);
          const detail = {
            pending: 'Pending',
            checking: 'Checking access',
            applying: 'Updating access',
            removing: 'Removing access',
            active: name,
          }[p.state];
          return (
            <SettingsRow
              key={p.id}
              title={p.email}
              description={
                p.role === 'guest'
                  ? [p.state !== 'active' && detail, projectNames(projects)].filter(Boolean).join(' · ')
                  : detail
              }
              wide
            >
              {p.role === 'guest' && p.state === 'active' && !p.me && (
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={busy}
                  aria-label={`Projects for ${p.email}`}
                  onClick={() => edit(p)}
                >
                  Projects
                </Button>
              )}
              {p.state === 'active' && !p.me && !solo ? (
                <OptionSelect
                  aria-label={`Role of ${p.email}`}
                  disabled={busy}
                  size="sm"
                  value={p.role}
                  options={roles.filter((r) => r.value !== 'admin' || data.owner || p.role === 'admin')}
                  onChange={(role) =>
                    role === 'guest'
                      ? edit(p)
                      : void act(
                          { action: 'role', id: p.id, role },
                          `Make ${p.email} ${role === 'admin' ? 'an' : 'a'} ${role}?`,
                          role === 'admin'
                            ? 'They can edit the workspace and manage people.'
                            : 'They can edit the whole workspace and use one paid seat.',
                          'Change role',
                        )
                  }
                />
              ) : (
                <span className="text-sm capitalize">{p.role}</span>
              )}
              {!p.me && p.state !== 'removing' && (
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busy}
                  aria-label={`${label} ${p.email}`}
                  onClick={() =>
                    void act(
                      { action: 'remove', id: p.id },
                      pending ? `Revoke the invitation to ${p.email}?` : `Remove ${p.email}?`,
                      pending
                        ? 'The link will stop working.'
                        : 'They will lose access and their device keys will stop working. Their work will stay under their name.',
                      label,
                    )
                  }
                >
                  {label}
                </Button>
              )}
            </SettingsRow>
          );
        })}
      </SettingsGroup>
      {former.length > 0 && (
        <SettingsGroup title="Without Cloud access">
          {former.map(({ member, email }) => {
            const address = email || addresses[member._id]?.trim() || '';
            const projects = member.role === 'guest' ? held(member._id) : undefined;
            const detail = email || 'No email on file';
            return (
              <SettingsRow
                key={member._id}
                title={member.name}
                description={projects ? detail + ' · ' + projectNames(projects) : detail}
                wide
              >
                {data.owner && !(solo && member.role !== 'guest') && (
                  <form
                    className="flex flex-wrap items-center gap-2"
                    onSubmit={(event) => {
                      event.preventDefault();
                      if (busy || !address) return;
                      const action = {
                        action: 'invite' as const,
                        member: member._id,
                        email: address,
                        role: member.role,
                        projects: projects && Object.keys(projects),
                        // One level is a ceiling here: each project keeps what they had in it, up to this.
                        level: projects && leveled ? highest(projects) : undefined,
                      };
                      if (action.projects?.length === 0) return open({ action, email: address }, {});
                      void act(
                        action,
                        `Invite ${member.name} back?`,
                        `The person who verifies ${address} will inherit this history and the ${member.role} role. Check the address first.`,
                        'Invite back',
                      );
                    }}
                  >
                    {!email && (
                      <Input
                        type="email"
                        required
                        maxLength={254}
                        className="w-48"
                        aria-label={`Email address for ${member.name}`}
                        value={addresses[member._id] ?? ''}
                        placeholder="Email address"
                        onChange={(event) => setAddresses({ ...addresses, [member._id]: event.target.value })}
                      />
                    )}
                    <Button type="submit" variant="secondary" size="sm" disabled={busy || !address}>
                      Invite back
                    </Button>
                  </form>
                )}
              </SettingsRow>
            );
          })}
        </SettingsGroup>
      )}
    </>
  );
}

import { useEffect, useState } from 'react';
import { useMutation, useQuery } from 'convex/react';
import { Link, useNavigate, useParams } from 'react-router';
import { formatDistanceToNowStrict } from 'date-fns';
import { ChevronRight, UserPlus } from 'lucide-react';
import { toast } from 'sonner';
import { api } from '../../convex/_generated/api';
import type { Doc, Id } from '../../convex/_generated/dataModel';
import type { FunctionReturnType } from 'convex/server';
import { Button } from '@/components/ui/button';
import { List, ListRow } from '@/components/ui/list-row';
import { ListSkeleton } from '@/components/ui/skeleton';
import { Empty } from '@/components/ui/empty';
import { Toolbar } from '@/components/ui/toolbar';
import { PageHeader } from '@/shell/PageHeader';
import { NotFound } from '@/shell/NotFound';
import { QueryState } from '@/shell/QueryState';
import { Avatar } from '@/shell/Avatar';
import { InviteDialog } from '@/shell/InviteDialog';
import { homeCrumb } from '@/shell/crumbs';
import { useLocality } from '@/shell/locality';
import { useOnline } from '@/shell/presence';
import { ColourPicker, cleanKey } from '@/shell/ColourPicker';
import { PRESETS, presetOf } from '@/shell/access';
import { isAdmin, useProject, useWorkspace } from '@/shell/workspace';
import { useIsMobile } from '@/hooks/use-mobile';
import { confirmAction } from '@/lib/confirm';
import { errorText } from '@/lib/errors';
import { cn } from '@/lib/utils';
import { ProjectRulesTab } from '@/rules/WorkingRules';
import { ProjectArchive } from '@/pages/ProjectArchive';
import { useProjectTools, type ToolState } from '@/pages/projectTools';
import { AutosaveInput, AutosaveTextarea, SettingsFrame, SettingsGroup, SettingsList, SettingsNav, SettingsNavPage, SettingsRow, type SettingsTab } from '@/pages/SettingsSection';

type Project = Doc<'projects'>;

/** Project settings' tabs (spec 7): Members only where there are other people, Danger only for an owner or admin. */
export function projectSettingsTabs({ admin, local }: { admin: boolean; local: boolean }): SettingsTab[] {
  return [
    { key: 'general', label: 'General', show: true },
    { key: 'tools', label: 'Tools', show: true },
    { key: 'rules', label: 'Rules', show: true },
    { key: 'members', label: 'Members', show: !local },
    { key: 'archive', label: 'Archive', show: true },
    { key: 'danger', label: 'Danger', show: admin },
  ]
    .filter((t) => t.show)
    .map(({ key, label }) => ({ key, label }));
}

/** Why a project settings address shows no tab here, as the workspace's Settings says it (missingTabLine). */
export function projectMissingTabLine(key: string, { admin, local }: { admin: boolean; local: boolean }): string {
  if (local && key === 'members') return 'This workspace is just you, so it has no such page';
  if (key === 'danger' && !admin) return 'Only an admin of this workspace can open these settings';
  return 'This page does not exist';
}

/** `p/:projectId/settings/:tab?`: a project's settings as a page, laid out as the workspace's are. */
export function ProjectSettings() {
  const { projectId, tab } = useParams();
  const w = useWorkspace();
  const entry = useProject(projectId)!;
  const local = useLocality() === 'local';
  const phone = useIsMobile();
  const [inviting, setInviting] = useState(false);
  const { project } = entry;
  const admin = isAdmin(w);
  const root = `/w/${w.workspace._id}/p/${project._id}`;
  const base = `${root}/settings`;
  const tabs = projectSettingsTabs({ admin, local });
  const key = tab ?? 'general';
  const current = tabs.find((t) => t.key === key);
  const hrefOf = (k: string) => (k === 'general' && !phone ? base : `${base}/${k}`);
  const home = homeCrumb(w, project._id);
  // A tab this project does not have, or this person may not open: say so (spec 3.18), never a silent jump.
  if (!current)
    return (
      <NotFound
        parent={[home, { label: 'Settings', href: base }]}
        back={{ label: 'Go to Settings', href: base }}
        line={projectMissingTabLine(key, { admin, local })}
      />
    );
  if (phone && !tab)
    return (
      <>
        <PageHeader trail={[home, { label: 'Settings' }]} />
        <SettingsNavPage tabs={tabs} hrefOf={hrefOf} label="Project settings sections" />
      </>
    );
  return (
    <>
      <PageHeader
        trail={phone ? [{ label: 'Settings', href: base }, { label: current.label }] : [home, { label: 'Settings' }]}
        actions={key === 'members' && admin && !local ? <Toolbar action={{ label: 'Invite', icon: UserPlus, onClick: () => setInviting(true) }} /> : undefined}
      />
      <SettingsFrame title={current.label} nav={<SettingsNav tabs={tabs} current={key} hrefOf={hrefOf} label="Project settings sections" />}>
        {key === 'general' && <General key={project._id} project={project} canManage={admin || entry.perms.issues === 'edit'} />}
        {key === 'tools' && <Tools projectId={project._id} root={root} />}
        {key === 'rules' && <ProjectRulesTab projectId={project._id} name={project.name} />}
        {key === 'members' && <Members projectId={project._id} />}
        {key === 'archive' && <ProjectArchive projectId={project._id} />}
        {key === 'danger' && <Danger project={project} />}
      </SettingsFrame>
      {!local && admin && <InviteDialog open={inviting} onOpenChange={setInviting} projectId={project._id} />}
    </>
  );
}

/* ---------- General ---------- */

function General({ project, canManage }: { project: Project; canManage: boolean }) {
  const w = useWorkspace();
  const update = useMutation(api.projects.update);
  const save = (patch: { name?: string; key?: string; description?: string; color?: string }) => update({ projectId: project._id, ...patch });
  // Keys were not always unique. Say so when this project still shares one.
  const sharing = w.projects.filter((p) => p.project._id !== project._id && p.project.key === project.key);
  return (
    <SettingsGroup>
      <SettingsRow title="Name" htmlFor="project-name" description="Shown in the sidebar and on every page of the project" wide>
        <AutosaveInput id="project-name" value={project.name} maxLength={80} disabled={!canManage} className="w-60 max-md:w-full" onSave={(name) => save({ name })} />
      </SettingsRow>
      <SettingsRow
        title="Issue key"
        htmlFor="project-key"
        description={
          sharing.length ? (
            <span className="text-danger-fg">
              {sharing.map((p) => p.project.name).join(', ')} also {sharing.length === 1 ? 'uses' : 'use'} {project.key}. Pick another
            </span>
          ) : (
            `Issues are ${project.key}-1, ${project.key}-2 and so on`
          )
        }
      >
        <AutosaveInput
          id="project-key"
          value={project.key}
          clean={cleanKey}
          maxLength={5}
          disabled={!canManage}
          className="w-28"
          inputClassName="font-mono uppercase"
          onSave={async (key) => {
            const ok = await confirmAction({
              title: `Change the key to ${key}?`,
              description: `Every issue's key changes, so ${project.key}-1 becomes ${key}-1. Links with the old keys stop working.`,
              confirmLabel: 'Change key',
            });
            if (!ok) return false;
            return save({ key });
          }}
        />
      </SettingsRow>
      <SettingsRow
        title="Description"
        htmlFor="project-description"
        description="Shown at the top of the overview"
        below={
          <AutosaveTextarea
            id="project-description"
            value={project.description ?? ''}
            maxLength={2000}
            rows={3}
            disabled={!canManage}
            placeholder="What this project is for"
            onSave={(description) => save({ description })}
          />
        }
      />
      <SettingsRow title="Colour" description="The mark beside its name">
        <ColourPicker value={project.color} disabled={!canManage} onChange={(color) => save({ color })} />
      </SettingsRow>
    </SettingsGroup>
  );
}


/* ---------- Tools ---------- */

function Tools({ projectId, root }: { projectId: Id<'projects'>; root: string }) {
  const w = useWorkspace();
  const { perms } = useProject(projectId)!;
  const tools = useProjectTools(projectId, root, perms, isAdmin(w));
  if (!tools.length) return <Empty line="No tools to set up here" texture={false} />;
  return (
    <SettingsGroup>
      {tools.map((t) => (
        <ToolRow key={t.key} tool={t} />
      ))}
    </SettingsGroup>
  );
}

/** One tool: its state in one line, and Set up, Manage or Open (copy rule 4). */
function ToolRow({ tool: t }: { tool: ToolState }) {
  const state = t.on === undefined ? ' ' : t.on ? (t.detail ? `On: ${t.detail}` : 'On') : 'Not set up';
  const action = t.on === undefined ? null : t.on ? (t.canManage ? 'Manage' : 'Open') : t.canManage ? 'Set up' : null;
  return (
    <SettingsRow
      title={t.label}
      icon={t.icon}
      description={<span className="block truncate">{state}</span>}
    >
      {action && (
        <Button
          variant={t.on ? 'ghost' : 'secondary'}
          size="sm"
          aria-label={`${action} ${t.label.toLowerCase()}`}
          render={<Link to={t.on && !t.canManage ? t.to : t.setUp} />}
        >
          {action}
        </Button>
      )}
    </SettingsRow>
  );
}

/* ---------- Members ---------- */

// An agent counts as live while its device has checked in recently (as on the Agents page).
const AGENT_LIVE_MS = 3 * 60_000;
const ROLE_LABELS = { owner: 'Owner', admin: 'Admin', member: 'Member', guest: 'Guest' } as const;

type Person = FunctionReturnType<typeof api.members.ofProject>[number] & { live: boolean };

/**
 * Who can reach a project, each marked live or not: you always are, other people while they have KRNL OS open,
 * agents while their device keeps checking in. Live first, people before agents, then the most recently seen.
 */
export function usePeople(projectId: Id<'projects'>, skip = false): Person[] | undefined {
  const w = useWorkspace();
  const rows = useQuery(api.members.ofProject, skip ? 'skip' : { projectId });
  const online = useOnline();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(t);
  }, []);
  return rows
    ?.map((r) => ({
      ...r,
      live: r.kind === 'agent' ? !!r.lastSeen && now - r.lastSeen < AGENT_LIVE_MS : r.id === w.me._id || !!online?.has(r.id),
    }))
    .sort(
      (a, b) =>
        Number(b.live) - Number(a.live) ||
        (a.kind === b.kind ? 0 : a.kind === 'human' ? -1 : 1) ||
        (b.lastSeen ?? 0) - (a.lastSeen ?? 0) ||
        a.name.localeCompare(b.name),
    );
}

function Members({ projectId }: { projectId: Id<'projects'> }) {
  const w = useWorkspace();
  const people = usePeople(projectId);
  const manage = isAdmin(w) ? (
    <Button variant="ghost" size="sm" render={<Link to={`/w/${w.workspace._id}/settings/members`} />}>
      Manage access <ChevronRight aria-hidden />
    </Button>
  ) : undefined;
  return (
    <QueryState data={people} skeleton={<ListSkeleton density="two-line" rows={4} trailingColumns={ACCESS_COLUMNS} />} empty={null}>
      {(all) => {
        const humans = all.filter((p) => p.kind === 'human');
        const agents = all.filter((p) => p.kind === 'agent');
        return (
          <>
            <SettingsList title="People" count={humans.length} action={manage} empty={!humans.length}>
              <PeopleList label="People" rows={humans} />
            </SettingsList>
            <SettingsList title="Agents" count={agents.length} empty={!agents.length}>
              <PeopleList label="Agents" rows={agents} />
            </SettingsList>
          </>
        );
      }}
    </QueryState>
  );
}

/** Where someone reaches (their role, the whole workspace or this project only) over how much they may do there: two
 *  short lines in one column wide enough for the longest words, so neither is cut short ("Whole workspace, f…" was)
 *  and a phone, which keeps only a row's first trailing column, shows both. */
export const ACCESS_COLUMNS = ['120px'];

/** The two access cells of a row: where the person reaches, and the preset their permissions match, if any. */
export function accessOf(p: Pick<Person, 'via' | 'role' | 'perms'>): { reach: string; preset?: string } {
  const reach = p.via === 'admin' ? ROLE_LABELS[p.role] : p.via === 'project' ? 'This project only' : 'Whole workspace';
  const preset = p.perms && p.via !== 'admin' ? (PRESETS.find((x) => x.key === presetOf(p.perms!))?.label ?? 'Custom access') : undefined;
  return { reach, preset };
}

function PeopleList({ label, rows }: { label: string; rows: Person[] }) {
  const w = useWorkspace();
  return (
    <List aria-label={label} density="two-line" columns={['24px']} trailingColumns={ACCESS_COLUMNS}>
      {rows.map((p) => {
        const status = p.live
          ? p.kind === 'agent' && p.doing
            ? p.doing
            : 'Online now'
          : p.kind === 'agent'
            ? p.lastSeen
              ? `Seen ${formatDistanceToNowStrict(p.lastSeen, { addSuffix: true })}`
              : 'Never connected'
            : 'Offline';
        const { reach, preset } = accessOf(p);
        return (
          <ListRow
            key={p.id}
            title={
              <>
                {p.name}
                {p.id === w.me._id && <span className="text-subtle-foreground"> (you)</span>}
              </>
            }
            secondary={
              <>
                <span className="sr-only">{p.live ? 'Online. ' : 'Not online. '}</span>
                {status}
              </>
            }
            lead={[
              <span key="a" className={cn('inline-flex rounded-full', p.live && 'shadow-[0_0_0_1px_var(--background),0_0_0_2.5px_var(--success-fg)]')}>
                <Avatar name={p.name} url={p.avatarUrl} agent={p.kind === 'agent'} size="md" />
              </span>,
            ]}
            trailing={[
              <span key="r" data-slot="access" className="flex min-w-0 flex-col items-end text-right">
                <span className="truncate">{reach}</span>
                {preset && (
                  <span className="truncate text-subtle-foreground">
                    <span className="sr-only">, </span>
                    {preset}
                  </span>
                )}
              </span>,
            ]}
          />
        );
      })}
    </List>
  );
}

/* ---------- Danger ---------- */

function Danger({ project }: { project: Project }) {
  const w = useWorkspace();
  const update = useMutation(api.projects.update);
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);
  // Archiving can be undone, from Settings, Archive; deleting for good starts there too (KOB-35).
  const archive = async () => {
    setBusy(true);
    try {
      await update({ projectId: project._id, status: 'archived' });
      toast.success(`${project.name} is archived`, {
        action: { label: 'Undo', onClick: () => void update({ projectId: project._id, status: 'active' }).catch((e) => toast.error(errorText(e))) },
        duration: 8000,
      });
      navigate(`/w/${w.workspace._id}/settings/archive`);
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <SettingsGroup>
      <SettingsRow title="Archive project" description="It leaves the sidebar with everything in it. Restore it from Settings">
        <Button variant="secondary" size="sm" disabled={busy} onClick={() => void archive()}>
          Archive
        </Button>
      </SettingsRow>
    </SettingsGroup>
  );
}

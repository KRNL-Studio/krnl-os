import { aiName } from '@/lib/aiName';
import { Suspense, useMemo, useState } from 'react';
import { lazyPage } from '@/lib/lazyPages';
import { useConvex, useMutation, useQuery } from 'convex/react';
import { Link, Navigate, useNavigate, useParams, useSearchParams } from 'react-router';
import { ago, duration, keyDay, past } from '@/lib/dates';
import {
  Cloud,
  Copy,
  KeyRound,
  MonitorSmartphone,
  Plus,
  ShieldCheck,
  Trash2,
  UserCog,
  UserMinus,
  UserPlus,
  UserRoundCog,
} from 'lucide-react';
import { toast } from 'sonner';
import { api } from '../../shared/api';
import type { Id } from '../../shared/api';
import type { FunctionReturnType } from 'convex/server';
import { useServerReason } from '@/components/serverAction';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { Checkbox } from '@/components/ui/checkbox';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import { OptionSelect } from '@/components/OptionSelect';
import { List, ListRow } from '@/components/ui/list-row';
import { ListSkeleton } from '@/components/ui/skeleton';
import { Empty } from '@/components/ui/empty';
import { MenuPopup, type MenuItemSpec } from '@/components/ui/context-menu';
import { DropdownMenu, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { SelectionDock } from '@/components/SelectionBar';
import { leaving } from '@/shell/leaving';
import { NotFound } from '@/shell/NotFound';
import { QueryState } from '@/shell/QueryState';
import { Avatar } from '@/shell/Avatar';
import { changeCloudAccount } from './cloudAccount';
import { CloudPeople } from './CloudPeople';
import { InvitePeople } from './InvitePeople';
import { PermsEditor } from '@/shell/PermsEditor';
import { useLocality } from '@/shell/locality';
import { CLOUD_DASHBOARD } from '@/homes/cloud';
import { homesEnabled } from '@/homes/connection';
import { useHomeChoices } from '@/homes/HomeSwitcher';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { confirmAction } from '@/lib/confirm';
import { FEATURE_LABELS, GUEST_PERMS, LEVEL_LABELS, lostText, PRESETS, presetOf, type Perms } from '@/shell/access';
import { isAdmin, isCloudGuest, useWorkspace } from '@/shell/workspace';
import { ExportRow } from '@/export/ExportCard';
import { ImportCard } from '@/export/ImportCard';
import { useCanImport } from '@/export/importer';
import { SettingsArchive } from '@/pages/SettingsArchive';
import { SettingsServerDevices } from '@/pages/SettingsServerDevices';
import { LocalRunner } from '@/agents/LocalRunner';
import { useDeviceDetails, useLatestKit } from '@/agents/Devices';
import { RunLimitsDialog, type DevicePolicy } from '@/agents/DeviceRunLimits';
import { devicesOf, type Device } from '@/agents/model';
import { useQuotaQuery } from '@/agents/useRunAvailability';
import { ClientRecipe } from '@/agents/ClientRecipe';
import { homeAddress } from '@/agents/setupCommand';
import { PortMovedNotice } from '@/agents/PortMoved';
import { SettingsMoveWorkspace } from '@/pages/SettingsMoveWorkspace';
import { SettingsAppUpdate } from '@/shell/UpdateStatus';
import { SettingsLocalBackup } from '@/pages/SettingsLocalBackup';
import { SettingsCloud } from '@/pages/SettingsCloud';
import { WorkspaceRules } from '@/rules/WorkingRules';
import { DeleteAccount, DeleteWorkspace } from '@/pages/SettingsDeletion';
import { ConnectDevice } from '@/agents/ConnectDevice';
import { errorText } from '@/lib/errors';
import { isMac } from '@/lib/keys';
import { Appearance } from './Appearance';
import { settingsSections } from './settingsSections';
import { manyToast, plural, useChecked, useEscapeClears } from '@/lib/selection';
import { isAgent } from '@/lib/members';
import { KEY_DAYS, KEY_DAY } from '../../shared/workspaceKeys';
import {
  AutosaveInput,
  SettingsSheet,
  useSaved,
  Saved,
  SettingsGroup,
  SettingsList,
  SettingsRow,
  type SettingsTab,
} from '@/pages/SettingsSection';
import { ConnectorsSettings } from '@/connectors/ConnectorsSettings';
import { useConnectorsStatus } from '@/connectors/useConnectorsStatus';

type Workspace = ReturnType<typeof useWorkspace>;

const SupportAccess = lazyPage(() => import('./SupportAccess'));

/**
 * The workspace's settings tabs, in order. Their keys are the old addresses, so links keep working ('agents' is
 * Devices). A local workspace is one person: no Members and no invite codes, and Sharing in their place says so and
 * offers KRNL Cloud (spec 4.2).
 */
/** `connectors` when this core runs connectors: the desktop app's own core, which says so by answering. */
export function settingsTabs(w: Workspace, local: boolean, connectors = false): SettingsTab[] {
  const admin = isAdmin(w);
  const guest = isCloudGuest(w);
  return [
    { key: 'general', label: 'General', show: true },
    { key: 'members', label: 'Members', show: !local },
    { key: 'sharing', label: 'Sharing', show: local },
    { key: 'rules', label: 'Working rules', show: !guest },
    { key: 'codes', label: 'Invite codes', show: admin && !local && !w.cloudPlan },
    { key: 'agents', label: 'Devices', show: admin },
    { key: 'archive', label: 'Archive', show: admin },
    { key: 'export', label: 'Export', show: !guest },
    { key: 'connectors', label: 'Connectors', show: admin && connectors },
  ]
    .filter((t) => t.show)
    .map(({ key, label }) => ({ key, label }));
}

/** Tabs only an admin opens. */
const ADMIN_TABS = new Set(['codes', 'agents', 'archive', 'connectors']);

/**
 * Why a Settings address shows no tab here (spec principle 8 and 3.18): a tab this workspace does not have, one this
 * person may not open, or no tab at all. A local workspace is one person, so its line never names members or invites.
 */
export function missingTabLine(key: string, w: Workspace, local: boolean): string {
  if (local && (key === 'members' || key === 'codes')) return 'This workspace is just you, so it has no such page';
  if (key === 'sharing') return 'This workspace has no Sharing page';
  // Before the admin rule: no one on a server can open Connectors, an admin included.
  if (key === 'connectors') return "Connectors run only in the desktop app's Local home";
  if (ADMIN_TABS.has(key) && !isAdmin(w)) return 'Only an admin of this workspace can open these settings';
  return 'This page does not exist';
}

// Keep old bookmarks, including the specific subpage and its access check.
const addresses = new Map([
  ['general', 'you'], ['appearance', 'look'], ['members', 'people'], ['sharing', 'people'],
  ['codes', 'people'], ['agents', 'devices'], ['connectors', 'devices'], ['export', 'data'], ['archive', 'data'],
]);

export function Settings() {
  const { tab = 'you' } = useParams();
  const w = useWorkspace();
  const local = useLocality() === 'local';
  const admin = isAdmin(w);
  const [connecting, setConnecting] = useState(false);
  // The address opens the window too, so a menu anywhere can lead to it.
  const [query, setQuery] = useSearchParams();
  const base = `/w/${w.workspace._id}/settings`;
  const connectors = useConnectorsStatus();
  const available = settingsTabs(w, local, !!connectors.status);
  const has = (key: string) => available.some((t) => t.key === key);
  const current = addresses.get(tab) ?? tab;
  if (tab === 'notices') return <Navigate to={`/w/${w.workspace._id}/inbox`} replace />;
  const tabs = settingsSections(w, local);
  if (tab === 'plan' && !tabs.some((t) => t.key === 'plan')) return <Navigate to={base} replace />;
  const asking = tab === 'connectors' && admin && connectors.status === undefined;
  if (!tabs.some(({ key }) => key === current) ||
    (addresses.has(tab) && tab !== 'appearance' && !has(tab) && !asking)) {
    return (
      <NotFound parent={[{ label: 'Settings', href: base }]} back={{ label: 'Go to Settings', href: base }}
        line={missingTabLine(tab, w, local)} />
    );
  }
  const invite = () => setQuery({ invite: '' }, { replace: true });
  const link = (key: string, label: string) => (
    <Button variant="secondary" render={<Link to={`${base}/${key}`} />}>{label}</Button>
  );
  return (
    <SettingsSheet base={base} current={current} tabs={tabs} label="Settings sections">
        {current === 'you' && <Profile local={local} legacy={tab === 'general'} />}
        {current === 'look' && <>
          <p className="choice-lead">Make it yours.</p>
          <Appearance />
        </>}
        {current === 'people' && (local ? <Sharing /> : tab === 'codes' ? <>
          <p className="choice-lead">Invite codes</p>
          <Button className="mb-4" variant="secondary" onClick={invite}><Plus aria-hidden />New code</Button>
          <Codes />
        </> : <>
          <p className="choice-lead">People and AIs in {w.workspace.name}.</p>
          <div className="flex flex-wrap gap-2">
            {admin && <Button variant="secondary" onClick={invite}><UserPlus aria-hidden />Invite</Button>}
            {has('codes') && link('codes', 'Invite codes')}
          </div>
          <Members onInvite={invite} />
          {admin && w.cloudPlan !== 'solo' && <WhoShares />}
          {w.cloudPlan && !isCloudGuest(w) && <Suspense fallback={<ListSkeleton rows={1} />}><SupportAccess /></Suspense>}
        </>)}
        {current === 'rules' && <Rules />}
        {current === 'devices' && (tab === 'connectors' ? <ConnectorsSettings state={connectors} /> : <>
          <p className="choice-lead">Manage the devices you use with KRNL OS.</p>
          <div className="flex flex-wrap gap-2">
            {admin && <Button variant="secondary" onClick={() => setConnecting(true)}>
              <MonitorSmartphone aria-hidden />Connect a device
            </Button>}
            {has('connectors') && link('connectors', 'Connectors')}
          </div>
          {!local && <SettingsServerDevices personal explain={!admin} />}
          {admin && <Keys />}
        </>)}
        {current === 'plan' && <>
          <p className="choice-lead">{w.cloudPlan ? `KRNL Cloud · ${w.cloudPlan === 'team' ? 'Team' : 'Solo'}`
            : 'This workspace lives on this computer.'}</p>
          {/* The desktop app has its own links to the dashboard, in SettingsCloud. */}
          {w.cloudPlan && !homesEnabled() && <SettingsGroup>
            <SettingsRow title="Billing" description="Your plan, seats and invoices">
              <Button variant="secondary" render={<a href={CLOUD_DASHBOARD} />}>Open KRNL Cloud</Button>
            </SettingsRow>
          </SettingsGroup>}
          {admin && <SettingsCloud workspaceId={w.workspace._id} />}
          {local && <Sharing />}
        </>}
        {current === 'data' && (tab === 'archive' ? <SettingsArchive /> : <>
          <p className="choice-lead">Your data in {w.workspace.name}.</p>
          {has('export') && <Exports />}
          <SettingsGroup>
            {has('export') && <SettingsRow title="History">
              <Button variant="secondary" render={<Link to={`/w/${w.workspace._id}/history`} />}>Open history</Button>
            </SettingsRow>}
            {admin && <SettingsRow title="Archive">{link('archive', 'Open archive')}</SettingsRow>}
          </SettingsGroup>
          {local && <SettingsLocalBackup />}
          {admin && <SettingsMoveWorkspace />}
          <Danger local={local} />
        </>)}
      {!local && admin && query.has('invite') && <InvitePeople onClose={() => setQuery({}, { replace: true })} />}
      {connecting && <ConnectDevice onClose={() => setConnecting(false)} />}
    </SettingsSheet>
  );
}

/* ---------- Sharing ---------- */

/**
 * A local workspace's Sharing tab (spec 4.2): it is one person's, on this computer, so there is no one to invite.
 * The way to work with others is a KRNL Cloud home, with a workspace of its own: nothing here moves into KRNL Cloud
 * (its core has no move routes yet, `moveTargets`), so the copy never says it does. Moving the whole home to a
 * server of one's own is in General; this card does not send people there (spec 4.2).
 */
export function Sharing() {
  const homes = useHomeChoices();
  const where = isMac ? 'this Mac' : 'this computer';
  return (
    <>
      <Card variant="padded" data-slot="sharing-card" className="max-w-130">
        <h2 className="type-section">Just you, on {where}</h2>
        <p className="mt-1 text-sm text-muted-foreground">
          This workspace lives on {where} and only you can open it. To work with other people, add a KRNL Cloud home and
          make a workspace there. Nothing in this one moves to KRNL Cloud.
        </p>
        {homes?.cloud && (
          <div className="mt-4 flex items-center gap-2">
            <Button variant="primary" size="sm" onClick={() => homes.add('cloud')}>
              <Cloud aria-hidden />
              Set up KRNL Cloud
            </Button>
          </div>
        )}
      </Card>
      <p className="mt-3 text-sm text-subtle-foreground">AIs keep their own access. Manage it in Devices.</p>
      {homes?.dialogs}
    </>
  );
}

/* ---------- General ---------- */

const TRIAGE_HELP =
  'When this is on, an issue an AI files with no assignee waits in Triage until a person accepts, closes or declines it, and other AIs cannot move it. When it is off, issues from AIs go straight to the board.';

function Profile({ local, legacy }: { local: boolean; legacy: boolean }) {
  const w = useWorkspace();
  const update = useMutation(api.workspaces.update);
  const rename = useMutation(api.users.rename);
  const user = useQuery(api.users.me);
  const admin = isAdmin(w);
  return (
    <>
      <p className="choice-lead">This is how people and AIs see you.</p>
      <SettingsGroup className="profile-fields">
        <SettingsRow
          title="Your name"
          htmlFor="my-name"
          wide
        >
          <AutosaveInput
            id="my-name"
            value={w.me.name}
            maxLength={80}
            className="w-full"
            onSave={(name) => rename({ name })}
          />
        </SettingsRow>
        {user?.email && <SettingsRow title="Email" description="For signing in" htmlFor="my-email">
          <Input id="my-email" readOnly value={user.email} />
        </SettingsRow>}
        {admin && user !== undefined && (
          <SettingsRow
            title="Workspace name"
            description={local ? 'Shown in the sidebar' : 'Shown to everyone in it'}
            htmlFor="ws-name"
            wide
          >
            <AutosaveInput
              id="ws-name"
              value={w.workspace.name}
              maxLength={80}
              className="w-full"
              onSave={(name) => update({ workspaceId: w.workspace._id, name })}
            />
          </SettingsRow>
        )}
      </SettingsGroup>
      <SettingsAppUpdate />
      {legacy && !local && <SettingsServerDevices personal />}
    </>
  );
}

function Rules() {
  const w = useWorkspace();
  const setTriage = useMutation(api.workspaces.setAgentTriage);
  const setOwnAis = useMutation(api.spaces.setOwnAis);
  const [saved, flash, clearSaved] = useSaved();
  const [aisSaved, aisFlash, aisClear] = useSaved();
  return (
    <>
      <p className="choice-lead">How people and AIs work together.</p>
      <Button variant="secondary" render={<Link to={`/w/${w.workspace._id}/agents`} />}>Your AIs</Button>
      {isAdmin(w) && (
        <SettingsGroup title="AIs">
          <SettingsRow
            title="Triage"
            description="Unassigned issues from AIs wait for a person to accept them"
            help={TRIAGE_HELP}
            htmlFor="agent-triage"
          >
            <Saved shown={saved} />
            <Switch
              requiresServer
              id="agent-triage"
              checked={w.workspace.agentTriage === true}
              onCheckedChange={(on) => {
                clearSaved();
                void setTriage({ workspaceId: w.workspace._id, on }).then(flash).catch((e) => toast.error(errorText(e)));
              }}
            />
          </SettingsRow>
          <SettingsRow
            title="Members can use their own AIs here"
            description="Off keeps out the AIs that members and guests connected. Owners’ and admins’ still work"
            htmlFor="own-ais"
          >
            <Saved shown={aisSaved} />
            <Switch
              requiresServer
              id="own-ais"
              checked={w.workspace.ownAis !== false}
              onCheckedChange={(allow) => {
                aisClear();
                void setOwnAis({ workspaceId: w.workspace._id, allow }).then(aisFlash).catch((e) => toast.error(errorText(e)));
              }}
            />
          </SettingsRow>
        </SettingsGroup>
      )}
      <WorkspaceRules />
    </>
  );
}

function Danger({ local }: { local: boolean }) {
  const w = useWorkspace();
  return (
      <SettingsGroup title="Danger">
        {w.cloudPlan && w.me.role === 'owner' ? (
          <SettingsRow
            title="You own this workspace"
            description="You cannot leave or delete your account here. Use Export or delete on the KRNL Cloud dashboard."
          />
        ) : (
          <>
            {!local && <LeaveWorkspace />}
            {!w.cloudPlan && <DeleteWorkspace />}
            <DeleteAccount cloud={!!w.cloudPlan} />
          </>
        )}
      </SettingsGroup>
  );
}

function LeaveWorkspace() {
  const w = useWorkspace();
  const rows = useQuery(api.members.list, { workspaceId: w.workspace._id });
  const client = useConvex();
  const homes = useHomeChoices();
  const leave = useMutation(api.members.leave);
  const navigate = useNavigate();
  const [asking, setAsking] = useState(false);
  const name = w.workspace.name;
  const owners = rows?.filter((r) => r.member.kind === 'human' && r.member.role === 'owner').length ?? 0;
  const soleOwner = w.me.role === 'owner' && owners <= 1;
  return (
    <SettingsRow
      title="Leave workspace"
      description={
        soleOwner
          ? 'You are its only owner. Make someone else an owner first'
          : 'You lose access. What you wrote stays, under your name'
      }
    >
      <Button
        variant="secondary"
        size="sm"
        aria-haspopup="dialog"
        disabled={!rows || soleOwner}
        onClick={() => setAsking(true)}
      >
        Leave
      </Button>
      <ConfirmDialog
        open={asking}
        onOpenChange={setAsking}
        title={`Leave ${name}?`}
        description={`You lose access to ${name} and everything in it. Devices you connected to it are disconnected, and their AIs leave with you. What you wrote stays, under your name. To come back, you need a new ${w.cloudPlan ? 'invitation' : 'invite code'}.`}
        confirmLabel="Leave"
        destructive
        onConfirm={async () => {
          leaving.add(w.workspace._id);
          try {
            if (w.cloudPlan) {
              const dashboard = await changeCloudAccount(client, { action: 'leave' });
              if (homes) homes.open('local');
              else if (dashboard) window.location.replace(dashboard);
              return;
            }
            await leave({ workspaceId: w.workspace._id });
          } catch (e) {
            leaving.delete(w.workspace._id);
            throw e;
          }
          toast.success(`You left ${name}`);
          navigate('/', { replace: true });
        }}
      />
    </SettingsRow>
  );
}

/* ---------- Members ---------- */

function WhoShares() {
  const w = useWorkspace();
  const setMembersCanShare = useMutation(api.sharing.setMembersCanShare);
  return (
    <SettingsGroup title="Sharing">
      <SettingsRow
        title="Members can share projects"
        description="Members can let guests into the projects they can edit. Guests never can."
        htmlFor="members-share"
      >
        <Switch
          requiresServer
          id="members-share"
          checked={w.workspace.membersCanShare === true}
          onCheckedChange={(on) =>
            void setMembersCanShare({ workspaceId: w.workspace._id, on }).catch((e) => toast.error(errorText(e)))
          }
        />
      </SettingsRow>
    </SettingsGroup>
  );
}

type Row = FunctionReturnType<typeof api.members.list>[number];
type Role = Row['member']['role'];

/** What a change to several returns (lib/many.ts). */
type Many = { done: number; skipped: { id: string; reason: string }[] };

const ROLES: { value: Role; label: string }[] = [
  { value: 'owner', label: 'Owner' },
  { value: 'admin', label: 'Admin' },
  { value: 'member', label: 'Member' },
  { value: 'guest', label: 'Guest' },
];
const roleLabel = (r: Role) => ROLES.find((x) => x.value === r)?.label ?? r;

export function Members({ onInvite }: { onInvite: () => void }) {
  const w = useWorkspace();
  const rows = useQuery(api.members.list, { workspaceId: w.workspace._id });
  // The dialog follows the member's live row, so access saved or removed in it shows when you pick that place again.
  const [editingId, setEditingId] = useState<Row['member']['_id'] | null>(null);
  const editing = editingId ? rows?.find((r) => r.member._id === editingId) : undefined;
  // They left: let go of them, so the dialog does not open again by itself if they come back with a code.
  if (editingId && rows && !editing) setEditingId(null);
  const [removing, setRemoving] = useState<Row | null>(null);
  const admin = isAdmin(w);
  // An owner or admin ticks people and agents to change their role or remove them together (KOB-147); never
  // themselves, who leave from General.
  const { checked, toggle, clear } = useChecked();
  useEscapeClears(checked.size > 0, clear);
  const canChange = ({ member }: Row) =>
    admin && (!w.cloudPlan || isAgent(member)) && member._id !== w.me._id &&
    (member.role !== 'owner' || w.me.role === 'owner');
  const tickable = (rows ?? []).filter(canChange).map((r) => r.member._id as string);
  return (
    <>
      <QueryState
        data={rows}
        skeleton={<ListSkeleton density="two-line" rows={4} />}
        empty={
          <Empty
            line="Nobody here yet"
            action={admin ? { label: 'Invite', icon: UserPlus, onClick: onInvite } : undefined}
            texture={false}
          />
        }
      >
        {(all) => {
          const humans = all.filter((r) => r.member.kind === 'human');
          const agents = all.filter((r) => isAgent(r.member));
          const list = (label: string, items: Row[]) => (
            <SettingsList title={label} count={items.length} empty={!items.length}>
              <List aria-label={label} density="two-line" columns={['24px']} reserve={{ menu: admin }}>
                {items.map((r) => (
                  <MemberRow
                    key={r.member._id}
                    row={r}
                    selected={canChange(r) && checked.has(r.member._id)}
                    onSelectedChange={
                      canChange(r)
                        ? (_, range) => toggle(tickable, tickable.indexOf(r.member._id), range)
                        : undefined
                    }
                    onEdit={(r) => setEditingId(r.member._id)}
                    onRemove={setRemoving}
                  />
                ))}
              </List>
            </SettingsList>
          );
          return (
            <>
              {admin && w.cloudPlan ? <CloudPeople humans={humans} /> : list('People', humans)}
              {list('AIs', agents)}
            </>
          );
        }}
      </QueryState>
      {admin && <MembersBar chosen={(rows ?? []).filter((r) => canChange(r) && checked.has(r.member._id))} onClear={clear} />}
      {editing && <AccessDialog row={editing} onClose={() => setEditingId(null)} />}
      {removing && <RemoveMember row={removing} onClose={() => setRemoving(null)} />}
    </>
  );
}

function MemberRow({
  row: r,
  selected,
  onSelectedChange,
  onEdit,
  onRemove,
}: {
  row: Row;
  selected: boolean;
  onSelectedChange?: (v: boolean, range: boolean) => void;
  onEdit: (r: Row) => void;
  onRemove: (r: Row) => void;
}) {
  const w = useWorkspace();
  const setRole = useMutation(api.members.setRole);
  const reason = useServerReason();
  const me = r.member._id === w.me._id;
  const agent = r.member.kind === 'agent';
  const admin = isAdmin(w) && (!w.cloudPlan || agent);
  // Owners and admins reach everything; changing your own role, or an owner's when you are not one, is not offered.
  const canRole = !!onSelectedChange && !agent;
  const canAccess = admin && !(me && (r.member.role === 'owner' || r.member.role === 'admin'));
  const menu: MenuItemSpec[] = [
    ...(canAccess ? [{ id: 'access', label: 'Edit access', icon: UserRoundCog, onSelect: () => onEdit(r) }] : []),
    ...(onSelectedChange
      ? [
          { separator: true } as const,
          { id: 'remove', label: 'Remove from workspace', icon: UserMinus, danger: true, onSelect: () => onRemove(r) },
        ]
      : []),
  ];
  return (
    <ListRow
      title={
        <>
          {aiName(r.member.name)}
          {me && <span className="text-subtle-foreground"> (you)</span>}
        </>
      }
      secondary={r.email}
      lead={[<Avatar key="a" name={aiName(r.member.name)} url={r.avatarUrl} agent={agent} size="md" />]}
      selected={selected}
      onSelectedChange={onSelectedChange}
      onOpen={canAccess ? () => onEdit(r) : undefined}
      menu={menu.length ? menu : undefined}
      checkLabel={`Select ${aiName(r.member.name)}`}
      menuLabel={`Actions for ${aiName(r.member.name)}`}
      persistentActions={
        canRole && reason ? (
          <Button why={reason} size="sm" variant="secondary" aria-label={`Role of ${aiName(r.member.name)}`}>
            {roleLabel(r.member.role)}
          </Button>
        ) : canRole ? (
          <OptionSelect
            aria-label={`Role of ${aiName(r.member.name)}`}
            size="sm"
            className="w-28"
            value={r.member.role}
            onChange={(v) =>
              void setRole({ memberId: r.member._id, role: v as Role })
                .then((done) =>
                  toast.success(`${aiName(r.member.name)} is now ${roleLabel(v as Role).toLowerCase()}`, {
                    description: done ? lostText(done.lost) : undefined,
                  }),
                )
                .catch((e) => toast.error(errorText(e)))
            }
            options={ROLES.filter((x) => x.value !== 'owner' || w.me.role === 'owner')}
          />
        ) : (
          <span className="text-(length:--text-reading-note) text-subtle-foreground">{roleLabel(r.member.role)}</span>
        )
      }
    />
  );
}

/** Role and Remove for the ticked people and agents (KOB-147). */
function MembersBar({ chosen, onClear }: { chosen: Row[]; onClear: () => void }) {
  const w = useWorkspace();
  const setRoleMany = useMutation(api.members.setRoleMany);
  const removeMany = useMutation(api.members.removeMany);
  const [busy, setBusy] = useState(false);
  // Which members the remove dialog is about, fixed when Remove is pressed.
  const [removing, setRemoving] = useState<{ rows: Row[]; open: boolean } | null>(null);
  const nameOf = (rows: Row[]) => (id: string) => aiName(rows.find((r) => r.member._id === id)?.member.name ?? 'one');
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
  const roles = ROLES.filter((x) => x.value !== 'owner' || w.me.role === 'owner');
  const names = removing?.rows.map((r) => aiName(r.member.name)) ?? [];
  const roleItems: MenuItemSpec[] = roles.map(({ value, label }) => ({
    id: value,
    label,
    onSelect: () =>
      void act(
        chosen,
        () => setRoleMany({ workspaceId: w.workspace._id, memberIds, role: value }),
        (r) =>
          !r.done
            ? 'No roles changed'
            : `${plural(r.done, 'member')} made ${label.toLowerCase()}${'lost' in r ? '. They keep only the projects shared with them' : ''}`,
      ),
  }));
  return (
    <>
      {chosen.length > 0 && (
        <SelectionDock count={chosen.length} label="Selected members" onClear={onClear}>
          <DropdownMenu>
            <DropdownMenuTrigger render={
              <Button requiresServer size="sm" variant="ghost" disabled={busy}
                why={chosen.every((r) => isAgent(r.member)) ? 'Only people have roles' : undefined} />
            }>
              <UserCog aria-hidden /> Role
            </DropdownMenuTrigger>
            <MenuPopup items={roleItems} width="sm" />
          </DropdownMenu>
          <Button
            size="sm"
            variant="ghost"
            className="text-danger-fg hover:text-danger-fg"
            disabled={busy}
            aria-haspopup="dialog"
            onClick={() => setRemoving({ rows: chosen, open: true })}
          >
            <UserMinus aria-hidden /> Remove
          </Button>
        </SelectionDock>
      )}
      <ConfirmDialog
        open={!!removing?.open}
        onOpenChange={(open) => !open && setRemoving((r) => r && { ...r, open: false })}
        title={`Remove ${names.length === 1 ? names[0] : plural(names.length, 'member')} from ${w.workspace.name}?`}
        description={`${names.slice(0, 5).join(', ')}${names.length > 5 ? ` and ${names.length - 5} more` : ''} lose access to ${w.workspace.name} and everything in it. Devices people connected are disconnected, and their AIs leave too. What they wrote stays under their names. A person comes back only with a new invite code.`}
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

/** What one person or agent reaches, project by project. The role is changed in their row. */
function AccessDialog({ row, onClose }: { row: Row; onClose: () => void }) {
  const w = useWorkspace();
  const setAccess = useMutation(api.members.setAccess);
  const guest = row.member.kind === 'human' && row.member.role === 'guest';
  const grantFor = (r: string) => row.grants.find((g) => (r === 'workspace' ? !g.projectId : g.projectId === r));
  const first =
    guest && !grantFor('workspace')
      ? (row.grants.find((g) => g.projectId)?.projectId ?? w.projects[0]?.project._id ?? 'workspace')
      : 'workspace';
  const [place, setPlace] = useState<string>(first);
  const [perms, setPerms] = useState<Perms | null>(grantFor(first)?.perms ?? null);
  const elevated = row.member.role === 'owner' || row.member.role === 'admin';
  const agent = row.member.kind === 'agent';
  const keys = useQuery(api.keys.list, agent ? { workspaceId: w.workspace._id } : 'skip');
  const deviceKey = keys?.find((k) => k.agents.includes(row.member.name));

  const pick = (r: string) => {
    setPlace(r);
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
  const projectId = place === 'workspace' ? undefined : (place as Id<'projects'>);
  const needsProject =
    guest && !projectId ? (w.projects.length ? 'Choose a project for guest access' : 'Create a project first') : undefined;
  // Once a legacy workspace grant is removed, switch to a valid project before offering access again.
  if (needsProject && first !== 'workspace') pick(first);
  const places = [
    ...(!guest || grantFor('workspace') ? [{ value: 'workspace', label: 'Whole workspace' }] : []),
    ...w.projects.map((p) => ({ value: p.project._id, label: p.project.name })),
  ];
  const note = (text: string) => <p className="text-sm text-muted-foreground">{text}</p>;

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent data-guard size="md">
        <DialogHeader>
          <DialogTitle>{aiName(row.member.name)}</DialogTitle>
        </DialogHeader>
        <div className="space-y-4">
          {agent &&
            deviceKey &&
            note(`Never more than its device, ${deviceKey.label}, allows: ${describePerms(deviceKey.perms)}.`)}
          {row.workspaceKey &&
            note(
              `Its workspace API key decides what it reaches: ${keyReach(row.workspaceKey, w)}, until ${keyDay(row.workspaceKey.expiresAt)}. An owner makes a new key under Devices to change it.`,
            )}
          {guest && grantFor('workspace') && (
            <p role="note" className="rounded-md bg-warning-bg px-3 py-2 text-sm text-warning-fg">
              This guest still reaches the whole workspace. Pick Whole workspace below and remove it to keep them to
              their projects.
            </p>
          )}
          {row.workspaceKey ? null : elevated ? (
            note(`${roleLabel(row.member.role)}s reach everything, in every project.`)
          ) : (
            <>
              {places.length > 0 && (
                <div className="flex items-center justify-between gap-3">
                  <Label htmlFor="member-place">Access in</Label>
                  <OptionSelect
                    id="member-place"
                    aria-label="Access in"
                    className="w-56"
                    value={place}
                    onChange={pick}
                    options={places}
                  />
                </div>
              )}
              {needsProject && perms ? note(describePerms(perms)) : perms ? (
                <PermsEditor idPrefix="member" value={perms} onChange={setPerms} />
              ) : (
                <div className="flex items-center justify-between gap-3">
                  {note('No access here.')}
                  <Button
                    why={needsProject}
                    size="sm"
                    variant="secondary"
                    onClick={() => setPerms(guest ? GUEST_PERMS : PRESETS[1].perms)}
                  >
                    Give access
                  </Button>
                </div>
              )}
            </>
          )}
        </div>
        <DialogFooter className="sm:justify-between">
          {perms && !elevated && !row.workspaceKey ? (
            <Button
              requiresServer
              variant="ghost"
              onClick={() =>
                void run(async () => {
                  await setAccess({ memberId: row.member._id, projectId, perms: null });
                  setPerms(null);
                }, 'Access removed')
              }
            >
              Remove access
            </Button>
          ) : (
            <span />
          )}
          <div className="flex gap-2">
            <Button variant="ghost" onClick={onClose}>
              Close
            </Button>
            {perms && !elevated && !row.workspaceKey && (
              <Button
                requiresServer
                why={needsProject}
                onClick={() =>
                  void run(() => setAccess({ memberId: row.member._id, projectId, perms }), 'Access saved')
                }
              >
                Save access
              </Button>
            )}
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Removing someone cuts off their access at once, so it asks first, naming who and from what. */
function RemoveMember({ row, onClose }: { row: Row; onClose: () => void }) {
  const w = useWorkspace();
  const remove = useMutation(api.members.remove);
  const { kind } = row.member;
  const name = aiName(row.member.name);
  return (
    <ConfirmDialog
      open
      onOpenChange={(o) => !o && onClose()}
      title={`Remove ${name} from ${w.workspace.name}?`}
      description={
        kind === 'agent'
          ? `${name} loses access to ${w.workspace.name}. What it wrote stays under its name.`
          : `${name} loses access to ${w.workspace.name} and everything in it. Devices they connected are disconnected, and their AIs leave too. What they wrote stays under their name. They can come back only with a new invite code.`
      }
      confirmLabel="Remove"
      destructive
      onConfirm={async () => {
        await remove({ memberId: row.member._id });
        toast.success(`${name} removed`);
        onClose();
      }}
    />
  );
}

/* ---------- Invite codes ---------- */

/** How often a code was used, said as a fact rather than a bare number: "Not used yet", "Used 2 of 5". */
export function usesText(uses: number, maxUses?: number): string {
  if (maxUses) return `Used ${uses} of ${maxUses}`;
  if (uses === 0) return 'Not used yet';
  return uses === 1 ? 'Used once' : `Used ${uses} times`;
}

function Codes() {
  const w = useWorkspace();
  const codes = useQuery(api.rooms.listCodes, { workspaceId: w.workspace._id });
  const revoke = useMutation(api.rooms.revokeCode);
  const now = Date.now();
  return (
    <QueryState
      data={codes}
      skeleton={<ListSkeleton density="two-line" rows={4} trailingColumns={['120px']} />}
      // One line: New code is the button above, so it is not offered twice.
      empty={<Empty line="No invite codes yet" texture={false} />}
    >
      {(all) => (
        <List
          aria-label="Invite codes"
          density="two-line"
          columns={[]}
          trailingColumns={['120px']}
        >
          {all.map((c) => {
            const dead =
              c.revoked ||
              (c.expiresAt !== undefined && c.expiresAt < now) ||
              (c.maxUses !== undefined && c.uses >= c.maxUses);
            const place = c.projectName ?? 'Whole workspace';
            const ends = c.revoked
              ? 'Revoked'
              : c.expiresAt
                ? c.expiresAt < now
                  ? 'Expired'
                  : `Ends ${ago(c.expiresAt, now)}`
                : 'Never ends';
            return (
              <ListRow
                key={c._id}
                title={<span className={dead ? 'font-mono text-subtle-foreground' : 'font-mono'}>{c.display}</span>}
                // A long project name and its access are what the line cuts off, never the date.
                secondary={`${ends} · ${place} · ${describePerms(c.perms)}`}
                trailing={[
                  <span key="u" className="tabular-nums">
                    {usesText(c.uses, c.maxUses)}
                  </span>,
                ]}
                menuLabel={`Actions for code ${c.display}`}
                menu={
                  dead
                    ? undefined
                    : [
                        {
                          id: 'revoke',
                          label: 'Revoke',
                          icon: Trash2,
                          danger: true,
                          onSelect: () =>
                            void askThenRevoke(
                              `code ${c.display}`,
                              'Nobody can join with it any more. People already in stay in.',
                              () => revoke({ codeId: c._id }),
                              'Code revoked',
                            ),
                        },
                      ]
                }
              />
            );
          })}
        </List>
      )}
    </QueryState>
  );
}

/* ---------- Export ---------- */

function Exports() {
  const w = useWorkspace();
  const local = useLocality() === 'local';
  const userId = w.me.userId;
  // An import makes another workspace, and a KRNL Cloud address holds only its own.
  const canImport = useCanImport() && !w.cloudPlan;
  return (
    <>
      <SettingsGroup>
        {isAdmin(w) && (
          <ExportRow
            target={{ scope: 'workspace', workspaceId: w.workspace._id }}
            title="Export workspace"
            description="A ZIP of every table, page, issue, channel and file. No keys"
            action="Export workspace"
          />
        )}
        {userId && (
          <ExportRow
            target={{ scope: 'personal', userId }}
            title="Export my data"
            description="Your profile, History, messages and comments"
            action="Export my data"
          />
        )}
      </SettingsGroup>
      {canImport && (
        <SettingsList title="Import a workspace export">
          <p className="mb-3 text-xs text-subtle-foreground">
            {local
              ? 'Makes a new workspace from a ZIP that Export workspace made. Keys and other secrets stay out.'
              : 'Makes a new workspace you own from an export ZIP. Others come in as former members; secrets stay out.'}
          </p>
          <ImportCard />
        </SettingsList>
      )}
    </>
  );
}

/* ---------- Devices ---------- */

/** What a workspace API key lets its agent do, and where: "read only in Vale, Launch". */
function keyReach(k: { level: 'read' | 'write'; projects: Id<'projects'>[] }, w: Workspace) {
  const names = k.projects.map((id) => w.projects.find((p) => p.project._id === id)?.project.name).filter(Boolean);
  return `${k.level === 'read' ? 'read only' : 'read and write'} in ${names.length ? names.join(', ') : 'no project left'}`;
}

function describePerms(p: Perms) {
  const key = presetOf(p);
  if (key !== 'custom') return PRESETS.find((x) => x.key === key)!.label;
  return (Object.keys(p) as (keyof Perms)[]).map((f) => `${FEATURE_LABELS[f]}: ${LEVEL_LABELS[p[f]]}`).join(', ');
}

/** A device counts as online while its key was used in the last few minutes (as on the Agents page). */
const ONLINE_MS = 3 * 60_000;

/** The keys in use, then the revoked ones, each newest first. */
const inUseFirst = <K extends { revoked: boolean }>(keys?: K[]) => keys && [...keys].sort((a, b) => Number(a.revoked) - Number(b.revoked));

type Ticks = { checked: ReadonlySet<string>; onCheck: (id: string, range: boolean) => void };

/** Device keys, and for an owner workspace API keys, ticked together to revoke several at once (KOB-147). */
function Keys() {
  const w = useWorkspace();
  const devices = inUseFirst(useQuery(api.keys.list, { workspaceId: w.workspace._id }));
  const owner = w.me.role === 'owner';
  const scoped = inUseFirst(useQuery(api.keys.workspaceKeys, owner ? { workspaceId: w.workspace._id } : 'skip'));
  const { checked, toggle, clear } = useChecked();
  useEscapeClears(checked.size > 0, clear);
  const ticks = (live: string[]): Ticks => ({ checked, onCheck: (id, range) => toggle(live, live.indexOf(id), range) });
  const named = [
    ...(devices ?? []).map((k) => ({ id: k._id, name: k.label, live: !k.revoked })),
    ...(scoped ?? []).map((k) => ({ id: k._id, name: k.name, live: !k.revoked })),
  ];
  return (
    <>
      <PortMovedNotice />
      <div className="mb-10 empty:hidden">
        <LocalRunner />
      </div>
      <DeviceKeys keys={devices} ticks={ticks((devices ?? []).filter((k) => !k.revoked).map((k) => k._id))} />
      {owner && (
        <WorkspaceKeys keys={scoped} ticks={ticks((scoped ?? []).filter((k) => !k.revoked).map((k) => k._id))} />
      )}
      <KeysBar chosen={named.filter((k) => k.live && checked.has(k.id))} onClear={clear} />
      {/* A self-hosted server's own devices and invites, for its admin: asked for only where the server has them. */}
      <SettingsServerDevices />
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
        <SelectionDock
          count={chosen.length}
          label="Selected keys"
          actions={[
            {
              id: 'revoke',
              label: 'Revoke',
              icon: KeyRound,
              danger: true,
              onSelect: () => setRevoking({ keys: chosen, open: true }),
            },
          ]}
          onClear={onClear}
        />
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
        }}
      />
    </>
  );
}

/** What revoking keys does, said before it happens, the same for one key in its row and for several ticked. */
function revokeText(names: string[]) {
  const one = names.length === 1;
  const them = one ? 'it' : 'them';
  return `${names.slice(0, 5).join(', ')}${names.length > 5 ? ` and ${names.length - 5} more` : ''} ${one ? 'stops' : 'stop'} working at once: every agent on ${them} is cut off, and runs waiting for ${them} end. This cannot be undone; a device connects again with a new key.`;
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

const revokeItem = (name: string, onRevoke: () => Promise<unknown>): MenuItemSpec => ({
  id: 'revoke',
  label: 'Revoke',
  icon: KeyRound,
  danger: true,
  onSelect: () => void askThenRevoke(name, revokeText([name]), onRevoke, 'Key revoked'),
});

/** The last characters of a key's secret, the way a person tells two keys apart. */
const hintOf = (hint: string) => <span className="font-mono">…{hint}</span>;

function DeviceKeys({
  keys,
  ticks,
}: {
  keys: FunctionReturnType<typeof api.keys.list> | undefined;
  ticks: Ticks;
}) {
  const w = useWorkspace();
  // Each key's runner (its kit, Update) and who may start runs on it (spec 7: devices live here, not on Agents).
  const members = useQuery(api.members.list, { workspaceId: w.workspace._id });
  const policies = useQuotaQuery(api.runLimits.devices, { workspaceId: w.workspace._id });
  const latest = useLatestKit();
  const devices = useMemo(() => devicesOf((members ?? []).filter((m) => isAgent(m.member))), [members]);
  const [limits, setLimits] = useState<DevicePolicy | null>(null);
  const now = Date.now();
  return (
    <QueryState
      data={keys}
      skeleton={<ListSkeleton density="two-line" rows={3} trailingColumns={['136px']} />}
      // One line: Connect a device is the header's action, so it is not offered twice.
      empty={<Empty line="No devices connected" texture={false} />}
    >
      {(all) => (
        <SettingsList>
          {/* A revoked key can be neither ticked nor revoked again: keep its menu space so the times line up. */}
          <List
            aria-label="Devices"
            density="two-line"
            columns={['24px']}
            trailingColumns={['136px']}
            reserve={{ menu: true }}
          >
            {all.map((k) => {
              const policy = policies?.find((p) => p.keyId === k._id);
              return (
                <DeviceKeyRow
                  key={k._id}
                  k={k}
                  device={devices.find((d) => d.keyId === k._id)}
                  policy={policy}
                  latest={latest}
                  now={now}
                  ticks={ticks}
                  onLimits={policy && !k.revoked ? () => setLimits(policy) : undefined}
                />
              );
            })}
          </List>
          {limits && <RunLimitsDialog device={limits} members={members ?? []} onClose={() => setLimits(null)} />}
        </SettingsList>
      )}
    </QueryState>
  );
}

/** One device: its key, when it was last seen, and its runner's kit, with Update and who can start runs on it. */
function DeviceKeyRow({
  k,
  device,
  policy,
  latest,
  now,
  ticks,
  onLimits,
}: {
  k: FunctionReturnType<typeof api.keys.list>[number];
  device: Device | undefined;
  policy: DevicePolicy | undefined;
  latest: string | null;
  now: number;
  ticks: Ticks;
  onLimits?: () => void;
}) {
  const w = useWorkspace();
  const revoke = useMutation(api.keys.revoke);
  const own = policy?.ownerId === w.me._id;
  const runner = useDeviceDetails({ device: k.revoked ? undefined : device, latest, now, canUpdate: isAdmin(w) || own, own });
  const online = !k.revoked && !k.runnerStopped && !!k.lastUsedAt && now - k.lastUsedAt < ONLINE_MS;
  const used = k.revoked
    ? 'Revoked'
    : k.runnerStopped
      ? 'Offline'
      : online
        ? 'Online'
        : k.lastUsedAt
          ? `Seen ${past(k.lastUsedAt, now)}`
          : 'Never used';
  const facts = (
    <>
      {hintOf(k.hint)}
      {/* What needs doing comes first: a row's line is cut off at its end. */}
      {[...runner.facts, ...(k.agents.length ? [k.agents.map(aiName).join(', ')] : [])].map((f) => ` · ${f}`).join('')}
    </>
  );
  const menu: MenuItemSpec[] = [
    ...runner.menu,
    ...(onLimits ? [{ id: 'limits', label: 'Who can start runs', icon: ShieldCheck, onSelect: onLimits }] : []),
    revokeItem(k.label, () => revoke({ keyId: k._id })),
  ];
  return (
    <ListRow
      title={k.label}
      lead={[<MonitorSmartphone key="device" aria-hidden className="size-4" />]}
      secondary={facts}
      trailing={[
        <span key="u" className={online ? 'text-muted-foreground' : undefined}>
          {used}
        </span>,
      ]}
      persistentActions={runner.action}
      disabled={k.revoked}
      selected={ticks.checked.has(k._id)}
      onSelectedChange={k.revoked ? undefined : (_, range) => ticks.onCheck(k._id, range)}
      menuLabel={`Actions for ${k.label}`}
      menu={k.revoked ? undefined : menu}
      onOpen={onLimits}
    />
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
    <SettingsList
      title="Keys for bots and scripts"
      action={
        <Button variant="ghost" size="sm" aria-haspopup="dialog" onClick={() => setMaking(true)}>
          <Plus aria-hidden /> New key
        </Button>
      }
    >
      <QueryState
        data={keys}
        skeleton={<ListSkeleton density="compact" rows={2} trailingColumns={['120px']} />}
        empty={<p className="text-sm text-muted-foreground">No keys for bots or scripts yet</p>}
      >
        {(all) => (
          <List
            aria-label="Keys for bots and scripts"
            density="compact"
            columns={['24px']}
            trailingColumns={['120px']}
            reserve={{ menu: true }}
          >
            {all.map((k) => {
              const expired = k.expiresAt <= now;
              const reach = `${k.level === 'read' ? 'Read only' : 'Read and write'} in ${k.projects.map((p) => p.name).join(', ') || 'no project left'}`;
              const ends = k.revoked ? 'Revoked' : `${expired ? 'Ended' : 'Ends'} ${keyDay(k.expiresAt)}`;
              return (
                <ListRow
                  key={k._id}
                  title={k.name}
                  lead={[<KeyRound key="key" aria-hidden className="size-4" />]}
                  meta={
                    <>
                      {hintOf(k.hint)} · {reach}
                    </>
                  }
                  trailing={[<span key="e">{ends}</span>]}
                  disabled={k.revoked || expired}
                  selected={ticks.checked.has(k._id)}
                  onSelectedChange={k.revoked ? undefined : (_, range) => ticks.onCheck(k._id, range)}
                  menuLabel={`Actions for ${k.name}`}
                  menu={k.revoked ? undefined : [revokeItem(k.name, () => revoke({ keyId: k._id }))]}
                />
              );
            })}
          </List>
        )}
      </QueryState>
      {making && <NewWorkspaceKey onClose={() => setMaking(false)} />}
    </SettingsList>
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
      <DialogContent data-guard size="md">
        <DialogHeader>
          <DialogTitle>{made ? `Key for ${made.name}` : 'New workspace API key'}</DialogTitle>
        </DialogHeader>
        {made ? (
          <div className="space-y-2">
            <p className="text-sm text-muted-foreground">
              Copy it now: it is shown once. It works until {keyDay(made.until)}.
            </p>
            <div className="flex items-center gap-2">
              <Input
                readOnly
                value={made.key}
                aria-label="The new key"
                className="font-mono text-sm"
                onFocus={(e) => e.currentTarget.select()}
              />
              <Button
                variant="secondary"
                onClick={() =>
                  void navigator.clipboard.writeText(made.key).then(
                    () => toast.success('Key copied'),
                    () => toast.error('Copy it by hand'),
                  )
                }
              >
                <Copy aria-hidden /> Copy
              </Button>
            </div>
            {/* How to use it (M15): the MCP address and header, and the commands for Claude Code and Codex. */}
            <p className="pt-4 text-sm font-medium">Connect with it</p>
            <ClientRecipe api={homeAddress().api} apiKey={made.key} />
          </div>
        ) : (
          <div className="space-y-5">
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
              <legend className="mb-1 text-sm font-medium">Projects</legend>
              <ul className="-mx-2 max-h-56 overflow-y-auto">
                {projects.map(({ project: p }) => (
                  <li key={p._id}>
                    <label className="flex h-8 items-center gap-3 rounded-md px-2 hover:bg-fill-hover max-md:h-11">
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
                      <span className="min-w-0 flex-1 truncate text-sm">{p.name}</span>
                    </label>
                  </li>
                ))}
              </ul>
            </fieldset>
            <fieldset>
              <legend className="mb-2 text-sm font-medium">Access</legend>
              <RadioGroup value={level} onValueChange={(v) => setLevel(v as 'read' | 'write')} className="gap-2">
                <label className="flex items-center gap-3 text-sm">
                  <RadioGroupItem value="read" /> Read only
                </label>
                <label className="flex items-center gap-3 text-sm">
                  <RadioGroupItem value="write" /> Read and write
                </label>
              </RadioGroup>
            </fieldset>
            <div className="flex items-center justify-between gap-3">
              <Label htmlFor="key-days">Ends after</Label>
              <OptionSelect
                id="key-days"
                aria-label="Ends after"
                className="w-40"
                value={days}
                onChange={setDays}
                options={KEY_DAYS.map((d) => ({ value: String(d), label: d === 365 ? duration(1, 'year') : duration(d, 'day') }))}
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
              <Button requiresServer disabled={!ready} onClick={() => void make()}>
                Make key
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

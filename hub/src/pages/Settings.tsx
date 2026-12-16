import { useMemo, useState } from 'react';
import { useMutation, useQuery } from 'convex/react';
import { useNavigate, useParams } from 'react-router';
import { formatDistanceToNowStrict } from 'date-fns';
import {
  Cloud,
  Copy,
  KeyRound,
  Monitor,
  Moon,
  MonitorSmartphone,
  Plus,
  ShieldCheck,
  Sun,
  Trash2,
  UserCog,
  UserMinus,
  UserPlus,
  UserRoundCog,
} from 'lucide-react';
import { toast } from 'sonner';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import type { FunctionReturnType } from 'convex/server';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { Checkbox } from '@/components/ui/checkbox';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import { SegmentedControl } from '@/components/ui/segmented';
import { OptionSelect } from '@/components/OptionSelect';
import { List, ListRow } from '@/components/ui/list-row';
import { ListSkeleton } from '@/components/ui/skeleton';
import { Empty } from '@/components/ui/empty';
import { Toolbar, type ToolbarAction } from '@/components/ui/toolbar';
import { MenuPopup, type MenuItemSpec } from '@/components/ui/context-menu';
import { DropdownMenu, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { SelectionDock } from '@/components/SelectionBar';
import { PageHeader } from '@/shell/PageHeader';
import { QueryState } from '@/shell/QueryState';
import { Avatar } from '@/shell/Avatar';
import { InviteDialog } from '@/shell/InviteDialog';
import { PermsEditor } from '@/shell/PermsEditor';
import { useLocality } from '@/shell/locality';
import { useHomeChoices } from '@/homes/HomeSwitcher';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { confirmAction } from '@/lib/confirm';
import { FEATURE_LABELS, LEVEL_LABELS, PRESETS, presetOf, type Perms } from '@/shell/access';
import { isAdmin, useWorkspace } from '@/shell/workspace';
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
import { SettingsCloud } from '@/pages/SettingsCloud';
import { WorkspaceRules } from '@/rules/WorkingRules';
import { DeleteAccount, DeleteWorkspace } from '@/pages/SettingsDeletion';
import { ConnectDevice } from '@/agents/ConnectDevice';
import { errorText } from '@/lib/errors';
import { isMac } from '@/lib/keys';
import { useTheme } from '@/lib/theme';
import { useTexture, type Texture } from '@/lib/texture';
import { useIsMobile } from '@/hooks/use-mobile';
import { manyToast, plural, useChecked, useEscapeClears } from '@/lib/selection';
import { isAgent } from '@/lib/members';
import { KEY_DAYS, KEY_DAY, keyDay } from '../../shared/workspaceKeys';
import {
  AutosaveInput,
  SettingsFrame,
  SettingsGroup,
  SettingsList,
  SettingsNav,
  SettingsNavPage,
  SettingsRow,
  type SettingsTab,
} from '@/pages/SettingsSection';
import { ConnectorsSettings } from '@/connectors/ConnectorsSettings';
import { useConnectorsStatus } from '@/connectors/useConnectorsStatus';

type Workspace = ReturnType<typeof useWorkspace>;

/**
 * The workspace's settings tabs, in order. Their keys are the old addresses, so links keep working ('agents' is
 * Devices). A local workspace is one person: no Members and no invite codes, and Sharing in their place says so and
 * offers KRNL Cloud (spec 4.2).
 */
/** `connectors` when this core runs connectors: the desktop app's own core, which says so by answering. */
export function settingsTabs(w: Workspace, local: boolean, connectors = false): SettingsTab[] {
  const admin = isAdmin(w);
  return [
    { key: 'general', label: 'General', show: true },
    { key: 'members', label: 'Members', show: !local },
    { key: 'sharing', label: 'Sharing', show: local },
    { key: 'rules', label: 'Working rules', show: true },
    { key: 'codes', label: 'Invite codes', show: admin && !local },
    { key: 'agents', label: 'Devices', show: admin },
    { key: 'archive', label: 'Archive', show: admin },
    { key: 'export', label: 'Export', show: true },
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
  if (key === 'sharing') return 'Sharing is for a workspace on one computer, and this one is not';
  if (key === 'connectors' && isAdmin(w)) return "Connectors run only in this computer's own home, not on a server";
  if (ADMIN_TABS.has(key)) return 'Only an admin of this workspace can open these settings';
  return 'This page does not exist';
}

/**
 * Settings (spec 7): the nav and one tab, centred. On a phone `/settings` is the nav as a page and each tab its own
 * page with a back arrow.
 */
export function Settings() {
  const { tab } = useParams();
  const w = useWorkspace();
  const local = useLocality() === 'local';
  const phone = useIsMobile();
  const [dialog, setDialog] = useState<'invite' | 'device' | null>(null);
  const base = `/w/${w.workspace._id}/settings`;
  const connectorsState = useConnectorsStatus();
  const tabs = settingsTabs(w, local, !!connectorsState.status);
  const key = tab ?? 'general';
  // Connectors are asked of the core as the page opens: until it answers, its address waits rather than saying no.
  const asking = key === 'connectors' && isAdmin(w) && connectorsState.status === undefined;
  const current = tabs.find((t) => t.key === key) ?? (asking ? { key, label: 'Connectors' } : undefined);
  const hrefOf = (k: string) => (k === 'general' && !phone ? base : `${base}/${k}`);
  // A tab this workspace does not have, or this person may not open: say so, never a silent jump to General.
  if (!current) return <TabNotFound line={missingTabLine(key, w, local)} base={base} />;
  if (phone && !tab)
    return (
      <>
        <PageHeader trail={[{ label: 'Settings' }]} />
        <SettingsNavPage tabs={tabs} hrefOf={hrefOf} label="Settings sections" />
      </>
    );
  const actions: Record<string, ToolbarAction | undefined> = {
    members: isAdmin(w) ? { label: 'Invite', icon: UserPlus, onClick: () => setDialog('invite') } : undefined,
    codes: { label: 'New code', icon: Plus, onClick: () => setDialog('invite') },
    agents: { label: 'Connect a device', icon: MonitorSmartphone, onClick: () => setDialog('device') },
  };
  const action = actions[key];
  return (
    <>
      <PageHeader
        trail={phone ? [{ label: 'Settings', href: base }, { label: current.label }] : [{ label: 'Settings' }]}
        actions={action ? <Toolbar action={action} /> : undefined}
      />
      <SettingsFrame
        title={current.label}
        nav={<SettingsNav tabs={tabs} current={key} hrefOf={hrefOf} label="Settings sections" />}
      >
        {key === 'general' && <General local={local} />}
        {key === 'members' && <Members onInvite={() => setDialog('invite')} />}
        {key === 'sharing' && <Sharing />}
        {key === 'rules' && <WorkspaceRules />}
        {key === 'codes' && <Codes onNew={() => setDialog('invite')} />}
        {key === 'agents' && <Keys />}
        {key === 'archive' && <SettingsArchive />}
        {key === 'export' && <Exports />}
        {key === 'connectors' && <ConnectorsSettings state={connectorsState} />}
      </SettingsFrame>
      {!local && <InviteDialog open={dialog === 'invite'} onOpenChange={(o) => setDialog(o ? 'invite' : null)} />}
      {dialog === 'device' && <ConnectDevice onClose={() => setDialog(null)} />}
    </>
  );
}

/** Not found inside Settings (spec 3.18): the trail, one line saying why, and the way back to Settings. */
function TabNotFound({ line, base }: { line: string; base: string }) {
  return (
    <>
      <PageHeader trail={[{ label: 'Settings', href: base }, { label: 'Not found' }]} />
      <div data-slot="not-found" className="relative flex-1">
        <Empty line={line} action={{ label: 'Go to Settings', href: base }} />
      </div>
    </>
  );
}

/* ---------- Sharing ---------- */

/**
 * A local workspace's Sharing tab (spec 4.2): it is one person's, on this computer, so there is no one to invite.
 * The way to work with others is a KRNL Cloud home, with a workspace of its own: nothing here moves into KRNL Cloud
 * (its core has no move routes yet, `moveTargets`), so the copy never says it does. Moving the whole home to a
 * server of one's own does work, from General, so the card says where.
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
          make a workspace there. Nothing in this one moves to KRNL Cloud. To share it, move this computer's home to your
          own server from General.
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
      <p className="mt-3 text-sm text-subtle-foreground">Agents keep their own access. Manage it in Devices.</p>
      {homes?.dialogs}
    </>
  );
}

/* ---------- General ---------- */

const THEMES = [
  { value: 'system', label: 'System', icon: Monitor },
  { value: 'light', label: 'Light', icon: Sun },
  { value: 'dark', label: 'Dark', icon: Moon },
];

const TEXTURES: { value: Texture; label: string }[] = [
  { value: 'none', label: 'None' },
  { value: 'dither', label: 'Dither' },
  { value: 'grain', label: 'Grain' },
];

const TRIAGE_HELP =
  'When this is on, an issue an agent files with no assignee waits in Triage until a person accepts, closes or declines it, and other agents cannot move it. When it is off, agents’ issues go straight to the board.';

function General({ local }: { local: boolean }) {
  const w = useWorkspace();
  const update = useMutation(api.workspaces.update);
  const rename = useMutation(api.users.rename);
  const setTriage = useMutation(api.workspaces.setAgentTriage);
  const { theme, setTheme } = useTheme();
  const [texture, setTexture] = useTexture();
  const admin = isAdmin(w);
  // On a phone the segments fill the row's width (spec 3.7).
  const phone = useIsMobile();
  return (
    <>
      <SettingsGroup>
        <SettingsRow
          title="Your name"
          description={local ? 'How agents see you' : 'How people and agents see you'}
          htmlFor="my-name"
          wide
        >
          <AutosaveInput
            id="my-name"
            value={w.me.name}
            maxLength={80}
            className="w-60 max-md:w-full"
            onSave={(name) => rename({ name })}
          />
        </SettingsRow>
        {admin && (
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
              className="w-60 max-md:w-full"
              onSave={(name) => update({ workspaceId: w.workspace._id, name })}
            />
          </SettingsRow>
        )}
      </SettingsGroup>
      <SettingsGroup title="Appearance">
        <SettingsRow title="Theme" description="Follow the system, or stay light or dark" wide>
          <SegmentedControl
            aria-label="Theme"
            value={theme ?? 'system'}
            onValueChange={(v) => setTheme(v)}
            items={THEMES}
            block={phone}
          />
        </SettingsRow>
        <SettingsRow title="Texture" description="The faint print on the Inbox, empty pages and the sidebar" wide>
          <SegmentedControl
            aria-label="Texture"
            value={texture}
            onValueChange={setTexture}
            items={TEXTURES}
            block={phone}
          />
        </SettingsRow>
      </SettingsGroup>
      {admin && (
        <SettingsGroup title="Agents">
          <SettingsRow
            title="Triage"
            description="Agents’ unassigned issues wait for a person to accept them"
            help={TRIAGE_HELP}
            htmlFor="agent-triage"
          >
            <Switch
              id="agent-triage"
              checked={w.workspace.agentTriage === true}
              onCheckedChange={(on) =>
                void setTriage({ workspaceId: w.workspace._id, on }).catch((e) => toast.error(errorText(e)))
              }
            />
          </SettingsRow>
        </SettingsGroup>
      )}
      {/* Moving this computer's home to a server and back: the desktop app's window only. */}
      {admin && <SettingsMoveWorkspace />}
      {/* KRNL Cloud: this Cloud home's plan and billing, or how to have a workspace there. */}
      {admin && <SettingsCloud workspaceId={w.workspace._id} />}
      <SettingsGroup title="Danger">
        {!local && <LeaveWorkspace />}
        <DeleteWorkspace />
        <DeleteAccount />
      </SettingsGroup>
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
        description={`You lose access to ${name} and everything in it. Devices you connected to it are disconnected, and their agents leave with you. What you wrote stays, under your name. To come back, you need a new invite code.`}
        confirmLabel="Leave"
        destructive
        onConfirm={async () => {
          await leave({ workspaceId: w.workspace._id });
          toast.success(`You left ${name}`);
          navigate('/', { replace: true });
        }}
      />
    </SettingsRow>
  );
}

/* ---------- Members ---------- */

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
  const tickable = (rows ?? []).filter((r) => r.member._id !== w.me._id).map((r) => r.member._id as string);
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
              <List aria-label={label} density="two-line" columns={['24px']}>
                {items.map((r) => (
                  <MemberRow
                    key={r.member._id}
                    row={r}
                    selected={checked.has(r.member._id)}
                    onSelectedChange={
                      admin && r.member._id !== w.me._id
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
              {list('People', humans)}
              {list('Agents', agents)}
            </>
          );
        }}
      </QueryState>
      {admin && <MembersBar chosen={(rows ?? []).filter((r) => checked.has(r.member._id))} onClear={clear} />}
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
  const me = r.member._id === w.me._id;
  const admin = isAdmin(w);
  const agent = r.member.kind === 'agent';
  // Owners and admins reach everything; changing your own role, or an owner's when you are not one, is not offered.
  const canRole = admin && !me && !agent && !(r.member.role === 'owner' && w.me.role !== 'owner');
  const canAccess = admin && !(me && (r.member.role === 'owner' || r.member.role === 'admin'));
  const menu: MenuItemSpec[] = [
    ...(canAccess ? [{ id: 'access', label: 'Edit access', icon: UserRoundCog, onSelect: () => onEdit(r) }] : []),
    ...(admin && !me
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
          {r.member.name}
          {me && <span className="text-subtle-foreground"> (you)</span>}
        </>
      }
      secondary={r.email ?? summarize(r, w)}
      lead={[<Avatar key="a" name={r.member.name} url={r.avatarUrl} agent={agent} size="md" />]}
      selected={selected}
      onSelectedChange={onSelectedChange}
      onOpen={canAccess ? () => onEdit(r) : undefined}
      menu={menu.length ? menu : undefined}
      menuLabel={`Actions for ${r.member.name}`}
      persistentActions={
        canRole ? (
          <OptionSelect
            aria-label={`Role of ${r.member.name}`}
            size="sm"
            className="w-28"
            value={r.member.role}
            onChange={(v) =>
              void setRole({ memberId: r.member._id, role: v as Role })
                .then(() => toast.success(`${r.member.name} is now ${roleLabel(v as Role).toLowerCase()}`))
                .catch((e) => toast.error(errorText(e)))
            }
            options={ROLES.filter((x) => x.value !== 'owner' || w.me.role === 'owner')}
          />
        ) : (
          <span className="px-2 text-xs text-subtle-foreground">{roleLabel(r.member.role)}</span>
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
  const roles = ROLES.filter((x) => x.value !== 'owner' || w.me.role === 'owner');
  const names = removing?.rows.map((r) => r.member.name) ?? [];
  const roleItems: MenuItemSpec[] = roles.map(({ value, label }) => ({
    id: value,
    label,
    onSelect: () =>
      void act(
        chosen,
        () => setRoleMany({ workspaceId: w.workspace._id, memberIds, role: value }),
        (r) => (r.done ? `${plural(r.done, 'member')} made ${label.toLowerCase()}` : 'No roles changed'),
      ),
  }));
  return (
    <>
      {chosen.length > 0 && (
        <SelectionDock count={chosen.length} label="Selected members" onClear={onClear}>
          <DropdownMenu>
            <DropdownMenuTrigger render={<Button size="sm" variant="ghost" disabled={busy} />}>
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
        description={`${names.slice(0, 5).join(', ')}${names.length > 5 ? ` and ${names.length - 5} more` : ''} lose access to ${w.workspace.name} and everything in it. Devices people connected are disconnected, and their agents leave too. What they wrote stays under their names. A person comes back only with a new invite code.`}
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

function summarize(r: Row, w: Workspace) {
  if (r.member.role === 'owner' || r.member.role === 'admin') return 'Everything';
  if (r.workspaceKey) return `Workspace key, ${keyReach(r.workspaceKey, w)}`;
  if (!r.grants.length) return r.member.kind === 'agent' ? 'Agent' : roleLabel(r.member.role);
  return r.grants
    .map((g) =>
      g.projectId
        ? (w.projects.find((p) => p.project._id === g.projectId)?.project.name ?? 'A project')
        : 'Whole workspace',
    )
    .join(', ');
}

/** What one person or agent reaches, project by project. The role is changed in their row. */
function AccessDialog({ row, onClose }: { row: Row; onClose: () => void }) {
  const w = useWorkspace();
  const setAccess = useMutation(api.members.setAccess);
  const [place, setPlace] = useState<string>('workspace');
  const grantFor = (r: string) => row.grants.find((g) => (r === 'workspace' ? !g.projectId : g.projectId === r));
  const [perms, setPerms] = useState<Perms | null>(grantFor('workspace')?.perms ?? null);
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
  const note = (text: string) => <p className="text-sm text-muted-foreground">{text}</p>;

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent size="md">
        <DialogHeader>
          <DialogTitle>{row.member.name}</DialogTitle>
        </DialogHeader>
        <div className="space-y-4">
          {agent &&
            deviceKey &&
            note(`Never more than its device, ${deviceKey.label}, allows: ${describePerms(deviceKey.perms)}.`)}
          {row.workspaceKey &&
            note(
              `Its workspace API key decides what it reaches: ${keyReach(row.workspaceKey, w)}, until ${keyDay(row.workspaceKey.expiresAt)}. An owner makes a new key under Devices to change it.`,
            )}
          {row.member.role === 'guest' && grantFor('workspace') && (
            <p role="note" className="rounded-md bg-warning-bg px-3 py-2 text-sm text-warning-fg">
              This guest still reaches the whole workspace. Pick Whole workspace below and remove it to keep them to
              their projects.
            </p>
          )}
          {row.workspaceKey ? null : elevated ? (
            note(`${roleLabel(row.member.role)}s reach everything, in every project.`)
          ) : (
            <>
              <div className="flex items-center justify-between gap-3">
                <Label htmlFor="member-place">Access in</Label>
                <OptionSelect
                  id="member-place"
                  aria-label="Access in"
                  className="w-56"
                  value={place}
                  onChange={pick}
                  options={[
                    { value: 'workspace', label: 'Whole workspace' },
                    ...w.projects.map((p) => ({ value: p.project._id, label: p.project.name })),
                  ]}
                />
              </div>
              {perms ? (
                <PermsEditor idPrefix="member" value={perms} onChange={setPerms} />
              ) : (
                <div className="flex items-center justify-between gap-3">
                  {note('No access here.')}
                  <Button size="sm" variant="secondary" onClick={() => setPerms(PRESETS[1].perms)}>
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
  const { name, kind } = row.member;
  return (
    <ConfirmDialog
      open
      onOpenChange={(o) => !o && onClose()}
      title={`Remove ${name} from ${w.workspace.name}?`}
      description={
        kind === 'agent'
          ? `${name} loses access to ${w.workspace.name}. What it wrote stays under its name.`
          : `${name} loses access to ${w.workspace.name} and everything in it. Devices they connected are disconnected, and their agents leave too. What they wrote stays under their name. They can come back only with a new invite code.`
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

function Codes({ onNew }: { onNew: () => void }) {
  const w = useWorkspace();
  // On a phone the meta has no room beside the trailing facts, so it takes a line of its own.
  const phone = useIsMobile();
  const codes = useQuery(api.rooms.listCodes, { workspaceId: w.workspace._id });
  const revoke = useMutation(api.rooms.revokeCode);
  const now = Date.now();
  return (
    <QueryState
      data={codes}
      skeleton={<ListSkeleton density={phone ? 'two-line' : 'compact'} rows={4} trailingColumns={['96px', '120px']} />}
      empty={
        <Empty line="No invite codes yet" action={{ label: 'New code', icon: Plus, onClick: onNew }} texture={false} />
      }
    >
      {(all) => (
        <List
          aria-label="Invite codes"
          density={phone ? 'two-line' : 'compact'}
          columns={[]}
          trailingColumns={['96px', '120px']}
        >
          {all.map((c) => {
            const dead =
              c.revoked ||
              (c.expiresAt !== undefined && c.expiresAt < now) ||
              (c.maxUses !== undefined && c.uses >= c.maxUses);
            const place = c.projectName ?? 'Whole workspace';
            const used = usesText(c.uses, c.maxUses);
            const ends = c.revoked
              ? 'Revoked'
              : c.expiresAt
                ? c.expiresAt < now
                  ? 'Expired'
                  : `Ends ${formatDistanceToNowStrict(c.expiresAt, { addSuffix: true })}`
                : 'Never ends';
            return (
              <ListRow
                key={c._id}
                title={<span className={dead ? 'font-mono text-subtle-foreground' : 'font-mono'}>{c.display}</span>}
                // A phone shows only the first trailing column, so when the code ends goes on its second line.
                {...(phone
                  ? { secondary: `${place} · ${describePerms(c.perms)} · ${ends}` }
                  : { meta: `${place} · ${describePerms(c.perms)}` })}
                trailing={[
                  <span key="u" className="tabular-nums">
                    {used}
                  </span>,
                  <span key="e">{ends}</span>,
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
  // Only where the server can import: never on the legacy hosted backend, which has no such route.
  const canImport = useCanImport();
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
              ? 'A new workspace from a ZIP that Export workspace made. Keys and other secrets stay out.'
              : 'A new workspace you own, from an export ZIP. Others come in as former members; secrets stay out.'}
          </p>
          <div className="rounded-lg border border-border p-4">
            <ImportCard />
          </div>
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

type Ticks = { checked: ReadonlySet<string>; onCheck: (id: string, range: boolean) => void };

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
  const phone = useIsMobile();
  const now = Date.now();
  return (
    <QueryState
      data={keys}
      skeleton={<ListSkeleton density={phone ? 'two-line' : 'compact'} rows={3} trailingColumns={['120px']} />}
      // One line: Connect a device is the header's action, so it is not offered twice.
      empty={<Empty line="No devices connected" texture={false} />}
    >
      {(all) => (
        <SettingsList>
          {/* A revoked key can be neither ticked nor revoked again: the list keeps both slots so the rows line up. */}
          <List
            aria-label="Devices"
            density={phone ? 'two-line' : 'compact'}
            columns={[]}
            trailingColumns={['120px']}
            reserve={{ check: true, menu: true }}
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
                  phone={phone}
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
  phone,
  onLimits,
}: {
  k: FunctionReturnType<typeof api.keys.list>[number];
  device: Device | undefined;
  policy: DevicePolicy | undefined;
  latest: string | null;
  now: number;
  ticks: Ticks;
  /** On a phone the key and its facts take a second line: beside the trailing fact they were cut to "……". */
  phone: boolean;
  onLimits?: () => void;
}) {
  const w = useWorkspace();
  const revoke = useMutation(api.keys.revoke);
  const own = policy?.ownerId === w.me._id;
  const runner = useDeviceDetails({ device: k.revoked ? undefined : device, latest, now, canUpdate: isAdmin(w) || own, own });
  const online = !k.revoked && !!k.lastUsedAt && now - k.lastUsedAt < ONLINE_MS;
  const used = k.revoked
    ? 'Revoked'
    : online
      ? 'Online'
      : k.lastUsedAt
        ? `Seen ${formatDistanceToNowStrict(k.lastUsedAt, { addSuffix: true })}`
        : 'Never used';
  const facts = (
    <>
      {hintOf(k.hint)}
      {/* What needs doing comes first: a row's line is cut off at its end. */}
      {[...runner.facts, ...(k.agents.length ? [k.agents.join(', ')] : [])].map((f) => ` · ${f}`).join('')}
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
      {...(phone ? { secondary: facts } : { meta: facts })}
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
            columns={[]}
            trailingColumns={['120px']}
            reserve={{ check: true, menu: true }}
          >
            {all.map((k) => {
              const expired = k.expiresAt <= now;
              const reach = `${k.level === 'read' ? 'Read only' : 'Read and write'} in ${k.projects.map((p) => p.name).join(', ') || 'no project left'}`;
              const ends = k.revoked ? 'Revoked' : `${expired ? 'Ended' : 'Ends'} ${keyDay(k.expiresAt)}`;
              return (
                <ListRow
                  key={k._id}
                  title={k.name}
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
      <DialogContent size="md">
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

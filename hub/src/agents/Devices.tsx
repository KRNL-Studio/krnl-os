import { useEffect, useState } from 'react';
import { useMutation } from 'convex/react';
import { formatDistanceToNowStrict } from 'date-fns';
import { Copy, FolderOpen, Laptop, RefreshCw, ShieldCheck } from 'lucide-react';
import { toast } from 'sonner';
import { api } from '../../convex/_generated/api';
import { Button } from '@/components/ui/button';
import { List, ListRow } from '@/components/ui/list-row';
import type { MenuItemSpec } from '@/components/ui/context-menu';
import { PageSection } from '@/shell/PageHeader';
import { useWorkspace, isAdmin } from '@/shell/workspace';
import { errorText } from '@/lib/errors';
import { copyText } from '@/lib/clipboard';
import { RUNNER_UPDATE_REQUIRED } from '../../shared/agents';
import { RunLimitsDialog, type DevicePolicy } from './DeviceRunLimits';
import { kitUpdateCommand, latestKitVersion } from './setupCommand';
import { kitState, LEAD, ONLINE_MS, type Device, type Member } from './model';

const PROJECTS_SH = 'node ~/.atlas/atlas-runner.mjs --projects <folder>';
const PROJECTS_PS1 = 'node "$env:USERPROFILE\\.atlas\\atlas-runner.mjs" --projects <folder>';

/** The newest agent kit, as published next to the site at deploy (scripts/kit-sign.mjs), or as a core on this
 *  computer signs the kit it ships (kit-local.json); null until known. */
function useLatestKit() {
  const [latest, setLatest] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    void latestKitVersion(window.location.origin).then((v) => {
      if (live && v) setLatest(v);
    });
    return () => {
      live = false;
    };
  }, []);
  return latest;
}

const copy = (text: string, what: string) => void copyText(text).then((ok) => ok && toast.success(`${what} copied`));

function DeviceRow({
  device,
  latest,
  now,
  canUpdate,
  own,
  onLimits,
}: {
  device: Device;
  latest: string | null;
  now: number;
  canUpdate: boolean;
  own: boolean;
  onLimits?: () => void;
}) {
  const request = useMutation(api.agents.requestKitUpdate);
  const { status: s } = device;
  const online = now - s.lastSeen < ONLINE_MS;
  const kit = kitState(s, latest, now, RUNNER_UPDATE_REQUIRED);
  const update = () => void request({ memberId: device.hosts[0].member._id }).catch((e) => toast.error(errorText(e)));
  const windows = s.platform === 'win32';
  // A device is paired with the KRNL OS whose Agents page lists it: this one, whatever its address.
  const updateSh = kitUpdateCommand({ origin: window.location.origin, os: 'unix' });
  const updatePs1 = kitUpdateCommand({ origin: window.location.origin, os: 'windows' });
  const canAsk = canUpdate && kit.behind && (online || kit.updating);
  // A runner this old says nothing of its kit, so it is updated by hand; with no platform either, both commands.
  const manual: MenuItemSpec[] = s.kit
    ? []
    : [
        ...(s.platform !== 'win32'
          ? [{ id: 'sh', label: 'Copy update command', icon: Copy, onSelect: () => copy(updateSh, 'Update command') }]
          : []),
        ...(windows || !s.platform
          ? [
              {
                id: 'ps1',
                label: 'Copy PowerShell update command',
                icon: Copy,
                onSelect: () => copy(updatePs1, 'Update command'),
              },
            ]
          : []),
      ];
  // Its owner is asked for a projects folder (KOB-11). A runner from before says nothing about one.
  const noFolder = own && s.projects === false;
  const menu: MenuItemSpec[] = [
    ...(canAsk
      ? [{ id: 'update', label: 'Update kit', icon: RefreshCw, disabled: kit.updating, onSelect: update }]
      : []),
    ...(onLimits ? [{ id: 'limits', label: 'Who can start runs', icon: ShieldCheck, onSelect: onLimits }] : []),
    ...manual,
    ...(noFolder
      ? [
          {
            id: 'folder',
            label: 'Copy projects folder command',
            icon: FolderOpen,
            onSelect: () => copy(windows ? PROJECTS_PS1 : PROJECTS_SH, 'Command'),
          },
        ]
      : []),
  ];
  const facts = [
    s.kit ? `Kit ${s.kit}` : 'Update the kit by hand',
    kit.word,
    noFolder && 'No projects folder',
    kit.needsUpdate && RUNNER_UPDATE_REQUIRED,
  ].filter((x): x is string => !!x);
  return (
    <ListRow
      title={device.name}
      titleWeight={500}
      secondary={facts.join(' · ')}
      lead={[<Laptop key="i" className="size-4 text-faint-foreground" aria-hidden />]}
      trailing={[
        <span key="t" className={online ? 'text-muted-foreground' : undefined}>
          {online ? 'Online' : formatDistanceToNowStrict(s.lastSeen, { addSuffix: true })}
        </span>,
      ]}
      persistentActions={
        canAsk ? (
          <Button
            variant="ghost"
            size="xs"
            onClick={update}
            disabled={kit.updating}
            aria-label={kit.updating ? `Updating ${device.name}` : `Update ${device.name}`}
          >
            <RefreshCw className={kit.updating ? 'animate-spin' : undefined} />
            {kit.updating ? 'Updating' : 'Update'}
          </Button>
        ) : undefined
      }
      menu={menu.length ? menu : undefined}
      menuLabel={`Actions for ${device.name}`}
      onOpen={onLimits}
    />
  );
}

/**
 * The devices agents run on: one row each, with its kit, whether it is online, and in its menu who can start runs
 * there and how to update it. A device whose run policy is known but whose runner is off still gets a row.
 */
export function DevicesSection({
  devices,
  policies,
  members,
  now,
}: {
  devices: Device[];
  policies: DevicePolicy[] | undefined;
  members: Member[];
  now: number;
}) {
  const w = useWorkspace();
  const latest = useLatestKit();
  const [limits, setLimits] = useState<DevicePolicy | null>(null);
  const others = policies?.filter((p) => !devices.some((d) => d.keyId === p.keyId)) ?? [];
  if (!devices.length && !others.length) return null;
  return (
    <PageSection title="Devices" count={devices.length + others.length}>
      <List aria-label="Devices" density="two-line" columns={LEAD} trailingColumns={['96px']}>
        {devices.map((d) => {
          const policy = policies?.find((p) => p.keyId === d.keyId);
          return (
            <DeviceRow
              key={d.keyId}
              device={d}
              latest={latest}
              now={now}
              canUpdate={isAdmin(w) || policy?.ownerId === w.me._id}
              own={policy?.ownerId === w.me._id}
              onLimits={policy ? () => setLimits(policy) : undefined}
            />
          );
        })}
        {others.map((p) => (
          <ListRow
            key={p.keyId}
            title={p.label}
            titleWeight={500}
            secondary={`Owned by ${p.ownerName} · runner off`}
            lead={[<Laptop key="i" className="size-4 text-faint-foreground" aria-hidden />]}
            menu={[{ id: 'limits', label: 'Who can start runs', icon: ShieldCheck, onSelect: () => setLimits(p) }]}
            menuLabel={`Actions for ${p.label}`}
            onOpen={() => setLimits(p)}
          />
        ))}
      </List>
      {limits && <RunLimitsDialog device={limits} members={members} onClose={() => setLimits(null)} />}
    </PageSection>
  );
}

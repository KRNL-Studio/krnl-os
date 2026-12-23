import { WorkingIcon } from '@/components/WorkingIcon';
import { useEffect, useState, type ReactNode } from 'react';
import { useMutation } from 'convex/react';
import { Copy, RefreshCw } from 'lucide-react';
import { toast } from 'sonner';
import { api } from '../../shared/api';
import { Button } from '@/components/ui/button';
import type { MenuItemSpec } from '@/components/ui/context-menu';
import { errorText } from '@/lib/errors';
import { copyText } from '@/lib/clipboard';
import { RUNNER_UPDATE_REQUIRED } from '../../shared/agents';
import { kitState, ONLINE_MS, type Device } from './model';
import { homeAddress, kitUpdateCommand, latestKitVersion } from './setupCommand';

/** The newest agent kit, as published next to the site at deploy (scripts/kit-sign.mjs), or as a core on this
 *  computer signs the kit it ships (kit-local.json); null until known. */
export function useLatestKit() {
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

/**
 * Whether a device's runner is krnld rather than the device kit. krnld reports no kit version (it updates itself
 * from its own releases), and says whether it has a projects folder. The kit's runner reports both, and only a
 * runner from before either reports neither. So a runner with no kit that speaks of its projects folder is krnld,
 * and the kit's update commands are not for it.
 */
export const runsKrnld = (s: Device['status']) => !s.kit && s.projects !== undefined;

export type DeviceDetails = {
  /** What the row says of its runner, when there is something to act on: an update, or no projects folder. */
  facts: string[];
  /** Update kit, and the update commands for a runner too old to be asked. */
  menu: MenuItemSpec[];
  /** Update, kept on the row while the device is behind. */
  action?: ReactNode;
};

/**
 * The runner side of a device's row in Settings > Devices (spec 7, Settings: Devices): whether its kit is behind,
 * Update, and the commands for a runner too old to be asked. Nothing for a key with no runner. A runner without a
 * projects folder is said to have none: krnld takes one when it is paired again with --projects.
 */
export function useDeviceDetails({
  device,
  latest,
  now,
  canUpdate,
  own,
}: {
  device: Device | undefined;
  latest: string | null;
  now: number;
  canUpdate: boolean;
  own: boolean;
}): DeviceDetails {
  const request = useMutation(api.agents.requestKitUpdate);
  if (!device) return { facts: [], menu: [] };
  const { status: s } = device;
  const online = now - s.lastSeen < ONLINE_MS;
  const krnld = runsKrnld(s);
  const kit = kitState(s, krnld ? null : latest, now, RUNNER_UPDATE_REQUIRED);
  const update = () => void request({ memberId: device.hosts[0].member._id }).catch((e) => toast.error(errorText(e)));
  const windows = s.platform === 'win32';
  // A device is paired with the KRNL OS that lists it: the open home, whatever its address.
  const { site } = homeAddress();
  const canAsk = canUpdate && kit.behind && (online || kit.updating);
  // A runner this old says nothing of its kit, so it is updated by hand; with no platform either, both commands.
  const byHand = !s.kit && !krnld;
  const manual: MenuItemSpec[] = byHand
    ? [
        ...(!windows
          ? [
              {
                id: 'sh',
                label: 'Copy update command',
                icon: Copy,
                onSelect: () => copy(kitUpdateCommand({ origin: site, os: 'unix' }), 'Update command'),
              },
            ]
          : []),
        ...(windows || !s.platform
          ? [
              {
                id: 'ps1',
                label: 'Copy PowerShell update command',
                icon: Copy,
                onSelect: () => copy(kitUpdateCommand({ origin: site, os: 'windows' }), 'Update command'),
              },
            ]
          : []),
      ]
    : [];
  const menu: MenuItemSpec[] = [
    ...(canAsk
      ? [{ id: 'update', label: 'Update kit', icon: RefreshCw, disabled: kit.updating, onSelect: update }]
      : []),
    ...manual,
  ];
  const facts = [
    byHand ? 'Update the kit by hand' : kit.behind || kit.updating ? kit.word : null,
    own && s.projects === false && 'No projects folder',
    kit.needsUpdate && RUNNER_UPDATE_REQUIRED,
  ].filter((x): x is string => !!x);
  const action = canAsk ? (
    <Button
      variant="ghost"
      size="xs"
      onClick={update}
      disabled={kit.updating}
      aria-label={kit.updating ? `Updating ${device.name}` : `Update ${device.name}`}
    >
      {kit.updating ? <WorkingIcon /> : <RefreshCw aria-hidden />}
      {kit.updating ? 'Updating' : 'Update'}
    </Button>
  ) : undefined;
  return { facts: [...new Set(facts)], menu, action };
}

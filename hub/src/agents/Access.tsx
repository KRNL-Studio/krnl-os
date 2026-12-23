import { useEffect, useState, useSyncExternalStore, type ReactNode } from 'react';
import { ConvexProvider, useConvex, useMutation, useQuery, type ConvexReactClient } from 'convex/react';
import type { FunctionArgs } from 'convex/server';
import { Link } from 'react-router';
import { toast } from 'sonner';
import { api, type Id, type PermissionSetting } from '../../shared/api';
import { THAT_AI, type CloudAi } from '../../shared/spaces';
import { Button } from '@/components/ui/button';
import { SegmentedControl } from '@/components/ui/segmented';
import { ListSkeleton } from '@/components/ui/skeleton';
import { Switch } from '@/components/ui/switch';
import { confirmAction } from '@/lib/confirm';
import { errorText } from '@/lib/errors';
import { Saved, useSaved } from '@/pages/SettingsSection';
import { isAdmin, useWorkspace } from '@/shell/workspace';
import type { useCloudAis } from '@/spaces/ais';
import { cloudSpaces, type HeardSpace } from '@/spaces/cloud';
import { useSpaces } from '@/spaces/context';
import { SpaceLink } from '@/spaces/SpaceLink';
import { inOrder, KIND, stateLine } from '@/spaces/words';
import { details, listed, summary, whereItWorks, type Connection } from './connections';

type Cloud = ReturnType<typeof useCloudAis>;
type Which = FunctionArgs<typeof api.permissions.get>;

const waiting = <ListSkeleton rows={6} columns={[]} />;
const failed = (e: unknown) => void toast.error(errorText(e));
const keptOut = (space: string) => `${space} keeps members’ own AIs out. An owner or admin there can change that.`;

/** What one AI may do, and in which of the person's spaces. */
export function Access({
  row,
  base,
  cloud,
  onMoved,
}: {
  row: Connection;
  base: string;
  cloud: Cloud;
  /** The connection has another id now. */
  onMoved: (id: string) => void;
}) {
  const w = useWorkspace();
  const { connectionId, name, grant } = row;
  const revoke = useMutation(api.mcpOAuth.revoke);
  const remove = async () => {
    if (
      !grant ||
      !(await confirmAction({
        title: `Disconnect ${name}?`,
        description: row.everywhere
          ? 'This app loses access to all your spaces until you connect it again.'
          : 'This app loses access until you connect it again.',
        confirmLabel: 'Disconnect',
        destructive: true,
      }))
    )
      return;
    await (row.cloud ? cloud.change({ action: 'end', ai: row.cloud.id }) : revoke({ grantId: grant })).then(
      () => toast.success('Disconnected'),
      failed,
    );
  };
  const about = [row.kind, row.owner, row.doing && row.seen].filter(Boolean).join(' · ');
  return (
    <div data-guard className="contents">
      {row.cloud ? (
        <OnCloud name={name} ai={row.cloud} change={cloud.change} />
      ) : row.everywhere && grant ? (
        <OnThisCore name={name} connectionId={grant} />
      ) : !connectionId ? (
        <Intro lead={`${name} works as an agent. Its access is managed separately.`} about={about} />
      ) : row.onlyHere && w.workspace.ownAis === false && !isAdmin(w) ? (
        <Intro lead={keptOut(w.workspace.name)} about={about} />
      ) : (
        <Settings name={name} which={{ connectionId }} about={about}>
          {row.onlyHere && grant && <OnlyHere name={name} connectionId={grant} cloud={cloud} onMoved={onMoved} />}
        </Settings>
      )}
      <div className="mt-4 flex flex-wrap gap-3">
        {grant && (
          <Button requiresServer className="-ml-3 border-0 px-3" variant="ghost" onClick={() => void remove()}>
            Disconnect
          </Button>
        )}
        {row.agent && (
          <Button variant="secondary" render={<Link to={base + '/agents?agent=' + row.agent} />}>
            Agent and runs
          </Button>
        )}
      </div>
    </div>
  );
}

function Intro({ lead, about, children }: { lead: string; about?: ReactNode; children?: ReactNode }) {
  return (
    <div className="ai-intro">
      <p className="choice-lead" aria-live="polite">
        {lead}
      </p>
      <div className="flex items-center justify-between gap-2 text-md text-muted-foreground">
        <span>{about}</span>
        {children}
      </div>
    </div>
  );
}

const choices = [
  { value: 'allow', label: 'Allow' },
  { value: 'ask', label: 'Ask', accessibleName: 'Ask me first' },
  { value: 'off', label: 'Off' },
].map(({ value, label, accessibleName }) => ({
  value: value as PermissionSetting,
  label,
  accessibleName,
  preview: <span aria-hidden className="permission-dot" data-level={value} />,
}));

/** What an AI may do in one space, which is named when there are others. */
function Settings({
  name,
  which,
  space,
  about,
  children,
}: {
  name: string;
  which: Which;
  space?: string;
  about?: string;
  children?: ReactNode;
}) {
  const permissions = useQuery(api.permissions.get, which);
  const set = useMutation(api.permissions.set).withOptimisticUpdate((store, { group, setting, ...which }) => {
    const current = store.getQuery(api.permissions.get, which);
    if (current)
      store.setQuery(api.permissions.get, which, {
        ...current,
        groups: current.groups.map((g) => (g.group === group ? { ...g, setting } : g)),
      });
  });
  const [saved, flash, clearSaved] = useSaved();
  if (!permissions) return waiting;
  const may = permissions.readOnly ? name + ' can only read.' : summary(name, permissions.groups);
  return (
    <>
      <Intro lead={space ? `In ${space}, ${may}` : may} about={about}>
        <Saved shown={saved} />
      </Intro>
      {children}
      {!permissions.readOnly && (
        <ul className="permission-list">
          {permissions.groups.map(({ name, group, setting }) => (
            <li key={group}>
              <div>
                <b>{name}</b>
                <small>{details[group]}</small>
              </div>
              <SegmentedControl
                aria-label={name}
                value={setting}
                items={choices}
                onValueChange={(setting) => {
                  clearSaved();
                  void set({ ...which, group, setting }).then(flash, failed);
                }}
              />
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

/** An AI that was connected to the open space alone, for someone who has others. */
function OnlyHere({
  name,
  connectionId,
  cloud,
  onMoved,
}: {
  name: string;
  connectionId: Id<'mcpGrants'>;
  cloud: Cloud;
  onMoved: (id: string) => void;
}) {
  const w = useWorkspace();
  const many = useSpaces().others.length > 0;
  const here = useQuery(api.spaces.connection, many && !w.cloudPlan ? { connectionId } : 'skip');
  const everywhere = useMutation(api.spaces.everywhere);
  const label = 'Use it in all my spaces';
  const others = here?.spaces.filter((s) => !s.on).map((s) => s.name) ?? [];
  const widen = async () => {
    const yes = await confirmAction({
      title: `Use ${name} in all your spaces?`,
      description: `It can then work in ${listed(others, 'and')} too, and in spaces you join later. It never gets more access than you have. You can switch it off in any of them.`,
      confirmLabel: label,
    });
    if (yes) await everywhere({ connectionId }).then((all) => onMoved(all.connectionId), failed);
  };
  // On KRNL Cloud the account's own page asks, since a workspace's page must not be able to give an AI the others.
  const page = many && w.cloudPlan && cloud.ais ? `${cloud.ais.widen}&connection=${connectionId}` : undefined;
  if (!page && !here?.canWiden) return null;
  return (
    <ul className="permission-list">
      <li>
        <div>
          <b>Only in {w.workspace.name}</b>
          <small>It can work in your other spaces too</small>
        </div>
        {page ? (
          <Button variant="secondary" render={<SpaceLink to={page} />}>
            {label}
          </Button>
        ) : (
          <Button requiresServer variant="secondary" aria-haspopup="dialog" onClick={() => void widen()}>
            {label}
          </Button>
        )}
      </li>
    </ul>
  );
}

/** One of the person's spaces, on the page of an AI that works in all of them. */
type Place = {
  id: string;
  name: string;
  note: string;
  on: boolean;
  /** Why nothing can be set for it there now. */
  shut?: string;
  /** What to do about that. */
  way?: ReactNode;
  /** The team keeps it out, whatever the person chooses. */
  closed?: boolean;
  client: ConvexReactClient;
  which: Which;
};

function OnThisCore({ name, connectionId }: { name: string; connectionId: Id<'mcpGrants'> }) {
  const w = useWorkspace();
  const client = useConvex();
  const spaces = useQuery(api.spaces.connection, { connectionId })?.spaces;
  const turn = useMutation(api.spaces.switch).withOptimisticUpdate((store, { connectionId, workspaceId, on }) => {
    const now = store.getQuery(api.spaces.connection, { connectionId });
    if (now)
      store.setQuery(
        api.spaces.connection,
        { connectionId },
        { ...now, spaces: now.spaces.map((s) => (s.id === workspaceId ? { ...s, on } : s)) },
      );
  });
  if (!spaces) return waiting;
  const places = [...spaces].sort(inOrder).map(
    ({ id, name: space, kind, on, stopped }): Place => ({
      id,
      name: space,
      note: KIND[kind],
      on,
      closed: stopped,
      shut: stopped ? keptOut(space) : undefined,
      client,
      which: { connectionId, workspaceId: id },
    }),
  );
  return (
    <Places
      name={name}
      places={places}
      open={w.workspace._id}
      turn={(id, on) => turn({ connectionId, workspaceId: id as Id<'workspaces'>, on })}
    />
  );
}

function OnCloud({ name, ai, change }: { name: string; ai: CloudAi; change: Cloud['change'] }) {
  const cloud = cloudSpaces(useConvex());
  const spaces = useSyncExternalStore(cloud.subscribe, cloud.list);
  if (!spaces.length) return waiting;
  const cannot = ({ id, name: space, state, address, closed }: HeardSpace): Pick<Place, 'shut' | 'way'> => {
    const open = (
      <Button className="mt-2" variant="secondary" render={<SpaceLink to={address + '/connections'} />}>
        Open {space}
      </Button>
    );
    switch (state) {
      case 'ready':
        return closed ? { shut: keptOut(space) } : {};
      case 'asleep':
        return { shut: `${space} is asleep. Open it to change what ${name} can do there.`, way: open };
      case 'update':
        return { shut: `${space} needs an update. Open it to change what ${name} can do there.`, way: open };
      case 'suspended':
        return { shut: `${space} is paused. Its owner can start it again.` };
      default:
        return {
          shut: `${space} is not answering.`,
          way: (
            <Button className="mt-2" variant="secondary" onClick={() => cloud.again(id)}>
              Try again
            </Button>
          ),
        };
    }
  };
  const places = [...spaces].sort(inOrder).map(
    (space): Place => ({
      id: space.id,
      name: space.name,
      note: space.state === 'ready' || space.state === 'gone' ? KIND[space.kind] : stateLine(space.state),
      on: !ai.off.includes(space.id),
      closed: !!space.closed,
      ...cannot(space),
      client: cloud.about(space, ai.id),
      which: { connectionId: THAT_AI as Id<'mcpGrants'> },
    }),
  );
  return (
    <Places
      name={name}
      places={places}
      open={spaces.find((s) => s.here)?.id}
      turn={(space, on) => change({ action: 'switch', ai: ai.id, space, on })}
    />
  );
}

function Places({
  name,
  places,
  open,
  turn,
}: {
  name: string;
  places: Place[];
  open?: string;
  turn: (id: string, on: boolean) => Promise<unknown>;
}) {
  const [at, look] = useState(open);
  const place = places.find((p) => p.id === at) ?? places[0];
  const settled = (p: Place) => p.on && !p.shut;
  // The settings of each are here before it is chosen.
  const ask = places.filter(settled).map((p) => p.id);
  useEffect(() => {
    for (const p of places) if (ask.includes(p.id)) p.client.prefetch(api.permissions.get, p.which);
  }, [ask.join()]); // eslint-disable-line react-hooks/exhaustive-deps
  const single = places.length === 1 && place.on && !place.closed;
  return (
    <>
      {!single && (
        <>
          <p className="choice-lead" aria-live="polite">
            {whereItWorks(
              name,
              places.map((p) => ({ name: p.name, on: p.on && !p.closed })),
            )}
          </p>
          <ul className="permission-list ai-places" aria-label={`Where ${name} works`}>
            {places.map((p) => (
              <li key={p.id} data-current={p === place || undefined}>
                <Button
                  variant="ghost"
                  className="ai-place"
                  aria-current={p === place || undefined}
                  onClick={() => look(p.id)}
                >
                  <b>{p.name}</b>
                  <small>{p.closed ? 'Keeps members’ own AIs out' : p.id === open ? `${p.note} · Open now` : p.note}</small>
                </Button>
                <Switch
                  aria-label={`${name} in ${p.name}`}
                  checked={p.on && !p.closed}
                  disabled={p.closed}
                  onCheckedChange={(on) => {
                    look(p.id);
                    void turn(p.id, on).catch(failed);
                  }}
                />
              </li>
            ))}
          </ul>
        </>
      )}
      {!place.on && !place.closed ? (
        <Intro lead={`${name} is switched off in ${place.name}.`} />
      ) : place.shut ? (
        <Intro lead={place.shut} about={place.way} />
      ) : (
        <ConvexProvider key={place.id} client={place.client}>
          <Settings name={name} which={place.which} space={single ? undefined : place.name} />
        </ConvexProvider>
      )}
    </>
  );
}

import { useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, usePaginatedQuery, useQuery } from 'convex/react';
import { useNavigate, useSearchParams } from 'react-router';
import { ChevronDown, Plug, Plus } from 'lucide-react';
import { toast } from 'sonner';
import { api } from '../../shared/api';
import { MenuPopup } from '@/components/ui/context-menu';
import { DropdownMenu, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Empty } from '@/components/ui/empty';
import { Button } from '@/components/ui/button';
import { ChoiceSheet } from '@/components/ui/ChoiceSheet';
import { ListSkeleton } from '@/components/ui/skeleton';
import { confirmAction } from '@/lib/confirm';
import { errorText } from '@/lib/errors';
import { FIRST_AIS } from '@/lib/opens';
import { reveal } from '@/lib/reveal';
import { isAdmin, useWorkspace } from '@/shell/workspace';
import { useScene } from '@/world/useScene';
import { PanelBoundary } from '@/shell/PanelBoundary';
import { useCloudAis } from '@/spaces/ais';
import { Access } from './Access';
import { connections, fromCloud, isFor, type Grant } from './connections';
import { ClientRecipe } from './ClientRecipe';
import { ConnectAI, useServerUrlCopy } from './ConnectAI';
import { PortMovedNotice } from './PortMoved';
import { homeAddress } from './setupCommand';
import { devicesOf } from './model';
import { aiNameOn } from '@/lib/aiName';
import { stamp } from '@/lib/dates';
import { manyToast, plural, useChecked, useEscapeClears } from '@/lib/selection';
import { List, ListRow } from '@/components/ui/list-row';
import { IndexSelection } from '@/components/ui/indexSelection';
import { useQuotaClock } from './useRunAvailability';
import './your-ais.css';

const placeOf = (g: Grant) => (g.everywhere ? 'All your spaces' : g.workspaceName);

export function YourAIs() {
  const w = useWorkspace();
  const navigate = useNavigate();
  const args = { workspaceId: w.workspace._id };
  const base = '/w/' + args.workspaceId;
  const members = useQuery(api.members.list, args);
  const keys = useQuery(api.keys.list, isAdmin(w) ? args : 'skip');
  const bots = useQuery(api.keys.workspaceKeys, w.me.role === 'owner' ? args : 'skip');
  const { results, status, loadMore } = usePaginatedQuery(api.mcpOAuth.list, {}, { initialNumItems: FIRST_AIS });
  const [search] = useSearchParams();
  const [choice, choose] = useState(search.get('connection') ?? '');
  const [mode, show] = useState<'past' | 'select'>();
  const { checked, toggle, clear } = useChecked();
  const revokeMany = useMutation(api.mcpOAuth.revokeMany);
  const reset = () => {
    clear();
    show(undefined);
  };
  useEscapeClears(!!mode, reset);
  const [connecting, connect] = useState(search.has('connect'));
  // On KRNL Cloud the ones for all of the person's spaces are not the open space's to keep.
  // Until the first is here, this page is also where it is waited for.
  const [none, setNone] = useState(false);
  const cloud = useCloudAis(!!w.cloudPlan, connecting || none);
  const address = cloud.ais ? new URL(cloud.ais.address).origin : homeAddress().api;
  const { copy, fallback } = useServerUrlCopy(address);
  const all = useMemo(
    (): Grant[] =>
      cloud.ais
        ? [...fromCloud(cloud.ais, w.workspace._id), ...results].sort((a, b) => b.createdAt - a.createdAt)
        : results,
    [cloud.ais, results, w.workspace._id],
  );
  const detail = useRef<HTMLElement>(null);
  const now = useQuotaClock() * 60_000;
  const rows = useMemo(
    () =>
      connections(
        w.me._id,
        members ?? [],
        all.filter((g) => isFor(g, w.workspace._id)),
        keys ?? [],
        bots ?? [],
        now,
        w.workspace._id,
      ),
    [members, keys, bots, all, now, w.me._id, w.workspace._id],
  );
  const current = rows.find((row) => row.id === choice) ?? (choice && choice === search.get('connection') ? undefined : rows[0]);
  const loading =
    !members || cloud.ais === undefined || status === 'LoadingFirstPage' || (isAdmin(w) && !keys) || (w.me.role === 'owner' && !bots);
  const empty = !loading && !rows.length;
  if (empty !== none) setNone(empty);
  // The ways in are on the page itself while there is nothing else to show, so no window opens over them.
  if (empty && connecting) connect(false);
  useScene({ art: empty });
  useEffect(() => {
    if (!choice || !matchMedia('(max-width: 820px)').matches) return;
    detail.current?.focus({ preventScroll: true });
    reveal(detail.current, 12);
  }, [choice]);
  const hasDevice = devicesOf(members ?? []).some(
    (d) => !keys || keys.some((key) => key._id === d.keyId && !key.revoked),
  );
  const past = mode === 'past';
  const grants = mode ? all.filter((g) => g.revoked === past) : [];
  const selected = grants.filter((g) => checked.has(g.id));
  const disconnect = async () => {
    const count = plural(selected.length, 'connection');
    if (
      !(await confirmAction({
        title: `Disconnect ${count}?`,
        description: 'These apps lose access until you connect them again.',
        destructive: true,
        confirmLabel: 'Disconnect',
      }))
    )
      return;
    try {
      const [away, here] = [true, false].map((is) => selected.filter((g) => !!g.cloud === is).map((g) => g.id));
      const result = here.length ? await revokeMany({ grantIds: here }) : { done: 0, skipped: [] };
      for (const ai of away)
        await cloud.change({ action: 'end', ai }).then(
          () => result.done++,
          (e) => result.skipped.push({ id: ai, reason: errorText(e) }),
        );
      manyToast(result, `${plural(result.done, 'connection')} disconnected`, (id) =>
        aiNameOn(selected.find((g) => g.id === id)?.name ?? 'App'),
      );
      reset();
    } catch (e) {
      toast.error(errorText(e));
    }
  };
  const choices = (
    <>
      <div
        className="ai-directory"
        data-guard={(mode && !past) || undefined}
        aria-label={mode ? 'Your connections' : 'Connected AIs'}
        role="group"
      >
        {loading ? (
          <ListSkeleton rows={2} columns={[]} />
        ) : mode ? (
          <IndexSelection.Provider value={!past}>
            <List layout="flush" aria-label={past ? 'Past connections' : 'Select connections'} columns={['24px']} density="two-line">
              {grants.map((g, i) => (
                <ListRow
                  key={g.id}
                  title={aiNameOn(g.name)}
                  lead={[<Plug key="plug" aria-hidden className="size-4" />]}
                  secondary={
                    <>
                      {placeOf(g)} · {g.agent ? aiNameOn(g.agent) : g.scope === 'write' ? 'Read and edit' : 'Read only'}
                      <span className="block">Connected {stamp(g.createdAt)}</span>
                    </>
                  }
                  selected={past ? undefined : checked.has(g.id)}
                  checkLabel={`Select ${aiNameOn(g.name)} in ${placeOf(g)}, connected ${stamp(g.createdAt)}`}
                  onSelectedChange={
                    past
                      ? undefined
                      : (_, range) =>
                          toggle(
                            grants.map((item) => item.id),
                            i,
                            range,
                          )
                  }
                />
              ))}
            </List>
          </IndexSelection.Provider>
        ) : (
          rows.map((row) => (
            <Button
              variant="ghost"
              key={row.id}
              className="choice-name"
              aria-current={row === current || undefined}
              onClick={() => choose(row.id)}
            >
              {row.name}
              <small>
                <span className="permission-dot" data-level={row.doing ? 'allow' : 'off'} />
                {row.doing ?? row.seen}
              </small>
            </Button>
          ))
        )}
      </div>
      {status === 'CanLoadMore' && (
        <Button variant="ghost" onClick={() => loadMore(50)}>
          Show older connections
        </Button>
      )}
      {mode ? (
        <div className="mt-5 flex flex-wrap gap-2">
          <Button className="choice-action" variant="secondary" onClick={reset}>
            Back to Your AIs
          </Button>
          {!past && (
            <Button requiresServer className="choice-action" disabled={!selected.length} onClick={() => void disconnect()}>
              Disconnect{selected.length ? ' ' + selected.length : ''}
            </Button>
          )}
        </div>
      ) : (
        !loading && (
          <div className="mt-5 flex flex-wrap items-center gap-1">
            {current && (
              <Button className="choice-action" variant="secondary" aria-haspopup="dialog" onClick={() => connect(true)}>
                <Plus aria-hidden /> Connect another
              </Button>
            )}
            <DropdownMenu>
              <DropdownMenuTrigger render={<Button variant="ghost" className="choice-action first:-ms-3" />}>
                More <ChevronDown aria-hidden />
              </DropdownMenuTrigger>
              <MenuPopup
                items={[
                  { id: 'runs', label: 'Agents and runs', onSelect: () => void navigate(base + '/agents?runs') },
                  { id: 'copy', label: 'Copy server URL', onSelect: () => void copy() },
                  { id: 'select', label: 'Select connections', onSelect: () => show('select') },
                  { id: 'past', label: 'Past connections', onSelect: () => show('past') },
                  ...(isAdmin(w)
                    ? [
                        {
                          id: 'keys',
                          label: 'Keys and devices',
                          onSelect: () => void navigate(base + '/settings/devices'),
                        },
                      ]
                    : []),
                ]}
              />
            </DropdownMenu>
          </div>
        )
      )}
    </>
  );
  return (
    <ChoiceSheet title={mode ? (past ? 'Past connections' : 'Select connections') : 'Your AIs'} choices={choices}>
      <section ref={detail} tabIndex={-1} aria-label="Connection details">
        <PortMovedNotice />
        {mode ? (
          <p className="choice-lead">
            {!grants.length && status === 'Exhausted'
              ? past
                ? 'No past connections.'
                : 'No connections to disconnect.'
              : past
                ? 'These connections no longer give the apps access.'
                : 'Select the apps you want to disconnect. Check the workspace under each name.'}
          </p>
        ) : loading ? (
          <ListSkeleton rows={6} columns={[]} />
        ) : choice && !current ? (
          <Empty texture={false} line="This connection is unavailable" action={
            status === 'CanLoadMore'
              ? { label: 'Show older connections', onClick: () => loadMore(50) }
              : { label: 'Back to Your AIs', onClick: () => void navigate(base + '/agents', { replace: true }) }
          } />
        ) : current ? (
          <PanelBoundary key={current.id} label="connection">
            <Access row={current} base={base} cloud={cloud} onMoved={choose} />
          </PanelBoundary>
        ) : (
          <>
            <p className="choice-lead">No AIs connected yet. Which do you use?</p>
            <div data-guard>
              <ClientRecipe api={address} hasDevice={hasDevice} />
            </div>
          </>
        )}
      </section>
      {fallback}
      {connecting && status !== 'LoadingFirstPage' && (
        <ConnectAI
          grants={all}
          address={address}
          hasDevice={hasDevice}
          onClose={() => connect(false)}
          onChoose={(grant) => {
            connect(false);
            if (isFor(grant, args.workspaceId)) choose(grant.id);
            else void navigate(`/w/${grant.workspaceId}/agents?connection=${grant.id}`);
          }}
        />
      )}
    </ChoiceSheet>
  );
}

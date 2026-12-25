import { PageBar } from '@/components/PageBar';
import { aiName } from '@/lib/aiName';
import '@/theme/reading.css';
import { AgentRequests } from '@/agents/RunRequests';
import { useMemo, useState } from 'react';
import { useMutation, useQuery } from 'convex/react';
import { Link, useNavigate, useSearchParams } from 'react-router';
import { History, Laptop, Play, Plus } from 'lucide-react';
import { toast } from 'sonner';
import { api } from '../../shared/api';
import type { Id } from '../../shared/api';
import { Button } from '@/components/ui/button';
import { Empty } from '@/components/ui/empty';
import { List, ListGroup, ListRow } from '@/components/ui/list-row';
import { ListSkeleton } from '@/components/ui/skeleton';
import { NotFound } from '@/shell/NotFound';
import { Hint } from '@/components/Hint';
import { PhoneHeaderActions } from './PhoneHeaderActions';
import { PageBody, PageHeading, PageSection } from '@/shell/PageBody';
import { useSkeletonDelay } from '@/shell/QueryState';
import { Avatar } from '@/shell/Avatar';
import { atLeast, isAdmin, isCloudGuest, useWorkspace } from '@/shell/workspace';
import { errorText } from '@/lib/errors';
import { cn } from '@/lib/utils';
import { useChecked, useEscapeClears } from '@/lib/selection';
import { isAgent } from '@/lib/members';
import { useIsMobile } from '@/hooks/use-mobile';
import { useOpenItem } from '@/inbox/model';
import type { Item } from '@/inbox/actions';
import { shortAgo } from '@/lib/dates';
import { askAgainFor, useSkippedAgents } from '@/chat/confirmAgents';
import { foldIdle } from '../../shared/agents';
import { phoneMore } from './headerMenu';
import { SummonDialog } from './SummonDialog';
import { ConnectDevice } from './ConnectDevice';
import { LocalRunner } from './LocalRunner';
import { NewAgent } from './NewAgent';
import { HeldRuns } from './DeviceRunLimits';
import { AgentRow, ArchivedRow, NotAskedRow, SessionRow } from './AgentRows';
import { RunDetails, RunRow, RunsBar } from './RunRows';
import { useQuotaClock, useRunAvailability } from './useRunAvailability';
import { isLive, LEAD, olderLine, olderQuestions, questionText, questionWhere, runSections, waitingQuestions, whyNoRun, type Member } from './model';

/** How many finished runs show before "Show all". */
const RECENT_SHOWN = 10;

/**
 * Agents (docs/design/kernel-ui-spec.md 7, Agents): what waits on you, what is running, what is queued and what ran
 * lately, then the agents and your sessions. Each section shows only with something in it; with no agent at all the
 * page is one line and Connect a device. The devices agents run on are in Settings > Devices, and only there.
 */
export function Runs() {
  const w = useWorkspace();
  const mobile = useIsMobile();
  const members = useQuery(api.members.list, { workspaceId: w.workspace._id });
  const runs = useQuery(api.runs.list, { workspaceId: w.workspace._id });
  const inbox = useQuery(api.inbox.list, { workspaceId: w.workspace._id });
  const availability = useRunAvailability();
  const refreshAt = useQuotaClock();
  const admin = isAdmin(w);
  const archived = useQuery(api.agents.archived, admin ? { workspaceId: w.workspace._id } : 'skip');
  // Your own devices' Claude Code and Codex sessions (KOB-13). Nobody else's are shown.
  const sessions = useQuery(api.liveSessions.mine, { workspaceId: w.workspace._id });
  const archive = useMutation(api.agents.archiveAgent);
  const restore = useMutation(api.agents.restoreAgent);
  const skipped = useSkippedAgents();
  const openItem = useOpenItem();
  const navigate = useNavigate();
  const [summon, setSummon] = useState<Id<'members'> | null | 'pick'>(null);
  const [connect, setConnect] = useState(false);
  const [creating, setCreating] = useState(false);
  const [params, setParams] = useSearchParams();
  const focusRun = params.get('run');
  const [idleOpen, setIdleOpen] = useState(false);
  const [archivedOpen, setArchivedOpen] = useState(false);
  const [askedOpen, setAskedOpen] = useState(false);
  const [allRecent, setAllRecent] = useState(false);
  const canUse = atLeast(w.perms.agents, 'edit');
  const canCreate = canUse && w.me.role !== 'guest';
  // Runs still going are ticked to stop several at once (KOB-147).
  const { checked, toggle, clear } = useChecked();
  useEscapeClears(checked.size > 0, clear);
  const now = refreshAt * 60_000;
  const agents = useMemo(() => (members ?? []).filter((m) => isAgent(m.member)), [members]);
  // Everyone's name, so a question loses the "@name" it was put to.
  const names = useMemo(() => (members ?? []).map((m) => m.member.name), [members]);
  const { active, idle } = useMemo(() => foldIdle(agents, now), [agents, now]);
  const sections = useMemo(() => runSections(runs ?? []), [runs]);
  const liveIds = useMemo(() => [...sections.running, ...sections.queue].map((r) => r.run._id as string), [sections]);
  const waiting = useMemo(() => waitingQuestions(inbox ?? []), [inbox]);
  // A question that has gone quiet for a week moves to the Inbox's Older group and stops waiting: say where it went.
  const older = useMemo(() => olderQuestions(inbox ?? []).length, [inbox]);
  const notAsked = agents.filter((m) => skipped.has(m.member._id));
  const runBlocked = whyNoRun(agents, availability, now);
  const loading = members === undefined || runs === undefined;
  const late = useSkeletonDelay(loading);
  const detailRun = focusRun ? runs?.find((r) => r.run._id === focusRun) : undefined;

  const showRun = (id: string | null) =>
    setParams(
      (p) => {
        const next = new URLSearchParams(p);
        if (id) next.set('run', id);
        else {
          next.delete('run');
          if (!next.has('agent')) next.set('runs', '');
        }
        return next;
      },
      { replace: true },
    );
  const restoreOne = (id: Id<'members'>, name: string) =>
    void restore({ memberId: id }).then(
      () => toast.success(`${aiName(name)} is back`),
      (e) => toast.error(errorText(e)),
    );
  const archiveOne = (m: Member) =>
    void archive({ memberId: m.member._id }).then(
      () =>
        toast.success(`${aiName(m.member.name)} archived`, {
          action: { label: 'Undo', onClick: () => restoreOne(m.member._id, m.member.name) },
        }),
      (e) => toast.error(errorText(e)),
    );
  const agentRow = (m: Member) => (
    <AgentRow
      key={m.member._id}
      detail={m === selected}
      m={m}
      agents={agents}
      now={now}
      guest={w.me.role === 'guest'}
      canUse={canUse}
      access={availability?.find((a) => a.agentId === m.member._id)?.access}
      onSummon={() => setSummon(m.member._id)}
      onArchive={admin ? () => archiveOne(m) : undefined}
    />
  );
  const runRow = (r: (typeof sections.running)[number]) => (
    <RunRow
      key={r.run._id}
      r={r}
      now={now}
      canUse={canUse}
      current={r.run._id === focusRun}
      selected={checked.has(r.run._id)}
      onSelectedChange={(_v, range) => toggle(liveIds, liveIds.indexOf(r.run._id), range)}
      onDetails={() => showRun(r.run._id)}
    />
  );
  const recent = allRecent ? sections.recent : sections.recent.slice(0, RECENT_SHOWN);
  const nothing = !loading && !agents.length && !runs.length && !waiting.length && !older;

  // History (your own Claude Code, Codex and chat-export sessions) lives here rather than in the sidebar (spec 4.2).
  const historyPath = isCloudGuest(w) ? undefined : `/w/${w.workspace._id}/history`;
  const history = historyPath && (
    <Button variant="ghost" size="sm" render={<Link to={historyPath} />}>
      <History aria-hidden />
      History
    </Button>
  );
  const desktop = (
    <>
      {history}
      {admin && (
        <Hint label="Connect a device">
          <Button
            variant="ghost"
            size="icon-sm"
            aria-haspopup="dialog"
            aria-label="Connect a device"
            onClick={() => setConnect(true)}
          >
            <Laptop />
          </Button>
        </Hint>
      )}
      {canUse && (
        <>
          {canCreate && (
            <Hint label="New agent">
              <Button
                variant="ghost"
                size="icon-sm"
                aria-haspopup="dialog"
                aria-label="New agent"
                onClick={() => setCreating(true)}
              >
                <Plus />
              </Button>
            </Hint>
          )}
          <Hint label={runBlocked ?? undefined}>
            <Button
              variant="ghost"
              size="sm"
              aria-label="Start a run"
              aria-haspopup="dialog"
              onClick={() => setSummon('pick')}
              disabled={runBlocked !== null}
            >
              <Play />
              Start a run
            </Button>
          </Hint>
        </>
      )}
    </>
  );
  // A phone shows no Hints, so four bare icons were guesswork (spec 3.5, 3.12): the one creation action stays an
  // icon, as everywhere, and the rest are named in the "⋯" menu. With nothing else to offer, History keeps its word.
  const more = phoneMore({
    run: canUse ? { onSelect: () => setSummon('pick'), blocked: runBlocked } : undefined,
    connect: admin ? () => setConnect(true) : undefined,
    history: historyPath,
    navigate: (to) => void navigate(to),
  });
  const phone =
    canUse || more.length > 1 ? (
      <PhoneHeaderActions
        action={canCreate ? { label: 'New agent', icon: Plus, onClick: () => setCreating(true), haspopup: 'dialog' } : undefined}
        more={more}
      />
    ) : (
      history
    );
  const actions = mobile ? phone : desktop;
  const selected = agents.find((a) => a.member._id === params.get('agent'));
  const forAgent = selected && runs?.filter((r) => r.run.agentId === selected.member._id);
  const home = `/w/${w.workspace._id}/agents`;
  // A run can leave the recent list and an agent can be archived after a link was made.
  const missing = focusRun && !detailRun ? 'run' : params.get('agent') && !selected ? 'agent' : null;
  if (!loading && missing)
    return <NotFound line={`This ${missing} is unavailable`} back={{ label: 'Back to Runs', href: home + '?runs' }} />;

  return (
    <div className="reading-tools">
      <PageBar up={selected ? { label: 'Runs', to: home + '?runs' } : { label: 'Your AIs', to: home }}>
        {nothing ? history : actions}
      </PageBar>
      {nothing && <PageHeading title="Runs" />}
      {selected ? (
        <PageBody width="read">
          {agentRow(selected)}
          <PageSection title="Recent runs" count={forAgent?.length}>
            {!forAgent ? <ListSkeleton density="two-line" columns={LEAD} rows={3} /> : forAgent.length ? (
              <List aria-label="Recent runs" density="two-line" columns={LEAD} trailingColumns={['64px']}>
                {forAgent.map(runRow)}
              </List>
            ) : <Empty texture={false} line="No runs yet" />}
          </PageSection>
        </PageBody>
      ) : nothing ? (
        admin ? (
          <LocalRunner
            connect={() => setConnect(true)}
            fallback={
              <Empty
                line="No devices connected"
                action={{ label: 'Connect a device', icon: Laptop, onClick: () => setConnect(true) }}
              />
            }
          />
        ) : (
          <Empty line="No devices connected" />
        )
      ) : (
        <PageBody width="list" className="agents-page">
          <PageHeading title="Runs" />
          {loading ? (
            late && <ListSkeleton density="two-line" rows={6} columns={LEAD} trailingColumns={['64px']} />
          ) : (
            <>
              <AgentRequests />
              <PageSection title="Waiting on you" count={waiting.length || undefined} empty={!waiting.length && !older}>
                {waiting.length > 0 && (
                  <List aria-label="Waiting on you" density="two-line" columns={LEAD} trailingColumns={['64px']}>
                    {waiting.map((i) => (
                      <WaitingRow key={i.n._id} item={i} names={names} onAnswer={() => openItem(i)} />
                    ))}
                  </List>
                )}
                {/* The list hangs into the gutter. Align with the question after its 24 px avatar and 12 px gap. */}
                {older > 0 && (
                  <Link
                    to={`/w/${w.workspace._id}/inbox?older`}
                    data-slot="older-questions"
                    className={cn(
                      'flex h-8 w-fit items-center rounded-md px-1 text-sm text-subtle-foreground hover:text-foreground max-md:h-11',
                      waiting.length ? 'mt-1 ml-8' : '-ml-1',
                    )}
                  >
                    {olderLine(older)}
                  </Link>
                )}
              </PageSection>
              <PageSection title="Running" count={sections.running.length} empty={!sections.running.length}>
                <List aria-label="Running" density="two-line" columns={LEAD} trailingColumns={['64px']}>
                  {sections.running.map(runRow)}
                </List>
              </PageSection>
              <PageSection title="Queue" count={sections.queue.length} empty={!sections.queue.length}>
                <List aria-label="Queue" density="two-line" columns={LEAD} trailingColumns={['64px']}>
                  {sections.queue.map(runRow)}
                </List>
              </PageSection>
              <PageSection
                title="Recent"
                count={sections.recent.length}
                empty={!sections.recent.length}
                action={
                  sections.recent.length > RECENT_SHOWN && (
                    <Button variant="ghost" size="sm" onClick={() => setAllRecent((v) => !v)}>
                      {allRecent ? 'Show fewer' : 'Show all'}
                    </Button>
                  )
                }
              >
                <List aria-label="Recent runs" density="two-line" columns={LEAD} trailingColumns={['64px']}>
                  {recent.map(runRow)}
                </List>
              </PageSection>
              <PageSection title="AIs" count={agents.length} empty={!agents.length && !archived?.length}>
                <List aria-label="AIs" density="two-line" columns={LEAD}>
                  {active.map(agentRow)}
                  {idle.length > 0 && (
                    <ListGroup
                      label="Idle for a week"
                      count={idle.length}
                      collapsible
                      collapsed={!idleOpen}
                      onCollapsedChange={(c) => setIdleOpen(!c)}
                    />
                  )}
                  {idleOpen && idle.map(agentRow)}
                  {notAsked.length > 0 && (
                    <ListGroup
                      label="Started without asking"
                      count={notAsked.length}
                      collapsible
                      collapsed={!askedOpen}
                      onCollapsedChange={(c) => setAskedOpen(!c)}
                    />
                  )}
                  {askedOpen &&
                    notAsked.map((m) => (
                      <NotAskedRow
                        key={`asked-${m.member._id}`}
                        m={m}
                        askAgain={() => {
                          askAgainFor(m.member._id);
                          toast.success(`You will be asked before ${aiName(m.member.name)} starts a run`);
                        }}
                      />
                    ))}
                  {!!archived?.length && (
                    <ListGroup
                      label="Archived"
                      count={archived.length}
                      collapsible
                      collapsed={!archivedOpen}
                      onCollapsedChange={(c) => setArchivedOpen(!c)}
                    />
                  )}
                  {archivedOpen &&
                    archived?.map((a) => <ArchivedRow key={a.id} a={a} restore={() => restoreOne(a.id, a.name)} />)}
                </List>
              </PageSection>
              <PageSection title="Your sessions" count={sessions?.length} empty={!sessions?.length}>
                <List aria-label="Your sessions" density="default" columns={LEAD} trailingColumns={['112px']}>
                  {sessions?.map((x) => (
                    <SessionRow
                      key={x._id}
                      x={x}
                      agent={agents.find((a) => a.member._id === x.agentId)?.member.name ?? 'agent'}
                      now={now}
                    />
                  ))}
                </List>
              </PageSection>
              <HeldRuns key={w.workspace._id} workspaceId={w.workspace._id} />
              <div className="mt-8 empty:hidden">
                <LocalRunner />
              </div>
            </>
          )}
        </PageBody>
      )}
      <RunsBar chosen={(runs ?? []).filter((r) => isLive(r.run) && checked.has(r.run._id))} onClear={clear} />
      {detailRun && <RunDetails key={detailRun.run._id} r={detailRun} onClose={() => showRun(null)} />}
      {summon && <SummonDialog agentId={summon === 'pick' ? undefined : summon} onClose={() => setSummon(null)} />}
      {connect && <ConnectDevice onClose={() => setConnect(false)} />}
      {creating && (
        <NewAgent
          onClose={() => setCreating(false)}
          onConnect={() => {
            setCreating(false);
            setConnect(true);
          }}
        />
      )}
    </div>
  );
}

/**
 * A question an agent asked you (spec 2.4): the orange dot in the gutter, and Answer on the hovered or current row.
 * It leads with the question itself; who asked and in which project are the second line. On a phone the question
 * may take two lines (agents.css), so it is read whole rather than cut.
 */
function WaitingRow({ item, names, onAnswer }: { item: Item; names: string[]; onAnswer: () => void }) {
  const w = useWorkspace();
  const who = item.actor?.name ?? item.source.name;
  const where = questionWhere(item) ?? (item.projectId ? w.projects.find((p) => p.project._id === item.projectId)?.project.name : undefined);
  return (
    <ListRow
      title={questionText(item, names)}
      titleWeight={500}
      secondary={where ? `${who} · ${where}` : who}
      lead={[<Avatar key="a" name={who} agent={item.actor?.kind === 'agent'} size="md" />]}
      trailing={[
        <span key="t" className="whitespace-nowrap">
          {shortAgo(item.n._creationTime)}
        </span>,
      ]}
      waiting
      attention={
        <Button variant="attention" size="xs" onClick={onAnswer}>
          Answer
        </Button>
      }
      onOpen={onAnswer}
    />
  );
}

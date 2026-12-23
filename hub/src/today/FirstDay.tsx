import { useRef, useState, type ReactNode } from 'react';
import { useQuery } from 'convex/react';
import { Link } from 'react-router';
import { api, type Id } from '../../shared/api';
import { useMyAi } from '@/agents/useMyAi';
import { Button } from '@/components/ui/button';
import { activeHomeId } from '@/homes/active';
import { homeScopedKey, safeStorage, saveHomeItem } from '@/homes/scope';
import { useGlide } from '@/lib/glide';
import { atLeast, isAdmin, isCloudGuest, useShellActions, useWorkspace, type WorkspaceData } from '@/shell/workspace';
import { Bring } from '@/start/Bring';
import { usePlanAsk } from '@/start/usePlanAsk';
import { waysOf } from '@/start/ways';
import { justJoined, stepsOf, type FirstDayFacts, type Step } from './firstDayModel';

const LATEST = { paginationOpts: { numItems: 50, cursor: null } };

/** Today for someone new, with nothing waiting on them. `waiting` stands in until it is known what is left, and `done`
 *  once nothing is. */
export function FirstDay({ now, waiting, done }: { now: number; waiting: ReactNode; done: ReactNode }) {
  const w = useWorkspace();
  const joined = justJoined(w, now);
  const facts = useFacts(w, joined);
  const [hidden, hide] = useHidden(w.me._id);
  const list = useRef<HTMLUListElement>(null);
  const steps = facts && stepsOf(facts, hidden);
  useGlide(list, steps?.map((step) => step.id).join() ?? '');
  if (!steps) return waiting;
  if (!steps.length) return done;
  return (
    <>
      <h1>
        {joined ? 'You’re in' : 'It’s all yours'}
        <i>.</i>
      </h1>
      <ul ref={list} className="today-asks first-day" aria-label="To start with">
        {steps.map((step, i) => (
          <Row
            key={step.id}
            step={step}
            facts={facts}
            first={!i}
            onHide={() => hide(step.id)}
          />
        ))}
      </ul>
    </>
  );
}

const generalOf = (w: WorkspaceData) => w.channels.find((c) => !c.projectId);
const projectOf = (w: WorkspaceData) =>
  w.projects.find(({ project, perms }) => project.status !== 'archived' && atLeast(perms.issues, 'edit'))?.project;

/** What this person has and has not done yet, from the workspace itself. Undefined until all of it has come. */
function useFacts(w: WorkspaceData, joined: boolean): FirstDayFacts | undefined {
  const workspaceId = w.workspace._id;
  const project = projectOf(w);
  const general = joined && atLeast(w.perms.chat, 'comment') ? generalOf(w) : undefined;
  const may = { pages: atLeast(w.perms.docs, 'edit'), chats: !isCloudGuest(w), issues: isAdmin(w) && !!project };

  const ai = useMyAi();
  const about = useQuery(api.aboutMe.get, {});
  const said = useQuery(api.messages.list, general ? { channelId: general._id, ...LATEST } : 'skip');
  const pages = useQuery(api.knowledge.page, may.pages ? { workspaceId, ...LATEST } : 'skip');
  const chats = useQuery(api.history.projects, may.chats ? {} : 'skip');
  const github = useQuery(api.github.forProject, may.issues && project ? { projectId: project._id } : 'skip');
  if (ai === undefined || !about || (general && !said)) return;
  if ((may.pages && !pages) || (may.chats && !chats) || (may.issues && github === undefined)) return;

  const brought = pages?.page.some((page) => page.sourceId) || chats?.length || github?.repos.length;
  return {
    greet: said?.page.some(({ author }) => author._id === w.me._id) ? undefined : general?.name,
    projectless: w.me.role !== 'guest' && !w.projects.length,
    ai,
    told: !!about.lines.length,
    project: project?.name,
    planned: w.projects.some(({ project: p }) => p.nextIssueNumber > 1),
    bring: brought ? [] : waysOf(may),
  };
}

/** The steps a person has hidden for good, on this device. */
function useHidden(memberId: Id<'members'>) {
  const key = homeScopedKey(`atlas.firstDay.${memberId}`, activeHomeId());
  const [hidden, setHidden] = useState(() => safeStorage()?.getItem(key)?.split(',') ?? []);
  const hide = (id: Step['id']) => {
    const next = [...hidden, id];
    setHidden(next);
    try {
      saveHomeItem(safeStorage(), key, next.join());
    } catch {
      /* With no room for it, the row is back next time. */
    }
  };
  return [hidden, hide] as const;
}

/** One thing to do. Its button carries on from the row's words, so the group has them as its name. */
function Row({
  step,
  facts,
  first,
  onHide,
}: {
  step: Step;
  facts: FirstDayFacts;
  first: boolean;
  onHide: () => void;
}) {
  const row = useRef<HTMLLIElement>(null);
  const title = `first-${step.id}`;
  const { words, asked, ask } = usePlanAsk(facts.project ?? '', facts.ai ?? '');
  const leave = () => {
    // The button goes with the row, so the next row's takes the focus.
    const next = row.current?.nextElementSibling ?? row.current?.previousElementSibling;
    next?.querySelector<HTMLElement>('.today-acts > *')?.focus();
    onHide();
  };
  return (
    <li ref={row} data-glide>
      <div className="today-ask">
        <b id={title}>{step.title}</b>
        <small role="status">{asked ?? step.note}</small>
      </div>
      <div className="today-acts" role="group" aria-labelledby={title}>
        <Act step={step.id} variant={first ? 'primary' : 'secondary'} ask={ask} ways={facts.bring} />
        <Button variant="ghost" className="first-hide" onClick={leave}>
          Hide
        </Button>
      </div>
      {asked && <p className="plan-words">{words}</p>}
    </li>
  );
}

function Act({
  step,
  variant,
  ask,
  ways,
}: {
  step: Step['id'];
  variant: 'primary' | 'secondary';
  ask: () => void;
  ways: FirstDayFacts['bring'];
}) {
  const w = useWorkspace();
  const { newProject } = useShellActions();
  const base = `/w/${w.workspace._id}`;
  const button = <Button variant={variant} />;
  if (step === 'bring')
    return (
      <Bring trigger={button} ways={ways} issuesTo={projectOf(w)?._id}>
        Choose
      </Bring>
    );
  if (step === 'plan')
    return (
      <Button variant={variant} onClick={ask}>
        Ask
      </Button>
    );
  if (step === 'project')
    return (
      <Button variant={variant} onClick={newProject}>
        New project
      </Button>
    );
  const [to, words] =
    step === 'hello' ? [`chat/${generalOf(w)?._id}`, 'Open'] : step === 'about' ? ['about', 'Write it'] : ['agents?connect', 'Connect'];
  return (
    <Button variant={variant} render={<Link to={`${base}/${to}`} />}>
      {words}
    </Button>
  );
}

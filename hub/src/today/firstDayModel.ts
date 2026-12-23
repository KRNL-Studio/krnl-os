import type { WorkspaceData } from '@/shell/workspace';
import { listWays, type Way } from '@/start/ways';

/* What a person's first day offers: a few things to do, each of which goes once it is really done. */

/** How long a person counts as new here. */
const NEW_MS = 14 * 24 * 60 * 60_000;
/** How long after joining someone else's workspace a person is asked to say hello. */
export const JOINED_MS = 48 * 60 * 60_000;
/** The person who made a workspace has a row that was made with it. */
const MADE_WITH_IT_MS = 60_000;
/** As many as anyone reads. */
const SHOWN = 3;

type Who = Pick<WorkspaceData, 'me' | 'workspace' | 'projects'>;

/** Someone in their first two weeks here, or in a workspace with nothing in it. */
export const isNewHere = ({ me, projects }: Who, now: number) =>
  me.kind === 'human' && (!projects.length || now - me._creationTime < NEW_MS);

/** Someone who joined a workspace that another person made, in the last two days. */
export function justJoined({ me, workspace }: Who, now: number): boolean {
  const madeIt = !!workspace.createdBy && workspace.createdBy === me.userId;
  return (
    me.kind === 'human' &&
    !madeIt &&
    me._creationTime - workspace._creationTime > MADE_WITH_IT_MS &&
    now - me._creationTime < JOINED_MS
  );
}

export type Step = { id: 'hello' | 'project' | 'connect' | 'about' | 'plan' | 'bring'; title: string; note: string };

export type FirstDayFacts = {
  /** The workspace's own channel, for someone who has just joined and has not written there. */
  greet?: string;
  /** No project has been made, and this person may make one. */
  projectless: boolean;
  /** An AI of theirs that has really signed in. */
  ai: string | null;
  /** They, or an AI of theirs, have written something in About me. */
  told: boolean;
  /** A project they may add issues to. */
  project?: string;
  /** An issue has been made, in any project they see. */
  planned: boolean;
  /** What can be brought in, and none once something has been. */
  bring: readonly Way[];
};

/** The steps left, the likeliest first. The ones hidden by hand stay away. */
export function stepsOf(
  { greet, projectless, ai, told, project, planned, bring }: FirstDayFacts,
  hidden: readonly string[],
): Step[] {
  const steps: (Step | false | undefined)[] = [
    !!greet && { id: 'hello', title: `Say hello in ${greet}`, note: 'Everyone in the workspace is there' },
    projectless && { id: 'project', title: 'Make a project', note: 'Its issues, docs and chat in one place' },
    !ai && { id: 'connect', title: 'Bring your AIs', note: 'They all read and write in the same place' },
    !told && { id: 'about', title: 'Tell your AIs about you', note: 'They all read this first' },
    !!ai &&
      !!project &&
      !planned && { id: 'plan', title: `Ask ${ai} to plan ${project}`, note: 'It writes the issues, you change them' },
    !!bring.length && { id: 'bring', title: 'Bring in what you have', note: listWays(bring) },
  ];
  return steps.filter((step): step is Step => !!step && !hidden.includes(step.id)).slice(0, SHOWN);
}

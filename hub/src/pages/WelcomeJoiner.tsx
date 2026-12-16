import { useEffect, useState } from 'react';
import { Hash, X } from 'lucide-react';
import { CrumbMark } from '@/components/ui/breadcrumb';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { List, ListRow } from '@/components/ui/list-row';
import { Hint } from '@/components/Hint';
import { PageSection } from '@/shell/PageHeader';
import { useLocality } from '@/shell/locality';
import { useWorkspace, type WorkspaceData } from '@/shell/workspace';

/** How long after joining the welcome still shows, so people who joined long ago never meet it. */
export const JOINER_WINDOW_MS = 7 * 24 * 60 * 60_000;
/** Joining this long after the workspace was made means someone else made it: its owner's own row is made with it. */
const MADE_WITH_IT_MS = 60_000;
/** The projects shown by name; the sidebar lists the rest. */
const SHOWN = 3;

const seenKey = (memberId: string) => `atlas.joinerWelcome.${memberId}`;

function seen(memberId: string): boolean {
  try {
    return localStorage.getItem(seenKey(memberId)) !== null;
  } catch {
    return false;
  }
}

function markSeen(memberId: string) {
  try {
    localStorage.setItem(seenKey(memberId), '1');
  } catch {
    // A browser that keeps nothing shows the welcome again next time, which does no harm.
  }
}

/** Whether `w.me` joined someone else's workspace in the last week. */
export function isNewJoiner(w: WorkspaceData, now: number): boolean {
  const joined = w.me._creationTime;
  const made = w.workspace._creationTime;
  if (typeof joined !== 'number' || typeof made !== 'number') return false;
  return w.me.kind === 'human' && joined - made > MADE_WITH_IT_MS && now - joined < JOINER_WINDOW_MS;
}

/**
 * The first visit of someone who joined with a code (QH-15): the workspace's name, a few of its projects and its
 * #general, in the Get started card's shape (spec 7: three 32 px rows in one card, no orange). It shows on their
 * first visit to the Inbox: once they dismiss it or leave (a row's link counts), it does not come back. Never in a
 * local workspace, which nobody joins, nor for whoever made the workspace, nor when it has no projects yet (Get
 * started covers that).
 */
export function WelcomeJoiner({ now = Date.now() }: { now?: number }) {
  const w = useWorkspace();
  const local = useLocality() === 'local';
  const [gone, setGone] = useState(() => seen(w.me._id));
  const shown = !local && !gone && w.projects.length > 0 && isNewJoiner(w, now);
  const memberId = w.me._id;
  useEffect(() => {
    if (shown) return () => markSeen(memberId);
  }, [shown, memberId]);
  if (!shown) return null;
  const done = () => {
    markSeen(memberId);
    setGone(true);
  };
  const base = `/w/${w.workspace._id}`;
  const general = w.channels.find((c) => !c.projectId);
  const projects = w.projects.slice(0, SHOWN);
  return (
    <PageSection
      title={`Welcome to ${w.workspace.name}`}
      className="mt-8"
      action={
        <Hint label="Dismiss">
          <Button variant="ghost" size="icon-xs" aria-label="Dismiss" onClick={done}>
            <X aria-hidden />
          </Button>
        </Hint>
      }
    >
      <Card className="p-1">
        <List aria-label={`Welcome to ${w.workspace.name}`} density="compact" layout="flush" columns={['16px']}>
          {projects.map(({ project }) => (
            <ListRow
              key={project._id}
              lead={[<CrumbMark key="mark" colour={project.color} />]}
              title={project.name}
              href={`${base}/p/${project._id}`}
            />
          ))}
          {general && (
            <ListRow
              lead={[<Hash key="hash" className="size-4 text-faint-foreground" aria-hidden />]}
              title={`Say hello in #${general.name}`}
              meta="Everyone in the workspace is here"
              href={`${base}/chat/${general._id}`}
            />
          )}
        </List>
      </Card>
    </PageSection>
  );
}

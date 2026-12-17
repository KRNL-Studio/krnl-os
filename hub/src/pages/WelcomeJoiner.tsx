import { useEffect, useState } from 'react';
import { Hash, X } from 'lucide-react';
import { CrumbMark } from '@/components/ui/breadcrumb';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { List, ListRow } from '@/components/ui/list-row';
import { Hint } from '@/components/Hint';
import { PageSection } from '@/shell/PageHeader';
import { useHomesContext } from '@/homes/context';
import { homeScopedKey, saveHomeItem } from '@/homes/scope';
import { useLocality } from '@/shell/locality';
import { useWorkspace, type WorkspaceData } from '@/shell/workspace';

/** How long after joining the welcome still shows, so people who joined before it shipped never meet it. */
export const JOINER_WINDOW_MS = 48 * 60 * 60_000;
/** Joining this long after the workspace was made means someone else made it: its owner's own row is made with it. */
const MADE_WITH_IT_MS = 60_000;
/** The projects shown by name; the sidebar lists the rest. */
const SHOWN = 3;

function seen(visitKey: string): boolean {
  try {
    return localStorage.getItem(visitKey) !== null;
  } catch {
    return false;
  }
}

function markSeen(visitKey: string) {
  try {
    saveHomeItem(localStorage, visitKey, '1');
  } catch {
    // A browser that keeps nothing shows the welcome again next time, which does no harm.
  }
}

/** Whether `w.me` joined someone else's workspace within the last JOINER_WINDOW_MS (48 hours). */
export function isNewJoiner(w: WorkspaceData, now: number): boolean {
  const joined = w.me._creationTime;
  const made = w.workspace._creationTime;
  if (typeof joined !== 'number' || typeof made !== 'number') return false;
  // Whoever made it, by the account that made it, where both backends say (they do today).
  const maker = w.workspace.createdBy !== undefined && w.workspace.createdBy === w.me.userId;
  return w.me.kind === 'human' && !maker && joined - made > MADE_WITH_IT_MS && now - joined < JOINER_WINDOW_MS;
}

/**
 * The first visit of someone who joined with a code (QH-15): the workspace's name, a few of its projects and its
 * #general, in the Get started card's shape (spec 7: three 32 px rows in one card, no orange). It shows on their
 * first visit to the Inbox and stays for that visit: once they dismiss it, leave or reload, it does not come back.
 * Never in a local workspace, which nobody joins, nor for whoever made the workspace, nor when it has no projects
 * yet (Get started covers that). `hidden`: the Inbox shows another view (Done, Snoozed) or is loading. The welcome
 * stays mounted then, so coming back to Open in the same visit shows it again.
 */
export function WelcomeJoiner({ now = Date.now(), hidden = false }: { now?: number; hidden?: boolean }) {
  const w = useWorkspace();
  const local = useLocality() === 'local';
  const visitKey = homeScopedKey(`atlas.joinerWelcome.${w.me._id}`, useHomesContext()?.home.id);
  // Seen is read for the member this is now: the Inbox can stay mounted while the workspace changes under it. The
  // visit that first shows it keeps it, so it is read once per member.
  const [first, setFirst] = useState<{ visitKey: string; seen: boolean } | null>(null);
  const known = first && first.visitKey === visitKey ? first : { visitKey, seen: seen(visitKey) };
  if (known !== first) setFirst(known);
  const shown = !local && !known.seen && w.projects.length > 0 && isNewJoiner(w, now);
  // Marked as soon as it shows, so a reload or a closed tab does not bring it back; this visit keeps it. Not while
  // hidden: a visit that never shows it has not seen it.
  useEffect(() => {
    if (shown && !hidden) markSeen(visitKey);
  }, [shown, hidden, visitKey]);
  if (!shown || hidden) return null;
  const done = () => setFirst({ visitKey, seen: true });
  const base = `/w/${w.workspace._id}`;
  // #general by its name: a workspace can have other channels outside its projects, listed before it.
  const outside = w.channels.filter((c) => !c.projectId);
  const general = outside.find((c) => c.name === 'general') ?? outside[0];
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

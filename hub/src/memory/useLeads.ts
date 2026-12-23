import { useMemo } from 'react';
import { useQuery } from 'convex/react';
import { api, type Id } from '../../shared/api';
import { sentences, type Block } from '@/knowledge/picture';
import { plural } from '@/lib/selection';
import { useMinute } from '@/lib/useMinute';
import { useWorkspace } from '@/shell/workspace';
import { wearOf } from './fade';

/** What stands first in a library: About me, and the decisions. Each is a page of many small things, and not a thing in the list. */
export type Lead = {
  id: 'about' | 'decided';
  title: string;
  said: string;
  to: string;
  /** What its small picture shows, and a name for that. */
  shape: string;
  blocks: () => Block[];
};

/**
 * About me in the workspace's library, and the decisions of the workspace or the project once there are any. Undefined while they
 * load, so the cards after them never move. `wanted` is false where something is being looked for.
 */
export function useLeads(projectId?: Id<'projects'>, wanted = true): Lead[] | undefined {
  const w = useWorkspace();
  const base = `/w/${w.workspace._id}`;
  const own = wanted && !projectId;
  const about = useQuery(api.aboutMe.get, own ? {} : 'skip');
  const decided = useQuery(api.decisions.list, wanted ? { workspaceId: w.workspace._id, projectId: projectId ?? null, replaced: true } : 'skip');
  const now = useMinute();
  return useMemo(() => {
    if (!wanted) return [];
    if ((own && !about) || !decided) return undefined;
    const leads: Lead[] = [];
    if (about) {
      const written = about.lines.slice(0, 4).map((line) => ({ letters: line.text.length, full: 0.95 - 0.55 * wearOf(line.confirmedAt, now) }));
      // With nothing in it, the first line waits to be written, as it does on the page.
      const lines = written.length ? written : [{ letters: 33, full: 0.25 }];
      leads.push({
        id: 'about',
        title: 'About me',
        said: about.waiting.length ? `${plural(about.waiting.length, 'suggestion')} for you` : 'Every AI reads this first',
        to: `${base}/about`,
        shape: `about ${JSON.stringify(lines.map((l) => [l.letters, l.full.toFixed(1)]))}`,
        blocks: () => sentences(lines),
      });
    }
    const standing = decided.decisions.filter((d) => d.stands).length;
    if (decided.decisions.length) {
      const newest = decided.decisions.slice(0, 4).map((d, i) => ({ letters: d.what.length, full: d.stands ? 0.95 : 0.3, hot: !i }));
      leads.push({
        id: 'decided',
        title: 'Decisions',
        said: decided.more ? `More than ${standing}` : `${standing} so far`,
        to: `${base}${projectId ? `/p/${projectId}` : ''}/decided`,
        shape: `decided ${JSON.stringify(newest.map((d) => [d.letters, d.full]))}`,
        blocks: () => sentences(newest),
      });
    }
    return leads;
  }, [wanted, own, about, decided, now, base, projectId]);
}

import { useMemo, useSyncExternalStore, type ComponentType } from 'react';
import { toast } from 'sonner';
import type { ShortcutId } from '@/lib/shortcuts';
import { AisGlyph, AppsGlyph, BoardsGlyph, ChatGlyph, DocsGlyph, HistoryGlyph, InboxGlyph, IssuesGlyph, ProjectsGlyph, TodayGlyph } from './glyphs';
import { listedProjects, offersAgents, offersApps, offersKnowledge } from './projectPages';
import { railChoice, readRail, saveRail, watchRail, type RailChoice } from './railChoice';
import { linkTo, useSpaces, type OtherSpace } from '@/spaces/context';
import { isCloudGuest, type WorkspaceData } from './workspace';

export type RailProject = WorkspaceData['projects'][number]['project'];
/** The projects of one space. A line divides one group from the next in the sidebar. `base` is the space's address, and `space` is
 *  there when it is not the open one. */
export type ProjectGroup = { id: string; name: string; base: string; projects: RailProject[]; space?: OtherSpace };

/** A place in the workspace, whose id is also its address, and the keys that go there from anywhere (G, then a letter). */
export type RailPlace = { id: string; label: string; icon: ComponentType<{ className?: string }>; keys?: ShortcutId; words?: string };

/** The places this person may open, before they put them in an order of their own. */
export function placesOf(data: WorkspaceData): RailPlace[] {
  const all: (RailPlace & { omit?: boolean })[] = [
    { id: 'today', label: 'Today', icon: TodayGlyph, words: 'home start' },
    { id: 'inbox', label: 'Inbox', icon: InboxGlyph, keys: 'go.inbox' },
    { id: 'my-issues', label: 'Issues', icon: IssuesGlyph, keys: 'go.myIssues', words: 'my issues tasks' },
    { id: 'docs', label: 'Docs', icon: DocsGlyph, keys: 'go.knowledge', words: 'knowledge pages', omit: !offersKnowledge(data) },
    { id: 'apps', label: 'Apps', icon: AppsGlyph, words: 'app pages dashboards trackers widgets', omit: !offersApps(data) },
    { id: 'chat', label: 'Chat', icon: ChatGlyph, keys: 'go.chat', words: 'general channels messages', omit: data.channels.every((c) => c.projectId) },
    { id: 'agents', label: 'Your AIs', icon: AisGlyph, keys: 'go.agents', words: 'agents connections', omit: !offersAgents(data) },
    { id: 'boards', label: 'Canvases', icon: BoardsGlyph, words: 'boards', omit: data.perms.boards === 'none' },
    { id: 'history', label: 'History', icon: HistoryGlyph, keys: 'go.history', words: 'sessions', omit: isCloudGuest(data) },
  ];
  return all.filter((place) => !place.omit);
}

/** What the sidebar lists for this person here: the links and projects they may open, in the order they chose. */
export function useRail(data: WorkspaceData) {
  const workspace = data.workspace._id;
  const member = data.me._id;
  const raw = useSyncExternalStore(watchRail, () => readRail(workspace, member));
  const all = placesOf(data);
  const projects = listedProjects(data).map(({ project }) => ({ id: 'p/' + project._id, label: project.name, project, icon: ProjectsGlyph }));
  const choice = railChoice(
    raw,
    [...all, ...projects].map((item) => item.id),
  );
  const position = new Map(choice.order.map((id, index) => [id, index]));
  const byPosition = (a: { id: string }, b: { id: string }) => position.get(a.id)! - position.get(b.id)!;
  const shown = (item: { id: string }) => !choice.hidden.includes(item.id);
  const items = all.sort(byPosition);
  projects.sort(byPosition);
  const save = (next: RailChoice) => {
    if (!saveRail(workspace, member, next)) toast.error('Could not save navigation on this device');
  };
  const { others, kind } = useSpaces();
  const groups = useMemo(() => others.flatMap(groupOf), [others]);
  const own = (some: typeof projects): ProjectGroup => ({
    id: workspace,
    name: data.workspace.name,
    base: `/w/${workspace}`,
    projects: some.map((p) => p.project),
  });
  // Which other spaces there are, or what one of them holds, is still to come.
  const coming = !kind || others.some((o) => o.state === 'ready' && !o.data);
  return { items, projects, visible: items.filter(shown), own: own(projects), groups: [own(projects.filter(shown)), ...groups], coming, choice, save };
}

/** Another space's projects, once it has said which there are. */
function groupOf(space: OtherSpace): ProjectGroup[] {
  if (!space.data) return [];
  const projects = listedProjects(space.data).map((p) => p.project);
  return [{ id: space.id, name: space.name, base: linkTo(space, '').slice(0, -1), projects, space }];
}

/** The projects there is room for, group by group. Each space shows one before any shows two, and the one on screen is always
 *  among them. */
export function roomFor(groups: ProjectGroup[], room: number, here?: string): ProjectGroup[] {
  const all = groups.flatMap((g) => g.projects.map((p) => p._id as string));
  if (all.length <= room) return groups.filter((g) => g.projects.length);
  const firsts = groups.flatMap((g) => g.projects.slice(0, 1).map((p) => p._id as string)).slice(0, room);
  const kept = new Set(firsts);
  for (const id of all) if (kept.size < room) kept.add(id);
  if (here && all.includes(here) && !kept.has(here)) {
    kept.delete([...kept].filter((id) => !firsts.includes(id)).pop() ?? firsts[firsts.length - 1]);
    kept.add(here);
  }
  return groups.map((g) => ({ ...g, projects: g.projects.filter((p) => kept.has(p._id)) })).filter((g) => g.projects.length);
}

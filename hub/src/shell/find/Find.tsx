import { useServerReason } from '@/components/serverAction';
import { useCallback, useDeferredValue, useMemo, useState } from 'react';
import { useQuery } from 'convex/react';
import { useLocation, useNavigate } from 'react-router';
import { toast } from 'sonner';
import { Keyboard, KeyRound, Folder, Link2, ListChecks, PanelLeft, Settings, Table2, UserPlus } from 'lucide-react';
import { api, type Id } from '../../../shared/api';
import { appPagePlaces } from '@/appPages/places';
import { Finder, FinderDialog, type FinderRow } from '@/components/ui/finder';
import { useSidebar } from '@/components/ui/sidebar';
import { useIsMobile } from '@/hooks/use-mobile';
import { CanvasGlyph, DecidedGlyph } from '@/knowledge/KindIcon';
import { useTheme } from '@/lib/theme';
import { useDebounced } from '@/lib/useDebounced';
import { settingsSections } from '@/pages/settingsSections';
import { linkTo, useSpaces } from '@/spaces/context';
import { useGoTo } from '@/spaces/go';
import { kindWord } from '@/spaces/words';
import { THEMES } from '@/theme/options';
import { askPath, useKnownAsks } from '@/today/askModel';
import { ProjectPrint } from '@/world/ProjectPrint';
import { useRegisteredSuggestions } from '../commandSuggestions';
import { useUpdateItem } from '../appUpdate';
import { AppsGlyph, ChatGlyph, DocsGlyph, InboxGlyph, IssuesGlyph, PlusGlyph, ProjectsGlyph, TodayGlyph, TuneGlyph, UpdateGlyph } from '../glyphs';
import { useLocality } from '../locality';
import { listedProjects, offersKnowledge, projectPages } from '../projectPages';
import { searchHref, type SearchHit } from '../searchHref';
import { useLayoutChoice } from '../useLayoutChoice';
import { placesOf } from '../useRail';
import { atLeast, isAdmin, useShellActions, useWorkspace } from '../workspace';
import { JOIN_ON_CLOUD } from '../WorkspaceMenu';
import { WorkspaceTile } from '../WorkspaceTile';
import { namedFirst, rank } from './rank';

/** What the command menu can make, and where it would go. Without a place to put one, a row is not offered. */
export type Makes = {
  /** The one project a new issue goes to, or 'ask' when there are several. */
  issue: Id<'projects'> | 'ask' | null;
  issueIn: (project: Id<'projects'>) => void;
  issueProjects: ReturnType<typeof listedProjects>;
  doc: (() => void) | null;
  board: (() => void) | null;
  appPage: () => void;
  project: () => void;
};
export type Step = 'root' | 'new-issue';

type Row = FinderRow & {
  /** Other words it answers to. */
  also?: string;
  /** An issue's key. */
  key?: string;
};

const PROJECTS_AT_REST = 8;
const ASKS = 3;
const KINDS = {
  issue: { note: 'Issue', icon: <IssuesGlyph /> },
  doc: { note: 'Doc', icon: <DocsGlyph /> },
  row: { note: 'Table', icon: <Table2 /> },
  board: { note: 'Canvas', icon: <CanvasGlyph /> },
  folder: { note: 'Folder', icon: <Folder /> },
  message: { note: 'Message', icon: <ChatGlyph /> },
  app: { note: 'App', icon: <AppsGlyph /> },
};

type Props = {
  start: Step;
  /** What was typed before this window had loaded. */
  early: string;
  makes: Makes;
};

/** Command K: find or do anything. What is in it is mounted only while it is open, so it always starts afresh. */
export function Find({ open, onOpenChange, ...props }: Props & { open: boolean; onOpenChange: (open: boolean) => void }) {
  return (
    <FinderDialog open={open} onOpenChange={onOpenChange} title="Find or do anything">
      <Palette {...props} close={() => onOpenChange(false)} />
    </FinderDialog>
  );
}

function Palette({ start, early, makes, close }: Props & { close: () => void }) {
  const w = useWorkspace();
  const [step, setStep] = useState(start);
  const [typed, setTyped] = useState(early);
  const chooseProject = useCallback(() => {
    setStep('new-issue');
    setTyped('');
  }, []);
  const { atRest, everything } = useRows(makes, chooseProject);
  const looking = step === 'root' ? typed.trim() : '';
  // The search is asked once the person stops, not at every key.
  const asked = useDebounced(looking, 150);
  const answer = useQuery(api.search.all, asked.length > 1 ? { workspaceId: w.workspace._id, q: asked } : 'skip');
  // What it finds is drawn in pieces, so the next letter never waits for it.
  const found = useDeferredValue(answer);
  const records = useRecords(found);
  const busy = looking.length > 1 && (asked !== looking || !answer || found !== answer);

  const rowsFor = useCallback((typed: string): Row[] => {
    const looking = typed.trim();
    if (step === 'new-issue') {
      const projects = makes.issueProjects.map(({ project }) => ({
        id: project._id,
        label: project.name,
        icon: <ProjectPrint name={project.name} color={project.color} />,
        run: () => makes.issueIn(project._id),
      }));
      if (!looking) return projects;
      const { sure, others } = rank(projects, looking);
      return [...sure, ...others];
    }
    if (!looking) return atRest();
    // What someone names comes first, then what the workspace holds with those words in it, then rows that only mention them.
    const { sure, others } = rank(everything(), looking);
    return [...sure, ...namedFirst(records, looking), ...others];
  }, [step, atRest, everything, records, makes]);
  // The window and the letter show at once, and the rows follow in a piece of their own.
  const answered = useDeferredValue<string | null>(typed, null);
  const rows = useMemo(() => (answered === null ? undefined : rowsFor(answered)), [rowsFor, answered]);

  return (
    <Finder
      value={typed}
      onValueChange={setTyped}
      placeholder={step === 'root' ? 'Find or do anything' : 'Choose a project'}
      lead={step === 'root' ? undefined : 'New issue'}
      onLeave={step === 'root' ? undefined : () => setStep('root')}
      rows={rows}
      latest={answered === typed ? undefined : () => rowsFor(typed)}
      busy={busy}
      close={close}
    />
  );
}

/** A thing in the library and its folder can have one name, so each says what it is before it says where. */
const FILED = ['doc', 'board', 'folder', 'app'];
const noteOf = ({ kind, sub }: SearchHit) => {
  const { note } = KINDS[kind];
  return !sub || sub === note ? note : FILED.includes(kind) ? `${note} · ${sub}` : sub;
};

/** What the search found, with the project on screen first. */
function useRecords(found: unknown): Row[] {
  const w = useWorkspace();
  const navigate = useNavigate();
  const here = useHere();
  return useMemo(() => {
    const hits = (found ?? []) as SearchHit[];
    return [...hits.filter((h) => h.projectId === here), ...hits.filter((h) => h.projectId !== here)].map((hit) => ({
      id: `${hit.kind}:${hit.id}`,
      label: hit.title,
      note: noteOf(hit),
      key: hit.kind === 'issue' ? hit.sub.split(' · ')[0] : undefined,
      icon: KINDS[hit.kind].icon,
      run: () => void navigate(searchHref(`/w/${w.workspace._id}`, hit)),
    }));
  }, [found, here, w.workspace._id, navigate]);
}

const useHere = () => /\/p\/([^/]+)/.exec(useLocation().pathname)?.[1];

/** What there is to go to or do, in the order it is offered: the rows before anyone types, and then everything. That is every page of
 *  every project, so it is made at the first letter and not before the window can open. */
function useRows(makes: Makes, chooseProject: () => void): { atRest: () => Row[]; everything: () => Row[] } {
  const w = useWorkspace();
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const here = useHere();
  const reason = useServerReason();
  const offered = useRegisteredSuggestions();
  const asks = useKnownAsks();
  const { theme, setTheme } = useTheme();
  const { toggleSidebar } = useSidebar();
  const layout = useLayoutChoice().navigation;
  const update = useUpdateItem();
  const { openShortcuts, invite, tune } = useShellActions();
  const local = useLocality() === 'local';
  const phone = useIsMobile();
  const { others } = useSpaces();
  const goTo = useGoTo();

  const rowsOf = useCallback((all: boolean) => {
    const base = `/w/${w.workspace._id}`;
    const to = (path: string) => () => void navigate(path);
    const admin = isAdmin(w);
    const guest = w.me.role === 'guest';
    const projects = listedProjects(w);
    const current = projects.find((p) => p.project._id === here);
    const rows: Row[] = offered.map(({ id, label, icon: Icon, meta, shortcut, onSelect }) => ({
      id: `suggestion:${id}`,
      label,
      icon: <Icon />,
      note: meta ?? 'Here',
      keys: shortcut,
      run: onSelect,
    }));
    if (/\/p\/[^/]+\/issues\/[^/]+$/.test(pathname))
      rows.unshift({
        id: 'here:copy-link',
        label: 'Copy link to this issue',
        note: 'Here',
        icon: <Link2 />,
        run: () => void navigator.clipboard?.writeText(window.location.href).then(() => toast('Link copied')),
      });
    for (const ask of asks.slice(0, ASKS)) rows.push({ id: `ask:${ask.id}`, label: ask.title, note: ask.who, icon: <InboxGlyph />, run: to(askPath(base, ask)) });
    for (const { id, label, icon: Icon, keys, words } of placesOf(w))
      rows.push({ id: `go:${id}`, label, note: 'Go', keys, also: words, icon: <Icon />, run: to(`${base}/${id}`) });
    for (const { project } of all ? projects : projects.slice(0, PROJECTS_AT_REST))
      rows.push({
        id: `project:${project._id}`,
        label: project.name,
        note: 'Project',
        icon: <ProjectPrint name={project.name} color={project.color} />,
        run: to(`${base}/p/${project._id}`),
      });
    rows.push(
      { id: 'go:about', label: 'About me', note: 'Go', also: 'memory', icon: <TodayGlyph />, run: to(`${base}/about`) },
      ...(offersKnowledge(w) ? [{ id: 'go:decided', label: 'Decisions', note: 'Go', also: 'decided memory', icon: <DecidedGlyph />, run: to(`${base}/decided`) }] : []),
      { id: 'go:projects', label: 'All projects', note: 'Go', icon: <ProjectsGlyph />, run: to(`${base}/projects`) },
      { id: 'go:settings', label: 'Settings', note: 'Go', keys: 'go.settings', icon: <Settings />, run: to(`${base}/settings`) },
    );
    if (makes.issue) {
      const where = current && makes.issue === current.project._id ? `in ${current.project.name}` : 'Make';
      const { issue, issueIn } = makes;
      rows.push({
        id: 'make:issue',
        label: 'New issue',
        note: where,
        keys: 'issue.new',
        also: 'create add task',
        icon: <IssuesGlyph />,
        stays: issue === 'ask',
        run: () => (issue === 'ask' ? chooseProject() : issueIn(issue)),
      });
    }
    if (makes.doc) rows.push({ id: 'make:doc', why: reason, label: 'New doc', note: 'Make', keys: 'doc.new', also: 'create page knowledge', icon: <DocsGlyph />, run: makes.doc });
    if (makes.board) rows.push({ id: 'make:board', why: reason, label: 'New canvas', note: 'Make', also: 'create board', icon: <CanvasGlyph />, run: makes.board });
    if (appPagePlaces(w).length)
      rows.push({ id: 'make:app-page', label: 'New app', note: 'Make', also: 'create app page dashboard tracker', icon: <AppsGlyph />, run: makes.appPage });
    if (!guest) rows.push({ id: 'make:project', label: 'New project', note: 'Make', also: 'create', icon: <PlusGlyph />, run: makes.project });
    rows.push({ id: 'look', label: 'Make it yours', note: 'Look', also: 'theme appearance text size corners density motion layout sidebar', icon: <TuneGlyph />, run: tune });
    for (const { value, label } of all ? THEMES : [])
      rows.push({ id: `theme:${value}`, label: `Use the ${label} theme`, note: 'Look', also: 'switch appearance colours', icon: <TuneGlyph />, checked: theme === value, run: () => setTheme(value) });
    if (!phone && layout !== 'path') rows.push({ id: 'sidebar', label: 'Toggle sidebar', note: 'Look', keys: 'sidebar.toggle', also: 'hide show collapse words', icon: <PanelLeft />, run: toggleSidebar });
    rows.push({ id: 'shortcuts', label: 'Keyboard shortcuts', note: 'Help', keys: 'shortcuts.open', also: 'keys', icon: <Keyboard />, run: openShortcuts });
    if (update) rows.push({ id: 'update', label: update.label, note: `KRNL OS ${update.version}`, also: 'new version upgrade release', icon: <UpdateGlyph />, run: update.run });
    if (!local && admin) rows.push({ id: 'invite', label: 'Invite people', note: 'Do', also: 'members agents', icon: <UserPlus />, run: invite });
    if (!local) rows.push({ id: 'join', label: 'Join with a code', note: 'Go', also: 'invite', icon: <KeyRound />, why: w.cloudPlan ? JOIN_ON_CLOUD : undefined, run: to('/join') });
    if (!all) return rows;
    const settings = settingsSections(w, local);
    if (admin && !local && !w.cloudPlan) settings.push({ key: 'codes', label: 'Invite codes' });
    if (admin) settings.push({ key: 'archive', label: 'Archive' });
    for (const { key, label, also } of settings)
      rows.push({ id: `settings:${key}`, label, also, note: 'Settings', icon: <Settings />, run: to(`${base}/settings/${key}`) });
    // Every page of every project, its set-up tools too. The project on screen comes first.
    for (const { project, perms } of current ? [current, ...projects.filter((p) => p !== current)] : projects) {
      const root = `${base}/p/${project._id}`;
      const pages = projectPages(root, perms, local).filter((page) => page.show);
      if (admin || atLeast(perms.issues, 'edit')) pages.push({ key: 'settings', label: 'Project settings', icon: Settings, show: true, to: `${root}/settings`, place: 'tool' });
      if (perms.docs !== 'none') pages.push({ key: 'decided', label: 'Decisions', icon: ListChecks, show: true, to: `${root}/decided`, place: 'tool' });
      for (const { key, label, icon: Icon, to: path } of pages)
        rows.push({ id: `page:${project._id}:${key}`, label, note: project.name, also: key === 'docs' ? 'knowledge' : undefined, icon: <Icon />, run: to(path) });
    }
    for (const c of w.channels)
      rows.push({
        id: `channel:${c._id}`,
        label: c.name,
        note: projects.find((p) => p.project._id === c.projectId)?.project.name ?? 'Channel',
        also: 'channel #' + c.name,
        icon: <ChatGlyph />,
        run: to(c.projectId ? `${base}/p/${c.projectId}/chat/${c._id}` : `${base}/chat/${c._id}`),
      });
    // The person's other spaces, and the projects of theirs that the sidebar lists.
    for (const space of others) {
      rows.push({ id: `space:${space.id}`, label: space.name, note: kindWord(space.kind), also: 'workspace switch', icon: <WorkspaceTile name={space.name} className="size-4 text-3xs" />, run: () => goTo(linkTo(space)) });
      for (const { project } of space.data ? listedProjects(space.data) : [])
        rows.push({
          id: `project:${project._id}`,
          label: project.name,
          note: space.name,
          also: 'project',
          icon: <ProjectPrint name={project.name} color={project.color} />,
          run: () => goTo(linkTo(space, `p/${project._id}`)),
        });
    }
    return rows;
  }, [w, navigate, pathname, here, offered, reason, asks, theme, setTheme, toggleSidebar, layout, openShortcuts, invite, tune, local, phone, makes, chooseProject, others, goTo, update]);
  return useMemo(() => {
    let made: Row[] | undefined;
    return { atRest: () => rowsOf(false), everything: () => (made ??= rowsOf(true)) };
  }, [rowsOf]);
}

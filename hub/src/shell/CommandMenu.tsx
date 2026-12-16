import { lazy, Suspense, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useMutation, useQuery } from 'convex/react';
import { matchPath, useLocation, useNavigate } from 'react-router';
import { toast } from 'sonner';
import {
  AppWindow,
  Bot,
  CircleDot,
  FileText,
  Folder,
  Hash,
  History,
  Inbox,
  Keyboard,
  KeyRound,
  Link2,
  MessageSquare,
  Monitor,
  Moon,
  PanelLeft,
  Plus,
  Settings,
  SquarePen,
  Sparkles,
  Sun,
  SunMoon,
  Table2,
  UserPlus,
  Waypoints,
  type LucideIcon,
} from 'lucide-react';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import { useTheme } from '@/lib/theme';
import { useTexture, type Texture } from '@/lib/texture';
import { afterPages, modifierShortcut, plainKey, type SequenceBinding } from '@/lib/keys';
import { useKeySequences } from '@/lib/useKeys';
import { keyLabel, sequenceOf, type ShortcutId } from '@/lib/shortcuts';
import { errorText } from '@/lib/errors';
import { useSidebar } from '@/components/ui/sidebar';
import { useIsMobile } from '@/hooks/use-mobile';
import { appPagePlaces } from '@/appPages/places';
import { useHasAppPages } from '@/appPages/available';
import { searchHref, type SearchHit } from './searchHref';
import {
  Command,
  CommandChip,
  CommandClose,
  CommandDialog,
  CommandEmpty,
  CommandFooter,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandLabel,
  CommandList,
  CommandLoading,
  CommandMeta,
  CommandShortcut,
  CommandStep,
} from '@/components/ui/command';
import { atLeast, isAdmin, NEW_ISSUE_EVENT, useShellActions, useWorkspace, type WorkspaceData } from './workspace';
import { listedProjects, offersAgents, offersKnowledge, projectPages } from './projectPages';
import { markFill } from './projectColour';
import { useLocality } from './locality';
import { useRegisteredSuggestions, type CommandSuggestion } from './commandSuggestions';
import { useProjectTools } from '@/pages/projectTools';
import { bestPages, menuFilter, PER_GROUP, type Listed } from './commandFilter';

const NewIssueDialog = lazy(() => import('@/issues/NewIssue').then((m) => ({ default: m.NewIssueDialog })));

const SUGGESTIONS = 4;

type Page = 'root' | 'new-issue' | 'theme' | 'texture';
type Go = { id: ShortcutId; label: string; icon: LucideIcon; to: string; keywords?: string[] };

const KINDS = [
  { kind: 'issue', heading: 'Issues', icon: CircleDot },
  { kind: 'doc', heading: 'Knowledge', icon: FileText },
  { kind: 'row', heading: 'Databases', icon: Table2 },
  { kind: 'board', heading: 'Boards', icon: Waypoints },
  { kind: 'folder', heading: 'Folders', icon: Folder },
  { kind: 'message', heading: 'Messages', icon: MessageSquare },
  { kind: 'app', heading: 'App pages', icon: AppWindow },
] as const;

const THEMES = [
  { value: 'system', label: 'System', icon: Monitor },
  { value: 'light', label: 'Light', icon: Sun },
  { value: 'dark', label: 'Dark', icon: Moon },
] as const;

const TEXTURES: { value: Texture; label: string }[] = [
  { value: 'none', label: 'None' },
  { value: 'dither', label: 'Dither' },
  { value: 'grain', label: 'Grain' },
];

/** The 8 px project mark (spec 2.5). */
function Mark({ color }: { color?: string }) {
  return (
    <span className="grid size-4 shrink-0 place-items-center" aria-hidden>
      <span
        className="size-2 rounded-full"
        style={{ background: markFill(color) }}
      />
    </span>
  );
}

/** The Go to pages this person is offered, in the spec's order, each with its G sequence. */
function goPages(w: WorkspaceData): Go[] {
  const base = `/w/${w.workspace._id}`;
  const general = w.channels.find((c) => !c.projectId);
  return [
    { id: 'go.inbox', label: 'Inbox', icon: Inbox, to: `${base}/inbox` },
    { id: 'go.myIssues', label: 'My issues', icon: CircleDot, to: `${base}/my-issues` },
    ...(general ? [{ id: 'go.chat' as const, label: 'Chat', icon: Hash, to: `${base}/chat/${general._id}`, keywords: ['general'] }] : []),
    ...(offersKnowledge(w) ? [{ id: 'go.knowledge' as const, label: 'Knowledge', icon: FileText, to: `${base}/docs`, keywords: ['docs'] }] : []),
    ...(offersAgents(w) ? [{ id: 'go.agents' as const, label: 'Agents', icon: Bot, to: `${base}/agents` }] : []),
    { id: 'go.history', label: 'History', icon: History, to: `${base}/history` },
    { id: 'go.settings', label: 'Settings', icon: Settings, to: `${base}/settings` },
  ];
}

/** Settings pages, offered when typing. Local workspaces have no members or invite codes (spec 4.2). */
function settingsPages(w: WorkspaceData, local: boolean) {
  const base = `/w/${w.workspace._id}/settings`;
  const admin = isAdmin(w);
  return [
    { key: 'general', label: 'General', show: true },
    { key: 'members', label: 'Members', show: !local },
    { key: 'rules', label: 'Working rules', show: true },
    { key: 'codes', label: 'Invite codes', show: admin && !local },
    { key: 'agents', label: 'Devices', show: admin },
    { key: 'archive', label: 'Archive', show: admin },
    { key: 'export', label: 'Export', show: true },
  ]
    .filter((p) => p.show)
    .map((p) => ({ ...p, to: `${base}/${p.key}` }));
}

type MenuProps = {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  onNewProject: () => void;
  onInvite: () => void;
  onNewAppPage: () => void;
};

/**
 * The command menu (docs/design/kernel-ui-spec.md 4.5), and the keys that work from anywhere in a workspace: G then a
 * letter goes to a page, C makes an issue and N a doc when the page on screen has not taken the key.
 */
export function CommandMenu({ open, onOpenChange, onNewProject, onInvite, onNewAppPage }: MenuProps) {
  const w = useWorkspace();
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const createDoc = useMutation(api.docs.create);
  const createBoard = useMutation(api.boards.create);

  const base = `/w/${w.workspace._id}`;
  const projects = listedProjects(w);
  const here = matchPath('/w/:workspaceId/p/:projectId/*', pathname)?.params.projectId;
  const current = projects.find((p) => p.project._id === here) ?? null;

  // Where a new thing goes: the project you are in when you may add there, otherwise the workspace or the one project.
  const canIn = (feature: 'issues' | 'docs' | 'boards') => projects.filter((p) => atLeast(p.perms[feature], 'edit'));
  const issueProjects = canIn('issues');
  const homeFor = (feature: 'docs' | 'boards'): { projectId?: Id<'projects'> } | null => {
    if (current && atLeast(current.perms[feature], 'edit')) return { projectId: current.project._id };
    if (atLeast(w.perms[feature], 'edit')) return {};
    const only = canIn(feature);
    return only.length ? { projectId: only[0].project._id } : null;
  };
  const docHome = homeFor('docs');
  const boardHome = homeFor('boards');
  const issueHome =
    current && atLeast(current.perms.issues, 'edit')
      ? current.project._id
      : issueProjects.length === 1
        ? issueProjects[0].project._id
        : null;

  const [issueIn, setIssueIn] = useState<Id<'projects'> | null>(null);
  // The step the menu opens on: the root, or "New issue" when C is pressed with several projects to choose from.
  const [start, setStart] = useState<Page>('root');
  const openAt = (page: Page) => {
    setStart(page);
    onOpenChange(true);
  };
  const newIssue = () => {
    if (issueHome) setIssueIn(issueHome);
    else if (issueProjects.length) openAt('new-issue');
  };
  // One new doc or board at a time: N pressed twice, or N and then "New doc", made two before the first one opened.
  const making = useRef(false);
  const makeOnce = async (make: () => Promise<void>) => {
    if (making.current) return;
    making.current = true;
    try {
      await make();
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      making.current = false;
    }
  };
  const newDoc = async () => {
    if (!docHome) return;
    await makeOnce(async () => {
      const id = await createDoc({ workspaceId: w.workspace._id, ...docHome });
      await navigate(`${base}${docHome.projectId ? `/p/${docHome.projectId}` : ''}/docs/${id}?new=1`);
    });
  };
  const newBoard = async () => {
    if (!boardHome) return;
    await makeOnce(async () => {
      const id = await createBoard({ workspaceId: w.workspace._id, ...boardHome });
      await navigate(`${base}${boardHome.projectId ? `/p/${boardHome.projectId}` : ''}/boards/${id}`);
    });
  };

  const pages = useMemo(() => goPages(w), [w]);
  const bindings = useMemo(
    () =>
      pages.flatMap((p): SequenceBinding<string>[] => {
        const keys = sequenceOf(p.id);
        return keys ? [{ keys, value: p.to }] : [];
      }),
    [pages],
  );
  useKeySequences(bindings, (to) => void navigate(to));
  const single = useRef({ newIssue, newDoc, canIssue: issueProjects.length > 0, canDoc: !!docHome });
  useEffect(() => {
    single.current = { newIssue, newDoc, canIssue: issueProjects.length > 0, canDoc: !!docHome };
  });
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!plainKey(e) || e.shiftKey || e.repeat) return;
      const key = e.key.toLowerCase();
      const s = single.current;
      if (key === 'c' && s.canIssue) afterPages(e, () => single.current.newIssue());
      else if (key === 'n' && s.canDoc) afterPages(e, () => void single.current.newDoc());
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  // The sidebar's New issue button (Shell.tsx) asks for the same thing C does.
  useEffect(() => {
    const onAsk = () => {
      if (single.current.canIssue) single.current.newIssue();
    };
    window.addEventListener(NEW_ISSUE_EVENT, onAsk);
    return () => window.removeEventListener(NEW_ISSUE_EVENT, onAsk);
  }, []);

  const menu: Menu = {
    w,
    base,
    pathname,
    projects,
    current,
    pages,
    issueProjects,
    issueHome,
    canDoc: !!docHome,
    canBoard: !!boardHome,
    newDoc,
    newBoard,
    newIssueIn: setIssueIn,
    navigate: (to) => void navigate(to),
    close: () => onOpenChange(false),
    onNewProject,
    onInvite,
    onNewAppPage,
  };

  return (
    <>
      <CommandDialog
        open={open}
        onOpenChange={(o) => {
          onOpenChange(o);
          if (!o) setStart('root');
        }}
        title="Search and commands"
        description="Jump anywhere or run a command"
      >
        {/* Mounted only while open, so every opening starts from an empty field. */}
        <Palette menu={menu} start={start} />
      </CommandDialog>
      {issueIn && (
        <Suspense fallback={null}>
          <NewIssueDialog projectId={issueIn} open onOpenChange={(o) => !o && setIssueIn(null)} />
        </Suspense>
      )}
    </>
  );
}

type Menu = {
  w: WorkspaceData;
  base: string;
  pathname: string;
  projects: ReturnType<typeof listedProjects>;
  current: ReturnType<typeof listedProjects>[number] | null;
  pages: Go[];
  issueProjects: ReturnType<typeof listedProjects>;
  issueHome: Id<'projects'> | null;
  canDoc: boolean;
  canBoard: boolean;
  newDoc: () => Promise<void>;
  newBoard: () => Promise<void>;
  newIssueIn: (projectId: Id<'projects'>) => void;
  navigate: (to: string) => void;
  close: () => void;
  onNewProject: () => void;
  onInvite: () => void;
  onNewAppPage: () => void;
};

function Palette({ menu: m, start }: { menu: Menu; start: Page }) {
  const { w, base, pathname, projects, current, pages, issueProjects, issueHome, navigate } = m;
  const { theme, setTheme } = useTheme();
  const [texture, setTexture] = useTexture();
  const { toggleSidebar } = useSidebar();
  const { openShortcuts } = useShellActions();
  const local = useLocality() === 'local';
  const registered = useRegisteredSuggestions();
  // A phone's field row also holds Cancel, so with a step or a chip in it too the placeholder is short enough never to
  // be cut. Otherwise it reads in full, as on a computer.
  const phone = useIsMobile();

  const [page, setPage] = useState<Page>(start);
  const [q, setQ] = useState('');
  const [debounced, setDebounced] = useState('');
  // The place the menu was opened from: searches stay in that project until its chip is removed.
  const [scoped, setScoped] = useState(true);
  useEffect(() => {
    const t = setTimeout(() => setDebounced(q), 150);
    return () => clearTimeout(t);
  }, [q]);
  const scope = scoped && current ? current : null;

  const typing = q.trim().length > 0;
  const searchable = page === 'root' && debounced.trim().length >= 2;
  const found = useQuery(api.search.all, searchable ? { workspaceId: w.workspace._id, q: debounced } : 'skip');
  const hits = ((found ?? []) as SearchHit[]).filter((h) => !scope || h.projectId === scope.project._id);
  const searching = page === 'root' && q.trim().length >= 2 && (debounced !== q || found === undefined);
  // Records arrive after cmdk has picked its first row from what was there. When they come, the first record is
  // the current row, so Enter opens what the search found rather than a page that also matched.
  const [selected, setSelected] = useState('');
  const [seen, setSeen] = useState(found);
  if (seen !== found) {
    setSeen(found);
    const first = KINDS.map(({ kind }) => hits.find((h) => h.kind === kind)).find(Boolean);
    if (first) setSelected(`${first.kind}:${first.id}`);
  }

  const hrefOf = (h: SearchHit) => searchHref(base, h);

  const run = (fn: () => unknown) => () => {
    m.close();
    fn();
  };
  const go = (to: string) => run(() => navigate(to));
  const showPage = (next: Page) => {
    setPage(next);
    setQ('');
  };
  const { onNewProject, onInvite, onNewAppPage } = m;
  // App Pages are offered on a backend that has them, to whoever can make one somewhere.
  const hasAppPages = useHasAppPages();
  const canAppPage = hasAppPages && appPagePlaces(w).length > 0;
  const setIssueIn = m.newIssueIn;
  const docHome = m.canDoc;
  const boardHome = m.canBoard;
  const newDoc = m.newDoc;
  const newBoard = m.newBoard;

  /** Every page of a project this person may open: Overview, the working pages, the set-up tools (spec 4.2: reached
   *  from settings, the "⋯" menu and here) and the project's settings for those who can change them. */
  const pagesOf = ({ project, perms }: (typeof projects)[number]): Listed[] => {
    const root = `${base}/p/${project._id}`;
    const listed: Listed[] = projectPages(root, perms, hasAppPages, local)
      .filter((t) => t.show)
      .map((t) => ({ key: t.key, label: t.label, icon: t.icon, to: t.to, tool: t.place === 'tool' }));
    if (isAdmin(w) || perms.issues === 'edit') listed.push({ key: 'settings', label: 'Project settings', icon: Settings, to: `${root}/settings` });
    return listed;
  };

  // Suggestions: what the page on screen offers.
  const suggestions: CommandSuggestion[] = [...registered];
  if (current) {
    if (matchPath('/w/:workspaceId/p/:projectId/issues/:issueId', pathname)) {
      suggestions.unshift({
        id: 'here:copy-link',
        label: 'Copy link to this issue',
        icon: Link2,
        onSelect: () => void navigator.clipboard?.writeText(window.location.href).then(() => toast('Link copied')),
      });
    }
  }

  const back = () => {
    setPage('root');
    setQ('');
  };
  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key !== 'Backspace' || q) return;
    if (page !== 'root') {
      e.preventDefault();
      back();
    } else if (scope) {
      e.preventDefault();
      setScoped(false);
    }
  };

  const STEP: Record<Exclude<Page, 'root'>, { step: string; placeholder: string }> = {
    'new-issue': { step: 'New issue', placeholder: 'Choose a project…' },
    theme: { step: 'Theme', placeholder: 'Choose a theme…' },
    texture: { step: 'Texture', placeholder: 'Choose a texture…' },
  };
  const step = page === 'root' ? null : STEP[page];
  const enter = keyLabel('Enter');

  let body: ReactNode;
  if (page === 'new-issue') {
    body = (
      <CommandGroup heading="Projects">
        {issueProjects.map(({ project }) => (
          <CommandItem key={project._id} value={`proj:${project._id}`} keywords={[project.name]} onSelect={run(() => setIssueIn(project._id))}>
            <Mark color={project.color} />
            <CommandLabel>{project.name}</CommandLabel>
          </CommandItem>
        ))}
      </CommandGroup>
    );
  } else if (page === 'theme') {
    body = (
      <CommandGroup heading="Theme">
        {THEMES.map((t) => (
          <CommandItem key={t.value} value={t.label} data-checked={theme === t.value} onSelect={run(() => setTheme(t.value))}>
            <t.icon />
            <CommandLabel>{t.label}</CommandLabel>
          </CommandItem>
        ))}
      </CommandGroup>
    );
  } else if (page === 'texture') {
    body = (
      <CommandGroup heading="Texture">
        {TEXTURES.map((t) => (
          <CommandItem key={t.value} value={t.label} data-checked={texture === t.value} onSelect={run(() => setTexture(t.value))}>
            <Sparkles />
            <CommandLabel>{t.label}</CommandLabel>
          </CommandItem>
        ))}
      </CommandGroup>
    );
  } else {
    body = (
      <>
        {searching && hits.length === 0 && <CommandLoading label="Searching" />}
        {KINDS.map(({ kind, heading, icon: Icon }) => {
          const ofKind = hits.filter((h) => h.kind === kind).slice(0, PER_GROUP);
          if (!ofKind.length) return null;
          return (
            <CommandGroup key={kind} heading={heading}>
              {ofKind.map((h) => (
                <CommandItem
                  className="search-result"
                  key={h.kind + h.id}
                  value={`${h.kind}:${h.id}`}
                  keywords={[q, h.title, h.sub]}
                  onSelect={go(hrefOf(h))}
                >
                  <Icon />
                  <CommandLabel className="search-result-title">{h.title}</CommandLabel>
                  <CommandMeta className="search-result-meta ml-auto">{h.sub}</CommandMeta>
                </CommandItem>
              ))}
            </CommandGroup>
          );
        })}
        {!typing && suggestions.length > 0 && (
          <CommandGroup heading="Suggestions">
            {suggestions.slice(0, SUGGESTIONS).map((s) => (
              <CommandItem key={s.id} value={`suggestion:${s.id}`} keywords={[s.label]} onSelect={run(s.onSelect)}>
                <s.icon />
                <CommandLabel>{s.label}</CommandLabel>
                {s.meta && <CommandMeta>{s.meta}</CommandMeta>}
                {s.shortcut && <CommandShortcut shortcut={s.shortcut} />}
              </CommandItem>
            ))}
          </CommandGroup>
        )}
        {/* In a project, its pages, so none is more than a menu away (spec 4.5). */}
        {!typing && current && (
          <HereGroup entry={current} pages={pagesOf(current)} root={`${base}/p/${current.project._id}`} admin={isAdmin(w)} pathname={pathname} go={go} />
        )}
        <CommandGroup heading="Actions">
          {issueProjects.length > 0 && (
            <CommandItem value="New issue" keywords={['create', 'add']} onSelect={() => {
              // Straight to the dialog when there is one place for it, else a step to choose the project.
              if (issueHome) run(() => setIssueIn(issueHome))();
              else showPage('new-issue');
            }}>
              <SquarePen />
              <CommandLabel>New issue</CommandLabel>
              {current && atLeast(current.perms.issues, 'edit') && <CommandMeta>in {current.project.name}</CommandMeta>}
              <CommandShortcut shortcut="issue.new" />
            </CommandItem>
          )}
          {docHome && (
            <CommandItem value="New doc" keywords={['create', 'page', 'knowledge']} onSelect={run(() => void newDoc())}>
              <FileText />
              <CommandLabel>New doc</CommandLabel>
              <CommandShortcut shortcut="doc.new" />
            </CommandItem>
          )}
          {boardHome && (
            <CommandItem value="New board" keywords={['create', 'canvas']} onSelect={run(() => void newBoard())}>
              <Waypoints />
              <CommandLabel>New board</CommandLabel>
            </CommandItem>
          )}
          {canAppPage && (
            <CommandItem value="New app page" keywords={['create', 'dashboard', 'tracker']} onSelect={run(onNewAppPage)}>
              <AppWindow />
              <CommandLabel>New app page</CommandLabel>
            </CommandItem>
          )}
          {w.me.role !== 'guest' && (
            <CommandItem value="New project" keywords={['create']} onSelect={run(onNewProject)}>
              <Plus />
              <CommandLabel>New project</CommandLabel>
            </CommandItem>
          )}
          <CommandItem value="Toggle sidebar" keywords={['hide', 'show', 'collapse']} onSelect={run(toggleSidebar)}>
            <PanelLeft />
            <CommandLabel>Toggle sidebar</CommandLabel>
            <CommandShortcut shortcut="sidebar.toggle" />
          </CommandItem>
          <CommandItem value="Switch theme" keywords={['dark', 'light', 'appearance']} onSelect={() => showPage('theme')}>
            <SunMoon />
            <CommandLabel>Switch theme…</CommandLabel>
          </CommandItem>
          <CommandItem value="Texture" keywords={['dither', 'grain', 'background']} onSelect={() => showPage('texture')}>
            <Sparkles />
            <CommandLabel>Texture…</CommandLabel>
          </CommandItem>
          {typing && (
            <CommandItem value="Keyboard shortcuts" keywords={['keys', 'help']} onSelect={run(openShortcuts)}>
              <Keyboard />
              <CommandLabel>Keyboard shortcuts</CommandLabel>
              <CommandShortcut shortcut="shortcuts.open" />
            </CommandItem>
          )}
          {typing && !local && isAdmin(w) && (
            <CommandItem value="Invite people" keywords={['members', 'agents']} onSelect={run(onInvite)}>
              <UserPlus />
              <CommandLabel>Invite people</CommandLabel>
            </CommandItem>
          )}
          {typing && !local && (
            <CommandItem value="Join with a code" keywords={['invite code']} onSelect={go('/join')}>
              <KeyRound />
              <CommandLabel>Join with a code</CommandLabel>
            </CommandItem>
          )}
        </CommandGroup>
        <CommandGroup heading="Go to">
          {pages.map((p) => (
            <CommandItem key={p.id} value={`Go to ${p.label}`} keywords={p.keywords} onSelect={go(p.to)}>
              <p.icon />
              <CommandLabel>{p.label}</CommandLabel>
              <CommandShortcut shortcut={p.id} />
            </CommandItem>
          ))}
        </CommandGroup>
        {projects.length > 0 && (
          <CommandGroup heading="Projects">
            {projects.map((p) => {
              const { project } = p;
              return [
                <CommandItem key={project._id} value={`proj:${project._id}`} keywords={[project.name, 'Project']} onSelect={go(`${base}/p/${project._id}`)}>
                  <Mark color={project.color} />
                  <CommandLabel>{project.name}</CommandLabel>
                </CommandItem>,
                // Any page of any project while typing ("launch rel"), so the empty menu lists each project once. Only the
                // few that match are rendered, so many projects do not mean thousands of rows on every key.
                ...(typing
                  ? bestPages(project.name, pagesOf(p), q).map((t) => (
                      <CommandItem
                        key={`${project._id}:${t.key}`}
                        // A pure key keeps two projects with one name apart: cmdk picks a row by its value.
                        value={`proj:${project._id}:${t.key}`}
                        keywords={[project.name, t.label]}
                        onSelect={go(t.to)}
                      >
                        <t.icon />
                        <CommandLabel>{t.label}</CommandLabel>
                        <CommandMeta>{project.name}</CommandMeta>
                      </CommandItem>
                    ))
                  : []),
              ];
            })}
          </CommandGroup>
        )}
        {typing && (
          <CommandGroup heading="Channels">
            {w.channels.map((c) => (
              <CommandItem
                key={c._id}
                value={`chan:${c._id}`}
                keywords={[`#${c.name}`, 'Channel']}
                onSelect={go(c.projectId ? `${base}/p/${c.projectId}/chat/${c._id}` : `${base}/chat/${c._id}`)}
              >
                <Hash />
                <CommandLabel>{c.name}</CommandLabel>
                {c.projectId && <CommandMeta>{projects.find((p) => p.project._id === c.projectId)?.project.name}</CommandMeta>}
              </CommandItem>
            ))}
          </CommandGroup>
        )}
        {typing && (
          <CommandGroup heading="Settings">
            {settingsPages(w, local).map((s) => (
              <CommandItem key={s.key} value={`Settings ${s.label}`} onSelect={go(s.to)}>
                <Settings />
                <CommandLabel>{s.label}</CommandLabel>
                <CommandMeta>Settings</CommandMeta>
              </CommandItem>
            ))}
          </CommandGroup>
        )}
      </>
    );
  }

  return (
    <Command
      label="Command menu"
      size="lg"
      filter={menuFilter}
      loop
      value={selected}
      onValueChange={setSelected}
      onKeyDownCapture={(e) => {
        // Own the menu's close shortcut before cmdk treats Ctrl+K as list navigation.
        const handled = e.defaultPrevented;
        const shut = modifierShortcut(e, 'k');
        if (!handled && e.defaultPrevented) e.stopPropagation();
        if (shut) m.close();
      }}
    >
      <CommandInput
        placeholder={phone && step ? 'Choose…' : phone && scope && page === 'root' ? 'Search…' : (step?.placeholder ?? 'Search or type a command…')}
        value={q}
        onValueChange={setQ}
        onKeyDown={onKeyDown}
        lead={step && <CommandStep>{step.step}</CommandStep>}
        trail={
          <>
            {page === 'root' && scope && (
              <CommandChip onRemove={() => setScoped(false)} removeLabel={`Search everywhere, not only in ${scope.project.name}`}>
                in {scope.project.name}
              </CommandChip>
            )}
            <CommandClose />
          </>
        }
      />
      <CommandList>
        {!searching && <CommandEmpty>No results for “{q.trim()}”</CommandEmpty>}
        {body}
      </CommandList>
      <CommandFooter
        hints={[
          { keys: [enter], label: 'Open' },
          { keys: ['↑', '↓'], label: 'Move' },
          ...(page !== 'root' ? [{ keys: ['⌫'], label: 'Back' }] : []),
          { keys: ['Esc'], label: 'Close' },
        ]}
      />
    </Command>
  );
}

/**
 * The project on screen and its pages, before anyone types: Overview, the tabs and its settings, and a set-up tool
 * only where it is set up here, as the project's "⋯" menu lists them (spec 4.2). Typing reaches every tool.
 */
function HereGroup({
  entry,
  pages,
  root,
  admin,
  pathname,
  go,
}: {
  entry: ReturnType<typeof listedProjects>[number];
  pages: Listed[];
  root: string;
  admin: boolean;
  pathname: string;
  go: (to: string) => () => void;
}) {
  const tools = useProjectTools(entry.project._id, root, entry.perms, admin);
  const on = new Set(tools.filter((t) => t.on && t.key !== 'github').map((t) => t.key));
  return (
    <CommandGroup heading={entry.project.name}>
      {pages
        .filter((t) => (!t.tool || on.has(t.key)) && t.to !== pathname)
        .map((t) => (
          <CommandItem key={t.key} value={`here:${t.key}`} keywords={[t.label]} onSelect={go(t.to)}>
            <t.icon />
            <CommandLabel>{t.label}</CommandLabel>
          </CommandItem>
        ))}
    </CommandGroup>
  );
}

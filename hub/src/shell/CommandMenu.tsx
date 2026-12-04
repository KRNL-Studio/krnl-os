import { useEffect, useState } from 'react';
import { useQuery } from 'convex/react';
import { useNavigate } from 'react-router';
import { api } from '../../convex/_generated/api';
import { appPagePlaces } from '@/appPages/places';
import { useAppPagesAvailable } from '@/appPages/useAppPages';
import { searchHref, type SearchHit } from './searchHref';
import { useTheme } from '@/lib/theme';
import { modifierShortcut } from '@/lib/keys';
import { AppWindow, Bot, CircleDot, FileText, Folder, Hash, History, Inbox, KeyRound, MessageSquare, Moon, Plus, Settings, Sun, Table2, UserPlus, Waypoints } from 'lucide-react';
import {
  Command,
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandSeparator,
  CommandShortcut,
} from '@/components/ui/command';
import { isAdmin, useWorkspace } from './workspace';
import { listedProjects, offersAgents, offersKnowledge, projectPages } from './projectPages';

/** A project's pages the palette jumps to: the main ones, as the sidebar offers them to this person. */
const PALETTE_PAGES = new Set(['overview', 'chat', 'issues', 'docs', 'boards']);

export function CommandMenu({
  open,
  onOpenChange,
  onNewProject,
  onInvite,
  onNewAppPage,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  onNewProject: () => void;
  onInvite: () => void;
  onNewAppPage: () => void;
}) {
  const w = useWorkspace();
  const navigate = useNavigate();
  const { resolvedTheme, setTheme } = useTheme();
  const base = `/w/${w.workspace._id}`;
  const general = w.channels.find((c) => !c.projectId);
  const projects = listedProjects(w);
  const [q, setQ] = useState('');
  const [debounced, setDebounced] = useState('');
  useEffect(() => {
    const t = setTimeout(() => setDebounced(q), 150);
    return () => clearTimeout(t);
  }, [q]);
  useEffect(() => {
    if (!open) setQ('');
  }, [open]);
  const found = useQuery(api.search.all, debounced.trim().length >= 2 ? { workspaceId: w.workspace._id, q: debounced } : 'skip');
  const hits = (found ?? []) as SearchHit[];
  // Offered where the sidebar's Knowledge offers it: on a backend with App Pages, to whoever can make one somewhere.
  const appPages = useAppPagesAvailable(open ? w.workspace._id : undefined) && appPagePlaces(w).length > 0;
  const searching = q.trim().length >= 2 && (debounced !== q || found === undefined);
  const ICON = { issue: CircleDot, doc: FileText, board: Waypoints, message: MessageSquare, folder: Folder, row: Table2, app: AppWindow } as const;
  const hrefOf = (h: SearchHit) => searchHref(base, h);
  const run = (fn: () => unknown) => () => {
    onOpenChange(false);
    fn();
  };
  return (
    <CommandDialog open={open} onOpenChange={onOpenChange} title="Search and commands" description="Jump anywhere or run a command">
      <Command onKeyDownCapture={(e) => {
        // Own the palette's close shortcut before cmdk treats Ctrl+K as list navigation.
        const handled = e.defaultPrevented;
        const close = modifierShortcut(e, 'k');
        if (!handled && e.defaultPrevented) e.stopPropagation();
        if (close) onOpenChange(false);
      }}>
        <CommandInput placeholder="Search issues, knowledge, chat, boards and commands…" value={q} onValueChange={setQ} />
        <CommandList>
          <CommandEmpty>{searching ? 'Searching…' : 'Nothing matches.'}</CommandEmpty>
          {hits.length > 0 && (
            <CommandGroup heading="Results">
              {hits.map((h) => {
                const Icon = ICON[h.kind];
                return (
                  <CommandItem className="search-result" key={h.kind + h.id} value={`${q} ${h.kind} ${h.title} ${h.id}`} onSelect={run(() => navigate(hrefOf(h)))}>
                    <Icon />
                    <span className="search-result-title min-w-0 flex-1 truncate">{h.title}</span>
                    <span className="search-result-meta shrink-0 text-xs text-muted-foreground">{h.sub}</span>
                  </CommandItem>
                );
              })}
            </CommandGroup>
          )}
          <CommandGroup heading="Go to">
            <CommandItem onSelect={run(() => navigate(`${base}/inbox`))}><Inbox /> Inbox</CommandItem>
            <CommandItem onSelect={run(() => navigate(`${base}/my-issues`))}><CircleDot /> My issues</CommandItem>
            {general && (
              <CommandItem value="general chat" onSelect={run(() => navigate(`${base}/chat/${general._id}`))}><Hash /> #general</CommandItem>
            )}
            {offersKnowledge(w) && (
              <CommandItem value="knowledge docs" onSelect={run(() => navigate(`${base}/docs`))}><FileText /> Knowledge</CommandItem>
            )}
            <CommandItem value="history" onSelect={run(() => navigate(`${base}/history`))}><History /> History</CommandItem>
            {offersAgents(w) && <CommandItem onSelect={run(() => navigate(`${base}/agents`))}><Bot /> Agents</CommandItem>}
            <CommandItem onSelect={run(() => navigate(`${base}/settings`))}><Settings /> Settings</CommandItem>
          </CommandGroup>
          {projects.length > 0 && (
            <CommandGroup heading="Projects">
              {projects.map(({ project, perms }) => (
                <div key={project._id}>
                  {projectPages(`${base}/p/${project._id}`, perms)
                    .filter((t) => t.show && PALETTE_PAGES.has(t.key))
                    .map((t) => (
                      <CommandItem key={t.key} value={`${project.name} ${t.label} ${t.key}`} onSelect={run(() => navigate(t.to))}>
                        {t.key === 'overview' ? (
                          <span className="size-3 rounded-sm" style={{ background: project.color }} aria-hidden />
                        ) : (
                          <t.icon />
                        )}{' '}
                        {project.name} · {t.label}
                      </CommandItem>
                    ))}
                </div>
              ))}
            </CommandGroup>
          )}
          <CommandSeparator />
          <CommandGroup heading="Commands">
            {w.me.role !== 'guest' && (
              <CommandItem onSelect={run(onNewProject)}><Plus /> New project</CommandItem>
            )}
            {appPages && (
              <CommandItem value="new app page dashboard" onSelect={run(onNewAppPage)}><AppWindow /> New app page</CommandItem>
            )}
            {isAdmin(w) && <CommandItem onSelect={run(onInvite)}><UserPlus /> Invite people or agents</CommandItem>}
            <CommandItem onSelect={run(() => navigate('/join'))}><KeyRound /> Enter a room code</CommandItem>
            <CommandItem onSelect={run(() => setTheme(resolvedTheme === 'dark' ? 'light' : 'dark'))}>
              {resolvedTheme === 'dark' ? <Sun /> : <Moon />} Switch to {resolvedTheme === 'dark' ? 'light' : 'dark'} mode
              <CommandShortcut>theme</CommandShortcut>
            </CommandItem>
          </CommandGroup>
        </CommandList>
      </Command>
    </CommandDialog>
  );
}

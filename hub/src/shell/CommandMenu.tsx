import { useEffect, useState } from 'react';
import { useQuery } from 'convex/react';
import { useNavigate } from 'react-router';
import { api } from '../../convex/_generated/api';
import { useTheme } from '@/lib/theme';
import { modifierShortcut } from '@/lib/keys';
import { Bot, CircleDot, FileText, Folder, Hash, History, Inbox, KeyRound, MessageSquare, Moon, Plus, Settings, Sun, Table2, UserPlus, Waypoints } from 'lucide-react';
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

export function CommandMenu({
  open,
  onOpenChange,
  onNewProject,
  onInvite,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  onNewProject: () => void;
  onInvite: () => void;
}) {
  const w = useWorkspace();
  const navigate = useNavigate();
  const { resolvedTheme, setTheme } = useTheme();
  const base = `/w/${w.workspace._id}`;
  const general = w.channels.find((c) => !c.projectId);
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
  const hits = found ?? [];
  const searching = q.trim().length >= 2 && (debounced !== q || found === undefined);
  const ICON = { issue: CircleDot, doc: FileText, board: Waypoints, message: MessageSquare, folder: Folder, row: Table2 } as const;
  const hrefOf = (h: (typeof hits)[number]) => {
    if (h.url) return h.url;
    // A workspace-level doc, board or message has no project: its routes sit directly under the workspace.
    const scope = h.projectId ? `${base}/p/${h.projectId}` : base;
    if (h.kind === 'issue') return `${scope}/issues/${h.id}`;
    if (h.kind === 'doc') return `${scope}/docs/${h.id}`;
    if (h.kind === 'board') return `${scope}/boards/${h.id}`;
    if (h.kind === 'folder') return `${scope}/f/${h.id}`;
    return `${scope}/chat/${h.channelId}?m=${h.threadId}`;
  };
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
            <CommandItem value="knowledge docs" onSelect={run(() => navigate(`${base}/docs`))}><FileText /> Knowledge</CommandItem>
            <CommandItem value="history" onSelect={run(() => navigate(`${base}/history`))}><History /> History</CommandItem>
            <CommandItem onSelect={run(() => navigate(`${base}/agents`))}><Bot /> Agents</CommandItem>
            <CommandItem onSelect={run(() => navigate(`${base}/settings`))}><Settings /> Settings</CommandItem>
          </CommandGroup>
          {w.projects.length > 0 && (
            <CommandGroup heading="Projects">
              {w.projects.map(({ project }) => (
                <div key={project._id}>
                  <CommandItem value={`${project.name} overview`} onSelect={run(() => navigate(`${base}/p/${project._id}`))}>
                    <span className="size-3 rounded-sm" style={{ background: project.color }} aria-hidden /> {project.name} · Overview
                  </CommandItem>
                  <CommandItem value={`${project.name} chat`} onSelect={run(() => navigate(`${base}/p/${project._id}/chat`))}>
                    <Hash /> {project.name} · Chat
                  </CommandItem>
                  <CommandItem value={`${project.name} issues`} onSelect={run(() => navigate(`${base}/p/${project._id}/issues`))}>
                    <CircleDot /> {project.name} · Issues
                  </CommandItem>
                  <CommandItem value={`${project.name} docs`} onSelect={run(() => navigate(`${base}/p/${project._id}/docs`))}>
                    <FileText /> {project.name} · Knowledge
                  </CommandItem>
                  <CommandItem value={`${project.name} boards`} onSelect={run(() => navigate(`${base}/p/${project._id}/boards`))}>
                    <Waypoints /> {project.name} · Boards
                  </CommandItem>
                </div>
              ))}
            </CommandGroup>
          )}
          <CommandSeparator />
          <CommandGroup heading="Commands">
            {w.me.role !== 'guest' && (
              <CommandItem onSelect={run(onNewProject)}><Plus /> New project</CommandItem>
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

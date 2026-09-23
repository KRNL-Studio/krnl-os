import { useNavigate } from 'react-router';
import { useTheme } from '@/lib/theme';
import { Bot, CircleDot, FileText, Hash, Inbox, KeyRound, Moon, Plus, Settings, Sun, UserPlus, Waypoints } from 'lucide-react';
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
  const run = (fn: () => void) => () => {
    onOpenChange(false);
    fn();
  };
  return (
    <CommandDialog open={open} onOpenChange={onOpenChange} title="Search and commands" description="Jump anywhere or run a command">
      <Command>
        <CommandInput placeholder="Search projects, pages and commands…" />
        <CommandList>
          <CommandEmpty>Nothing matches.</CommandEmpty>
          <CommandGroup heading="Go to">
            <CommandItem onSelect={run(() => navigate(`${base}/inbox`))}><Inbox /> Inbox</CommandItem>
            <CommandItem onSelect={run(() => navigate(`${base}/my-issues`))}><CircleDot /> My issues</CommandItem>
            <CommandItem onSelect={run(() => navigate(`${base}/agents`))}><Bot /> Agents</CommandItem>
            <CommandItem onSelect={run(() => navigate(`${base}/settings`))}><Settings /> Settings</CommandItem>
          </CommandGroup>
          {w.projects.length > 0 && (
            <CommandGroup heading="Projects">
              {w.projects.map(({ project }) => (
                <div key={project._id}>
                  <CommandItem value={`${project.name} overview`} onSelect={run(() => navigate(`${base}/p/${project._id}`))}>
                    <span className="size-3 rounded-sm" style={{ background: project.color }} aria-hidden /> {project.name}
                  </CommandItem>
                  <CommandItem value={`${project.name} chat`} onSelect={run(() => navigate(`${base}/p/${project._id}/chat`))}>
                    <Hash /> {project.name} · Chat
                  </CommandItem>
                  <CommandItem value={`${project.name} issues`} onSelect={run(() => navigate(`${base}/p/${project._id}/issues`))}>
                    <CircleDot /> {project.name} · Issues
                  </CommandItem>
                  <CommandItem value={`${project.name} docs`} onSelect={run(() => navigate(`${base}/p/${project._id}/docs`))}>
                    <FileText /> {project.name} · Docs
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

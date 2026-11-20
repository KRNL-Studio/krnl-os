import { useEffect, useRef, useState } from 'react';
import { useMutation } from 'convex/react';
import { NavLink, Navigate, useNavigate, useParams } from 'react-router';
import { useOnline } from '@/shell/presence';
import { Check, ChevronDown, Hash, Plus } from 'lucide-react';
import { toast } from 'sonner';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle, DialogDescription } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { PageHeader } from '@/shell/PageHeader';
import { homeCrumb } from '@/shell/crumbs';
import { Avatar } from '@/shell/Avatar';
import { useCan, useProject, useWorkspace } from '@/shell/workspace';
import { errorText } from '@/lib/errors';
import { cn } from '@/lib/utils';
import { ChatView } from './ChatView';
import { ChannelSettings } from './ChannelSettings';
import { useMentionables } from './Composer';
import { FolderChip, FolderFilter, FolderPicker } from '@/folders/FolderUI';
import { dragProps, matchesFolder, useFileItem, useFolders } from '@/folders/model';

/** Who is here right now: one presence room per workspace. */
export function Online() {
  const people = useMentionables();
  const online = [...(useOnline() ?? [])];
  if (!online.length) return null;
  const shown = online.slice(0, 5);
  return (
    <div role="group" className="hidden items-center sm:flex" aria-label={`${online.length} online`} title={online.map((id) => people.find((p) => p.id === id)?.name).filter(Boolean).join(', ')}>
      {shown.map((id) => {
        const p = people.find((x) => x.id === id);
        return (
          <span key={id} className="-ml-1.5 rounded-full ring-2 ring-background first:ml-0">
            <Avatar name={p?.name ?? '?'} url={p?.avatarUrl} agent={p?.kind === 'agent'} size={22} />
          </span>
        );
      })}
      {online.length > shown.length && <span className="ml-1 text-xs text-muted-foreground">+{online.length - shown.length}</span>}
    </div>
  );
}

/** A workspace channel: /w/:id/chat/:channelId */
export function WorkspaceChat() {
  const { channelId } = useParams();
  const w = useWorkspace();
  const channel = w.channels.find((c) => c._id === channelId && !c.projectId);
  const siblings = w.channels.filter((c) => !c.projectId);
  const general = siblings.find((c) => c.name === 'general');
  if (!channel) return <Navigate to={`/w/${w.workspace._id}/inbox`} replace />;
  return (
    <div className="flex h-(--shell-h) flex-col">
      <PageHeader title={<ChannelTitle channels={siblings} current={channel._id} base={`/w/${w.workspace._id}/chat`} />}>
        <Online />
        <ChannelSettings channel={channel} leaveTo={general ? `/w/${w.workspace._id}/chat/${general._id}` : `/w/${w.workspace._id}/inbox`} />
      </PageHeader>
      <ChannelTabs channels={siblings} current={channel._id} base={`/w/${w.workspace._id}/chat`} />
      <ChatView key={channel._id} channelId={channel._id} />
    </div>
  );
}

/** A project's chat: /w/:id/p/:pid/chat[/:channelId] */
export function ProjectChat() {
  const { projectId, channelId } = useParams();
  const w = useWorkspace();
  const entry = useProject(projectId)!;
  const channels = w.channels.filter((c) => c.projectId === projectId);
  const channel = channels.find((c) => c._id === channelId) ?? channels.find((c) => c.name === 'general') ?? channels[0];
  if (!channel) return <PageHeader title="No channels" />;
  return (
    <div className="flex h-(--shell-h) flex-col">
      <PageHeader
        trail={[
          homeCrumb(w, entry.project._id),
          { label: 'Chat', to: `/w/${w.workspace._id}/p/${projectId}/chat` },
          { label: <ChannelTitle channels={channels} current={channel._id} base={`/w/${w.workspace._id}/p/${projectId}/chat`} projectId={projectId as Id<'projects'>} context={entry.project.name} /> },
        ]}
      >
        <Online />
        <ChannelSettings channel={channel} projectId={projectId as Id<'projects'>} leaveTo={`/w/${w.workspace._id}/p/${projectId}/chat`} />
      </PageHeader>
      <ChannelTabs channels={channels} current={channel._id} base={`/w/${w.workspace._id}/p/${projectId}/chat`} projectId={projectId as Id<'projects'>} context={entry.project.name} />
      <ChatView key={channel._id} channelId={channel._id} />
    </div>
  );
}

function useCanAddChannel(projectId?: Id<'projects'>) {
  const w = useWorkspace();
  return useCan('chat', 'edit', projectId) && !!(projectId || w.me.role !== 'guest');
}

/**
 * The channel's name in the header. On a phone it opens a sheet to switch
 * channel or add one, in place of a second row of tabs.
 */
type ChannelRow = { _id: Id<'channels'>; name: string; topic?: string; folderId?: Id<'folders'> };

function ChannelTitle({ channels, current, base, projectId, context }: { channels: ChannelRow[]; current: Id<'channels'>; base: string; projectId?: Id<'projects'>; context?: string }) {
  const canAdd = useCanAddChannel(projectId);
  const canFile = useCan('chat', 'edit', projectId);
  const tree = useFolders(projectId);
  const fileItem = useFileItem();
  const [open, setOpen] = useState(false);
  const [adding, setAdding] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const channel = channels.find((c) => c._id === current);
  const name = (
    <span className="flex min-w-0 items-center gap-1"><Hash className="size-4 shrink-0" aria-hidden /><span className="truncate">{channel?.name}</span></span>
  );
  if (channels.length < 2 && !canAdd) return name;
  return (
    <>
      <span className="max-md:hidden">{name}</span>
      <button
        ref={trigger}
        type="button"
        aria-haspopup="dialog"
        aria-label={`${channel?.name ?? 'Channel'}: switch channel`}
        onClick={(e) => { e.currentTarget.focus({ preventScroll: true }); setOpen(true); }}
        className="-ml-1 flex min-w-0 items-center gap-1 rounded-lg px-1 text-left md:hidden"
      >
        <span className="flex min-w-0 flex-col leading-tight">
          <span className="flex min-w-0 items-center gap-1"><Hash className="size-4 shrink-0" aria-hidden /><span className="truncate">{channel?.name}</span></span>
          {context && <span className="truncate pl-5 text-2xs font-normal text-muted-foreground">{context}</span>}
        </span>
        <ChevronDown className="size-4 shrink-0 text-muted-foreground" aria-hidden />
      </button>
      {open && (
        <Dialog open onOpenChange={(o) => !o && setOpen(false)}>
          <DialogContent className="gap-3" showCloseButton={false}>
            <DialogHeader className="sr-only">
              <DialogTitle>Channels</DialogTitle>
              <DialogDescription>Switch channel{canAdd ? ' or add one' : ''}.</DialogDescription>
            </DialogHeader>
            <p aria-hidden className="px-2 text-xs font-medium text-muted-foreground">{context ? `${context} channels` : 'Channels'}</p>
            <nav aria-label={context ? `${context} channels` : 'Channels'} className="-mx-2 flex max-h-[min(50vh,360px)] flex-col overflow-y-auto">
              {channels.map((c) => (
                <NavLink
                  key={c._id}
                  to={`${base}/${c._id}`}
                  onClick={() => setOpen(false)}
                  aria-current={c._id === current ? 'page' : undefined}
                  className={cn('flex min-h-12 items-center gap-3 rounded-xl px-2.5 text-md active:bg-muted', c._id === current && 'bg-muted font-medium')}
                >
                  <Hash className="size-[18px] shrink-0 text-muted-foreground" aria-hidden />
                  <span className="flex min-w-0 flex-1 flex-col leading-tight">
                    <span className="truncate">{c.name}</span>
                    {c.folderId ? <FolderChip tree={tree} folderId={c.folderId} /> : c.topic && <span className="truncate text-xs font-normal text-muted-foreground">{c.topic}</span>}
                  </span>
                  {c._id === current && <Check className="size-4 shrink-0 text-primary" aria-hidden />}
                </NavLink>
              ))}
            </nav>
            {projectId && canFile && channel && channel.name !== 'general' && tree.folders.length > 0 && (
              <div className="-mx-2 flex min-h-12 items-center gap-3 px-2.5 text-md text-muted-foreground">
                <span className="shrink-0">#{channel.name} is in</span>
                <FolderPicker projectId={projectId} value={channel.folderId} onChange={(to) => void fileItem('channel', channel._id, to)} className="min-w-0 text-md" />
              </div>
            )}
            {canAdd && (
              <>
                <div role="separator" className="-mx-5 h-px bg-border" />
                <button
                  type="button"
                  aria-haspopup="dialog"
                  onClick={() => { setOpen(false); setAdding(true); }}
                  className="-mx-2 flex min-h-12 items-center gap-3 rounded-xl px-2.5 text-md text-muted-foreground active:bg-muted"
                >
                  <Plus className="size-[18px] shrink-0" aria-hidden /> New channel
                </button>
              </>
            )}
          </DialogContent>
        </Dialog>
      )}
      {adding && <NewChannel projectId={projectId} base={base} returnFocus={trigger} onClose={() => setAdding(false)} />}
    </>
  );
}

function ChannelTabs({
  channels,
  current,
  base,
  projectId,
  context,
}: {
  channels: ChannelRow[];
  current: Id<'channels'>;
  base: string;
  projectId?: Id<'projects'>;
  /** The project's name, so a screen reader tells its #general from the workspace's. */
  context?: string;
}) {
  const canAdd = useCanAddChannel(projectId);
  const canFile = useCan('chat', 'edit', projectId);
  const [adding, setAdding] = useState(false);
  const [folder, setFolder] = useState('all');
  const tree = useFolders(projectId);
  const fileItem = useFileItem();
  const nav = useRef<HTMLElement>(null);
  useEffect(() => {
    const active = nav.current?.querySelector<HTMLElement>('[aria-current="page"]');
    if (active && nav.current) nav.current.scrollLeft = Math.max(0, active.offsetLeft - nav.current.offsetLeft - 8);
  }, [current]);
  const here = channels.find((c) => c._id === current);
  const topic = here?.topic;
  const shown = channels.filter((c) => c._id === current || matchesFolder(tree, folder, c.folderId));
  return (
    <div className="channel-tabs flex min-w-0 shrink-0 items-center gap-1 border-b px-2 py-1.5 max-md:hidden">
      {projectId && <FolderFilter tree={tree} value={folder} onChange={setFolder} />}
      <nav ref={nav} aria-label={context ? `${context} channels` : 'Channels'} className="flex min-w-0 flex-1 gap-1 overflow-x-auto">
        {shown.map((c) => (
          <NavLink
            key={c._id}
            {...(projectId ? dragProps({ kind: 'channel', id: c._id, projectId }, canFile && c.name !== 'general') : {})}
            to={`${base}/${c._id}`}
            className={cn('flex shrink-0 items-center gap-1 rounded-md px-2 py-1 text-base hover:bg-muted', c._id === current ? 'bg-muted font-medium' : 'text-muted-foreground')}
            aria-current={c._id === current ? 'page' : undefined}
          >
            <Hash className="size-3.5" aria-hidden />
            <span>{c.name}</span>
          </NavLink>
        ))}
      </nav>
      {topic && <p className="hidden max-w-xs truncate text-xs text-muted-foreground lg:block">{topic}</p>}
      {canAdd && (
        <Button variant="ghost" size="sm" aria-label="Channel" aria-haspopup="dialog" onClick={() => setAdding(true)} className="shrink-0 text-muted-foreground">
          <Plus /><span>Channel</span>
        </Button>
      )}
      {projectId && here && here.name !== 'general' && (
        <FolderPicker projectId={projectId} value={here.folderId} disabled={!canFile} onChange={(to) => void fileItem('channel', here._id, to)} className="max-w-48 shrink-0 text-muted-foreground" />
      )}
      {adding && <NewChannel projectId={projectId} base={base} onClose={() => setAdding(false)} />}
    </div>
  );
}

export function NewChannel({
  projectId,
  folderId,
  base,
  onClose,
  returnFocus,
}: {
  projectId?: Id<'projects'>;
  folderId?: Id<'folders'>;
  base: string;
  onClose: () => void;
  returnFocus?: React.RefObject<HTMLElement | null>;
}) {
  const w = useWorkspace();
  const create = useMutation(api.channels.create);
  const navigate = useNavigate();
  const [name, setName] = useState('');
  const [topic, setTopic] = useState('');
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent finalFocus={returnFocus}>
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            try {
              const id = await create({ workspaceId: w.workspace._id, projectId, folderId, name, topic: topic || undefined });
              onClose();
              navigate(`${base}/${id}`);
            } catch (err) {
              toast.error(errorText(err));
            }
          }}
        >
          <DialogHeader>
            <DialogTitle>New channel</DialogTitle>
          </DialogHeader>
          <div className="my-5 space-y-4">
            <div className="space-y-2">
              <Label htmlFor="ch-name">Name</Label>
              <Input id="ch-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. design" />
            </div>
            <div className="space-y-2">
              <Label htmlFor="ch-topic">Topic (optional)</Label>
              <Input id="ch-topic" value={topic} onChange={(e) => setTopic(e.target.value)} placeholder="What this channel is for" />
            </div>
          </div>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={onClose}>Cancel</Button>
            <Button type="submit" disabled={!name.trim()}>Create</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

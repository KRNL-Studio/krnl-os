import { useEffect, useRef, useState } from 'react';
import { useMutation } from 'convex/react';
import { NavLink, Navigate, useNavigate, useParams } from 'react-router';
import usePresence from '@convex-dev/presence/react';
import { Hash, Plus } from 'lucide-react';
import { toast } from 'sonner';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { PageHeader } from '@/shell/PageHeader';
import { Avatar } from '@/shell/Avatar';
import { useCan, useProject, useWorkspace } from '@/shell/workspace';
import { errorText } from '@/lib/errors';
import { cn } from '@/lib/utils';
import { ChatView } from './ChatView';
import { useMentionables } from './Composer';

/** Who is here right now: one presence room per workspace. */
export function Online() {
  const w = useWorkspace();
  const people = useMentionables();
  const state = usePresence(api.presence, w.workspace._id, w.me._id);
  const online = (state ?? []).filter((s) => s.online);
  if (!online.length) return null;
  const shown = online.slice(0, 5);
  return (
    <div role="group" className="flex items-center" aria-label={`${online.length} online`} title={online.map((s) => people.find((p) => p.id === s.userId)?.name).filter(Boolean).join(', ')}>
      {shown.map((s) => {
        const p = people.find((x) => x.id === s.userId);
        return (
          <span key={s.userId} className="-ml-1.5 rounded-full ring-2 ring-background first:ml-0">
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
  if (!channel) return <Navigate to={`/w/${w.workspace._id}/inbox`} replace />;
  return (
    <div className="flex h-(--shell-h) flex-col">
      <PageHeader title={<span className="flex min-w-0 items-center gap-1"><Hash className="size-4 shrink-0" aria-hidden /><span className="truncate">{channel.name}</span></span>}>
        <Online />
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
        crumbs={<span className="flex items-center gap-1.5"><span className="size-2.5 rounded-sm" style={{ background: entry.project.color }} aria-hidden />{entry.project.name}</span>}
        title={<span className="flex min-w-0 items-center gap-1"><Hash className="size-4 shrink-0" aria-hidden /><span className="truncate">{channel.name}</span></span>}
      >
        <Online />
      </PageHeader>
      <ChannelTabs channels={channels} current={channel._id} base={`/w/${w.workspace._id}/p/${projectId}/chat`} projectId={projectId as Id<'projects'>} />
      <ChatView key={channel._id} channelId={channel._id} />
    </div>
  );
}

function ChannelTabs({
  channels,
  current,
  base,
  projectId,
}: {
  channels: { _id: Id<'channels'>; name: string; topic?: string }[];
  current: Id<'channels'>;
  base: string;
  projectId?: Id<'projects'>;
}) {
  const w = useWorkspace();
  const canAdd = useCan('chat', 'edit', projectId) && (projectId || w.me.role !== 'guest');
  const [adding, setAdding] = useState(false);
  const nav = useRef<HTMLElement>(null);
  useEffect(() => {
    const active = nav.current?.querySelector<HTMLElement>('[aria-current="page"]');
    if (active && nav.current) nav.current.scrollLeft = Math.max(0, active.offsetLeft - nav.current.offsetLeft - 8);
  }, [current]);
  const topic = channels.find((c) => c._id === current)?.topic;
  return (
    <div className="channel-tabs flex min-w-0 shrink-0 items-center gap-1 border-b px-2 py-1.5">
      <nav ref={nav} aria-label="Channels" className="flex min-w-0 flex-1 gap-1 overflow-x-auto">
        {channels.map((c) => (
          <NavLink
            key={c._id}
            to={`${base}/${c._id}`}
            className={cn('flex shrink-0 items-center gap-1 rounded-md px-2 py-1 text-sm hover:bg-muted', c._id === current ? 'bg-muted font-medium' : 'text-muted-foreground')}
            aria-current={c._id === current ? 'page' : undefined}
          >
            <Hash className="size-3.5" aria-hidden />
            <span>{c.name}</span>
          </NavLink>
        ))}
      </nav>
      {canAdd && (
        <Button variant="ghost" size="sm" aria-label="Channel" aria-haspopup="dialog" onClick={() => setAdding(true)} className="shrink-0 text-muted-foreground">
          <Plus /><span data-mobile-hide>Channel</span>
        </Button>
      )}
      {topic && <p className="hidden max-w-xs truncate text-xs text-muted-foreground lg:block">{topic}</p>}
      {adding && <NewChannel projectId={projectId} base={base} onClose={() => setAdding(false)} />}
    </div>
  );
}

function NewChannel({ projectId, base, onClose }: { projectId?: Id<'projects'>; base: string; onClose: () => void }) {
  const w = useWorkspace();
  const create = useMutation(api.channels.create);
  const navigate = useNavigate();
  const [name, setName] = useState('');
  const [topic, setTopic] = useState('');
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent>
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            try {
              const id = await create({ workspaceId: w.workspace._id, projectId, name, topic: topic || undefined });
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

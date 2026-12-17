import { useRef, useState } from 'react';
import { useConvex, useMutation, useQuery } from 'convex/react';
import { useNavigate, useParams } from 'react-router';
import { Check, ChevronDown, Copy, Hash, Plus, Settings2 } from 'lucide-react';
import { toast } from 'sonner';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Empty } from '@/components/ui/empty';
import { Hint } from '@/components/Hint';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { PageHeader, type Crumb } from '@/shell/PageHeader';
import { NotFound } from '@/shell/NotFound';
import { homeCrumb } from '@/shell/crumbs';
import { isAdmin, useProject, useWorkspace } from '@/shell/workspace';
import { useIsMobile } from '@/hooks/use-mobile';
import { looksLikeId } from '@/lib/ids';
import { errorText } from '@/lib/errors';
import { copyText } from '@/lib/clipboard';
import { useFolders, type FolderTree } from '@/folders/model';
import { ChatView } from './ChatView';
import { groupByFolder } from './feed';
import { ChannelSettingsDialog } from './ChannelSettings';
import { channelDrafts, clearChatDraft } from './drafts';
import { useCanAddChannel, useCanManageChannel } from './permissions';
import './chat.css';

/** A workspace channel: /w/:id/chat/:channelId. Its trail is the channel alone: "# general". */
export function WorkspaceChat() {
  const { channelId } = useParams();
  const w = useWorkspace();
  const base = `/w/${w.workspace._id}/chat`;
  const channel = w.channels.find((c) => c._id === channelId && !c.projectId);
  const siblings = w.channels.filter((c) => !c.projectId);
  const general = siblings.find((c) => c.name === 'general');
  if (!channel)
    return (
      <ChannelGone
        key={channelId}
        channelId={channelId}
        trail={(name) => [{ icon: Hash, label: name }]}
        back={general ? { label: 'Go to #general', href: `${base}/${general._id}` } : { label: 'Go to Inbox', href: `/w/${w.workspace._id}/inbox` }}
      />
    );
  const leaveTo = general && general._id !== channel._id ? `${base}/${general._id}` : `/w/${w.workspace._id}/inbox`;
  return (
    <ChatView
      key={channel._id}
      channelId={channel._id}
      trail={[{ icon: Hash, label: <ChannelSwitcher channels={siblings} current={channel._id} base={base} leaveTo={leaveTo} label={channel.name} /> }]}
    />
  );
}

/**
 * A project's chat: /w/:id/p/:pid/chat[/:channelId]. Its #general is the project's chat, so the trail is
 * "Website relaunch / Chat" and never a second "# general"; another channel adds its name after Chat.
 */
export function ProjectChat() {
  const { projectId, channelId } = useParams();
  const w = useWorkspace();
  const entry = useProject(projectId)!;
  const base = `/w/${w.workspace._id}/p/${projectId}/chat`;
  const pid = projectId as Id<'projects'>;
  const channels = w.channels.filter((c) => c.projectId === projectId);
  const project = homeCrumb(w, entry.project._id);
  const isMobile = useIsMobile();
  // A link names its channel. One that is not here (deleted, archived, or never was) never opens the project's chat
  // instead, where a message meant for it would land (QH-03).
  if (channelId && !channels.some((c) => c._id === channelId))
    return (
      <ChannelGone
        key={channelId}
        channelId={channelId}
        projectId={pid}
        parent={[project, { label: 'Chat', to: base }]}
        trail={(name) => [project, { label: 'Chat', to: base }, { icon: Hash, label: name }]}
        back={{ label: 'Go to chat', href: base }}
      />
    );
  const channel = channels.find((c) => c._id === channelId) ?? channels.find((c) => c.name === 'general') ?? channels[0];
  if (!channel) return <NoChannels project={project} projectId={pid} base={base} />;
  const isGeneral = channel.name === 'general';
  const switcher = (label: string) => (
    <ChannelSwitcher channels={channels} current={channel._id} base={base} projectId={pid} context={entry.project.name} leaveTo={base} label={label} />
  );
  // On a phone the project's tabs already say Chat, so the switcher names the channel.
  const trail: Crumb[] = isGeneral
    ? [project, { label: switcher(isMobile ? channel.name : 'Chat') }]
    : [project, { label: 'Chat', to: base }, { icon: Hash, label: switcher(channel.name) }];
  return <ChatView key={channel._id} channelId={channel._id} trail={trail} name={isGeneral ? entry.project.name : undefined} />;
}

/**
 * A channel that is not here. One that was archived says so, as an archived page or board does: Restore for whoever
 * may restore it, and for anyone else who can. One that was deleted, or never was, is Not found (spec 3.18). Neither
 * has a box to type in. Someone may have been typing in it when it went: what they had not sent stays on this device
 * (drafts.ts), so it is shown here, to copy, rather than posted anywhere else or lost without a word.
 */
function ChannelGone({
  channelId,
  projectId,
  parent,
  trail,
  back,
}: {
  channelId?: string;
  /** The project whose chat the link is in; none for a workspace channel. */
  projectId?: Id<'projects'>;
  parent?: Crumb[];
  /** The trail of the channel's own page, for one that is archived. */
  trail: (name: string) => Crumb[];
  back: { label: string; href: string };
}) {
  const w = useWorkspace();
  const client = useConvex();
  const wellFormed = looksLikeId(channelId);
  const info = useQuery(api.messages.channel, wellFormed ? { channelId: channelId as Id<'channels'> } : 'skip');
  const setArchived = useMutation(api.channels.setArchived);
  const [busy, setBusy] = useState(false);
  // Archived, and linked where it lives: a channel of another project, or of the workspace, is not found here.
  const archived = info?.channel.archivedAt !== undefined && info?.channel.projectId === projectId ? info.channel : null;
  // A channel that still exists, linked under the wrong place, keeps its drafts for its own box.
  const [left, setLeft] = useState(() =>
    channelId && !w.channels.some((c) => c._id === channelId) ? channelDrafts(client.homeId, w.me._id, channelId) : [],
  );
  const texts = left.flatMap(({ draft }) => [draft.text, ...draft.unsent.map((u) => u.text)]).filter((t) => t.trim());
  const discard = () => {
    for (const { key } of left) clearChatDraft(key);
    setLeft([]);
  };
  const restore = async (id: Id<'channels'>, name: string) => {
    setBusy(true);
    try {
      await setArchived({ channelId: id, archived: false });
      // The channel is back in the workspace's list, so this page becomes the channel.
      toast.success(`#${name} is restored`);
    } catch (e) {
      toast.error(errorText(e));
      setBusy(false);
    }
  };
  // While it is asked whether the channel was archived, the page keeps its header and says nothing yet.
  const asking = wellFormed && info === undefined;
  return (
    <div className="flex h-(--shell-h) flex-col">
      {asking ? (
        <PageHeader trail={parent ?? []} />
      ) : archived ? (
        <>
          <PageHeader trail={trail(archived.name)} />
          <div data-slot="archived" className="relative flex-1">
            <Empty
              line={`#${archived.name} is archived`}
              hint={
                isAdmin(w)
                  ? undefined
                  : `An owner or admin can restore it in ${projectId ? 'the project’s settings' : 'Settings'}, under Archive.`
              }
              action={isAdmin(w) ? { label: 'Restore', onClick: () => void (busy || restore(archived._id, archived.name)) } : back}
            />
          </div>
        </>
      ) : (
        <NotFound kind="record" noun="channel" parent={parent} back={back} />
      )}
      {!asking && texts.length > 0 && (
        <section aria-label="Not sent" className="shrink-0 px-4 pb-4 max-md:px-2 max-md:pb-2">
          <div className="max-w-184 px-2 max-md:px-0">
            <div data-unsent-draft className="space-y-2 rounded-lg border border-input bg-card p-3">
              <p className="text-xs text-muted-foreground">You had not sent this. It was not posted anywhere.</p>
              {texts.map((t, i) => (
                <p key={i} className="max-h-40 overflow-y-auto rounded-md bg-raised px-3 py-2 text-sm break-words whitespace-pre-wrap text-foreground">
                  {t}
                </p>
              ))}
              <div className="flex justify-end gap-1">
                <Button variant="ghost" size="sm" onClick={discard}>
                  Discard
                </Button>
                <Button variant="secondary" size="sm" onClick={() => void copyText(texts.join('\n\n')).then((ok) => ok && toast.success('Copied'))}>
                  <Copy aria-hidden /> Copy text
                </Button>
              </div>
            </div>
          </div>
        </section>
      )}
    </div>
  );
}

/** A project with no channel at all (its #general was deleted by hand on an old server). */
function NoChannels({ project, projectId, base }: { project: Crumb; projectId: Id<'projects'>; base: string }) {
  const canAdd = useCanAddChannel(projectId);
  const [adding, setAdding] = useState(false);
  return (
    <div className="flex h-(--shell-h) flex-col">
      <PageHeader trail={[project, { label: 'Chat' }]} />
      <div className="relative flex-1">
        <Empty line="No channels yet" action={canAdd ? { label: 'New channel', icon: Plus, onClick: () => setAdding(true) } : undefined} />
      </div>
      {adding && <NewChannel projectId={projectId} base={base} onClose={() => setAdding(false)} />}
    </div>
  );
}

type ChannelRow = { _id: Id<'channels'>; name: string; topic?: string; folderId?: Id<'folders'> };

/**
 * The page's last crumb, and the way to every channel: a menu with the channels (grouped by folder in a project),
 * "New channel" and "Channel settings". It replaces the second row of tabs. Its Hint is the channel's topic.
 */
function ChannelSwitcher({
  channels,
  current,
  base,
  projectId,
  context,
  leaveTo,
  label,
}: {
  channels: ChannelRow[];
  current: Id<'channels'>;
  base: string;
  projectId?: Id<'projects'>;
  /** The project's name, so a screen reader tells its channels from the workspace's. */
  context?: string;
  leaveTo: string;
  label: string;
}) {
  const canAdd = useCanAddChannel(projectId);
  const canManage = useCanManageChannel(projectId);
  const tree = useFolders(projectId);
  const navigate = useNavigate();
  const [adding, setAdding] = useState(false);
  const [settings, setSettings] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const channel = channels.find((c) => c._id === current);
  if (!channel) return <>{label}</>;
  if (channels.length < 2 && !canAdd && !canManage) return <>{label}</>;
  const groups = projectId ? groupByFolder(channels, (id) => folderPath(tree, id)) : [{ folder: '', rows: channels }];
  const heading = context ? `${context} channels` : 'Channels';
  return (
    <>
      <DropdownMenu>
        <Hint label={channel.topic || null}>
          <DropdownMenuTrigger
            render={
              <Button
                ref={trigger}
                variant="ghost"
                size="sm"
                data-channel-switcher
                aria-label={`${channel.name}: switch channel`}
                className="-mx-2 min-w-0 gap-1 px-2 text-sm font-medium text-foreground hover:text-foreground max-md:min-h-11 max-md:text-md max-md:font-semibold"
              />
            }
          >
            <span className="truncate">{label}</span>
            <ChevronDown className="size-3.5 text-faint-foreground" aria-hidden />
          </DropdownMenuTrigger>
        </Hint>
        <DropdownMenuContent align="start" width="md" aria-label={heading}>
          {groups.map(({ folder, rows }, i) => (
            <DropdownMenuGroup key={folder || 'none'}>
              {(i === 0 || folder) && <DropdownMenuLabel>{folder || heading}</DropdownMenuLabel>}
              {rows.map((c) => (
                <DropdownMenuItem key={c._id} onClick={() => navigate(`${base}/${c._id}`)} aria-current={c._id === current ? 'page' : undefined}>
                  <Hash aria-hidden />
                  <span className="min-w-0 flex-1 truncate">{c.name}</span>
                  {c._id === current && <Check className="size-3.5 text-foreground" aria-hidden />}
                </DropdownMenuItem>
              ))}
            </DropdownMenuGroup>
          ))}
          {(canAdd || canManage) && <DropdownMenuSeparator />}
          {canAdd && (
            <DropdownMenuItem onClick={() => setAdding(true)}>
              <Plus aria-hidden /> New channel
            </DropdownMenuItem>
          )}
          {canManage && (
            <DropdownMenuItem onClick={() => setSettings(true)}>
              <Settings2 aria-hidden /> Channel settings
            </DropdownMenuItem>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
      {adding && <NewChannel projectId={projectId} base={base} returnFocus={trigger} onClose={() => setAdding(false)} />}
      {canManage && (
        <ChannelSettingsDialog channel={channel} projectId={projectId} leaveTo={leaveTo} open={settings} onOpenChange={setSettings} />
      )}
    </>
  );
}

function folderPath(tree: FolderTree, id: string) {
  const fid = id as Id<'folders'>;
  return tree.byId.has(fid) ? tree.path(fid) : undefined;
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
  const [busy, setBusy] = useState(false);
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent size="md" finalFocus={returnFocus}>
        <form
          className="grid gap-4"
          onSubmit={async (e) => {
            e.preventDefault();
            if (busy || !name.trim()) return;
            setBusy(true);
            try {
              const id = await create({ workspaceId: w.workspace._id, projectId, folderId, name, topic: topic || undefined });
              onClose();
              navigate(`${base}/${id}`);
            } catch (err) {
              toast.error(errorText(err));
              setBusy(false);
            }
          }}
        >
          <DialogHeader>
            <DialogTitle>New channel</DialogTitle>
          </DialogHeader>
          <div className="grid gap-4">
            <div className="grid gap-2">
              <Label htmlFor="ch-name">Name</Label>
              <Input id="ch-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="design" autoComplete="off" />
            </div>
            <div className="grid gap-2">
              <Label htmlFor="ch-topic">Topic</Label>
              <Input id="ch-topic" value={topic} onChange={(e) => setTopic(e.target.value)} placeholder="What this channel is for" />
            </div>
          </div>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={onClose}>Cancel</Button>
            <Button type="submit" variant="primary" disabled={!name.trim() || busy}>Create channel</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

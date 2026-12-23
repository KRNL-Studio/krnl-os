import { useEffect, useState } from 'react';
import { useConvex, useMutation, useQuery } from 'convex/react';
import { useParams } from 'react-router';
import { Copy, Plus, Settings2 } from 'lucide-react';
import { toast } from 'sonner';
import { Hint } from '@/components/Hint';
import { PageBar } from '@/components/PageBar';
import { Button } from '@/components/ui/button';
import { Empty } from '@/components/ui/empty';
import { copyText } from '@/lib/clipboard';
import { errorText } from '@/lib/errors';
import { looksLikeId } from '@/lib/ids';
import { plainKey } from '@/lib/keys';
import { NotFound } from '@/shell/NotFound';
import { isAdmin, useProject, useWorkspace } from '@/shell/workspace';
import { api, type Id } from '../../shared/api';
import type { ChannelRow } from './ChannelIndex';
import { ChannelSettingsDialog } from './ChannelSettings';
import { ChatView } from './ChatView';
import { channelDrafts, clearChatDraft } from './drafts';
import { NewChannel } from './NewChannel';
import { useCanAddChannel, useCanManageChannel } from './permissions';

/** A workspace channel: /w/:id/chat[/:channelId]. */
export function WorkspaceChat() {
  const { channelId } = useParams();
  const w = useWorkspace();
  const base = `/w/${w.workspace._id}/chat`;
  const channels = w.channels.filter((c) => !c.projectId);
  const general = channels.find((c) => c.name === 'general');
  const channel = channelId ? channels.find((c) => c._id === channelId) : (general ?? channels[0]);
  const home = `/w/${w.workspace._id}/today`;
  if (!channel)
    return (
      <ChannelGone
        key={channelId}
        channelId={channelId}
        back={general ? { label: 'Go to #general', href: `${base}/${general._id}` } : { label: 'Go to Today', href: home }}
      />
    );
  const leaveTo = general && general._id !== channel._id ? `${base}/${general._id}` : home;
  return (
    <ChatView
      key={channel._id}
      channelId={channel._id}
      place={{ base, channels, add: <AddChannel base={base} />, tools: <ChannelSettings channel={channel} leaveTo={leaveTo} /> }}
    />
  );
}

/** A project's chat: /w/:id/p/:pid/chat[/:channelId]. Its #general goes by the project's name. */
export function ProjectChat() {
  const { projectId, channelId } = useParams();
  const w = useWorkspace();
  const entry = useProject(projectId)!;
  const base = `/w/${w.workspace._id}/p/${projectId}/chat`;
  const pid = projectId as Id<'projects'>;
  const channels = w.channels.filter((c) => c.projectId === projectId);
  // A link names its channel. One that is not here (deleted, archived, or never was) never opens the project's chat
  // instead, where a message meant for it would land (QH-03).
  if (channelId && !channels.some((c) => c._id === channelId))
    return <ChannelGone key={channelId} channelId={channelId} projectId={pid} back={{ label: 'Go to chat', href: base }} />;
  const channel = channels.find((c) => c._id === channelId) ?? channels.find((c) => c.name === 'general') ?? channels[0];
  if (!channel) return <NoChannels projectId={pid} base={base} />;
  return (
    <ChatView
      key={channel._id}
      channelId={channel._id}
      name={channel.name === 'general' ? entry.project.name : undefined}
      place={{
        base,
        channels,
        alone: channels.length === 1,
        add: <AddChannel projectId={pid} base={base} />,
        tools: <ChannelSettings channel={channel} leaveTo={base} />,
      }}
    />
  );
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
  back,
}: {
  channelId?: string;
  /** The project whose chat the link is in; none for a workspace channel. */
  projectId?: Id<'projects'>;
  back: { label: string; href: string };
}) {
  const w = useWorkspace();
  const client = useConvex();
  const wellFormed = looksLikeId(channelId);
  const info = useQuery(api.messages.channel, wellFormed ? { channelId: channelId as Id<'channels'> } : 'skip');
  const setArchived = useMutation(api.channels.setArchived);
  const [busy, setBusy] = useState(false);
  // Archived, and linked where it lives: a channel of another project, or of the workspace, is not found here.
  const archived =
    info?.channel.archivedAt !== undefined && info?.channel.projectId === projectId ? info.channel : null;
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
    <div className="chat-page">
      {asking ? (
        <PageBar />
      ) : archived ? (
        <>
          <PageBar heading title={<span className="chat-name">{archived.name}</span>} there={false} />
          <div data-slot="archived" className="relative flex-1">
            <Empty
              line={`#${archived.name} is archived`}
              hint={
                isAdmin(w)
                  ? undefined
                  : `An owner or admin can restore it in ${projectId ? 'the project’s settings' : 'Settings'}, under Archive.`
              }
              action={
                isAdmin(w)
                  ? { label: 'Restore', onClick: () => void (busy || restore(archived._id, archived.name)) }
                  : back
              }
            />
          </div>
        </>
      ) : (
        <NotFound kind="record" noun="channel" back={back} />
      )}
      {!asking && texts.length > 0 && (
        <section aria-label="Not sent" className="shrink-0 px-4 pb-4 max-md:px-2 max-md:pb-2">
          <div className="max-w-184 px-2 max-md:px-0">
            <div data-unsent-draft className="space-y-2 rounded-lg border border-input bg-card p-3">
              <p className="text-xs text-muted-foreground">You had not sent this. It was not posted anywhere.</p>
              {texts.map((t, i) => (
                <p
                  key={i}
                  className="max-h-40 overflow-y-auto rounded-md bg-raised px-3 py-2 text-sm break-words whitespace-pre-wrap text-foreground"
                >
                  {t}
                </p>
              ))}
              <div className="flex justify-end gap-1">
                <Button variant="ghost" size="sm" onClick={discard}>
                  Discard
                </Button>
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => void copyText(texts.join('\n\n')).then((ok) => ok && toast.success('Copied'))}
                >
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
function NoChannels({ projectId, base }: { projectId: Id<'projects'>; base: string }) {
  const canAdd = useCanAddChannel(projectId);
  const [adding, setAdding] = useState(false);
  return (
    <div className="chat-page">
      <PageBar heading title="Chat" there={false} />
      <div className="relative flex-1">
        <Empty line="No channels yet" action={canAdd ? { label: 'New channel', icon: Plus, onClick: () => setAdding(true) } : undefined} />
      </div>
      {adding && <NewChannel projectId={projectId} base={base} onClose={() => setAdding(false)} />}
    </div>
  );
}

function ChannelSettings({ channel, leaveTo }: { channel: ChannelRow; leaveTo: string }) {
  const [open, setOpen] = useState(false);
  if (!useCanManageChannel(channel.projectId)) return null;
  return (
    <>
      <Hint label="Channel settings">
        <Button variant="ghost" size="icon" aria-label="Channel settings" onClick={() => setOpen(true)}>
          <Settings2 />
        </Button>
      </Hint>
      <ChannelSettingsDialog channel={channel} projectId={channel.projectId} leaveTo={leaveTo} open={open} onOpenChange={setOpen} />
    </>
  );
}

function AddChannel({ base, projectId }: { base: string; projectId?: Id<'projects'> }) {
  const allowed = useCanAddChannel(projectId);
  const [adding, setAdding] = useState(false);
  useEffect(() => {
    if (!allowed) return;
    const key = (e: KeyboardEvent) => {
      if (e.key === 'c' && plainKey(e) && !e.repeat) {
        e.preventDefault();
        setAdding(true);
      }
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [allowed]);
  if (!allowed) return null;
  return (
    <>
      <Hint label="New channel">
        <Button data-index-new variant="ghost" size="icon-sm" aria-label="New channel" onClick={() => setAdding(true)}>
          <Plus />
        </Button>
      </Hint>
      {adding && <NewChannel base={base} projectId={projectId} onClose={() => setAdding(false)} />}
    </>
  );
}

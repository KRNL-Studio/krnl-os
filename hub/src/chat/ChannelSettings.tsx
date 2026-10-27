import { useState } from 'react';
import { useMutation } from 'convex/react';
import { useNavigate } from 'react-router';
import { Archive, Settings2, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { DeleteForeverDialog } from '@/components/DeleteForeverDialog';
import { isAdmin, useCan, useWorkspace } from '@/shell/workspace';
import { errorText } from '@/lib/errors';

type Channel = { _id: Id<'channels'>; name: string; topic?: string };

/**
 * A channel's settings (KOB-35): whoever may edit chat renames it and sets its topic; owners and admins archive
 * it or delete it for good. Every room keeps its #general, so that one only takes a topic.
 */
export function ChannelSettings({
  channel,
  projectId,
  leaveTo,
}: {
  channel: Channel;
  projectId?: Id<'projects'>;
  /** Where to go once the channel is archived or deleted. */
  leaveTo: string;
}) {
  const w = useWorkspace();
  const canEdit = useCan('chat', 'edit', projectId);
  const admin = isAdmin(w);
  const [open, setOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const navigate = useNavigate();
  if (!canEdit && !admin) return null;
  return (
    <>
      <Button
        variant="ghost"
        size="icon-sm"
        aria-label={`#${channel.name} settings`}
        aria-haspopup="dialog"
        className="text-muted-foreground"
        onClick={() => setOpen(true)}
      >
        <Settings2 />
      </Button>
      {open && (
        <Dialog open onOpenChange={(o) => !o && setOpen(false)}>
          <DialogContent className="sm:max-w-md">
            <Settings
              key={channel._id}
              channel={channel}
              leaveTo={leaveTo}
              canEdit={canEdit}
              admin={admin}
              onClose={() => setOpen(false)}
              onDelete={() => {
                setOpen(false);
                setDeleting(true);
              }}
            />
          </DialogContent>
        </Dialog>
      )}
      <DeleteForeverDialog
        target={{ kind: 'channel', id: channel._id }}
        open={deleting}
        onOpenChange={setDeleting}
        onDeleted={() => navigate(leaveTo)}
      />
    </>
  );
}

function Settings({
  channel,
  leaveTo,
  canEdit,
  admin,
  onClose,
  onDelete,
}: {
  channel: Channel;
  leaveTo: string;
  canEdit: boolean;
  admin: boolean;
  onClose: () => void;
  onDelete: () => void;
}) {
  const update = useMutation(api.channels.update);
  const setArchived = useMutation(api.channels.setArchived);
  const navigate = useNavigate();
  const general = channel.name === 'general';
  const [name, setName] = useState(channel.name);
  const [topic, setTopic] = useState(channel.topic ?? '');
  const [busy, setBusy] = useState(false);
  const changed = name.trim() !== channel.name || topic.trim() !== (channel.topic ?? '');

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!changed || busy) return;
    setBusy(true);
    try {
      await update({ channelId: channel._id, name: general ? undefined : name, topic: topic.trim() });
      toast.success('Channel saved');
      onClose();
    } catch (err) {
      toast.error(errorText(err));
    } finally {
      setBusy(false);
    }
  };
  const archive = async () => {
    setBusy(true);
    try {
      await setArchived({ channelId: channel._id, archived: true });
      toast.success(`#${channel.name} is archived`);
      onClose();
      navigate(leaveTo);
    } catch (err) {
      toast.error(errorText(err));
      setBusy(false);
    }
  };

  return (
    <form onSubmit={save} className="grid gap-4">
      <DialogHeader>
        <DialogTitle className="break-words">#{channel.name} settings</DialogTitle>
        <DialogDescription>
          {general ? 'Every room keeps its general channel, so it keeps its name.' : 'Its name and what it is for.'}
        </DialogDescription>
      </DialogHeader>
      {canEdit && (
        <div className="grid gap-4">
          {!general && (
            <div className="grid gap-2">
              <Label htmlFor="channel-name">Name</Label>
              <Input id="channel-name" value={name} onChange={(e) => setName(e.target.value)} autoComplete="off" />
            </div>
          )}
          <div className="grid gap-2">
            <Label htmlFor="channel-topic">Topic</Label>
            <Input
              id="channel-topic"
              value={topic}
              maxLength={200}
              onChange={(e) => setTopic(e.target.value)}
              placeholder="What this channel is for"
            />
          </div>
        </div>
      )}
      {admin && !general && (
        <div className="grid gap-2 border-t pt-4 text-sm">
          <p className="text-muted-foreground">
            Archiving takes #{channel.name} out of the list and stops new messages. What was said stays, and it can be
            restored from the archive.
          </p>
          <div className="flex flex-wrap gap-2">
            <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => void archive()}>
              <Archive /> Archive channel
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="text-destructive"
              disabled={busy}
              aria-haspopup="dialog"
              onClick={onDelete}
            >
              <Trash2 /> Delete forever
            </Button>
          </div>
        </div>
      )}
      <DialogFooter>
        <Button type="button" variant="ghost" onClick={onClose}>
          {canEdit ? 'Cancel' : 'Close'}
        </Button>
        {canEdit && (
          <Button type="submit" disabled={!changed || busy || (!general && !name.trim())}>
            Save
          </Button>
        )}
      </DialogFooter>
    </form>
  );
}

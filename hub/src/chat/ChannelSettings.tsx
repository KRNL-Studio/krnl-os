import { useState } from 'react';
import { useConvex, useMutation } from 'convex/react';
import { useNavigate } from 'react-router';
import { Archive, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { DeleteForeverDialog } from '@/components/DeleteForeverDialog';
import { FolderPicker } from '@/folders/FolderUI';
import { useFileItem, useFolders } from '@/folders/model';
import { isAdmin, useCan, useWorkspace } from '@/shell/workspace';
import { errorText } from '@/lib/errors';
import { channelDrafts, clearChatDraft } from './drafts';

type Channel = { _id: Id<'channels'>; name: string; topic?: string; folderId?: Id<'folders'> };

/**
 * A channel's settings (KOB-35), opened from the channel menu in the header: whoever may edit chat renames it, sets
 * its topic and files it in a folder; owners and admins archive it or delete it for good. Every room keeps its
 * #general, so that one only takes a topic.
 */
export function ChannelSettingsDialog({
  channel,
  projectId,
  leaveTo,
  open,
  onOpenChange,
}: {
  channel: Channel;
  projectId?: Id<'projects'>;
  /** Where to go once the channel is archived or deleted. */
  leaveTo: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const w = useWorkspace();
  const client = useConvex();
  const canEdit = useCan('chat', 'edit', projectId);
  const admin = isAdmin(w);
  const [deleting, setDeleting] = useState(false);
  const navigate = useNavigate();
  return (
    <>
      {open && (
        <Dialog open onOpenChange={(o) => !o && onOpenChange(false)}>
          <DialogContent size="md">
            <Settings
              key={channel._id}
              channel={channel}
              projectId={projectId}
              leaveTo={leaveTo}
              canEdit={canEdit}
              admin={admin}
              onClose={() => onOpenChange(false)}
              onDelete={() => {
                onOpenChange(false);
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
        onDeleted={() => {
          // Deleted on purpose: what was half written in it goes too, rather than waiting on this device.
          for (const { key } of channelDrafts(client.homeId, w.me._id, channel._id)) clearChatDraft(key);
          navigate(leaveTo);
        }}
      />
    </>
  );
}

function Settings({
  channel,
  projectId,
  leaveTo,
  canEdit,
  admin,
  onClose,
  onDelete,
}: {
  channel: Channel;
  projectId?: Id<'projects'>;
  leaveTo: string;
  canEdit: boolean;
  admin: boolean;
  onClose: () => void;
  onDelete: () => void;
}) {
  const update = useMutation(api.channels.update);
  const setArchived = useMutation(api.channels.setArchived);
  const navigate = useNavigate();
  const tree = useFolders(projectId);
  const fileItem = useFileItem();
  const general = channel.name === 'general';
  const [name, setName] = useState(channel.name);
  const [topic, setTopic] = useState(channel.topic ?? '');
  const [busy, setBusy] = useState(false);
  const changed = name.trim() !== channel.name || topic.trim() !== (channel.topic ?? '');
  const canFile = !!projectId && canEdit && !general && tree.folders.length > 0;

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!changed || busy) {
      if (!changed) onClose();
      return;
    }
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
        <DialogTitle className="break-words">#{channel.name}</DialogTitle>
        <DialogDescription className="sr-only">Channel settings</DialogDescription>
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
            <Input id="channel-topic" value={topic} maxLength={200} onChange={(e) => setTopic(e.target.value)} placeholder="What this channel is for" />
          </div>
          {canFile && projectId && (
            <div className="grid gap-2">
              <Label>Folder</Label>
              <FolderPicker projectId={projectId} value={channel.folderId} onChange={(to) => void fileItem('channel', channel._id, to)} />
            </div>
          )}
        </div>
      )}
      {admin && !general && (
        <div className="flex flex-wrap items-center gap-2 border-t pt-4">
          <p className="mr-auto text-sm text-muted-foreground">Archived channels keep their messages.</p>
          <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={() => void archive()}>
            <Archive /> Archive
          </Button>
          <Button type="button" variant="ghost" size="sm" className="text-danger-fg hover:text-danger-fg" disabled={busy} aria-haspopup="dialog" onClick={onDelete}>
            <Trash2 /> Delete forever
          </Button>
        </div>
      )}
      <DialogFooter>
        <Button type="button" variant="ghost" onClick={onClose}>
          {canEdit ? 'Cancel' : 'Close'}
        </Button>
        {canEdit && (
          <Button type="submit" variant="primary" disabled={!changed || busy || (!general && !name.trim())}>
            Save
          </Button>
        )}
      </DialogFooter>
    </form>
  );
}

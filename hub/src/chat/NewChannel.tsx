import { useState, type RefObject } from 'react';
import { useMutation } from 'convex/react';
import { useNavigate } from 'react-router';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { errorText } from '@/lib/errors';
import { useWorkspace } from '@/shell/workspace';
import { api, type Id } from '../../shared/api';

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
  returnFocus?: RefObject<HTMLElement | null>;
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
              const id = await create({
                workspaceId: w.workspace._id,
                projectId,
                folderId,
                name,
                topic: topic || undefined,
              });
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
              <Input
                id="ch-name"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="design"
                autoComplete="off"
              />
            </div>
            <div className="grid gap-2">
              <Label htmlFor="ch-topic">Topic</Label>
              <Input
                id="ch-topic"
                value={topic}
                onChange={(e) => setTopic(e.target.value)}
                placeholder="What this channel is for"
              />
            </div>
          </div>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" disabled={!name.trim() || busy}>
              Create channel
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

import { useState } from 'react';
import { useMutation } from 'convex/react';
import { useNavigate } from 'react-router';
import { api } from '../../convex/_generated/api';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { errorText } from '@/lib/errors';
import { useWorkspace } from './workspace';

export function NewProjectDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (o: boolean) => void }) {
  const w = useWorkspace();
  const create = useMutation(api.projects.create);
  const navigate = useNavigate();
  const [name, setName] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // A refusal is about the name that was sent: it goes once the name changes or the dialog closes.
  const setOpen = (o: boolean) => {
    if (!o) setError(null);
    onOpenChange(o);
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const id = await create({ workspaceId: w.workspace._id, name });
      setOpen(false);
      setName('');
      navigate(`/w/${w.workspace._id}/p/${id}`);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent>
        <form onSubmit={submit}>
          <DialogHeader>
            <DialogTitle>New project</DialogTitle>
            <DialogDescription>A room inside {w.workspace.name}, with its own chat, issues, docs and boards.</DialogDescription>
          </DialogHeader>
          <div className="my-5 space-y-2">
            <Label htmlFor="project-name">Name</Label>
            <Input id="project-name" aria-invalid={!!error} value={name} onChange={(e) => {
                setName(e.target.value);
                setError(null);
              }} placeholder="e.g. Website relaunch" />
            {error && <p role="alert" className="text-base text-destructive">{error}</p>}
          </div>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={() => setOpen(false)}>Cancel</Button>
            <Button type="submit" disabled={!name.trim() || busy}>{busy ? 'Creating…' : 'Create project'}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

import { useEffect, useState } from 'react';
import { useMutation } from 'convex/react';
import { useNavigate } from 'react-router';
import { toast } from 'sonner';
import { api } from '../../convex/_generated/api';
import { projectKey } from '../../convex/lib/colors';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { errorText } from '@/lib/errors';
import { prefetchProject } from '@/lib/prefetch';
import { ColourPicker, cleanKey } from './ColourPicker';
import { PROJECT_COLOURS } from './projectColour';
import { useWorkspace } from './workspace';

/** A colour for a new project, the same for the same name (as the server's pickColor), from the eight of spec 2.4. */
export function colourFor(name: string) {
  let h = 0;
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) | 0;
  return PROJECT_COLOURS[Math.abs(h) % PROJECT_COLOURS.length];
}

/**
 * New project (spec 7, Dialogs): a 520 px form with the name, its issue key (made from the name until someone edits
 * it) and the eight colours. No description: that is in project settings.
 */
export function NewProjectDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (o: boolean) => void }) {
  const w = useWorkspace();
  const create = useMutation(api.projects.create);
  const update = useMutation(api.projects.update);
  const navigate = useNavigate();
  const [name, setName] = useState('');
  // Null until someone types a key: then the key follows the name.
  const [typedKey, setTypedKey] = useState<string | null>(null);
  const [colour, setColour] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const key = typedKey ?? (name.trim() ? projectKey(name.trim()) : '');
  // Create lands on the new project's page, whose code loads on its first visit. Fetched only then, it kept the
  // old page on screen for seconds after the dialog closed on a slow link, so it loads while the name is typed.
  useEffect(() => {
    if (open) prefetchProject();
  }, [open]);
  const shownColour = colour ?? colourFor(name.trim());

  // A refusal is about what was sent: it goes once the form changes or the dialog closes.
  const setOpen = (o: boolean) => {
    if (!o) {
      setError(null);
      setName('');
      setTypedKey(null);
      setColour(null);
    }
    onOpenChange(o);
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const id = await create({ workspaceId: w.workspace._id, name, color: shownColour });
      // The server makes a free key from the name; one typed here is set straight after, through the one door a key
      // changes by (projects.update).
      if (typedKey !== null && cleanKey(typedKey))
        await update({ projectId: id, key: cleanKey(typedKey) }).catch((err) => toast.error(`The key was not changed. ${errorText(err)}`));
      setOpen(false);
      navigate(`/w/${w.workspace._id}/p/${id}`);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent size="md">
        <form onSubmit={submit} className="grid gap-4">
          <DialogHeader>
            <DialogTitle>New project</DialogTitle>
          </DialogHeader>
          <div className="grid gap-4">
            <div className="grid gap-2">
              <Label htmlFor="project-name">Name</Label>
              <Input
                id="project-name"
                autoFocus
                aria-invalid={!!error}
                value={name}
                maxLength={80}
                onChange={(e) => {
                  setName(e.target.value);
                  setError(null);
                }}
                placeholder="Website relaunch"
              />
            </div>
            <div className="grid gap-2">
              <Label htmlFor="project-key">Issue key</Label>
              <Input
                id="project-key"
                value={key}
                maxLength={5}
                autoCapitalize="characters"
                className="w-28 font-mono uppercase"
                onChange={(e) => {
                  setTypedKey(cleanKey(e.target.value));
                  setError(null);
                }}
              />
            </div>
            <div className="grid gap-2">
              <span className="text-sm font-medium">Colour</span>
              <ColourPicker value={shownColour} onChange={(c) => setColour(c)} />
            </div>
            {error && (
              <p role="alert" className="text-xs text-danger-fg">
                {error}
              </p>
            )}
          </div>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={!name.trim() || !key || busy}>
              Create project
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

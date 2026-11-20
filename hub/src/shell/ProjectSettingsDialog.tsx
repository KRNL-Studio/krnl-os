import { useState } from 'react';
import { useMutation } from 'convex/react';
import { Link, useNavigate } from 'react-router';
import { toast } from 'sonner';
import { Check } from 'lucide-react';
import { api } from '../../convex/_generated/api';
import type { Doc } from '../../convex/_generated/dataModel';
import { COLORS } from '../../convex/lib/colors';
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
import { Textarea } from '@/components/ui/textarea';
import { errorText } from '@/lib/errors';
import { cn } from '@/lib/utils';
import { isAdmin, useWorkspace } from './workspace';

/** A project's name, issue key, description and colour. */
export function ProjectSettingsDialog({
  project,
  open,
  onOpenChange,
}: {
  project: Doc<'projects'>;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>{open && <SettingsForm project={project} onDone={() => onOpenChange(false)} />}</DialogContent>
    </Dialog>
  );
}

function SettingsForm({ project, onDone }: { project: Doc<'projects'>; onDone: () => void }) {
  const w = useWorkspace();
  const update = useMutation(api.projects.update);
  const navigate = useNavigate();
  const [name, setName] = useState(project.name);
  const [key, setKey] = useState(project.key);
  const [description, setDescription] = useState(project.description ?? '');
  const [color, setColor] = useState(project.color);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const cleanKey = key
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .slice(0, 5);
  // Keys were not always unique. Say so when this project still shares one.
  const sharing = w.projects.filter((p) => p.project._id !== project._id && p.project.key === project.key);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await update({
        projectId: project._id,
        ...(name !== project.name ? { name } : {}),
        ...(cleanKey !== project.key ? { key: cleanKey } : {}),
        ...(description !== (project.description ?? '') ? { description } : {}),
        ...(color !== project.color ? { color } : {}),
      });
      onDone();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  // Archiving can be undone, from Settings, Archive; deleting for good starts there too (KOB-35).
  const archive = async () => {
    setBusy(true);
    setError(null);
    try {
      await update({ projectId: project._id, status: 'archived' });
      toast.success(`${project.name} is archived. Restore it, or delete it for good, in Settings.`);
      onDone();
      navigate(`/w/${w.workspace._id}/settings/archive`);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form onSubmit={submit}>
      <DialogHeader>
        <DialogTitle>Project settings</DialogTitle>
        <DialogDescription>Everyone in {project.name} sees these.</DialogDescription>
      </DialogHeader>
      <div className="my-5 space-y-4">
        <div className="space-y-2">
          <Label htmlFor="project-settings-name">Name</Label>
          <Input id="project-settings-name" value={name} maxLength={80} onChange={(e) => setName(e.target.value)} />
        </div>
        <div className="space-y-2">
          <Label htmlFor="project-settings-key">Issue key</Label>
          <Input
            id="project-settings-key"
            value={key}
            maxLength={5}
            autoCapitalize="characters"
            className="w-28 font-mono uppercase"
            aria-describedby="project-settings-key-help"
            onChange={(e) => setKey(e.target.value)}
          />
          <p id="project-settings-key-help" className="text-xs text-muted-foreground">
            Up to 5 letters or digits. Issues are {cleanKey || project.key}-1, {cleanKey || project.key}-2 and so on.
            Changing it changes every issue's key, and old keys stop working in links.
          </p>
          {sharing.length > 0 && cleanKey === project.key && (
            <p className="text-xs text-destructive">
              {sharing.map((p) => p.project.name).join(', ')} also {sharing.length === 1 ? 'uses' : 'use'} {project.key}
              , so agents cannot tell {project.key}-12 apart. Pick another key.
            </p>
          )}
        </div>
        <div className="space-y-2">
          <Label htmlFor="project-settings-description">Description</Label>
          <Textarea
            id="project-settings-description"
            value={description}
            maxLength={2000}
            rows={3}
            placeholder="What this project is for"
            onChange={(e) => setDescription(e.target.value)}
          />
        </div>
        <fieldset className="space-y-2">
          <legend className="text-sm font-medium">Colour</legend>
          <div className="flex flex-wrap gap-2">
            {COLORS.map((c) => (
              <button
                key={c}
                type="button"
                aria-label={`Colour ${c}`}
                aria-pressed={color === c}
                onClick={() => setColor(c)}
                className={cn(
                  'flex size-8 items-center justify-center rounded-lg text-white',
                  color === c && 'ring-2 ring-ring ring-offset-2 ring-offset-background',
                )}
                style={{ background: c }}
              >
                {color === c && <Check className="size-4" aria-hidden />}
              </button>
            ))}
          </div>
        </fieldset>
        {isAdmin(w) && (
          <>
            <div className="space-y-1">
              <p className="text-sm font-medium">what changed?</p>
              <p className="text-xs text-muted-foreground">
                Link a product to edit and publish its releases inside this project.{' '}
                <Link to={`/w/${w.workspace._id}/p/${project._id}/releases`} onClick={onDone} className="font-medium text-primary hover:underline">Manage linked product</Link>
              </p>
            </div>
            <div className="space-y-1">
              <p className="text-sm font-medium">GitHub</p>
              <p className="text-xs text-muted-foreground">
                Connect repositories so pull requests and releases show up on issues and in the changelog.{' '}
                <Link to={`/w/${w.workspace._id}/p/${project._id}/changelog?github=manage`} onClick={onDone} className="font-medium text-primary hover:underline">
                  Manage GitHub
                </Link>
              </p>
            </div>
            <div className="space-y-1">
              <p className="text-sm font-medium">Dev mode</p>
              <p className="text-xs text-muted-foreground">
                Let the team pin issues straight on the apps this project builds.{' '}
                <Link to={`/w/${w.workspace._id}/p/${project._id}/devmode`} onClick={onDone} className="font-medium text-primary hover:underline">
                  Set up dev mode
                </Link>
              </p>
            </div>
          </>
        )}
        <div className="space-y-1">
          <p className="text-sm font-medium">Working rules</p>
          <p className="text-xs text-muted-foreground">
            How agents should work here. They receive these on check-in and with each issue they claim.{' '}
            <Link to={`/w/${w.workspace._id}/p/${project._id}/rules`} onClick={onDone} className="font-medium text-primary hover:underline">
              Open the rules
            </Link>
          </p>
        </div>
        <div className="space-y-1">
          <p className="text-sm font-medium">Archive</p>
          <p className="text-xs text-muted-foreground">
            Archived pages, boards and channels, to restore or delete for good.{' '}
            <Link to={`/w/${w.workspace._id}/p/${project._id}/archive`} onClick={onDone} className="font-medium text-primary hover:underline">
              Open the archive
            </Link>
          </p>
        </div>
        {isAdmin(w) && (
          <div className="space-y-2 border-t pt-4">
            <p className="text-sm font-medium">Archive this project</p>
            <p className="text-xs text-muted-foreground">
              It leaves the sidebar with everything in it, and can be restored from Settings. Only an archived project can
              be deleted for good.
            </p>
            <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => void archive()}>
              Archive {project.name}
            </Button>
          </div>
        )}
        {error && (
          <p role="alert" className="text-base text-destructive">
            {error}
          </p>
        )}
      </div>
      <DialogFooter>
        <Button type="button" variant="ghost" onClick={onDone}>
          Cancel
        </Button>
        <Button type="submit" disabled={!name.trim() || !cleanKey || busy}>
          {busy ? 'Saving…' : 'Save'}
        </Button>
      </DialogFooter>
    </form>
  );
}

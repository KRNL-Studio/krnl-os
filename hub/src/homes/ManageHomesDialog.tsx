import { useState } from 'react';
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
import { ConfirmDialog } from '@/components/ConfirmDialog';
import type { HomeEnv } from './connection';
import { switchHome, useHomeList } from './context';
import { HostBadge, StatusDot } from './HomeBadge';
import type { HomeRegistry } from './registry';
import { forgetHomeData, homeKeyPrefix } from './scope';
import { forgetStagedExports } from '@/export/staging';
import type { HomeStatus } from './status';
import { AUTH_LABEL, isRemote, type WorkspaceHome } from './types';

type Props = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  registry: HomeRegistry;
  env: HomeEnv;
  statuses: Record<string, HomeStatus>;
};

/** Every home, to rename or remove. The Local home is this machine's own and stays. */
export function ManageHomesDialog({ open, onOpenChange, registry, env, statuses }: Props) {
  const homes = useHomeList(registry);
  const [editing, setEditing] = useState<{ id: string; name: string } | null>(null);
  const [removing, setRemoving] = useState<WorkspaceHome | null>(null);
  const [error, setError] = useState<string | null>(null);

  const saveName = () => {
    if (!editing) return;
    try {
      registry.rename(editing.id, editing.name);
      setEditing(null);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'The name could not be changed.');
    }
  };

  const remove = async (home: WorkspaceHome) => {
    // The secret goes first: a home left in the list can be removed again, a token left in the keychain cannot be found.
    if (home.authRef) await env.vault.forget(home);
    if (registry.active().id === home.id) switchHome(registry, 'local');
    registry.remove(home.id);
    // What this device kept for it (unsent board changes, drafts, staged exports) goes too: no other home may
    // send it, and none of it is shown again.
    forgetHomeData(home.id);
    await forgetStagedExports(homeKeyPrefix(home.id));
  };

  return (
    <>
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>Homes</DialogTitle>
            <DialogDescription>
              Where your workspaces live. Removing a remote home forgets its address and token here; its server and data
              are not touched.
            </DialogDescription>
          </DialogHeader>
          <ul className="my-4 divide-y divide-border rounded-lg border border-border" aria-label="Homes">
            {homes.map((home) => (
              <li key={home.id} className="flex items-center gap-3 px-3 py-2.5" data-home={home.id}>
                <StatusDot status={statuses[home.id] ?? 'checking'} />
                <div className="min-w-0 flex-1">
                  {editing?.id === home.id ? (
                    <form
                      className="flex items-center gap-2"
                      onSubmit={(e) => {
                        e.preventDefault();
                        saveName();
                      }}
                    >
                      <Input
                        aria-label={`New name for ${home.name}`}
                        value={editing.name}
                        maxLength={60}
                        autoFocus
                        onChange={(e) => setEditing({ id: home.id, name: e.target.value })}
                        className="h-7"
                      />
                      <Button type="submit" size="sm" disabled={!editing.name.trim()}>
                        Save
                      </Button>
                      <Button type="button" size="sm" variant="ghost" onClick={() => setEditing(null)}>
                        Cancel
                      </Button>
                    </form>
                  ) : (
                    <>
                      <div className="flex items-center gap-2">
                        <span className="truncate text-base font-medium">{home.name}</span>
                        <HostBadge hostType={home.hostType} />
                      </div>
                      <div className="truncate font-mono text-xs text-muted-foreground">
                        {isRemote(home) ? `${home.endpointUrl} · ${AUTH_LABEL[home.authMode]}` : 'This device'}
                      </div>
                    </>
                  )}
                </div>
                {isRemote(home) && editing?.id !== home.id && (
                  <div className="flex shrink-0 gap-1">
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      onClick={() => setEditing({ id: home.id, name: home.name })}
                    >
                      Rename
                    </Button>
                    <Button type="button" size="sm" variant="ghost" onClick={() => setRemoving(home)}>
                      Remove
                    </Button>
                  </div>
                )}
              </li>
            ))}
          </ul>
          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>
              Done
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <ConfirmDialog
        open={!!removing}
        onOpenChange={(o) => !o && setRemoving(null)}
        title={removing ? `Remove ${removing.name}?` : 'Remove home?'}
        description="This forgets the server's address and its saved token on this device. The server and its workspaces stay as they are, and you can add it again."
        confirmLabel="Remove"
        destructive
        onConfirm={() => (removing ? remove(removing) : undefined)}
      />
    </>
  );
}

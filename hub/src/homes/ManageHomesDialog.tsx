import { useEffect, useState } from 'react';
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
import { homeLabel, HostBadge, StatusDot } from './HomeBadge';
import type { HomeRegistry } from './registry';
import { forgetHomeData, homeKeyPrefix, markHomeRemoved } from './scope';
import { removeLine } from './removeLine';
import { signOutHome } from './signOut';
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
  const [removing, setRemoving] = useState<{ home: WorkspaceHome; description: string; open: boolean } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const removingHome = removing?.home;

  useEffect(() => {
    if (!removingHome) return;
    const prefix = homeKeyPrefix(removingHome.id);
    const refresh = (e: StorageEvent) => {
      if (e.key !== null && !e.key.startsWith(prefix)) return;
      setRemoving((current) =>
        current?.home.id === removingHome.id ? { ...current, description: removeLine(current.home) } : current,
      );
    };
    window.addEventListener('storage', refresh);
    return () => window.removeEventListener('storage', refresh);
  }, [removingHome]);
  // The dialog stays mounted while closed, so a rename left open, or its error, would greet the next opening.
  const [shown, setShown] = useState(open);
  if (shown !== open) {
    setShown(open);
    if (open) {
      setEditing(null);
      setError(null);
    }
  }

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

  const remove = async ({ home, description }: { home: WorkspaceHome; description: string }) => {
    if (!registry.get(home.id)) throw new Error('This home is gone.');
    const undoMark = markHomeRemoved(home.id);
    try {
      const latest = removeLine(home);
      if (latest !== description) {
        setRemoving((current) => (current?.home.id === home.id ? { ...current, description: latest } : current));
        throw new Error('Unsaved changes for this home changed. Review the updated details and confirm again.');
      }
      // Keep the home in the list while any clean-up can still fail and be retried.
      await forgetStagedExports(homeKeyPrefix(home.id));
      forgetHomeData(home.id);
      if (home.authRef) await env.vault.forget(home);
      if (registry.active().id === home.id) switchHome(registry, 'local');
      registry.remove(home.id);
    } catch (error) {
      // Never clear the removal marker if the home is already gone.
      if (registry.get(home.id) && !(error instanceof Error && error.message === 'This home is gone.')) {
        try {
          undoMark();
        } catch {
          /* storage blocked */
        }
      }
      throw error;
    }
  };

  return (
    <>
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent data-guard size="md">
          <DialogHeader>
            <DialogTitle>Homes</DialogTitle>
            <DialogDescription>Removing a home forgets it here. Its server and workspaces stay.</DialogDescription>
          </DialogHeader>
          {/* Rows straight on the dialog, no card round them (spec 1.2): a hover fill, and the actions on hover. */}
          <ul className="-mx-2 my-2 grid" aria-label="Homes">
            {homes.map((home) => (
              <li
                key={home.id}
                data-home={home.id}
                className="group/home flex min-h-13 items-center gap-3 rounded-md px-2 py-2 transition-colors hover:bg-fill-hover hover:duration-0 max-md:flex-wrap max-md:gap-y-0"
              >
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
                        onKeyDown={(e) => {
                          if (e.key === 'Escape') {
                            e.stopPropagation();
                            setEditing(null);
                          }
                        }}
                      />
                      <Button requiresServer={false} type="submit" size="sm" variant="primary" disabled={!editing.name.trim()}>
                        Save
                      </Button>
                      <Button type="button" size="sm" variant="ghost" onClick={() => setEditing(null)}>
                        Cancel
                      </Button>
                    </form>
                  ) : (
                    <>
                      <div className="flex items-center gap-2">
                        <span className="truncate text-sm font-medium text-foreground">{homeLabel(home)}</span>
                        <HostBadge hostType={home.hostType} label={homeLabel(home)} />
                      </div>
                      <div className="truncate text-xs text-subtle-foreground group-hover/home:text-muted-foreground">
                        {isRemote(home) ? (
                          <>
                            <span className="font-mono">{home.endpointUrl}</span> · {AUTH_LABEL[home.authMode]}
                          </>
                        ) : (
                          // Not a second name for it: what sets it apart from the homes below.
                          'Works without a network'
                        )}
                      </div>
                    </>
                  )}
                </div>
                {isRemote(home) && editing?.id !== home.id && (
                  <div className="flex shrink-0 gap-1 opacity-0 transition-opacity group-focus-within/home:opacity-100 group-hover/home:opacity-100 group-hover/home:duration-0 pointer-coarse:opacity-100 max-md:basis-full max-md:pl-3 max-md:opacity-100">
                    {home.authMode === 'workos' && (
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        onClick={async () => {
                          try {
                            await signOutHome({ registry, env }, home);
                            onOpenChange(false);
                          } catch {
                            setError('Could not sign out. Try again.');
                          }
                        }}
                      >
                        Sign out
                      </Button>
                    )}
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      onClick={() => setEditing({ id: home.id, name: home.name })}
                    >
                      Rename
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      onClick={() => setRemoving({ home, description: removeLine(home), open: true })}
                    >
                      Remove
                    </Button>
                  </div>
                )}
              </li>
            ))}
          </ul>
          {error && (
            <p role="alert" className="text-sm text-danger-fg">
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
      {/* It keeps its words while it fades out. */}
      {removing && (
        <ConfirmDialog
          requiresServer={false}
          open={removing.open}
          onOpenChange={(open) => !open && setRemoving((r) => r && { ...r, open })}
          title={`Remove ${removing.home.name}?`}
          description={removing.description}
          confirmLabel="Remove"
          destructive
          onConfirm={() => remove(removing)}
        />
      )}
    </>
  );
}

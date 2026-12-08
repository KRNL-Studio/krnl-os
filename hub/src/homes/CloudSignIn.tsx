import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { addCloudHomes, cloudAccess, openable, type CloudAccount } from './cloud';
import type { HomeEnv } from './connection';
import type { HomeRegistry } from './registry';
import type { WorkspaceHome } from './types';

/** Whether this app can sign in to KRNL Cloud: null while it is asked. An app without the commands says no.
 *  Only this device is asked, never KRNL Cloud: a button should not wait on the network to show. */
function useCloudAvailable(env: HomeEnv): boolean | null {
  const [available, setAvailable] = useState<boolean | null>(env.bridge ? null : false);
  useEffect(() => {
    if (!env.bridge) return;
    let live = true;
    cloudAccess(env.bridge)
      .account({ list: false })
      .then((a) => live && setAvailable(a !== 'unavailable'))
      .catch(() => live && setAvailable(true));
    return () => {
      live = false;
    };
  }, [env.bridge]);
  return available;
}

type Props = {
  registry: HomeRegistry;
  env: HomeEnv;
  /** After the sign-in, with the homes it added (none when every workspace was listed already). */
  onSignedIn?: (account: CloudAccount, added: WorkspaceHome[]) => void;
  label?: string;
  variant?: 'primary' | 'secondary';
  className?: string;
};

/**
 * "Sign in to KRNL Cloud": opens the system browser, waits for it to come back, then keeps each of the account's
 * running workspaces as a Cloud home. Renders nothing in an app that cannot sign in to KRNL Cloud.
 */
export function CloudSignIn({
  registry,
  env,
  onSignedIn,
  label = 'Sign in to KRNL Cloud',
  variant = 'secondary',
  className,
}: Props) {
  const available = useCloudAvailable(env);
  const [waiting, setWaiting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const live = useRef(true);
  useEffect(
    () => () => {
      live.current = false;
    },
    [],
  );
  if (!available) return null;
  const cloud = cloudAccess(env.bridge);

  const signIn = async () => {
    setWaiting(true);
    setError(null);
    setNote(null);
    try {
      const account = await cloud.signIn();
      const { added, error } = await addCloudHomes(account, registry, env.vault);
      if (!live.current) return;
      if (error) setError(error);
      else if (!account.workspaces.some(openable))
        setNote(
          `Signed in as ${account.email}. No workspace on KRNL Cloud is running yet. Create one on the dashboard.`,
        );
      onSignedIn?.(account, added);
    } catch (e) {
      if (live.current) setError(e instanceof Error ? e.message : 'The sign-in did not finish.');
    } finally {
      if (live.current) setWaiting(false);
    }
  };

  return (
    <div className={className} data-testid="cloud-sign-in">
      {waiting ? (
        <div className="flex items-center gap-2">
          <p className="flex-1 text-sm text-muted-foreground" role="status">
            Finish signing in in your browser…
          </p>
          <Button type="button" variant="ghost" size="sm" onClick={() => void cloud.cancel().catch(() => {})}>
            Cancel
          </Button>
        </div>
      ) : (
        <Button type="button" variant={variant} className="w-full" onClick={() => void signIn()}>
          {label}
        </Button>
      )}
      {error && (
        <p role="alert" className="mt-2 text-sm text-destructive">
          {error}
        </p>
      )}
      {note && (
        <p role="status" className="mt-2 text-sm text-muted-foreground">
          {note}
        </p>
      )}
    </div>
  );
}

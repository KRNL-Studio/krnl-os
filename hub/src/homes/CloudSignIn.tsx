import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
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
  /** Secondary, as a sign-in provider is (spec 7, Sign-in and join); primary only where it is the screen's one action. */
  variant?: 'primary' | 'secondary';
  /** `lg` on the screens around the app (first run), `sm` inside a settings row, `default` in a dialog. */
  size?: 'sm' | 'default' | 'lg';
  /** Full width (first run, a dialog) or as wide as its label (a settings row). */
  block?: boolean;
  className?: string;
};

/**
 * "Sign in to KRNL Cloud": opens the system browser, waits for it to come back, then keeps each of the account's
 * running workspaces as a Cloud home. While the browser has it, the button says so and Cancel ends the wait.
 * Renders nothing in an app that cannot sign in to KRNL Cloud.
 */
export function CloudSignIn({
  registry,
  env,
  onSignedIn,
  label = 'Sign in to KRNL Cloud',
  variant = 'secondary',
  size = 'default',
  block = true,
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
        setNote(`Signed in as ${account.email}. No workspace on KRNL Cloud is running yet`);
      onSignedIn?.(account, added);
    } catch (e) {
      if (live.current) setError(e instanceof Error ? e.message : 'The sign-in did not finish.');
    } finally {
      if (live.current) setWaiting(false);
    }
  };

  return (
    <div className={cn('grid gap-2', !block && 'justify-items-end max-md:justify-items-stretch', className)} data-testid="cloud-sign-in">
      {waiting ? (
        // The same footprint as the button, so nothing jumps while the browser has the sign-in.
        <div className={cn('flex items-center gap-2', block && 'w-full')}>
          <p className="min-w-0 flex-1 truncate text-sm text-muted-foreground" role="status">
            Finish signing in in your browser
          </p>
          <Button type="button" variant="ghost" size={size === 'lg' ? 'default' : 'sm'} onClick={() => void cloud.cancel().catch(() => {})}>
            Cancel
          </Button>
        </div>
      ) : (
        <Button type="button" variant={variant} size={size} className={cn(block && 'w-full')} onClick={() => void signIn()}>
          {label}
        </Button>
      )}
      {error && (
        <p role="alert" className="text-xs text-danger-fg">
          {error}
        </p>
      )}
      {note && (
        <p role="status" className="text-xs text-muted-foreground">
          {note}
        </p>
      )}
    </div>
  );
}

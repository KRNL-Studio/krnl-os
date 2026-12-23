import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { addCloudHomes, cloudAccess, openable, type CloudAccount, type CloudWorkspace } from './cloud';
import type { HomeEnv } from './connection';
import type { HomeRegistry } from './registry';
import type { WorkspaceHome } from './types';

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
 * running workspaces as a Cloud home. Renders nothing in an app that cannot sign in to KRNL Cloud. It asks KRNL
 * Cloud nothing until it is pressed: it is shown for a home already on KRNL Cloud, and in the add dialog once the
 * person has chosen KRNL Cloud and its dashboard answered.
 */
export function CloudSignIn({
  registry,
  env,
  onSignedIn,
  label = 'Sign in to KRNL Cloud',
  variant = 'secondary',
  className,
}: Props) {
  const sign = useCloudSignIn({ registry, env, onSignedIn });
  if (!sign.available) return null;
  const empty = sign.listed && sign.account && !sign.account.error && !sign.account.workspaces.length;
  return (
    <div data-guard className={className} data-testid="cloud-sign-in">
      {sign.waiting ? (
        <div className="flex items-center gap-2">
          <p className="flex-1 text-sm text-muted-foreground" role="status">
            Finish signing in in your browser…
          </p>
          <Button type="button" variant="ghost" size="sm" onClick={sign.cancel}>
            Cancel
          </Button>
        </div>
      ) : sign.account ? (
        <div className="grid gap-3 text-sm">
          <div className="flex flex-wrap items-center justify-between gap-1">
            <span className="break-all">Signed in as {sign.account.email}</span>
            <Button type="button" size="sm" variant="ghost" disabled={sign.checking} onClick={sign.start}>
              Use another account
            </Button>
          </div>
          <div role="status" className="grid gap-1 wrap-anywhere text-muted-foreground">
            {sign.account.error ? (
              <p>{sign.account.error}</p>
            ) : empty ? (
              <p>You have no workspace on KRNL Cloud yet.</p>
            ) : (
              sign.account.workspaces.filter((w) => !openable(w)).map((w) => <p key={w.id}>{workspaceNote(w)}</p>)
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" onClick={sign.dashboard}>
              {empty ? 'Create one on the dashboard' : 'Open the dashboard'}
            </Button>
            <Button type="button" variant="secondary" disabled={sign.checking} onClick={sign.check}>
              Check again
            </Button>
          </div>
        </div>
      ) : (
        <Button type="button" variant={variant} className="w-full" onClick={sign.start}>
          {label}
        </Button>
      )}
      {sign.error && (
        <p role="alert" className="mt-2 text-sm text-danger-fg">
          {sign.error}
        </p>
      )}
    </div>
  );
}

function workspaceNote({ display_name: name, status }: CloudWorkspace) {
  switch (status) {
    case 'provisioning':
      return `Your workspace ${name} is still being set up. This usually takes a few minutes.`;
    case 'pending_checkout':
      return `${name} is waiting for payment.`;
    case 'reservation_expired':
      return `The reservation for ${name} has expired.`;
    case 'suspended':
      return `${name} is suspended.`;
    case 'needs_attention':
      return `${name} needs attention. Check the dashboard for details.`;
    case 'deleting':
      return `${name} is being deleted.`;
    case 'deleted':
      return `${name} has been deleted.`;
    default:
      return `${name} cannot be opened yet.`;
  }
}

/** The sign-in without its look, for a page that shows it its own way. */
function useCloudSignIn({ registry, env, onSignedIn }: Pick<Props, 'registry' | 'env' | 'onSignedIn'>) {
  const [available, setAvailable] = useState(false);
  const [listed, setListed] = useState(false);
  const [waiting, setWaiting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [account, setAccount] = useState<CloudAccount | null>(null);
  const [checking, setChecking] = useState(false);
  const live = useRef(true);
  const cloud = cloudAccess(env.bridge);
  // While the browser is out, the native side waits for it. Closing what holds the sign-in (a dialog, a page)
  // calls the wait off, so a sign-in nobody can see no longer adds homes behind the person's back.
  const inBrowser = useRef<(() => Promise<void>) | null>(null);
  useEffect(() => {
    live.current = true;
    // Reopening the dialog can show the saved account without asking the dashboard.
    let cancelled = false;
    void cloudAccess(env.bridge)
      .account({ list: false })
      .then((saved) => {
        if (cancelled || saved === 'unavailable') return;
        setAccount(saved);
        setAvailable(true);
      })
      .catch(() => {
        if (!cancelled) setAvailable(true);
      });
    return () => {
      cancelled = true;
      live.current = false;
      void inBrowser.current?.().catch(() => {});
    };
  }, [env.bridge]);

  const signIn = async (refresh: boolean) => {
    if (refresh) setChecking(true);
    else {
      setWaiting(true);
      inBrowser.current = cloud.cancel;
    }
    setError(null);
    try {
      const current = refresh
        ? await cloud.account()
        : await cloud.signIn().finally(() => {
            inBrowser.current = null;
          });
      if (!live.current) return;
      if (!current || current === 'unavailable') {
        setAccount(null);
        setError('Sign in again to check your workspaces.');
        return;
      }
      setAccount(current);
      setListed(true);
      const { added, error } = await addCloudHomes(current, registry, env.vault);
      if (!live.current) return;
      if (error) setError(error);
      if (current.workspaces.some(openable)) onSignedIn?.(current, added);
    } catch (e) {
      if (live.current) setError(e instanceof Error ? e.message : 'Could not reach KRNL Cloud.');
    } finally {
      if (live.current) {
        setWaiting(false);
        setChecking(false);
      }
    }
  };

  return {
    available,
    listed,
    waiting,
    error,
    account,
    checking,
    dashboard: () => void cloud.open('dashboard').catch(() => setError('Could not open the dashboard.')),
    check: () => void signIn(true),
    start: () => void signIn(false),
    cancel: () => void cloud.cancel().catch(() => {}),
  };
}

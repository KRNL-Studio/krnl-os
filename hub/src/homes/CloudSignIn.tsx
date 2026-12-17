import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { addCloudHomes, cloudAccess, cloudAnswered, cloudAnswers, openable, type CloudAccount } from './cloud';
import type { HomeEnv } from './connection';
import type { NativeBridge } from './native';
import type { HomeRegistry } from './registry';
import type { WorkspaceHome } from './types';

/** Whether KRNL Cloud's dashboard answers from this app (`cloudAnswers`): null while it is asked, false in an app
 *  without the commands, and false when `ask` is false. The question goes to KRNL Cloud over the network, so `ask`
 *  is true only once the person has chosen KRNL Cloud (the add dialog's host). Nothing asks it on its own. */
export function useCloudAnswers(bridge: NativeBridge | null, ask: boolean): boolean | null {
  // The answer that came for this bridge. Asking may start after the page (a host chosen), so nothing is decided
  // until then: a kept answer shows at once, and otherwise it is null while KRNL Cloud is asked.
  const [known, setKnown] = useState<{ bridge: NativeBridge; up: boolean } | null>(null);
  useEffect(() => {
    if (!bridge || !ask) return;
    let live = true;
    void cloudAnswers(bridge).then((up) => live && setKnown({ bridge, up }));
    return () => {
      live = false;
    };
  }, [bridge, ask]);
  if (!bridge || !ask) return false;
  return cloudAnswered(bridge) ?? (known?.bridge === bridge ? known.up : null);
}

/** Whether this app can sign in to KRNL Cloud: null while it is asked. An app without the commands says no.
 *  Only this device is asked (its keychain), never KRNL Cloud. */
export function useCloudCommands(bridge: NativeBridge | null, ask = true): boolean | null {
  // An app keeps its commands while it runs, so the answer is kept: a dialog opened again draws its host row at
  // once, rather than a moment after the rest of the form.
  const [available, setAvailable] = useState<boolean | null>(() =>
    bridge && ask ? (commandsKnown.get(bridge) ?? null) : false,
  );
  useEffect(() => {
    if (!bridge || !ask) return;
    let live = true;
    const keep = (has: boolean) => {
      commandsKnown.set(bridge, has);
      if (live) setAvailable(has);
    };
    cloudAccess(bridge)
      .account({ list: false })
      .then((a) => keep(a !== 'unavailable'))
      .catch(() => keep(true));
    return () => {
      live = false;
    };
  }, [bridge, ask]);
  return available;
}

const commandsKnown = new WeakMap<NativeBridge, boolean>();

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
  return (
    <div className={className} data-testid="cloud-sign-in">
      {sign.waiting ? (
        <div className="flex items-center gap-2">
          <p className="flex-1 text-sm text-muted-foreground" role="status">
            Finish signing in in your browser…
          </p>
          <Button type="button" variant="ghost" size="sm" onClick={sign.cancel}>
            Cancel
          </Button>
        </div>
      ) : (
        <Button type="button" variant={variant} className="w-full" onClick={sign.start}>
          {label}
        </Button>
      )}
      <CloudSignInMessages sign={sign} className="mt-2" />
    </div>
  );
}

export type CloudSignInState = ReturnType<typeof useCloudSignIn>;

/** The sign-in without its look, for a page that shows it its own way. */
export function useCloudSignIn({ registry, env, onSignedIn }: Pick<Props, 'registry' | 'env' | 'onSignedIn'>) {
  const commands = useCloudCommands(env.bridge);
  const [waiting, setWaiting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const live = useRef(true);
  const cloud = cloudAccess(env.bridge);
  // While the browser is out, the native side waits for it. Closing what holds the sign-in (a dialog, a page)
  // calls the wait off, so a sign-in nobody can see no longer adds homes behind the person's back.
  const inBrowser = useRef<(() => Promise<void>) | null>(null);
  useEffect(
    () => () => {
      live.current = false;
      void inBrowser.current?.().catch(() => {});
    },
    [],
  );

  const signIn = async () => {
    setWaiting(true);
    setError(null);
    setNote(null);
    inBrowser.current = cloud.cancel;
    try {
      const account = await cloud.signIn().finally(() => {
        inBrowser.current = null;
      });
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

  return {
    available: !!commands,
    waiting,
    error,
    note,
    start: () => void signIn(),
    cancel: () => void cloud.cancel().catch(() => {}),
  };
}

/** What a sign-in came back with: why it failed, or that the account has nothing running yet. */
export function CloudSignInMessages({ sign, className }: { sign: CloudSignInState; className?: string }) {
  return (
    <>
      {sign.error && (
        <p role="alert" className={cn('text-sm text-danger-fg', className)}>
          {sign.error}
        </p>
      )}
      {sign.note && (
        <p role="status" className={cn('text-sm text-muted-foreground', className)}>
          {sign.note}
        </p>
      )}
    </>
  );
}

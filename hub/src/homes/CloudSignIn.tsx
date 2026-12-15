import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { addCloudHomes, cloudAccess, cloudAnswers, openable, type CloudAccount } from './cloud';
import type { HomeEnv } from './connection';
import type { NativeBridge } from './native';
import type { HomeRegistry } from './registry';
import type { WorkspaceHome } from './types';

/** Whether KRNL Cloud's dashboard answers from this app (`cloudAnswers`): null while it is asked, false in an app
 *  without the commands, and false when `ask` is false. */
export function useCloudAnswers(bridge: NativeBridge | null, ask = true): boolean | null {
  const [answers, setAnswers] = useState<boolean | null>(bridge && ask ? null : false);
  useEffect(() => {
    if (!bridge || !ask) return;
    let live = true;
    void cloudAnswers(bridge).then((up) => live && setAnswers(up));
    return () => {
      live = false;
    };
  }, [bridge, ask]);
  return answers;
}

/** Whether this app can sign in to KRNL Cloud: null while it is asked. An app without the commands says no.
 *  Only this device is asked, never KRNL Cloud, for a home that is already on KRNL Cloud and needs the sign-in. */
function useCloudCommands(bridge: NativeBridge | null, ask: boolean): boolean | null {
  const [available, setAvailable] = useState<boolean | null>(bridge && ask ? null : false);
  useEffect(() => {
    if (!bridge || !ask) return;
    let live = true;
    cloudAccess(bridge)
      .account({ list: false })
      .then((a) => live && setAvailable(a !== 'unavailable'))
      .catch(() => live && setAvailable(true));
    return () => {
      live = false;
    };
  }, [bridge, ask]);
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
  /** For a home already on KRNL Cloud that needs the sign-in: show it without asking the dashboard first. Anywhere
   *  else the sign-in is an offer, shown only once the dashboard answers. */
  forCloudHome?: boolean;
};

/**
 * "Sign in to KRNL Cloud": opens the system browser, waits for it to come back, then keeps each of the account's
 * running workspaces as a Cloud home. Renders nothing in an app that cannot sign in to KRNL Cloud, and, as an
 * offer, nothing while KRNL Cloud's dashboard does not answer.
 */
export function CloudSignIn({
  registry,
  env,
  onSignedIn,
  label = 'Sign in to KRNL Cloud',
  variant = 'secondary',
  className,
  forCloudHome = false,
}: Props) {
  const commands = useCloudCommands(env.bridge, forCloudHome);
  const answers = useCloudAnswers(env.bridge, !forCloudHome);
  const available = forCloudHome ? commands : answers;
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

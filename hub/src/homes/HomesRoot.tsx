/* The app, opened on one home. HomesRoot makes the backend client for the open home and closes it when
   another opens, and remounts everything below it, keyed by the home: a new client, a new router, new
   presence. So no query, socket, channel, optimistic value or component state from one home is ever shown
   in another. With only the Local home, the tree is the one the app always had. */
import { useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from 'react';
import { ConvexProviderWithAuth } from '../backend/react';
import type { ConvexReactClient } from '../backend/client';
import { ConvexProviderWithAuthKit } from '../ConvexProviderWithAuthKit';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Logo } from '@/shell/Logo';
import { setActiveHomeClient } from './active';
import { clientFor, homesEnabled, pageHomes, remoteAuth, type HomeEnv, type RemoteAuth } from './connection';
import { HomesContext, switchHome, useActiveHome } from './context';
import { HostBadge } from './HomeBadge';
import { LOCAL_HOME, type HomeRegistry } from './registry';
import { LOCAL_HOME_ID, isRemote, type WorkspaceHome } from './types';

type UseLocalAuth = Parameters<typeof ConvexProviderWithAuthKit>[0]['useAuth'];

type Props = {
  children: ReactNode;
  /** The Local home's sign-in: the app's own `useAuth`. */
  useLocalAuth: UseLocalAuth;
  registry?: HomeRegistry;
  env?: HomeEnv;
};

export function HomesRoot({ children, useLocalAuth, registry: givenRegistry, env: givenEnv }: Props) {
  const [{ registry, env }] = useState(() => {
    const page = givenRegistry && givenEnv ? null : pageHomes();
    return { registry: givenRegistry ?? page!.registry, env: givenEnv ?? page!.env };
  });
  const active = useActiveHome(registry);
  // A build without homes (the hosted web app) always opens Local, whatever storage says.
  const home = homesEnabled() ? active : LOCAL_HOME;
  // A rename keeps the connection; another address, sign-in or home makes a new one.
  const connection = `${home.id}|${home.endpointUrl}|${home.authMode}|${home.authRef ?? ''}`;
  const client = useMemo(() => clientFor(home, env), [connection]); // eslint-disable-line react-hooks/exhaustive-deps -- `connection` names what the client depends on
  useEffect(() => {
    setActiveHomeClient(client);
    return () => {
      setActiveHomeClient(null);
      void client.close();
    };
  }, [client]);
  const value = useMemo(() => ({ registry, env, home, client }), [registry, env, home, client]);

  return (
    <HomesContext.Provider value={value}>
      {isRemote(home) ? (
        <RemoteHome key={connection} home={home} client={client} env={env} registry={registry}>
          {children}
        </RemoteHome>
      ) : (
        <ConvexProviderWithAuthKit key={connection} client={client} useAuth={useLocalAuth}>
          {children}
        </ConvexProviderWithAuthKit>
      )}
    </HomesContext.Provider>
  );
}

function RemoteHome({
  home,
  client,
  env,
  registry,
  children,
}: {
  home: WorkspaceHome;
  client: ConvexReactClient;
  env: HomeEnv;
  registry: HomeRegistry;
  children: ReactNode;
}) {
  const auth = useMemo(() => remoteAuth(home, env), [client]); // eslint-disable-line react-hooks/exhaustive-deps -- one sign-in per connection
  const state = useSyncExternalStore(auth.subscribe, auth.get, auth.get);
  useEffect(() => void auth.check(), [auth]);
  // One hook per connection, as ConvexProviderWithAuth needs a stable one.
  const useHomeAuth = useMemo(
    () =>
      function useHomeAuth() {
        const s = useSyncExternalStore(auth.subscribe, auth.get, auth.get);
        return useMemo(
          () => ({
            isLoading: s.status === 'checking',
            isAuthenticated: s.status === 'ready',
            fetchAccessToken: auth.fetchAccessToken,
          }),
          [s],
        );
      },
    [auth],
  );
  if (state.status !== 'ready') return <HomeGate home={home} auth={auth} env={env} registry={registry} />;
  return (
    <ConvexProviderWithAuth client={client} useAuth={useHomeAuth}>
      {children}
    </ConvexProviderWithAuth>
  );
}

/** A remote home this page cannot use yet: no token kept, no session, or a sign-in not offered here. */
export function HomeGate({
  home,
  auth,
  env,
  registry,
}: {
  home: WorkspaceHome;
  auth: RemoteAuth;
  env: HomeEnv;
  registry: HomeRegistry;
}) {
  const state = useSyncExternalStore(auth.subscribe, auth.get, auth.get);
  const [token, setToken] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const saveToken = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await env.vault.save(home, token);
      const next = await auth.check();
      if (next.status !== 'ready') setError('The token was not kept. Try again.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'The token was not kept.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex min-h-dvh flex-col bg-sidebar md:p-2">
      <main
        className="relative flex flex-1 flex-col items-center justify-center bg-background px-4 py-16 md:rounded-xl md:shadow-panel"
        data-home-gate={state.status}
      >
        <div className="w-full max-w-sm text-center">
          <Logo className="mx-auto mb-6 size-11" />
          <h1 className="flex items-center justify-center gap-2 text-2xl leading-tight font-semibold tracking-[-0.035em]">
            {home.name} <HostBadge hostType={home.hostType} />
          </h1>
          <p className="mt-1 font-mono text-xs text-muted-foreground">{home.endpointUrl}</p>
          {state.status === 'checking' && (
            <p className="mt-6 text-base text-muted-foreground" role="status">
              Connecting…
            </p>
          )}
          {state.status === 'needs-token' && (
            <form className="mt-7 grid gap-2 text-left" onSubmit={saveToken}>
              <Label htmlFor="gate-token">Bearer token</Label>
              <Input
                id="gate-token"
                type="password"
                value={token}
                onChange={(e) => setToken(e.target.value)}
                autoComplete="off"
                spellCheck={false}
                className="font-mono"
              />
              <p className="text-sm text-muted-foreground">
                {env.vault.kind === 'keychain'
                  ? 'This home has no token saved on this device.'
                  : 'Tokens are kept in memory only, so a reload asks again.'}
              </p>
              {error && (
                <p role="alert" className="text-sm text-destructive">
                  {error}
                </p>
              )}
              <Button type="submit" disabled={busy || !token.trim()}>
                {busy ? 'Connecting…' : 'Connect'}
              </Button>
            </form>
          )}
          {state.status === 'signed-out' && (
            <div className="mt-7 grid gap-2">
              <p className="text-base text-muted-foreground">Sign in to this home in a new tab, then come back here.</p>
              <Button type="button" onClick={() => window.open(state.signInUrl, '_blank', 'noopener,noreferrer')}>
                Sign in
              </Button>
              <Button type="button" variant="outline" onClick={() => void auth.check()}>
                I have signed in
              </Button>
            </div>
          )}
          {state.status === 'unsupported' && <p className="mt-6 text-base text-muted-foreground">{state.message}</p>}
          <Button type="button" variant="ghost" className="mt-6" onClick={() => switchHome(registry, LOCAL_HOME_ID)}>
            Back to Local
          </Button>
        </div>
      </main>
    </div>
  );
}

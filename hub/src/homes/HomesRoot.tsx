/* The app, opened on one home. HomesRoot makes the backend client for the open home and closes it when
   another opens, and remounts everything below it, keyed by the home: a new client, a new router, new
   presence. So no query, socket, channel, optimistic value or component state from one home is ever shown
   in another. With only the Local home, the tree is the one the app always had.

   The switcher is always in reach: in the sidebar while a workspace is open, and on its own in a corner
   anywhere else (a home's gate, onboarding, an error, an empty home). */
import { Component, useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from 'react';
import { ConvexProviderWithAuth } from '../backend/react';
import type { ConvexReactClient } from '../backend/client';
import { ConvexProviderWithAuthKit } from '../ConvexProviderWithAuthKit';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { AuthFrame, AuthHeading, authLinkClass } from '@/shell/AuthFrame';
import { clearActiveHomeClient, setActiveHomeClient } from './active';
import { clientFor, homesEnabled, pageHomes, remoteAuth, type HomeEnv, type RemoteAuth } from './connection';
import { bindHistory, HomesContext, switchHome, useActiveHome, useSwitcherDocked } from './context';
import { HostBadge } from './HomeBadge';
import { HomeSwitcher } from './HomeSwitcher';
import { CloudSignIn } from './CloudSignIn';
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
  const [{ registry, env, enabled }] = useState(() => {
    const page = givenRegistry && givenEnv ? null : pageHomes();
    const registry = givenRegistry ?? page!.registry;
    const enabled = homesEnabled();
    // Before the router starts, so Back never hands it a path from another home.
    if (enabled) bindHistory(registry);
    return { registry, env: givenEnv ?? page!.env, enabled };
  });
  const active = useActiveHome(registry);
  // A page without the desktop app's native side (the hosted web app) always opens Local, whatever storage says.
  const home = enabled ? active : LOCAL_HOME;
  // A rename keeps the connection; another address, sign-in or home makes a new one.
  const connection = `${home.id}|${home.endpointUrl}|${home.authMode}|${home.authRef ?? ''}`;
  const client = useMemo(() => {
    const made = clientFor(home, env);
    // Known at once, before any component below runs an effect: what they keep (drafts, queued board changes)
    // is filed under this home from their first moment (src/homes/active.ts, scope.ts).
    setActiveHomeClient(made);
    return made;
  }, [connection]); // eslint-disable-line react-hooks/exhaustive-deps -- `connection` names what the client depends on
  useEffect(() => {
    setActiveHomeClient(client);
    return () => {
      clearActiveHomeClient(client);
      void client.close();
    };
  }, [client]);
  const value = useMemo(() => ({ registry, env, home, client }), [registry, env, home, client]);

  const app = isRemote(home) ? (
    <RemoteHome key={connection} home={home} client={client} env={env} registry={registry}>
      {children}
    </RemoteHome>
  ) : (
    <ConvexProviderWithAuthKit key={connection} client={client} useAuth={useLocalAuth}>
      {children}
    </ConvexProviderWithAuthKit>
  );
  return (
    <HomesContext.Provider value={value}>
      {enabled ? (
        <>
          <HomeErrorBoundary key={connection} home={home} registry={registry}>
            {app}
          </HomeErrorBoundary>
          <FloatingSwitcher />
        </>
      ) : (
        app
      )}
    </HomesContext.Provider>
  );
}

/** The switcher on its own, wherever the sidebar's is not shown. */
function FloatingSwitcher() {
  const docked = useSwitcherDocked();
  if (docked) return null;
  return (
    <div className="fixed bottom-3 left-3 z-50 w-56 rounded-lg border border-border bg-background p-1 max-md:bottom-4 max-md:left-4">
      <HomeSwitcher floating />
    </div>
  );
}

/** An error that escapes the app inside a home: say so, and keep the way to another home open. */
class HomeErrorBoundary extends Component<
  { home: WorkspaceHome; registry: HomeRegistry; children: ReactNode },
  { error: string | null }
> {
  state = { error: null as string | null };

  static getDerivedStateFromError(error: unknown) {
    return { error: error instanceof Error ? error.message : 'Something went wrong in this home.' };
  }

  render() {
    if (this.state.error === null) return this.props.children;
    const { home, registry } = this.props;
    return (
      <div className="flex min-h-dvh flex-col bg-sidebar md:p-2">
        <main
          className="flex flex-1 flex-col items-center justify-center bg-background px-4 py-16 md:rounded-xl"
          data-home-error={home.id}
        >
          <div className="w-full max-w-sm text-center">
            <h1 className="text-xl font-semibold">{home.name} stopped working</h1>
            <p className="mt-2 text-base text-muted-foreground">{this.state.error}</p>
            <div className="mt-6 flex justify-center gap-2">
              <Button type="button" variant="secondary" onClick={() => this.setState({ error: null })}>
                Try again
              </Button>
              {home.id !== LOCAL_HOME_ID && (
                <Button type="button" variant="ghost" onClick={() => switchHome(registry, LOCAL_HOME_ID)}>
                  Back to Local
                </Button>
              )}
            </div>
          </div>
        </main>
      </div>
    );
  }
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

/** A remote home this page cannot use yet: no token kept, a token the server refused, a server that does not
 *  answer, or a sign-in not offered here. */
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
      if (next.status === 'auth-invalid') setError(next.message);
      else if (next.status !== 'ready') setError('The token was kept, but the server could not be reached.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'The token was not kept.');
    } finally {
      setBusy(false);
    }
  };

  const retry = async () => {
    setBusy(true);
    try {
      await auth.check();
    } finally {
      setBusy(false);
    }
  };

  const asksToken = state.status === 'needs-token' || state.status === 'auth-invalid';

  // The screens around the app share one frame (spec 7, Welcome and first run): the chrome ground with the texture,
  // the mark, a 28/600 title, one muted line, and what the screen asks in the 400 px column.
  return (
    <AuthFrame className="text-center">
      <div data-home-gate={state.status}>
        <AuthHeading
          title={
            <span className="inline-flex items-center gap-2">
              {home.name} <HostBadge hostType={home.hostType} />
            </span>
          }
        >
          <span className="font-mono text-xs text-subtle-foreground">{home.endpointUrl}</span>
        </AuthHeading>
        {state.status === 'checking' && (
          <p className="mt-8 text-base text-muted-foreground" role="status">
            Connecting to {home.name}
          </p>
        )}
        {state.status === 'offline' && (
          <div className="mt-8 grid gap-3">
            <p className="text-base text-muted-foreground" role="status">
              {state.message}
            </p>
            <Button type="button" variant="secondary" size="lg" className="w-full" onClick={() => void retry()} disabled={busy}>
              Try again
            </Button>
          </div>
        )}
        {asksToken && (
          <form className="mt-8 grid gap-2 text-left" onSubmit={saveToken}>
            <Label htmlFor="gate-token">{state.status === 'auth-invalid' ? 'New bearer token' : 'Bearer token'}</Label>
            <Input
              id="gate-token"
              type="password"
              value={token}
              onChange={(e) => setToken(e.target.value)}
              autoComplete="off"
              spellCheck={false}
              className="h-9 font-mono"
            />
            <p className="text-xs text-muted-foreground">
              {state.status === 'auth-invalid'
                ? 'The server no longer accepts the token saved for it. The new one replaces it in your keychain.'
                : 'This home has no token saved on this device.'}
            </p>
            {error && (
              <p role="alert" className="text-sm text-danger-fg">
                {error}
              </p>
            )}
            <Button type="submit" variant="primary" size="lg" className="mt-2 w-full" disabled={busy || !token.trim()}>
              Connect
            </Button>
          </form>
        )}
        {state.status === 'needs-cloud' && (
          <div className="mt-8 grid gap-3">
            <p className="text-base text-muted-foreground" role="status">
              {state.message}
            </p>
            {/* The screen's one action, so it is the primary here (spec 2.4). */}
            <CloudSignIn registry={registry} env={env} variant="primary" size="lg" onSignedIn={() => void retry()} />
          </div>
        )}
        {state.status === 'unsupported' && <p className="mt-8 text-base text-muted-foreground">{state.message}</p>}
        {/* .auth-links: on a phone each link keeps a 44 px target (mobile.css). */}
        <p className="auth-links mt-8 flex items-center justify-center">
          <Button type="button" variant="link" size="sm" className={authLinkClass} onClick={() => switchHome(registry, LOCAL_HOME_ID)}>
            Back to Local
          </Button>
        </p>
      </div>
    </AuthFrame>
  );
}

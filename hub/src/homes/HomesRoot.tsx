/* The app, opened on one home. HomesRoot makes the backend client for the open home and closes it when
   another opens, and remounts everything below it, keyed by the home: a new client, a new router, new
   presence. So no query, socket, channel, optimistic value or component state from one home is ever shown
   in another. With only the Local home, the tree is the one the app always had.

   The switcher is always in reach: in the sidebar while a workspace is open, and on its own in a corner
   anywhere else (a home's gate, onboarding, an error, an empty home). */
import { Component, Suspense, useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from 'react';
import { ConvexProviderWithAuth } from '../backend/react';
import type { ConvexReactClient } from '../backend/client';
import { ConvexProviderWithAuthKit } from '../ConvexProviderWithAuthKit';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { CloudSignIn } from '@/lib/lazyPages';
import { Logo } from '@/shell/Logo';
import { clearActiveHomeClient, setActiveHomeClient } from './active';
import { clientFor, homesEnabled, pageHomes, remoteAuth, type HomeEnv, type RemoteAuth } from './connection';
import { bindHistory, HomesContext, switchHome, useActiveHome, useSwitcherDocked } from './context';
import { BACK_TO_LOCAL, homeLabel, HostBadge } from './HomeBadge';
import { HomeSwitcher } from './HomeSwitcher';
import { deviceName, signInMessage } from './invite';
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
            <h1 className="type-title">{homeLabel(home)} stopped working</h1>
            <p className="mt-2 text-base text-muted-foreground">{this.state.error}</p>
            <div className="mt-6 flex justify-center gap-2">
              <Button type="button" variant="secondary" onClick={() => this.setState({ error: null })}>
                Try again
              </Button>
              {home.id !== LOCAL_HOME_ID && (
                <Button type="button" variant="ghost" onClick={() => switchHome(registry, LOCAL_HOME_ID)}>
                  {BACK_TO_LOCAL}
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
  const useHomeAuth = useMemo(() => {
    // The server refused the token: check it again, which shows the gate that asks for a new one. One function
    // for the connection, so the provider does not sign in again each time the state is set.
    const signedOut = () => void auth.check();
    return function useHomeAuth() {
      const s = useSyncExternalStore(auth.subscribe, auth.get, auth.get);
      return useMemo(
        () => ({
          isLoading: s.status === 'checking',
          isAuthenticated: s.status === 'ready',
          fetchAccessToken: auth.fetchAccessToken,
          signedOut,
        }),
        [s],
      );
    };
  }, [auth]);
  if (state.status !== 'ready') return <HomeGate home={home} auth={auth} env={env} registry={registry} />;
  return (
    <ConvexProviderWithAuth client={client} useAuth={useHomeAuth}>
      {children}
    </ConvexProviderWithAuth>
  );
}

/** A remote home this page cannot use yet: no token kept, a token the server refused, a server that does not
 *  answer, or a browser sign-in that needs renewing. */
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

  const saveSignIn = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      let email = '';
      if (home.authMode === 'workos') email = await env.vault.signIn(home, deviceName());
      else await env.vault.save(home, token);
      const next = await auth.check();
      if (next.status === 'auth-invalid') setError(next.message);
      else if (next.status !== 'ready') setError('Could not connect to this home. Try again.');
      else if (home.authMode === 'workos') toast.success(signInMessage(home.name, email));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save this sign-in.');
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

  return (
    <div className="flex min-h-dvh flex-col bg-sidebar md:p-2">
      <main
        className="relative flex flex-1 flex-col items-center justify-center bg-background px-4 py-16 md:rounded-xl md:shadow-panel"
        data-home-gate={state.status}
        data-guard
      >
        <div className="w-full max-w-sm text-center">
          <Logo className="mx-auto mb-6 size-11" />
          <h1 className="type-display flex items-center justify-center gap-2 leading-tight">
            {homeLabel(home)} <HostBadge hostType={home.hostType} label={homeLabel(home)} />
          </h1>
          <p className="mt-1 font-mono text-xs text-muted-foreground">{home.endpointUrl}</p>
          {state.status === 'checking' && (
            <p className="mt-6 text-base text-muted-foreground" role="status">
              Connecting…
            </p>
          )}
          {state.status === 'offline' && (
            <div className="mt-6 grid gap-3">
              <p className="text-base text-muted-foreground" role="status">
                {state.message}
              </p>
              <Button type="button" variant="secondary" onClick={() => void retry()} disabled={busy}>
                {busy ? 'Connecting…' : 'Try again'}
              </Button>
            </div>
          )}
          {asksToken && (
            <form className="mt-7 grid gap-2 text-left" onSubmit={saveSignIn}>
              <Label htmlFor="gate-token">
                {state.status === 'auth-invalid' ? 'New bearer token' : 'Bearer token'}
              </Label>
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
                {state.status === 'auth-invalid'
                  ? 'The server no longer accepts the token saved for it. Paste the new one; it replaces the old one in your keychain.'
                  : 'This home has no token saved on this device.'}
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
          {state.status === 'needs-cloud' && (
            <div className="mt-6 grid gap-3">
              <p className="text-base text-muted-foreground" role="status">
                {state.message}
              </p>
              <Suspense fallback={null}>
                <CloudSignIn registry={registry} env={env} variant="primary" onSignedIn={() => void retry()} />
              </Suspense>
            </div>
          )}
          {state.status === 'needs-browser' && (
            <form className="mt-6 grid gap-3" onSubmit={saveSignIn}>
              {error && (
                <p role="alert" className="text-sm text-danger-fg">
                  {error}
                </p>
              )}
              <Button type="submit" disabled={busy}>
                {busy ? 'Waiting for your browser' : 'Sign in with your browser'}
              </Button>
              {busy && (
                <Button type="button" variant="ghost" onClick={() => void env.vault.cancelSignIn()}>
                  Cancel
                </Button>
              )}
            </form>
          )}
          <Button type="button" variant="ghost" className="mt-6" onClick={() => switchHome(registry, LOCAL_HOME_ID)}>
            {BACK_TO_LOCAL}
          </Button>
        </div>
      </main>
    </div>
  );
}

import { createRoot } from 'react-dom/client';
import { AuthKitProvider, useAuth } from '@workos-inc/authkit-react';
import { ConvexReactClient } from 'convex/react';
import { BrowserRouter } from 'react-router';
import { ThemeProvider } from '@/lib/theme';
import { ConvexProviderWithAuthKit } from './ConvexProviderWithAuthKit';
import { ErrorBoundary } from './ErrorBoundary';
import { Toaster } from '@/components/ui/sonner';
import { App } from './app/App';

export function boot() {
  // The API is served from this origin (/api); VITE_ATLAS_API_URL points a local build elsewhere.
  const convex = new ConvexReactClient(import.meta.env.VITE_ATLAS_API_URL || '');

  // Without a custom AuthKit domain (VITE_WORKOS_API_HOSTNAME) the browser cannot read WorkOS's
  // session cookie, so the session would end on every reload. Keeping the refresh token in
  // localStorage (devMode) is what lets people stay signed in until that domain is set up.
  const apiHostname = import.meta.env.VITE_WORKOS_API_HOSTNAME || undefined;

  // No <StrictMode>: BlockNote's editor does not support it under React 19.
  createRoot(document.getElementById('root')!).render(
    <ErrorBoundary>
      <ThemeProvider>
        <AuthKitProvider
          clientId={import.meta.env.VITE_WORKOS_CLIENT_ID}
          apiHostname={apiHostname}
          devMode={!apiHostname}
          redirectUri={import.meta.env.VITE_WORKOS_REDIRECT_URI || `${window.location.origin}/callback`}
        >
          <ConvexProviderWithAuthKit client={convex} useAuth={useAuth}>
            <BrowserRouter>
              <App />
              <Toaster position="bottom-right" />
            </BrowserRouter>
          </ConvexProviderWithAuthKit>
        </AuthKitProvider>
      </ThemeProvider>
    </ErrorBoundary>,
  );
}

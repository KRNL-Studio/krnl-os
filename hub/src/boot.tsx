import type { ReactNode } from 'react';
import { useHomeAnswering } from 'convex/react';
import { ServerReason, serverReason } from '@/components/serverAction';
import { useOnline } from '@/shell/OfflineBar';
import { useLocality } from '@/shell/locality';
import { createRoot } from 'react-dom/client';
import { AuthProvider, useAuth } from '@/auth';
import { BrowserRouter } from 'react-router';
import { ThemeProvider } from '@/lib/theme';
import { restoreDesktopPlace } from '@/lib/desktopNavigation';
import { HomesRoot, homesEnabled, pageHomes } from '@/homes';
import { ErrorBoundary } from './ErrorBoundary';
import { AppToaster } from '@/shell/AppToaster';
import { UpdateWindow } from '@/shell/appUpdate';
import { ConfirmHost } from '@/components/ConfirmDialog';
import { TooltipProvider } from '@/components/ui/tooltip';
import { App } from './app/App';

function ServerActions({ children }: { children: ReactNode }) {
  const { answering } = useHomeAnswering();
  const reason = serverReason(useLocality() === 'local', useOnline(), answering);
  return <ServerReason value={reason}>{children}</ServerReason>;
}

export function boot() {
  // Restore this window's last place in its open home.
  restoreDesktopPlace(homesEnabled() ? pageHomes().registry.active().id : undefined);

  // No <StrictMode>: BlockNote's editor does not support it under React 19.
  createRoot(document.getElementById('root')!).render(
    <ErrorBoundary>
      <ThemeProvider>
        <AuthProvider>
          {/* The open home's backend client (src/homes): the Local home's is the page's own origin (/api), or
              VITE_ATLAS_API_URL for a local build pointed elsewhere. Switching homes remounts the router and app. */}
          <HomesRoot useLocalAuth={useAuth}>
            <BrowserRouter>
              {/* One provider for every Hint (spec 3.12), so first run and sign-in pages group theirs too. */}
              <TooltipProvider>
                <ServerActions>
                  <App />
                  <AppToaster />
                  <ConfirmHost />
                </ServerActions>
              </TooltipProvider>
            </BrowserRouter>
          </HomesRoot>
          {/* The app's own, whatever its open home does: it opens over a home that does not answer too. */}
          <UpdateWindow />
        </AuthProvider>
      </ThemeProvider>
    </ErrorBoundary>,
  );
}

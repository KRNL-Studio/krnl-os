import { createRoot } from 'react-dom/client';
import { AuthProvider, useAuth } from '@/auth';
import { BrowserRouter } from 'react-router';
import { ThemeProvider } from '@/lib/theme';
import { restoreDesktopPlace } from '@/lib/desktopNavigation';
import { installDesktopFileOpener } from '@/lib/openFile';
import { HomesRoot, homesEnabled, pageHomes } from '@/homes';
import { ErrorBoundary } from './ErrorBoundary';
import { AppToaster } from '@/shell/AppToaster';
import { ConfirmHost } from '@/components/ConfirmDialog';
import { App } from './app/App';

export function boot() {
  // The window's own home's last place (src/homes): each home keeps its own.
  restoreDesktopPlace(homesEnabled() ? pageHomes().registry.active().id : undefined);
  // The editor's file block opens files with window.open, which the desktop webview drops.
  installDesktopFileOpener();

  // No <StrictMode>: BlockNote's editor does not support it under React 19.
  createRoot(document.getElementById('root')!).render(
    <ErrorBoundary>
      <ThemeProvider>
        <AuthProvider>
          {/* The open home's backend client (src/homes): the Local home's is the page's own origin (/api), or
              VITE_ATLAS_API_URL for a local build pointed elsewhere. Switching homes remounts the router and app. */}
          <HomesRoot useLocalAuth={useAuth}>
            <BrowserRouter>
              <App />
              <AppToaster />
              <ConfirmHost />
            </BrowserRouter>
          </HomesRoot>
        </AuthProvider>
      </ThemeProvider>
    </ErrorBoundary>,
  );
}

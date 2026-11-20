import { createRoot } from 'react-dom/client';
import { AuthProvider, useAuth } from '@/auth';
import { ConvexReactClient } from 'convex/react';
import { BrowserRouter } from 'react-router';
import { ThemeProvider } from '@/lib/theme';
import { restoreDesktopPlace } from '@/lib/desktopNavigation';
import { ConvexProviderWithAuthKit } from './ConvexProviderWithAuthKit';
import { ErrorBoundary } from './ErrorBoundary';
import { AppToaster } from '@/shell/AppToaster';
import { ConfirmHost } from '@/components/ConfirmDialog';
import { App } from './app/App';

export function boot() {
  restoreDesktopPlace();
  // The API is served from this origin (/api); VITE_ATLAS_API_URL points a local build elsewhere.
  const convex = new ConvexReactClient(import.meta.env.VITE_ATLAS_API_URL || '');

  // No <StrictMode>: BlockNote's editor does not support it under React 19.
  createRoot(document.getElementById('root')!).render(
    <ErrorBoundary>
      <ThemeProvider>
        <AuthProvider>
          <ConvexProviderWithAuthKit client={convex} useAuth={useAuth}>
            <BrowserRouter>
              <App />
              <AppToaster />
              <ConfirmHost />
            </BrowserRouter>
          </ConvexProviderWithAuthKit>
        </AuthProvider>
      </ThemeProvider>
    </ErrorBoundary>,
  );
}

import { createRoot } from 'react-dom/client';
import { AuthProvider, useAuth } from '@/auth';
import { ConvexReactClient } from 'convex/react';
import { BrowserRouter } from 'react-router';
import { ThemeProvider } from '@/lib/theme';
import { ConvexProviderWithAuthKit } from './ConvexProviderWithAuthKit';
import { ErrorBoundary } from './ErrorBoundary';
import { Toaster } from '@/components/ui/sonner';
import { App } from './app/App';
import { startDevmode } from '@krnl/devmode/loader';

export function boot() {
  // KRNL OS is one of its own dev mode sites. The loader is the package's, from source, and does nothing until
  // someone opens dev mode; `origin` is this one, so a preview or local build checks its own copy of the overlay.
  const devmodeSite = import.meta.env.VITE_KRNL_DEVMODE_SITE;
  if (devmodeSite) startDevmode({ site: devmodeSite, origin: window.location.origin });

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
              <Toaster position="bottom-right" />
            </BrowserRouter>
          </ConvexProviderWithAuthKit>
        </AuthProvider>
      </ThemeProvider>
    </ErrorBoundary>,
  );
}

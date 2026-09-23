import { createRoot } from 'react-dom/client';
import { AuthKitProvider, useAuth } from '@workos-inc/authkit-react';
import { ConvexReactClient } from 'convex/react';
import { BrowserRouter } from 'react-router';
import { ThemeProvider } from '@/lib/theme';
import { ConvexProviderWithAuthKit } from './ConvexProviderWithAuthKit';
import { ErrorBoundary } from './ErrorBoundary';
import { Toaster } from '@/components/ui/sonner';
import { TooltipProvider } from '@/components/ui/tooltip';
import { App } from './app/App';
import './index.css';

const convex = new ConvexReactClient(import.meta.env.VITE_CONVEX_URL);

// No <StrictMode>: BlockNote's editor does not support it under React 19.
createRoot(document.getElementById('root')!).render(
    <ErrorBoundary>
      <ThemeProvider>
        <AuthKitProvider
          clientId={import.meta.env.VITE_WORKOS_CLIENT_ID}
          redirectUri={import.meta.env.VITE_WORKOS_REDIRECT_URI || `${window.location.origin}/callback`}
        >
          <ConvexProviderWithAuthKit client={convex} useAuth={useAuth}>
            <BrowserRouter>
              <TooltipProvider>
                <App />
                <Toaster position="bottom-right" />
              </TooltipProvider>
            </BrowserRouter>
          </ConvexProviderWithAuthKit>
        </AuthKitProvider>
      </ThemeProvider>
    </ErrorBoundary>
);

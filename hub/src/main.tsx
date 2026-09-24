import { createRoot } from 'react-dom/client';
import { ConvexAuthProvider } from '@convex-dev/auth/react';
import { ConvexReactClient } from 'convex/react';
import { BrowserRouter } from 'react-router';
import { ThemeProvider } from '@/lib/theme';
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
        <ConvexAuthProvider client={convex}>
          <BrowserRouter>
            <TooltipProvider>
              <App />
              <Toaster position="bottom-right" />
            </TooltipProvider>
          </BrowserRouter>
        </ConvexAuthProvider>
      </ThemeProvider>
    </ErrorBoundary>
);

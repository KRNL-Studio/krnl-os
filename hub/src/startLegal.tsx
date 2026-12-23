import { createRoot } from 'react-dom/client';
import type { LegalSlug } from '../shared/legal';
import { ThemeProvider } from '@/lib/theme';
import { LegalPage } from '@/pages/Legal';
import { ErrorBoundary } from './ErrorBoundary';

export function startLegal(slug: LegalSlug) {
  createRoot(document.getElementById('root')!).render(
    <ErrorBoundary>
      <ThemeProvider>
        <LegalPage slug={slug} />
      </ThemeProvider>
    </ErrorBoundary>,
  );
}

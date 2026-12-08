import { Component, type ReactNode } from 'react';
import { isChunkError, reloadForUpdate } from '@/lib/chunkReload';
import { reportClientError } from '@/lib/reportError';
import { Button } from '@/components/ui/button';

type State = { error: unknown; chunk: boolean; reloading: boolean };

/** The last line of defence, around the whole app: pages and panels have their own (src/shell/PanelBoundary.tsx).
 *  What reaches here broke the frame itself, so it says so in words a person can act on and reports the detail. */
export class ErrorBoundary extends Component<{ children: ReactNode }, State> {
  state: State = { error: null, chunk: false, reloading: false };

  static getDerivedStateFromError(error: unknown): State {
    // A deploy replaced the files this tab was built against: reload once, and say so.
    if (isChunkError(error)) return { error, chunk: true, reloading: reloadForUpdate() };
    // Something may throw null or undefined: it is still an error, not "no error".
    return { error: error ?? new Error('Unknown error'), chunk: false, reloading: false };
  }

  componentDidCatch(error: unknown) {
    void reportClientError(error);
  }

  render() {
    const { error, chunk, reloading } = this.state;
    if (error === null) return this.props.children;
    // One quiet panel on the chrome (docs/design/kernel-ui-spec.md 3.18): what happened in one line and what to do.
    // The detail goes to the report, never on screen.
    return (
      <div className="flex min-h-dvh flex-col bg-sidebar md:p-2">
        <main
          role="alert"
          className="flex flex-1 flex-col items-center justify-center bg-background px-4 py-16 text-center shadow-panel md:rounded-2xl"
        >
          <h1 className="text-md font-medium">
            {chunk ? (reloading ? 'KRNL OS was updated. Reloading' : 'KRNL OS was updated') : 'KRNL OS stopped working'}
          </h1>
          {!reloading && (
            <p className="mt-1 text-sm text-muted-foreground">
              {chunk ? 'Reload to get the new version' : 'Try again, or reload the page'}
            </p>
          )}
          {!reloading && (
            <div className="mt-4 flex flex-wrap justify-center gap-1">
              {/* Without a way back, one render error would need a hard reload to clear. */}
              {!chunk && (
                <Button variant="ghost" size="sm" onClick={() => this.setState({ error: null })}>
                  Try again
                </Button>
              )}
              <Button variant="ghost" size="sm" onClick={() => window.location.reload()}>
                Reload the page
              </Button>
            </div>
          )}
        </main>
      </div>
    );
  }
}

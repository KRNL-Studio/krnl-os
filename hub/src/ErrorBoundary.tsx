import { Component, type ReactNode } from 'react';
import { isChunkError, reloadForUpdate } from '@/lib/chunkReload';
import { reportClientError } from '@/lib/reportError';
import { Button } from '@/components/ui/button';
import { HomeAway } from '@/shell/HomeAway';
import { pageAnswers } from '@/shell/pageAnswers';

/** `home` is for a page file that failed: whether this page's address answers, null until asked. */
type State = { error: unknown; chunk: boolean; reloading: boolean; home: 'asking' | 'answers' | 'away' | null };

/** The last line of defence, around the whole app: pages and panels have their own (src/shell/PanelBoundary.tsx).
 *  What reaches here broke the frame itself, so it says so in words a person can act on and reports the detail. */
export class ErrorBoundary extends Component<{ children: ReactNode }, State> {
  state: State = { error: null, chunk: false, reloading: false, home: null };
  private gone = false;

  static getDerivedStateFromError(error: unknown): Partial<State> {
    // A deploy replaced the files this tab was built against: reload once, and say so. A file also fails when the
    // home that serves this page is not answering, and then it is no update: componentDidCatch asks which.
    if (isChunkError(error)) return { error, chunk: true, reloading: reloadForUpdate(), home: 'asking' };
    // Something may throw null or undefined: it is still an error, not "no error".
    return { error: error ?? new Error('Unknown error'), chunk: false, reloading: false, home: null };
  }

  componentDidMount() {
    this.gone = false;
  }

  componentWillUnmount() {
    this.gone = true;
  }

  componentDidCatch(error: unknown) {
    void reportClientError(error);
    if (!isChunkError(error)) return;
    void pageAnswers().then((ok) => {
      if (!this.gone) this.setState({ home: ok ? 'answers' : 'away' });
    });
  }

  render() {
    const { error, chunk, reloading, home } = this.state;
    if (error === null) return this.props.children;
    // The home is away, not updated: say so, ask again by itself, and reload once it answers.
    if (chunk && home === 'away') return <HomeAway />;
    // While that is asked (at most five seconds), the panel says nothing rather than something that may be wrong.
    const quiet = chunk && home === 'asking';
    // One quiet panel on the chrome (docs/design/kernel-ui-spec.md 3.18): what happened in one line and what to do.
    // The detail goes to the report, never on screen.
    return (
      <div className="flex min-h-dvh flex-col bg-sidebar md:p-2">
        <main
          aria-busy={quiet}
          className="flex flex-1 flex-col items-center justify-center bg-background px-4 py-16 text-center shadow-panel md:rounded-2xl"
        >
          {/* The words are read out as they come; the panel itself stays the page's main landmark. */}
          <div role="alert">
            {!quiet && (
              <h1 className="type-section">
                {chunk
                  ? reloading
                    ? 'KRNL OS was updated. Reloading'
                    : 'KRNL OS was updated'
                  : 'KRNL OS stopped working'}
              </h1>
            )}
            {!reloading && !quiet && (
              <p className="mt-1 text-sm text-muted-foreground">
                {chunk ? 'Reload to get the new version' : 'Try again, or reload the page'}
              </p>
            )}
          </div>
          {!reloading && !quiet && (
            <div className="mt-4 flex flex-wrap justify-center gap-1">
              {/* Without a way back, one render error would need a hard reload to clear. */}
              {!chunk && (
                <Button variant="ghost" size="sm" onClick={() => this.setState({ error: null, home: null })}>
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

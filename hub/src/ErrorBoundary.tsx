import { Component, ReactNode } from 'react';
import { isChunkError, reloadForUpdate } from '@/lib/chunkReload';
import { reportClientError } from '@/lib/reportError';

// NOTE: Once you get WorkOS working you can simplify this error boundary
// or remove it entirely.
export class ErrorBoundary extends Component<{ children: ReactNode }, { error: ReactNode | null; chunk?: boolean }> {
  constructor(props: { children: ReactNode }) {
    super(props);
    this.state = { error: null };
  }

  static getDerivedStateFromError(error: unknown) {
    if (isChunkError(error)) {
      // A deploy replaced the files this tab was built against: reload once, and say so.
      const reloading = reloadForUpdate();
      return {
        error: (
          <div className="flex flex-col items-start gap-3">
            <p className="font-medium">{reloading ? 'KRNL OS was updated. Reloading…' : 'KRNL OS was updated.'}</p>
            {!reloading && (
              <button type="button" className="rounded-md border px-3 py-1.5 text-base" onClick={() => window.location.reload()}>
                Reload the page
              </button>
            )}
          </div>
        ),
        chunk: true,
      };
    }
    const errorText = '' + (error as any).toString();
    return { error: <p>{errorText}</p> };
  }

  componentDidCatch(error: unknown) {
    void reportClientError(error);
  }

  render() {
    if (this.state.error !== null) {
      return (
        <div className={this.state.chunk ? 'flex min-h-dvh items-center justify-center p-8' : 'bg-danger-bg border border-danger-fg/50 p-8 flex flex-col gap-4 container mx-auto'}>
          {!this.state.chunk && <h1 className="text-xl font-bold">Caught an error while rendering:</h1>}
          {this.state.error}
          {!this.state.chunk && (
            // Without a way back, one render error would need a hard reload to clear.
            <button type="button" className="self-start rounded-md border px-3 py-1.5 text-sm" onClick={() => this.setState({ error: null })}>
              Try again
            </button>
          )}
        </div>
      );
    }

    return this.props.children;
  }
}

import { Component, type ReactNode } from 'react';
import { useLocation } from 'react-router';
import { ConvexError } from 'convex/values';
import { useConvex } from 'convex/react';
import { Button } from '@/components/ui/button';
import { isChunkError, reloadForUpdate } from '@/lib/chunkReload';
import { errorText } from '@/lib/errors';
import { reportClientError } from '@/lib/reportError';

type Props = { children: ReactNode; label: string; header?: ReactNode; resetKey: string; onRetry: () => void };
type State = { error: unknown; key: string };

class Boundary extends Component<Props, State> {
  state: State = { error: null, key: this.props.resetKey };

  static getDerivedStateFromError(error: unknown): Partial<State> {
    // A deploy replaced the files this tab was built against: reload once.
    if (isChunkError(error)) reloadForUpdate();
    return { error };
  }

  // Going somewhere else clears the error, so one broken page never follows you around.
  static getDerivedStateFromProps(props: Props, state: State): Partial<State> | null {
    return props.resetKey === state.key ? null : { error: null, key: props.resetKey };
  }

  componentDidCatch(error: unknown) {
    console.error(`[${this.props.label}]`, error);
    void reportClientError(error);
  }

  retry = () => {
    this.props.onRetry();
    this.setState({ error: null });
  };

  render() {
    const { error } = this.state;
    if (error === null) return this.props.children;
    const chunk = isChunkError(error);
    return (
      <>
        {this.props.header}
        <div role="alert" className="flex min-h-48 flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
          <p className="font-medium">{chunk ? 'KRNL OS was updated.' : `This ${this.props.label} could not load.`}</p>
          <p className="max-w-sm text-sm text-muted-foreground">
            {chunk
              ? 'Reload to get the new version.'
              : error instanceof ConvexError
                ? errorText(error)
                : 'Something went wrong. Try again.'}
          </p>
          <Button variant="outline" onClick={chunk ? () => window.location.reload() : this.retry}>
            {chunk ? 'Reload' : 'Try again'}
          </Button>
        </div>
      </>
    );
  }
}

/** Keeps a failure inside one page or panel: the rest of the app stays usable, and "Try again"
 *  fetches the failed queries again. `header` is shown above the message (a page's header, so
 *  the navigation stays reachable on a phone). */
export function PanelBoundary({ label, header, children }: { label: string; header?: ReactNode; children: ReactNode }) {
  const client = useConvex() as { retryFailed?: () => void };
  const { pathname } = useLocation();
  return (
    <Boundary label={label} header={header} resetKey={pathname} onRetry={() => client.retryFailed?.()}>
      {children}
    </Boundary>
  );
}

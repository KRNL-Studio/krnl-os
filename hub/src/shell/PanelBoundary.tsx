import { Component, type ReactNode } from 'react';
import { Link, useLocation } from 'react-router';
import { ConvexError } from 'convex/values';
import { useConvex } from 'convex/react';
import { Button, buttonVariants } from '@/components/ui/button';
import { isChunkError, reloadForUpdate } from '@/lib/chunkReload';
import { errorText } from '@/lib/errors';
import { reportClientError } from '@/lib/reportError';

type Props = {
  children: ReactNode;
  label: string;
  header?: ReactNode;
  home?: boolean;
  resetKey: string;
  onRetry: () => void;
};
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
          <div className="flex flex-wrap items-center justify-center gap-2">
            <Button variant="outline" onClick={chunk ? () => window.location.reload() : this.retry}>
              {chunk ? 'Reload' : 'Try again'}
            </Button>
            {/* A link to a workspace that is gone or mistyped fails again on every try: offer the way out. */}
            {this.props.home && !chunk && this.props.resetKey !== '/' && (
              <Link to="/" className={buttonVariants({ variant: 'ghost' })}>
                Go to your workspace
              </Link>
            )}
          </div>
        </div>
      </>
    );
  }
}

/** Keeps a failure inside one page or panel: the rest of the app stays usable, and "Try again"
 *  fetches the failed queries again. `header` is shown above the message (a page's header, so
 *  the navigation stays reachable on a phone). `home` adds a link to the start, for a boundary with no
 *  navigation around it. */
export function PanelBoundary({
  label,
  header,
  home,
  children,
}: {
  label: string;
  header?: ReactNode;
  home?: boolean;
  children: ReactNode;
}) {
  const client = useConvex() as { retryFailed?: () => void };
  const { pathname } = useLocation();
  return (
    <Boundary label={label} header={header} home={home} resetKey={pathname} onRetry={() => client.retryFailed?.()}>
      {children}
    </Boundary>
  );
}

import { Component, type ReactNode } from 'react';
import { Link, useLocation } from 'react-router';
import { ConvexError } from 'convex/values';
import { useConvex, useHomeAnswering } from 'convex/react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { isChunkError, offline, reloadForUpdate } from '@/lib/chunkReload';
import { reportClientError } from '@/lib/reportError';
import { NotFound, notFoundLine, LostPage } from './NotFound';
import { useOnline } from './OfflineBar';
import type { Crumb } from './PageHeader';

/**
 * Whether an error means "no such record" (docs/design/kernel-ui-spec.md 3.18, rule 3): a call refused because an
 * id is not a valid id for its table. Both backends say so in the message: krnl's core and the legacy dev server
 * name an ArgumentValidationError. Anything else is a real failure and goes to the error panel.
 */
export function isMissingRecord(error: unknown): boolean {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  return /ArgumentValidationError/.test(message);
}

/** A short code to quote, when the error carries one: a ConvexError's `code`, or an error's own `code`. Never the
 *  raw message, so "Server Error" and stacks stay off the screen. */
export function errorCode(error: unknown): string | null {
  const pick = (v: unknown) => (typeof v === 'string' && /^[\w.:-]{1,48}$/.test(v) ? v : null);
  if (error instanceof ConvexError) {
    const data = error.data as { code?: unknown } | string | null;
    if (data && typeof data === 'object') return pick(data.code);
    return null;
  }
  if (error && typeof error === 'object' && 'code' in error) return pick((error as { code?: unknown }).code);
  return null;
}

/** What "Copy details" puts on the clipboard: enough for a bug report, and nothing secret. */
export function errorDetails(error: unknown, where: string, now = new Date()): string {
  const e = error instanceof Error ? error : null;
  const lines = [
    `KRNL OS could not load ${where}`,
    `Page: ${typeof location === 'undefined' ? '' : location.pathname}`,
    `When: ${now.toISOString()}`,
    `Error: ${e ? `${e.name}: ${e.message}` : String(error)}`,
  ];
  const code = errorCode(error);
  if (code) lines.push(`Code: ${code}`);
  return lines.join('\n');
}

type Props = {
  children: ReactNode;
  label: string;
  header?: ReactNode;
  home?: boolean;
  resetKey: string;
  onRetry: () => void;
  /** The trail kept above a not-found, when this boundary holds a page. */
  notFoundParent?: Crumb[];
  notFoundBack?: { label: string; href: string };
  /** The browser has a network, and the home that serves this page answers. */
  online: boolean;
  answering: boolean;
};
type State = { error: unknown; key: string; reloading: boolean };

class Boundary extends Component<Props, State> {
  state: State = { error: null, key: this.props.resetKey, reloading: false };

  static getDerivedStateFromError(error: unknown): Partial<State> {
    // A deploy replaced the files this tab was built against, or the home was away: reload once, as soon as this
    // page's address answers. `reloading` is false when it reloaded under a minute ago, and then it does not again.
    return { error, reloading: isChunkError(error) && reloadForUpdate() };
  }

  // Going somewhere else clears the error, so one broken page never follows you around.
  static getDerivedStateFromProps(props: Props, state: State): Partial<State> | null {
    return props.resetKey === state.key ? null : { error: null, key: props.resetKey, reloading: false };
  }

  componentDidCatch(error: unknown) {
    // A link to a record that is not there is not a fault worth a report.
    if (isMissingRecord(error)) return;
    console.error(`[${this.props.label}]`, error);
    void reportClientError(error);
  }

  retry = () => {
    this.props.onRetry();
    this.setState({ error: null });
  };

  copy = () => {
    const text = errorDetails(this.state.error, `the ${this.props.label}`);
    void navigator.clipboard?.writeText(text).then(
      () => toast('Details copied'),
      () => toast.error('Could not copy. Try again'),
    );
  };

  render() {
    const { error } = this.state;
    if (error === null) return this.props.children;
    if (isMissingRecord(error)) {
      if (this.props.notFoundBack)
        // A record that is not there, or an id with no record's shape: the record line, under the page's own trail.
        return <NotFound kind="record" parent={this.props.notFoundParent} back={this.props.notFoundBack} />;
      if (this.props.home) return <LostPage line={notFoundLine('route')} />;
    }
    const chunk = isChunkError(error);
    const code = chunk ? null : errorCode(error);
    const line = chunk ? chunkLine(this.state.reloading, this.props.online && !offline(), this.props.answering) : null;
    return (
      <>
        {this.props.header}
        <div role="alert" data-slot="error-panel" className="flex flex-1 flex-col items-center px-4 pt-24 pb-16 text-center">
          <p className="text-sm text-muted-foreground">{line ? line.text : `This ${this.props.label} could not load`}</p>
          {code && <p className="mt-1 font-mono text-xs text-subtle-foreground">{code}</p>}
          <div className="mt-4 flex flex-wrap items-center justify-center gap-1">
            {(!line || line.reload) && (
              <Button variant="ghost" size="sm" onClick={chunk ? () => window.location.reload() : this.retry}>
                {chunk ? 'Reload' : 'Try again'}
              </Button>
            )}
            {!chunk && (
              <Button variant="ghost" size="sm" onClick={this.copy}>
                Copy details
              </Button>
            )}
            {/* A link to a workspace that is gone or mistyped fails again on every try: offer the way out. */}
            {this.props.home && !chunk && this.props.resetKey !== '/' && (
              <Button variant="ghost" size="sm" render={<Link to="/" />}>
                Go to your workspace
              </Button>
            )}
          </div>
        </div>
      </>
    );
  }
}

/**
 * What the panel says when a page's code did not load, and whether it offers Reload. A reload that is already
 * coming (it waits until this page's address answers) needs no button. Offline or with the home away, a reload
 * would land on the browser's own error page, so there is none until both are back. Only with both back and no
 * reload coming is it an update.
 */
export function chunkLine(reloading: boolean, online: boolean, answering: boolean): { text: string; reload: boolean } {
  if (!online) return { text: reloading ? 'You are offline. This page opens once you reconnect' : 'You are offline. Reload once you reconnect', reload: false };
  if (reloading) return { text: 'This page opens once KRNL OS answers again', reload: false };
  if (!answering) return { text: 'KRNL OS is not answering. Reload once it is back', reload: false };
  return { text: 'KRNL OS was updated. Reload to get the new version', reload: true };
}

/**
 * Keeps a failure inside one page or panel (spec 3.18): the header stays, the line says what happened, and "Try
 * again" fetches the failed queries again. A call refused for an id that is not there shows Not found instead.
 * `header` is shown above the message (a page's header, so the navigation stays reachable on a phone). `home`
 * adds a link to the start, for a boundary with no navigation around it.
 */
export function PanelBoundary({
  label,
  header,
  home,
  notFoundParent,
  notFoundBack,
  children,
}: {
  label: string;
  header?: ReactNode;
  home?: boolean;
  notFoundParent?: Crumb[];
  notFoundBack?: { label: string; href: string };
  children: ReactNode;
}) {
  const client = useConvex() as { retryFailed?: () => void };
  const { pathname } = useLocation();
  const online = useOnline();
  const { answering } = useHomeAnswering();
  return (
    <Boundary
      label={label}
      header={header}
      home={home}
      notFoundParent={notFoundParent}
      notFoundBack={notFoundBack}
      resetKey={pathname}
      online={online}
      answering={answering}
      onRetry={() => client.retryFailed?.()}
    >
      {children}
    </Boundary>
  );
}

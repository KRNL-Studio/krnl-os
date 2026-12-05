import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ShieldAlert } from 'lucide-react';
import { toast } from 'sonner';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { Skeleton } from '@/components/ui/skeleton';
import { cn } from '@/lib/utils';
import type { ActionSummary } from './actionText';
import { ActionSummaryText } from './blocks/ActionSummaryText';
import type { UiAction, UiWidgetDefinitionV1 } from './schema';
import {
  WIDGET_SANDBOX,
  WIDGET_SANDBOX_PATH,
  buildSandboxDocument,
  clampHeight,
  connectMessage,
  createNonce,
  createWidgetHost,
  readTheme,
  type WidgetReadsRecord,
} from './widgetBridge';

export type SandboxedWidgetProps = {
  definition: UiWidgetDefinitionV1;
  /**
   * Exactly what the manifest declares (from resolveWidgetReads), computed from the live data; nothing
   * else reaches the widget. An update may only name a row in the last reads sent and in these.
   */
  reads: WidgetReadsRecord;
  /** Initial height in px, clamped to 80..1600. */
  height?: number;
  title?: string;
  /** Runs an action the manifest allows, after the person confirms it. Without it every action is refused. */
  onExecuteAction?: (action: UiAction) => Promise<void> | void;
  /** Words for the confirmation dialog. */
  describeAction: (action: UiAction) => ActionSummary;
  /**
   * Where KRNL's sandbox document is served (default `/widget-sandbox.html`; it needs its own response
   * headers, see WIDGET_SANDBOX_RESPONSE_HEADERS). `null` writes the same document into `srcdoc` instead,
   * which inherits this page's policy and so only runs where that allows inline scripts: tests, previews.
   */
  sandboxSrc?: string | null;
  /** How long to wait for the sandbox to answer before saying it could not start. Default 10 s. */
  startTimeoutMs?: number;
};

type Asking = { action: UiAction; summary: ActionSummary; answer: (yes: boolean) => void };
type Session = { host: ReturnType<typeof createWidgetHost>; port: MessagePort };

/**
 * A Tier 2 widget: agent-written HTML in an opaque-origin sandbox with no network, fed only its declared
 * reads over a private MessagePort (widgetBridge.ts). Each definition gets its own mount, keyed by
 * `widgetDefinitionKey`: a new version or new markup is a fresh frame, nonce and port, and drops any
 * question the old one was asking.
 */
export function SandboxedWidget(props: SandboxedWidgetProps) {
  const { id, manifest, htmlBundle } = props.definition;
  // Exact content key (no lossy hash): any change to id, manifest grants, or bundle remounts with a fresh port.
  const key = useMemo(() => `${id}\u0000${JSON.stringify(manifest)}\u0000${htmlBundle}`, [id, manifest, htmlBundle]);
  return <WidgetMount key={key} {...props} />;
}

function WidgetMount({
  definition,
  reads,
  height,
  title,
  onExecuteAction,
  describeAction,
  sandboxSrc = WIDGET_SANDBOX_PATH,
  startTimeoutMs = 10_000,
}: SandboxedWidgetProps) {
  const frame = useRef<HTMLIFrameElement>(null);
  // One nonce, one definition and one sandbox address per mount; the key above makes a change a remount.
  const [nonce] = useState(createNonce);
  const [mounted] = useState(() => ({ definition, sandboxSrc, startTimeoutMs }));
  const { manifest, htmlBundle } = mounted.definition;
  const srcDoc = useMemo(() => (mounted.sandboxSrc === null ? buildSandboxDocument() : undefined), [mounted.sandboxSrc]);
  const [frameHeight, setFrameHeight] = useState(() => clampHeight(height ?? 240));
  const [asking, setAsking] = useState<Asking | null>(null);
  const [stopped, setStopped] = useState<null | 'navigated' | 'no_answer'>(null);
  // Until the sandbox answers, the frame is an empty box: a skeleton holds its place (spec 3.13).
  const [ready, setReady] = useState(false);

  // The latest props, read by the session without rebuilding it.
  const live = useRef({ reads, onExecuteAction, describeAction });
  useEffect(() => {
    live.current = { reads, onExecuteAction, describeAction };
  });

  const session = useRef<Session | null>(null);
  const loads = useRef(0);
  const pending = useRef<Asking | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  /** Ends the session for good: the port is closed, and a question still open is answered no. */
  const end = useCallback(() => {
    clearTimeout(timer.current);
    const s = session.current;
    session.current = null;
    if (s) {
      s.host.close();
      s.port.onmessage = null;
      s.port.close();
    }
    pending.current?.answer(false);
  }, []);
  useEffect(() => end, [end]);

  const connect = () => {
    const win = frame.current?.contentWindow;
    if (!win || session.current) return;
    const channel = new MessageChannel();
    const host = createWidgetHost({
      manifest,
      nonce,
      htmlBundle,
      post: (message) => channel.port1.postMessage(message),
      getReads: () => live.current.reads,
      getTheme: () => readTheme(),
      confirm: (action) =>
        new Promise<boolean>((resolve) => {
          let answered = false;
          const ask: Asking = {
            action,
            summary: live.current.describeAction(action),
            answer: (yes) => {
              if (answered) return;
              answered = true;
              if (pending.current === ask) pending.current = null;
              setAsking((current) => (current === ask ? null : current));
              resolve(yes);
            },
          };
          pending.current = ask;
          setAsking(ask);
        }),
      execute: async (action) => {
        const run = live.current.onExecuteAction;
        if (!run) throw new Error('Actions are not connected here.');
        await run(action);
      },
      onResize: setFrameHeight,
      onReady: () => {
        clearTimeout(timer.current);
        setReady(true);
      },
      onRefused: (reason) => toast.error(reason),
    });
    channel.port1.onmessage = (event: MessageEvent) => void host.handle(event.data);
    session.current = { host, port: channel.port1 };
    // The frame's first load is KRNL's sandbox document, so this is the only window the port is given to.
    win.postMessage(connectMessage(nonce), '*', [channel.port2]);
    timer.current = setTimeout(() => {
      if (host.ready) return;
      end();
      setStopped('no_answer');
    }, mounted.startTimeoutMs);
  };

  // The app switches theme by toggling .dark on <html>; follow it without reloading the widget.
  useEffect(() => {
    const observer = new MutationObserver(() => session.current?.host.pushTheme());
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'style'] });
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    session.current?.host.pushData();
  }, [reads]);

  if (stopped)
    return (
      <div data-widget-stopped={stopped} role="status" className="flex items-start gap-2 py-2">
        <ShieldAlert className="mt-0.5 size-4 shrink-0 text-faint-foreground" aria-hidden />
        <p className="text-sm text-muted-foreground">
          {stopped === 'navigated'
            ? `${manifest.name} tried to load another page, so KRNL stopped it. Reload the page to run it again.`
            : `${manifest.name} could not start here. Reload the page to try again.`}
        </p>
      </div>
    );

  return (
    <div className="relative min-w-0" data-widget-ready={ready ? '' : undefined}>
      {!ready && (
        <div aria-hidden data-widget-loading className="pointer-events-none absolute inset-0 flex flex-col gap-3 py-1">
          <Skeleton className="h-2.5 w-2/5" />
          <Skeleton className="h-5.5 w-1/4" />
          <Skeleton className="h-1.5 w-full" />
        </div>
      )}
      <iframe
        ref={frame}
        data-widget-slug={manifest.slug}
        data-widget-version={manifest.version}
        title={title ?? manifest.name}
        sandbox={WIDGET_SANDBOX}
        src={srcDoc === undefined ? (mounted.sandboxSrc ?? undefined) : undefined}
        srcDoc={srcDoc}
        referrerPolicy="no-referrer"
        allow=""
        className={cn('block w-full border-0 bg-transparent', !ready && 'opacity-0')}
        style={{ height: frameHeight }}
        onLoad={() => {
          // The sandbox document loads once. A second load is the frame navigating somewhere else.
          loads.current += 1;
          if (loads.current === 1) return connect();
          end();
          setStopped('navigated');
        }}
      />
      <ConfirmDialog
        open={!!asking}
        onOpenChange={(open) => !open && asking?.answer(false)}
        title={asking?.summary.title ?? ''}
        description={asking && <ActionSummaryText summary={asking.summary} note={`Asked by the ${manifest.name} widget.`} />}
        confirmLabel={asking?.summary.confirmLabel ?? 'Confirm'}
        destructive={false}
        onConfirm={() => asking?.answer(true)}
      />
    </div>
  );
}

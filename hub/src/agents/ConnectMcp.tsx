import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useMutation, usePaginatedQuery, useQuery } from 'convex/react';
import { useAuth, type McpDecision, type McpHandoff } from '@/auth';
import { Link, useLocation } from 'react-router';
import { ArrowLeft, BadgeCheck, ChevronDown, Copy, Loader2, Unplug, TriangleAlert } from 'lucide-react';
import { toast } from 'sonner';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Logo } from '@/shell/Logo';
import { PRESETS, presetOf, type Perms } from '@/shell/access';
import { cn } from '@/lib/utils';
import { errorText } from '@/lib/errors';
import { mcpCallback, parseMcpAuthorizationRequest, savePendingMcpRequest } from './mcpRequest';
import { useGoBack } from '@/lib/back';
import { rowAction } from '@/lib/labels';
import { SelectionDock } from '@/components/SelectionBar';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { manyToast, plural, useChecked, useEscapeClears } from '@/lib/selection';

function McpFrame({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <main className="min-h-dvh px-5 py-6 sm:px-8">
      <Link to="/" className="inline-flex items-center gap-2 font-display text-lg font-bold">
        <Logo className="size-6" />
        KRNL OS
      </Link>
      <div className={cn('mx-auto w-full max-w-lg py-8 sm:py-12', className)}>{children}</div>
    </main>
  );
}

const REVIEW_ID = /^#review-mcp=([A-Za-z0-9_-]{43})$/;
const RANK = { none: 0, view: 1, comment: 2, edit: 3 } as const;
/** Whether `to` lets an agent do something `from` did not. */
const widens = (from: Perms, to: Perms) => (Object.keys(from) as (keyof Perms)[]).some((k) => RANK[to[k]] > RANK[from[k]]);

function InvalidRequest({ action }: { action?: ReactNode }) {
  return (
    <McpFrame>
      <h1 className="font-display text-xl font-bold">This connection request is invalid</h1>
      <p className="mt-3 text-base text-muted-foreground">Start the connection again from your MCP client.</p>
      <Button className="mt-5" variant="outline" render={<Link to="/" />}>
        Back to KRNL OS
      </Button>
      {action}
    </McpFrame>
  );
}

export function McpSignIn() {
  const { search } = useLocation();
  const { signIn, mcpHandoff } = useAuth();
  const request = parseMcpAuthorizationRequest(search);
  if (!request) return <InvalidRequest />;
  if (mcpHandoff)
    return <ReviewInApp key={search} search={search} redirectUri={request.redirectUri} handoff={mcpHandoff} />;
  return (
    <McpFrame>
      <h1 className="font-display text-xl font-bold">Connect your MCP client</h1>
      <p className="mt-3 text-base text-muted-foreground">Sign in to choose a workspace and review access.</p>
      <Button
        className="mt-6 w-full"
        onClick={() => {
          if (!savePendingMcpRequest(search)) {
            toast.error(
              'The browser could not preserve this request. Please allow session storage and restart the connection.',
            );
            return;
          }
          void signIn();
        }}
      >
        Sign in to review access
      </Button>
    </McpFrame>
  );
}

/** Whether `to` goes back to the address this request was registered with, and nowhere else. */
function returnsTo(to: string, redirectUri: string) {
  try {
    const target = new URL(to);
    const registered = new URL(redirectUri);
    return (
      target.origin === registered.origin &&
      target.pathname === registered.pathname &&
      !target.username &&
      !target.password &&
      !target.hash
    );
  } catch {
    return false;
  }
}

function EndedRequest() {
  return (
    <McpFrame>
      <h1 className="font-display text-xl font-bold">This request has ended</h1>
      <p className="mt-3 text-base text-muted-foreground">Start the connection again from your MCP client.</p>
      <Button className="mt-5" variant="outline" render={<Link to="/" />}>
        Back to KRNL OS
      </Button>
    </McpFrame>
  );
}

function LoadingRequest({ action }: { action?: ReactNode }) {
  return (
    <McpFrame>
      <p className="flex items-center gap-2 text-base" role="status">
        <Loader2 className="size-4 animate-spin" aria-hidden /> Loading connection request…
      </p>
      {action}
    </McpFrame>
  );
}

/** The desktop app's connect page in a browser, which is never signed in: the request is answered in the app's
    own window, and this page waits there for the answer and then returns to the client with it. */
function ReviewInApp({ search, redirectUri, handoff }: { search: string; redirectUri: string; handoff: McpHandoff }) {
  const [step, setStep] = useState<'ready' | 'opening' | 'waiting' | 'returning' | 'ended' | 'unavailable'>('ready');
  const [id, setId] = useState('');
  const [message, setMessage] = useState('');
  useEffect(() => {
    if (!id) return;
    const controller = new AbortController();
    handoff.wait(id, controller.signal).then(
      (to) => {
        if (controller.signal.aborted) return;
        if (typeof to === 'string' && returnsTo(to, redirectUri)) {
          setStep('returning');
          window.location.assign(to);
        } else setStep(to && typeof to === 'object' ? 'unavailable' : 'ended');
      },
      () => {
        if (!controller.signal.aborted) setStep('ended');
      },
    );
    return () => controller.abort();
  }, [handoff, id, redirectUri]);
  async function start() {
    setId('');
    setStep('opening');
    setMessage('');
    const handed = await handoff.start(search);
    if ('id' in handed) {
      setId(handed.id);
      setStep('waiting');
    } else {
      setMessage(handed.message);
      setStep('ready');
    }
  }
  if (step === 'ended') return <EndedRequest />;
  if (step === 'unavailable')
    return (
      <McpFrame>
        <h1 className="font-display text-xl font-bold" role="alert">KRNL OS is not answering</h1>
        <p className="mt-3 text-base text-muted-foreground">Open the KRNL OS app, then start again.</p>
        <Button className="mt-5" onClick={() => void start()}>Start again</Button>
      </McpFrame>
    );
  if (step === 'waiting' || step === 'returning')
    return (
      <McpFrame>
        <h1 className="flex items-center gap-2 font-display text-xl font-bold" role="status">
          <Loader2 className="size-5 animate-spin" aria-hidden />
          {step === 'waiting' ? 'Waiting for you in KRNL OS…' : 'Returning to your MCP client…'}
        </h1>
        {step === 'waiting' && (
          <p className="mt-3 text-base text-muted-foreground">
            Choose a workspace and access in the KRNL OS window. This page carries on by itself once you answer there.
          </p>
        )}
      </McpFrame>
    );
  return (
    <McpFrame>
      <h1 className="font-display text-xl font-bold">Connect your MCP client</h1>
      <p className="mt-3 text-base text-muted-foreground">
        This request is reviewed in the KRNL OS app on this computer, where you choose a workspace and access.
      </p>
      {message && (
        <p className="mt-3 text-base text-destructive" role="alert">
          {message}
        </p>
      )}
      <Button
        className="mt-6 w-full"
        disabled={step === 'opening'}
        onClick={() => void start()}
      >
        Review in KRNL OS
      </Button>
    </McpFrame>
  );
}

export function ConnectMcp() {
  const { search, hash } = useLocation();
  const { mcpHandoff } = useAuth();
  if (mcpHandoff?.inWindow) {
    const reviewId = REVIEW_ID.exec(hash)?.[1];
    if (reviewId && !search) return <DesktopReview key={reviewId} reviewId={reviewId} handoff={mcpHandoff} />;
    return (
      <McpFrame>
        <h1 className="font-display text-xl font-bold">Connect your MCP client</h1>
        <p className="mt-3 text-base text-muted-foreground">
          Start the connection from your MCP client, then choose Review in KRNL OS in your browser.
        </p>
      </McpFrame>
    );
  }
  const request = parseMcpAuthorizationRequest(search);
  return request ? <ConsentRequest key={search} request={request} requestSearch={search} /> : <InvalidRequest />;
}

type Review = { id: string; handoff: McpHandoff; onDiscard: () => void };

function DiscardRequest({ review, disabled, onBusyChange }: {
  review: Review;
  disabled?: boolean;
  onBusyChange?: (busy: boolean) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  return (
    <>
      <Button
        variant="ghost"
        disabled={busy || disabled}
        onClick={async () => {
          setBusy(true);
          onBusyChange?.(true);
          setError('');
          try {
            const result = await review.handoff.answer(review.id, { decision: 'discard' });
            if (typeof result === 'string') review.onDiscard();
            else setError(result.message);
          } finally {
            setBusy(false);
            onBusyChange?.(false);
          }
        }}
      >
        Discard this request
      </Button>
      {error && <p className="mt-3 text-base text-destructive" role="alert">{error}</p>}
    </>
  );
}

function DesktopReview({ reviewId, handoff }: { reviewId: string; handoff: McpHandoff }) {
  const [pending, setPending] = useState<{ search: string } | null>();
  const [discarded, setDiscarded] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    void handoff.pending(reviewId, controller.signal).then((pending) => {
      if (!controller.signal.aborted) setPending(pending);
    });
    return () => controller.abort();
  }, [handoff, reviewId]);
  if (discarded || pending === null) return <EndedRequest />;
  const review: Review = { id: reviewId, handoff, onDiscard: () => setDiscarded(true) };
  const discard = <DiscardRequest review={review} />;
  if (pending === undefined) return <LoadingRequest action={discard} />;
  const request = parseMcpAuthorizationRequest(pending.search);
  return request ? (
    <ConsentRequest request={request} requestSearch={pending.search} review={review} />
  ) : (
    <InvalidRequest action={discard} />
  );
}

function ReviewAnswered({ approved, host, review }: { approved: boolean; host: string; review?: Review }) {
  const [connected, setConnected] = useState(false);
  const handoff = review?.handoff;
  const reviewId = review?.id;
  useEffect(() => {
    if (!approved || !handoff || !reviewId) return;
    const controller = new AbortController();
    void handoff.collected(reviewId, controller.signal).then((collected) => {
      if (!controller.signal.aborted) setConnected(collected);
    });
    return () => controller.abort();
  }, [approved, handoff, reviewId]);
  return (
    <McpFrame>
      <h1 className="font-display text-xl font-bold">{connected ? 'Connected' : approved ? 'Approved' : 'Not connected'}</h1>
      <p className="mt-3 break-words text-base text-muted-foreground">You can go back to {host}.</p>
      <Button className="mt-5" variant="outline" render={<Link to="/" />}>
        Back to KRNL OS
      </Button>
    </McpFrame>
  );
}

function ConsentRequest({
  request,
  requestSearch,
  review,
}: {
  request: NonNullable<ReturnType<typeof parseMcpAuthorizationRequest>>;
  requestSearch: string;
  review?: Review;
}) {
  const { state, ...args } = request;
  const client = useQuery(api.mcpOAuth.inspect, args);
  const workspaces = useQuery(api.workspaces.mine);
  const consent = useMutation(api.mcpOAuth.consent);
  const [workspaceId, setWorkspaceId] = useState('');
  const [scope, setScope] = useState<'read' | 'write'>('read');
  const [as, setAs] = useState<'me' | 'agent'>('me');
  const [agentName, setAgentName] = useState<string | null>(null);
  const [preset, setPreset] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [answered, setAnswered] = useState<{ approved: boolean; host: string } | 'gone' | null>(null);
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);

  const stillHere = () =>
    live.current &&
    window.location.pathname === '/connect/mcp' &&
    (review ? window.location.hash === `#review-mcp=${review.id}` : window.location.search === requestSearch);

  const answerBrowser = async (active: NonNullable<typeof review>, decision: McpDecision, host: string) => {
    const result = await active.handoff.answer(active.id, decision);
    if (!stillHere()) return;
    if (result === 'done') setAnswered({ approved: decision.decision === 'approve', host });
    else if (result === 'gone') setAnswered('gone');
    else setError(result.message);
  };
  const selected = workspaces?.find((workspace) => workspace._id === workspaceId) ?? workspaces?.[0];
  const wantsAgent =
    as === 'agent' && !!client?.canWrite && (selected?.role === 'owner' || selected?.role === 'admin');
  // An agent of this name may be here already: connecting again reconnects it, with the access it has.
  const existing = useQuery(
    api.mcpOAuth.existingAgent,
    wantsAgent && selected && (agentName ?? client?.name ?? '').trim()
      ? { workspaceId: selected._id, name: (agentName ?? client?.name ?? '').trim() }
      : 'skip',
  );
  if (answered === 'gone') return <EndedRequest />;
  if (answered) return <ReviewAnswered {...answered} review={review} />;
  const discard = review && <DiscardRequest review={review} disabled={busy} onBusyChange={setBusy} />;
  if (client === null) return <InvalidRequest action={discard} />;
  if (!client || !workspaces) return <LoadingRequest action={discard} />;
  const callback = new URL(client.redirectUri);
  // An owner or admin can let the client join as its own agent: it checks in, chats and takes issues.
  const canAgent = client.canWrite && (selected?.role === 'owner' || selected?.role === 'admin');
  const asAgent = canAgent && as === 'agent';
  const name = (agentName ?? client.name).trim();
  const choice = preset ?? (existing ? 'current' : PRESETS[0].key);
  const chosenPerms = choice === 'current' ? undefined : PRESETS.find((p) => p.key === choice)!.perms;
  return (
    <McpFrame>
      <h1 className="break-words font-display font-bold">
        <span className="text-xl">Give</span>
        <span className="block break-all py-1 text-3xl sm:text-4xl">{client.host}</span>
        <span className="text-xl">access to {selected?.name ?? 'a workspace'}?</span>
      </h1>
      {client.verifiedAs ? (
        <p className="mt-4 flex items-start gap-2 rounded-md bg-success-bg px-3 py-2 text-base text-success-fg">
          <BadgeCheck className="mt-0.5 size-5 shrink-0" aria-hidden />
          <span>Verified. KRNL OS recognises this as {client.verifiedAs}.</span>
        </p>
      ) : (
        <p className="mt-4 flex items-start gap-2 rounded-md bg-warning-bg px-3 py-2 text-base text-warning-fg" role="note">
          <TriangleAlert className="mt-0.5 size-5 shrink-0" aria-hidden />
          <span>KRNL OS hasn&apos;t verified this app. Only continue if you just asked it to connect.</span>
        </p>
      )}
      <p className="mt-3 break-words text-base text-muted-foreground">It calls itself &ldquo;{client.name}&rdquo;.</p>
      <p className="mt-1 text-base text-muted-foreground">
        Access is limited to your permissions in the workspace you choose.
      </p>
      <div className="mt-5 space-y-2">
        <Label htmlFor="mcp-workspace">Workspace</Label>
        <select
          id="mcp-workspace"
          className="h-10 w-full rounded-md border bg-background px-3 text-base"
          disabled={busy || !workspaces.length}
          value={selected?._id ?? ''}
          onChange={(event) => setWorkspaceId(event.target.value)}
        >
          {workspaces.map((workspace) => (
            <option key={workspace._id} value={workspace._id}>
              {workspace.name}
            </option>
          ))}
        </select>
        {!workspaces.length && (
          <p className="text-base text-muted-foreground">Join or create a workspace before connecting.</p>
        )}
      </div>
      {canAgent && (
        <fieldset className="mt-5 space-y-3" disabled={busy}>
          <legend className="mb-2 text-base font-medium">Connect as</legend>
          <label className="flex items-start gap-2 text-base">
            <input
              type="radio"
              name="mcp-as"
              value="me"
              checked={as === 'me'}
              onChange={() => setAs('me')}
              className="mt-1"
            />
            <span>
              Me
              <span className="block text-xs text-muted-foreground">It reads and edits as you, with your access.</span>
            </span>
          </label>
          <label className="flex items-start gap-2 text-base">
            <input
              type="radio"
              name="mcp-as"
              value="agent"
              checked={as === 'agent'}
              onChange={() => setAs('agent')}
              className="mt-1"
            />
            <span>
              An agent
              <span className="block text-xs text-muted-foreground">
                It joins as its own member: checks in, posts in chat, takes and updates issues, and edits docs and
                boards.
              </span>
            </span>
          </label>
        </fieldset>
      )}
      {asAgent ? (
        <div className="mt-5 grid gap-4 sm:grid-cols-2">
          <div className="space-y-2">
            <Label htmlFor="mcp-agent-name">Agent name</Label>
            <Input
              id="mcp-agent-name"
              value={agentName ?? client.name}
              maxLength={60}
              disabled={busy}
              onChange={(event) => setAgentName(event.target.value)}
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor="mcp-agent-access">Its access</Label>
            <select
              id="mcp-agent-access"
              className="h-10 w-full rounded-md border bg-background px-3 text-base"
              disabled={busy}
              value={choice}
              onChange={(event) => setPreset(event.target.value)}
            >
              {existing && (
                <option value="current">
                  Keep its current access ({PRESETS.find((p) => p.key === presetOf(existing.perms))?.label ?? 'custom'})
                </option>
              )}
              {PRESETS.map((p) => (
                <option key={p.key} value={p.key}>
                  {p.label}
                </option>
              ))}
            </select>
          </div>
          {existing && chosenPerms && widens(existing.perms, chosenPerms) && (
            <p className="text-xs font-medium text-warning-fg sm:col-span-2" role="note">
              This gives {name} more access than it has now.
            </p>
          )}
          <p className="text-xs text-muted-foreground sm:col-span-2">
            {existing
              ? `${name} is already an agent here. Continuing connects ${client.host} to it. `
              : 'Connecting again with the same name keeps the same agent. '}
            Remove it any time from Settings → Devices.
          </p>
        </div>
      ) : (
        <fieldset className="mt-5 space-y-3" disabled={busy}>
          <legend className="mb-2 text-base font-medium">Access</legend>
          <label className="flex items-start gap-2 text-base">
            <input
              type="radio"
              name="mcp-scope"
              value="read"
              checked={scope === 'read'}
              onChange={() => setScope('read')}
              className="mt-1"
            />
            <span>
              Read only
              <span className="block text-xs text-muted-foreground">
                Search and read documents, messages, files, projects, issues and boards you can view.
              </span>
            </span>
          </label>
          {client.canWrite && (
            <label className="flex items-start gap-2 text-base">
              <input
                type="radio"
                name="mcp-scope"
                value="write"
                checked={scope === 'write'}
                onChange={() => setScope('write')}
                className="mt-1"
              />
              <span>
                Read and edit documents
                <span className="block text-xs text-muted-foreground">
                  Also edit document details, move, import and restore documents where you have edit access.
                </span>
              </span>
            </label>
          )}
        </fieldset>
      )}
      <details className="group mt-6 border-t pt-4 text-base">
        <summary className="flex cursor-pointer items-center justify-between gap-3 text-muted-foreground">
          Full return address
          <ChevronDown className="size-4 shrink-0 transition-transform group-open:rotate-180" aria-hidden />
        </summary>
        <p className="mt-2 break-all text-xs text-muted-foreground">{client.redirectUri}</p>
        {callback.protocol === 'http:' && (
          <p className="mt-2 text-xs text-muted-foreground">This is an app running on your device.</p>
        )}
      </details>
      <p className="mt-5 text-xs text-muted-foreground">
        Revoke access at any time from MCP connections in your account menu.
      </p>
      {error && (
        <p className="mt-3 text-base text-destructive" role="alert">
          {error}
        </p>
      )}
      <div className="mt-6 flex justify-end gap-2">
        <Button
          variant="outline"
          disabled={busy}
          onClick={() => {
            if (!review)
              return window.location.assign(
                mcpCallback(client.redirectUri, state, { error: 'access_denied' }, new URL(client.resource).origin),
              );
            if (!stillHere()) return;
            setBusy(true);
            setError('');
            void answerBrowser(review, { decision: 'deny' }, client.host).finally(() => live.current && setBusy(false));
          }}
        >
          Cancel
        </Button>
        <Button
          disabled={busy || !selected || (asAgent && (!name || existing === undefined))}
          onClick={async () => {
            if (!selected || !stillHere()) return;
            setBusy(true);
            setError('');
            try {
              const selection = asAgent
                ? {
                    workspaceId: selected._id,
                    scope: 'write' as const,
                    as: 'agent' as const,
                    agentName: name,
                    agentPerms: chosenPerms,
                  }
                : { workspaceId: selected._id, scope };
              if (review) {
                await answerBrowser(review, { decision: 'approve', selection }, client.host);
                return;
              }
              const response = await consent({ ...args, ...selection });
              if (!stillHere()) return;
              window.location.assign(
                mcpCallback(response.redirectUri, state, { code: response.code }, new URL(client.resource).origin),
              );
            } catch (failure) {
              if (live.current) setError(errorText(failure));
            } finally {
              if (live.current) setBusy(false);
            }
          }}
        >
          {busy
            ? 'Connecting…'
            : asAgent
              ? `Allow as ${name || 'agent'}`
              : scope === 'write'
                ? 'Allow edit access'
                : 'Allow read access'}
        </Button>
      </div>
      {discard}
    </McpFrame>
  );
}

export function McpConnectionsPage() {
  // Reached from the account menu, outside the shell: back to the page the person was on, not to the Inbox.
  const back = useGoBack();
  return (
    <McpFrame>
      <button
        type="button"
        onClick={back}
        className="mb-6 inline-flex items-center gap-2 text-base text-muted-foreground hover:text-foreground"
      >
        <ArrowLeft className="size-4" aria-hidden /> Back to KRNL OS
      </button>
      <McpConnections standalone />
    </McpFrame>
  );
}

export function McpConnections({
  workspaceId,
  standalone = false,
}: {
  workspaceId?: Id<'workspaces'>;
  standalone?: boolean;
}) {
  const { results: connections, status, loadMore } = usePaginatedQuery(api.mcpOAuth.list, {}, { initialNumItems: 20 });
  const revoke = useMutation(api.mcpOAuth.revoke);
  const revokeMany = useMutation(api.mcpOAuth.revokeMany);
  const [busy, setBusy] = useState<string | null>(null);
  // Several connections are ticked to disconnect together (KOB-147); the dialog's are fixed when Disconnect is pressed.
  const { checked, toggle, clear } = useChecked();
  useEscapeClears(checked.size > 0, clear);
  const [revoking, setRevoking] = useState<{ ids: Id<'mcpGrants'>[]; open: boolean } | null>(null);
  const endpoint = `${(import.meta.env.VITE_ATLAS_API_URL || window.location.origin).replace(/\/+$/, '')}/api/mcp`;
  const shown = connections.filter((connection) => !workspaceId || connection.workspaceId === workspaceId);
  const live = shown.filter((c) => !c.revoked).map((c) => c.id as string);
  const chosen = shown.filter((c) => !c.revoked && checked.has(c.id));
  const nameOf = (id: string) => connections.find((c) => c.id === id)?.name ?? 'one';
  const Heading = standalone ? 'h1' : 'h2';
  return (
    <section aria-labelledby="mcp-connections-title" className="space-y-4">
      <div>
        <Heading
          id="mcp-connections-title"
          className={standalone ? 'font-display text-xl font-bold' : 'text-md font-semibold'}
        >
          MCP connections
        </Heading>
        <p className="mt-1 text-base text-muted-foreground">
          Use this server URL in your MCP client, then choose a workspace and review access.
        </p>
        <label className="mt-4 block text-xs text-muted-foreground" htmlFor="mcp-server-url">
          Server URL
        </label>
        <div className="mt-1 flex min-w-0 gap-2">
          <input
            id="mcp-server-url"
            readOnly
            value={endpoint}
            onFocus={(event) => event.currentTarget.select()}
            className="h-10 min-w-0 flex-1 rounded-md border bg-background px-3 text-base outline-none focus-visible:ring-2 focus-visible:ring-ring"
          />
          <Button
            variant="outline"
            size="sm"
            className="h-10"
            aria-label="Copy server URL"
            onClick={async () => {
              try {
                await navigator.clipboard.writeText(endpoint);
                toast.success('Server URL copied');
              } catch {
                toast.error('Could not copy. Select the server URL and copy it manually.');
              }
            }}
          >
            <Copy />
            <span className="max-sm:sr-only">Copy</span>
          </Button>
        </div>
      </div>
      {status === 'LoadingFirstPage' ? (
        <p className="text-base text-muted-foreground" role="status">
          Loading connections…
        </p>
      ) : !shown.length ? (
        <p className="text-base text-muted-foreground">
          {status === 'Exhausted'
            ? 'No MCP clients connected yet.'
            : 'No connections on this page. Load older connections to continue.'}
        </p>
      ) : (
        <ul className="divide-y border-y" data-selecting={checked.size > 0 || undefined}>
          {shown.map((connection) => (
            <li key={connection.id} data-select-row className={cn('flex items-start justify-between gap-3 py-4', checked.has(connection.id) && 'bg-accent')}>
              {connection.revoked ? (
                <span className="w-4 shrink-0" aria-hidden />
              ) : (
                <input
                  type="checkbox"
                  className="select-check mt-1"
                  aria-label={rowAction('Select', `${connection.name} in ${connection.workspaceName}, connected ${new Date(connection.createdAt).toLocaleString()}`, 120)}
                  checked={checked.has(connection.id)}
                  onChange={() => undefined}
                  onClick={(e) => toggle(live, live.indexOf(connection.id), e.shiftKey)}
                />
              )}
              <div className="min-w-0 flex-1">
                <p className="break-words text-base font-medium">{connection.name}</p>
                <p className="mt-1 break-words text-xs text-muted-foreground">{connection.workspaceName}</p>
                <p className="mt-1 text-xs text-muted-foreground">
                  {connection.agent
                    ? `As the agent ${connection.agent}`
                    : connection.scope === 'write'
                      ? 'Read and edit documents'
                      : 'Read only'}
                </p>
                <p className="mt-1 text-xs text-muted-foreground">
                  Connected {new Date(connection.createdAt).toLocaleString()}
                </p>
              </div>
              {connection.revoked ? (
                <span className="py-2 text-xs text-muted-foreground">Revoked</span>
              ) : (
                <Button
                  size="sm"
                  variant="outline"
                  aria-label={rowAction('Revoke', `${connection.name} in ${connection.workspaceName}, connected ${new Date(connection.createdAt).toLocaleString()}`, 120)}
                  disabled={connection.revoked || busy !== null}
                  onClick={async () => {
                    setBusy(connection.id);
                    try {
                      await revoke({ grantId: connection.id });
                      toast.success('Connection revoked');
                    } catch (failure) {
                      toast.error(errorText(failure));
                    } finally {
                      setBusy(null);
                    }
                  }}
                >
                  {busy === connection.id ? 'Revoking…' : 'Revoke'}
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
      {(status === 'CanLoadMore' || status === 'LoadingMore') && (
        <Button variant="outline" size="sm" disabled={status === 'LoadingMore'} onClick={() => loadMore(20)}>
          {status === 'LoadingMore' ? 'Loading…' : 'Load older connections'}
        </Button>
      )}
      {chosen.length > 0 && (
        <SelectionDock count={chosen.length} label="Selected connections" onClear={clear}>
          <Button size="sm" variant="ghost" className="text-destructive" aria-haspopup="dialog" onClick={() => setRevoking({ ids: chosen.map((c) => c.id), open: true })}>
            <Unplug />
            Revoke
          </Button>
        </SelectionDock>
      )}
      <ConfirmDialog
        open={!!revoking?.open}
        onOpenChange={(open) => !open && setRevoking((r) => r && { ...r, open: false })}
        title={`Revoke ${plural(revoking?.ids.length ?? 0, 'connection')}?`}
        description="Those MCP clients lose their access to KRNL OS at once. Each comes back only when you connect it again."
        confirmLabel="Revoke"
        destructive
        onConfirm={async () => {
          if (!revoking) return;
          try {
            const r = await revokeMany({ grantIds: revoking.ids });
            manyToast(r, r.done ? `${plural(r.done, 'connection')} revoked` : 'No connections revoked', nameOf);
            clear();
          } catch (failure) {
            toast.error(errorText(failure));
          }
        }}
      />
    </section>
  );
}

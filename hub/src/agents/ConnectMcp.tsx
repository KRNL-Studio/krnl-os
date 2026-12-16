import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useMutation, usePaginatedQuery, useQuery } from 'convex/react';
import { useAuth, type McpDecision, type McpHandoff } from '@/auth';
import { Link, Navigate, useLocation, useParams } from 'react-router';
import { formatDistanceToNowStrict } from 'date-fns';
import { ArrowLeft, BadgeCheck, ChevronDown, Copy, Plug, Plus, Unplug, TriangleAlert } from 'lucide-react';
import { toast } from 'sonner';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import { Button } from '@/components/ui/button';
import { Empty } from '@/components/ui/empty';
import { List, ListRow } from '@/components/ui/list-row';
import { ListSkeleton, Skeleton } from '@/components/ui/skeleton';
import { AgentGlyph } from '@/components/texture/AgentGlyph';
import { Hint } from '@/components/Hint';
import { PhoneHeaderActions } from './PhoneHeaderActions';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import { OptionSelect } from '@/components/OptionSelect';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { AuthFrame, AuthHeading, authTitleClass } from '@/shell/AuthFrame';
import { PageBody, PageHeader } from '@/shell/PageHeader';
import { useSkeletonDelay } from '@/shell/QueryState';
import { PRESETS, presetOf, type Perms } from '@/shell/access';
import { errorText } from '@/lib/errors';
import { mcpCallback, parseMcpAuthorizationRequest, savePendingMcpRequest } from './mcpRequest';
import { homeAddress, isLoopbackOrigin, mcpServerUrl } from './setupCommand';
import { ClientRecipe } from './ClientRecipe';
import { useGoBack } from '@/lib/back';
import { useIsMobile } from '@/hooks/use-mobile';
import { rowAction } from '@/lib/labels';
import { SelectionDock } from '@/components/SelectionBar';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { manyToast, plural, useChecked, useEscapeClears } from '@/lib/selection';
import { PortMovedNotice } from './PortMoved';

const REVIEW_ID = /^#review-mcp=([A-Za-z0-9_-]{43})$/;
const RANK = { none: 0, view: 1, comment: 2, edit: 3 } as const;
/** Whether `to` lets an agent do something `from` did not. */
const widens = (from: Perms, to: Perms) =>
  (Object.keys(from) as (keyof Perms)[]).some((k) => RANK[to[k]] > RANK[from[k]]);

function InvalidRequest({ action }: { action?: ReactNode }) {
  return (
    <AuthFrame className="text-center">
      <AuthHeading title="This connection request is invalid">
        Start the connection again from your MCP client.
      </AuthHeading>
      <Button className="mt-7" variant="ghost" render={<Link to="/" />}>
        Back to KRNL OS
      </Button>
      {action}
    </AuthFrame>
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
    <AuthFrame className="text-center">
      <AuthHeading title="Connect your MCP client">Sign in to choose a workspace and review access.</AuthHeading>
      <Button
        variant="primary"
        size="lg"
        className="mt-7 w-full"
        onClick={() => {
          if (!savePendingMcpRequest(search)) {
            toast.error('This browser could not keep the request. Allow site data and start again.');
            return;
          }
          void signIn();
        }}
      >
        Sign in to review access
      </Button>
    </AuthFrame>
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
    <AuthFrame className="text-center">
      <AuthHeading title="This request has ended">Start the connection again from your MCP client.</AuthHeading>
      <Button className="mt-7" variant="ghost" render={<Link to="/" />}>
        Back to KRNL OS
      </Button>
    </AuthFrame>
  );
}

/** The review's own layout in skeleton bars while the request is read: a title, three rows and the two buttons. */
function LoadingRequest({ action }: { action?: ReactNode }) {
  return (
    <AuthFrame className="max-w-100">
      <div role="status" aria-label="Reading the connection request" className="grid gap-4">
        <Skeleton className="h-5 w-3/4" />
        <Skeleton className="h-2.5 w-1/2" />
        <div className="grid gap-3 pt-2">
          {[70, 55, 85].map((w) => (
            <Skeleton key={w} className="h-2.5" style={{ width: `${w}%` }} />
          ))}
        </div>
        <div className="flex justify-end gap-2 pt-4">
          <Skeleton className="h-8 w-16 rounded-md" />
          <Skeleton className="h-8 w-32 rounded-md" />
        </div>
      </div>
      {action}
    </AuthFrame>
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
      <AuthFrame className="text-center">
        <AuthHeading title={<span role="alert">KRNL OS is not answering</span>}>
          Open the KRNL OS app, then start again.
        </AuthHeading>
        <Button variant="primary" size="lg" className="mt-7" onClick={() => void start()}>
          Start again
        </Button>
      </AuthFrame>
    );
  if (step === 'waiting' || step === 'returning')
    return (
      <AuthFrame className="text-center">
        <AuthHeading
          title={
            <span className="inline-flex items-center justify-center gap-3" role="status">
              <AgentGlyph state="running" />
              {step === 'waiting' ? 'Waiting for you in KRNL OS…' : 'Returning to your MCP client…'}
            </span>
          }
        >
          {step === 'waiting' &&
            'Choose a workspace and access in the KRNL OS window. This page carries on by itself once you answer there.'}
        </AuthHeading>
      </AuthFrame>
    );
  return (
    <AuthFrame className="text-center">
      <AuthHeading title="Connect your MCP client">
        This request is reviewed in the KRNL OS app on this computer, where you choose a workspace and access.
      </AuthHeading>
      {message && (
        <p className="mt-3 text-base text-danger-fg" role="alert">
          {message}
        </p>
      )}
      <Button
        variant="primary"
        size="lg"
        className="mt-7 w-full"
        disabled={step === 'opening'}
        onClick={() => void start()}
      >
        Review in KRNL OS
      </Button>
    </AuthFrame>
  );
}

export function ConnectMcp() {
  const { search, hash } = useLocation();
  const { mcpHandoff } = useAuth();
  if (mcpHandoff?.inWindow) {
    const reviewId = REVIEW_ID.exec(hash)?.[1];
    if (reviewId && !search) return <DesktopReview key={reviewId} reviewId={reviewId} handoff={mcpHandoff} />;
    return (
      <AuthFrame className="text-center">
        <AuthHeading title="Connect your MCP client">
          Start the connection from your MCP client, then choose Review in KRNL OS in your browser.
        </AuthHeading>
      </AuthFrame>
    );
  }
  const request = parseMcpAuthorizationRequest(search);
  return request ? <ConsentRequest key={search} request={request} requestSearch={search} /> : <InvalidRequest />;
}

type Review = { id: string; handoff: McpHandoff; onDiscard: () => void };

function DiscardRequest({
  review,
  disabled,
  onBusyChange,
}: {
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
        className="mt-2 w-full"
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
      {error && (
        <p className="mt-3 text-base text-danger-fg" role="alert">
          {error}
        </p>
      )}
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
    <AuthFrame className="text-center">
      <AuthHeading title={connected ? 'Connected' : approved ? 'Approved' : 'Not connected'}>
        <span className="break-words">You can go back to {host}.</span>
      </AuthHeading>
      <Button className="mt-7" variant="ghost" render={<Link to="/" />}>
        Back to KRNL OS
      </Button>
    </AuthFrame>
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
  const wantsAgent = as === 'agent' && !!client?.canWrite && (selected?.role === 'owner' || selected?.role === 'admin');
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
  const deny = () => {
    if (!review)
      return window.location.assign(
        mcpCallback(client.redirectUri, state, { error: 'access_denied' }, new URL(client.resource).origin),
      );
    if (!stillHere()) return;
    setBusy(true);
    setError('');
    void answerBrowser(review, { decision: 'deny' }, client.host).finally(() => live.current && setBusy(false));
  };
  const allow = async () => {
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
  };
  return (
    <AuthFrame className="max-w-100">
      <AuthHeading
        mark={false}
        title={
          <>
            Give <span className="break-all">{client.host}</span> access to {selected?.name ?? 'a workspace'}?
          </>
        }
      />
      {client.verifiedAs ? (
        <p className="mt-3 flex items-start gap-2 text-base text-muted-foreground">
          <BadgeCheck className="mt-0.5 size-4 shrink-0 text-faint-foreground" aria-hidden />
          <span>
            Verified as {client.verifiedAs}. It calls itself &ldquo;{client.name}&rdquo;.
          </span>
        </p>
      ) : (
        <p
          className="mt-3 flex items-start gap-2 rounded-lg bg-warning-bg px-3 py-2 text-base text-warning-fg"
          role="note"
        >
          <TriangleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
          <span>
            Not verified. It calls itself &ldquo;{client.name}&rdquo;. Only continue if you just asked it to connect.
          </span>
        </p>
      )}
      <div className="mt-6 grid gap-1.5">
        <Label htmlFor="mcp-workspace">Workspace</Label>
        <OptionSelect
          id="mcp-workspace"
          className="w-full"
          disabled={busy || !workspaces.length}
          value={selected?._id ?? ''}
          onChange={setWorkspaceId}
          options={workspaces.map((workspace) => ({ value: workspace._id, label: workspace.name }))}
        />
        {!workspaces.length && <p className="text-xs text-subtle-foreground">Join or create a workspace first</p>}
      </div>
      {canAgent && (
        <fieldset className="mt-5" disabled={busy}>
          <legend className="mb-2 type-label">Connect as</legend>
          <RadioGroup
            className="gap-1"
            value={as}
            disabled={busy}
            onValueChange={(value) => setAs(value as 'me' | 'agent')}
          >
            <Choice value="me" label="Me" hint="Reads and edits as you, with your access" />
            <Choice value="agent" label="An agent" hint="Joins as its own member: checks in, chats, takes issues" />
          </RadioGroup>
        </fieldset>
      )}
      {asAgent ? (
        <div className="mt-5 grid gap-3">
          <div className="grid gap-1.5">
            <Label htmlFor="mcp-agent-name">Agent name</Label>
            <Input
              id="mcp-agent-name"
              value={agentName ?? client.name}
              maxLength={60}
              disabled={busy}
              onChange={(event) => setAgentName(event.target.value)}
            />
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="mcp-agent-access">Its access</Label>
            <OptionSelect
              id="mcp-agent-access"
              className="w-full"
              disabled={busy}
              value={choice}
              onChange={setPreset}
              options={[
                ...(existing
                  ? [
                      {
                        value: 'current',
                        label: `Keep its current access (${PRESETS.find((p) => p.key === presetOf(existing.perms))?.label ?? 'custom'})`,
                      },
                    ]
                  : []),
                ...PRESETS.map((p) => ({ value: p.key, label: p.label })),
              ]}
            />
          </div>
          {existing && chosenPerms && widens(existing.perms, chosenPerms) && (
            <p className="text-xs font-medium text-warning-fg" role="note">
              This gives {name} more access than it has now.
            </p>
          )}
          <p className="text-xs text-subtle-foreground">
            {existing
              ? `${name} is already an agent here: this connects ${client.host} to it.`
              : 'The same name later keeps the same agent.'}
          </p>
        </div>
      ) : (
        <fieldset className="mt-5" disabled={busy}>
          <legend className="mb-2 type-label">Access</legend>
          <RadioGroup
            className="gap-1"
            value={scope}
            disabled={busy}
            onValueChange={(value) => setScope(value as 'read' | 'write')}
          >
            <Choice value="read" label="Read only" hint="Search and read what you can view" />
            {client.canWrite && (
              <Choice
                value="write"
                label="Read and edit documents"
                hint="Also edit, move, import and restore documents"
              />
            )}
          </RadioGroup>
        </fieldset>
      )}
      <details className="group mt-5 text-xs text-subtle-foreground">
        <summary className="flex cursor-default items-center gap-1 select-none">
          Return address
          <ChevronDown
            className="size-3.5 shrink-0 transition-transform duration-(--dur-fast) group-open:rotate-180"
            aria-hidden
          />
        </summary>
        <p className="mt-1 font-mono break-all">{client.redirectUri}</p>
        {callback.protocol === 'http:' && <p className="mt-1">An app running on your device</p>}
      </details>
      {error && (
        <p className="mt-4 text-base text-danger-fg" role="alert">
          {error}
        </p>
      )}
      <div className="mt-6 flex justify-end gap-2">
        <Button variant="ghost" disabled={busy} onClick={deny}>
          Deny
        </Button>
        <Button
          variant="primary"
          disabled={busy || !selected || (asAgent && (!name || existing === undefined))}
          onClick={() => void allow()}
        >
          {asAgent ? `Allow as ${name || 'agent'}` : scope === 'write' ? 'Allow edit access' : 'Allow read access'}
        </Button>
      </div>
      <p className="mt-4 text-xs text-subtle-foreground">Revoke it any time in Connections.</p>
      {discard}
    </AuthFrame>
  );
}

/** One access choice: a radio, its label, and one muted line under it. */
function Choice({ value, label, hint }: { value: string; label: string; hint: string }) {
  return (
    <label className="flex min-h-11 items-start gap-2.5 rounded-md py-1.5 text-base">
      <RadioGroupItem value={value} className="mt-0.5" />
      <span>
        {label}
        <span className="block text-xs text-subtle-foreground">{hint}</span>
      </span>
    </label>
  );
}

const when = (at: number) => formatDistanceToNowStrict(at, { addSuffix: true });

/**
 * Connections (spec 7, Connect MCP and Connections): the MCP clients you have let in. Inside a workspace it is a page
 * of the shell at list width; reached at /connections it goes to your last workspace's, and with no workspace yet
 * it stands on its own.
 */
export function McpConnectionsPage() {
  const { workspaceId } = useParams();
  const [connecting, setConnecting] = useState(false);
  const mobile = useIsMobile();
  const { copy, fallback } = useServerUrlCopy();
  if (!workspaceId) return <ConnectionsRedirect />;
  return (
    <>
      <PageHeader
        trail={[{ label: 'Connections' }]}
        actions={
          mobile ? (
            // A phone shows no Hints: the one action stays an icon, as everywhere, and copying the address is named
            // in the "⋯" menu rather than a second bare icon.
            <PhoneHeaderActions
              action={{ label: 'Connect a client', icon: Plus, onClick: () => setConnecting(true), haspopup: 'dialog' }}
              more={[{ id: 'copy', label: 'Copy server URL', icon: Copy, onSelect: () => void copy() }]}
            />
          ) : (
            <>
              <CopyServerUrl onCopy={copy} />
              <Button variant="ghost" size="sm" aria-haspopup="dialog" onClick={() => setConnecting(true)}>
                <Plug aria-hidden />
                Connect a client
              </Button>
            </>
          )
        }
      />
      <PageBody width="list">
        <PortMovedNotice />
        <McpConnections onConnect={() => setConnecting(true)} />
      </PageBody>
      {connecting && <ConnectClient onClose={() => setConnecting(false)} />}
      {fallback}
    </>
  );
}

/** /connections from outside a workspace: your last workspace's page, or, with none, the list on its own. */
function ConnectionsRedirect() {
  const me = useQuery(api.users.me);
  const mine = useQuery(api.workspaces.mine);
  // Reached with no workspace yet (Welcome links here): back to the page the person was on, not to the Inbox.
  const back = useGoBack();
  const [connecting, setConnecting] = useState(false);
  if (me === undefined || mine === undefined) return <AuthFrame className="max-w-100">{null}</AuthFrame>;
  const last = mine.find((w) => w._id === me?.lastWorkspaceId) ?? mine[0];
  if (last) return <Navigate to={`/w/${last._id}/connections`} replace />;
  return (
    <AuthFrame className="max-w-100">
      <Button variant="ghost" size="sm" className="mb-5 -ml-2" onClick={back}>
        <ArrowLeft aria-hidden /> Back
      </Button>
      <h1 className={authTitleClass}>Connections</h1>
      <div className="mt-4 flex items-center gap-2">
        <ServerUrl />
      </div>
      <div className="mt-6">
        <McpConnections inSection onConnect={() => setConnecting(true)} />
      </div>
      {connecting && <ConnectClient onClose={() => setConnecting(false)} />}
    </AuthFrame>
  );
}

/** The open home's MCP address: a remote home in the desktop window is its own, not the window's. */
const serverUrl = () => mcpServerUrl(homeAddress().api);

/** Connect a client (spec 7, Connections): the recipe in a dialog, and on this computer what cannot reach it (M12). */
export function ConnectClient({ onClose }: { onClose: () => void }) {
  const [{ api }] = useState(homeAddress);
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent size="md">
        <DialogHeader>
          <DialogTitle>Connect a client</DialogTitle>
          <DialogDescription>
            Claude Code, Codex and other assistants can then search and work in KRNL OS, with the access you allow.
          </DialogDescription>
        </DialogHeader>
        {/* The note ends each recipe, so the room a shorter recipe leaves falls under it, not between them. */}
        <ClientRecipe
          api={api}
          footer={
            isLoopbackOrigin(api) && (
              <p className="text-sm text-muted-foreground" role="note">
                This workspace is on this computer, so claude.ai, ChatGPT and Claude Desktop cannot reach it: they
                connect from their own servers. To use them, make a workspace on KRNL Cloud (Settings → Sharing).
              </p>
            )
          }
        />
        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>
            Close
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** The address an MCP client connects to, with a copy button. */
function ServerUrl() {
  const { copy, fallback } = useServerUrlCopy();
  return (
    <>
      <span className="min-w-0 flex-1 truncate font-mono text-xs text-muted-foreground select-all">{serverUrl()}</span>
      <CopyServerUrl icon onCopy={copy} />
      {fallback}
    </>
  );
}

// A denied clipboard write needs a persistent, selectable address, including when the menu has closed.
function useServerUrlCopy() {
  const [manual, setManual] = useState<string>();
  const copy = async () => {
    const address = serverUrl();
    try {
      await navigator.clipboard.writeText(address);
      toast.success('Server URL copied');
    } catch {
      setManual(address);
    }
  };
  const fallback = manual && (
    <Dialog open onOpenChange={(open) => !open && setManual(undefined)}>
      <DialogContent size="sm">
        <DialogHeader>
          <DialogTitle>Copy server URL</DialogTitle>
          <DialogDescription>Could not copy automatically. Select the address and copy it by hand.</DialogDescription>
        </DialogHeader>
        <Input
          aria-label="Server URL"
          readOnly
          value={manual}
          onFocus={(event) => event.currentTarget.select()}
          onMouseDown={(event) => {
            // A click inside the selected address would otherwise clear the selection.
            if (event.button === 0) event.preventDefault();
          }}
          onClick={(event) => event.currentTarget.select()}
        />
      </DialogContent>
    </Dialog>
  );
  return { copy, fallback };
}

function CopyServerUrl({ icon, onCopy }: { icon?: boolean; onCopy: () => void }) {
  return (
    <Hint label={icon ? 'Copy server URL' : serverUrl()}>
      <Button variant="ghost" size={icon ? 'icon-sm' : 'sm'} aria-label="Copy server URL" onClick={onCopy}>
        <Copy />
        {!icon && <span className="max-md:sr-only">Copy server URL</span>}
      </Button>
    </Hint>
  );
}

/** The MCP clients connected with your account, one row each; Revoke is in each row's menu, and ticked rows revoke
 *  together (KOB-147). Pass `workspaceId` to list only that workspace's. On the Connections page the list fills the
 *  panel, so its empty state carries the texture (spec 3.14); pass `inSection` where it sits inside a card. */
export function McpConnections({
  workspaceId,
  inSection = false,
  onConnect,
}: {
  workspaceId?: Id<'workspaces'>;
  inSection?: boolean;
  onConnect?: () => void;
}) {
  const { results: connections, status, loadMore } = usePaginatedQuery(api.mcpOAuth.list, {}, { initialNumItems: 20 });
  const revoke = useMutation(api.mcpOAuth.revoke);
  const revokeMany = useMutation(api.mcpOAuth.revokeMany);
  const late = useSkeletonDelay(status === 'LoadingFirstPage');
  const { checked, toggle, clear } = useChecked();
  useEscapeClears(checked.size > 0, clear);
  // Which connections the dialog is about, fixed when Revoke is pressed.
  const [revoking, setRevoking] = useState<{ ids: Id<'mcpGrants'>[]; open: boolean } | null>(null);
  const shown = connections.filter((connection) => !workspaceId || connection.workspaceId === workspaceId);
  const live = shown.filter((c) => !c.revoked).map((c) => c.id as string);
  const chosen = shown.filter((c) => !c.revoked && checked.has(c.id));
  const nameOf = (id: string) => connections.find((c) => c.id === id)?.name ?? 'one';
  const many = new Set(shown.map((c) => c.workspaceId)).size > 1;
  const revokeOne = async (id: Id<'mcpGrants'>) => {
    try {
      await revoke({ grantId: id });
      toast.success('Connection revoked');
    } catch (failure) {
      toast.error(errorText(failure));
    }
  };
  if (status === 'LoadingFirstPage')
    return late ? <ListSkeleton density="default" rows={4} columns={['16px']} trailingColumns={['112px']} /> : null;
  if (!shown.length && status === 'Exhausted')
    return (
      <Empty
        line="No connections yet"
        action={onConnect && { label: 'Connect a client', icon: Plug, onClick: onConnect }}
        texture={!inSection}
      />
    );
  return (
    <>
      {shown.length > 0 && (
        <List aria-label="Connections" density="default" columns={['16px']} trailingColumns={['112px']}>
          {shown.map((c) => {
            const access = c.agent ? `As the agent ${c.agent}` : c.scope === 'write' ? 'Read and edit' : 'Read only';
            const subject = `${c.name} in ${c.workspaceName}, connected ${new Date(c.createdAt).toLocaleString()}`;
            return (
              <ListRow
                key={c.id}
                title={c.name}
                meta={[access, many && c.workspaceName, c.revoked && 'Revoked'].filter(Boolean).join(' · ')}
                lead={[<Plug key="i" className="size-4 text-faint-foreground" aria-hidden />]}
                trailing={[
                  <span key="t" className="whitespace-nowrap">
                    {when(c.createdAt)}
                  </span>,
                ]}
                disabled={c.revoked}
                selected={checked.has(c.id)}
                onSelectedChange={c.revoked ? undefined : (_v, range) => toggle(live, live.indexOf(c.id), range)}
                menu={
                  c.revoked
                    ? undefined
                    : [
                        {
                          id: 'revoke',
                          label: 'Revoke',
                          icon: Unplug,
                          danger: true,
                          onSelect: () => void revokeOne(c.id),
                        },
                      ]
                }
                menuLabel={rowAction('Actions', subject, 120)}
              />
            );
          })}
        </List>
      )}
      {(status === 'CanLoadMore' || status === 'LoadingMore') && (
        <Button
          variant="ghost"
          size="sm"
          className="mt-2"
          disabled={status === 'LoadingMore'}
          onClick={() => loadMore(20)}
        >
          Show older
        </Button>
      )}
      {chosen.length > 0 && (
        <SelectionDock
          count={chosen.length}
          label="Selected connections"
          onClear={clear}
          actions={[
            {
              id: 'revoke',
              label: 'Revoke',
              icon: Unplug,
              danger: true,
              onSelect: () => setRevoking({ ids: chosen.map((c) => c.id), open: true }),
            },
          ]}
        />
      )}
      <ConfirmDialog
        open={!!revoking?.open}
        onOpenChange={(open) => !open && setRevoking((r) => r && { ...r, open: false })}
        title={`Revoke ${plural(revoking?.ids.length ?? 0, 'connection')}?`}
        description="Those clients lose their access at once, until you connect them again."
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
    </>
  );
}

import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useMutation, useQuery } from 'convex/react';
import { useAuth, type McpDecision, type McpHandoff } from '@/auth';
import { Link, useLocation } from 'react-router';
import { BadgeCheck, ChevronDown, TriangleAlert } from 'lucide-react';
import { toast } from 'sonner';
import { api } from '../../shared/api';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import { OptionSelect } from '@/components/OptionSelect';
import { Front, FrontNote, FrontTitle } from '@/shell/Front';
import { PRESETS, presetOf, type Perms } from '@/shell/access';
import { errorText } from '@/lib/errors';
import { listed } from './connections';
import { mcpCallback, parseMcpAuthorizationRequest, savePendingMcpRequest } from './mcpRequest';

const REVIEW_ID = /^#review-mcp=([A-Za-z0-9_-]{43})$/;
const RANK = { none: 0, view: 1, comment: 2, edit: 3 } as const;
/** Whether `to` lets an agent do something `from` did not. */
const widens = (from: Perms, to: Perms) =>
  (Object.keys(from) as (keyof Perms)[]).some((k) => RANK[to[k]] > RANK[from[k]]);

const backToApp = <Button render={<Link to="/" />}>Back to KRNL OS</Button>;

function InvalidRequest({ action }: { action?: ReactNode }) {
  return (
    <FrontNote
      title="This connection request is invalid"
      action={
        <>
          {backToApp}
          {action}
        </>
      }
    >
      Start the connection again from your MCP client.
    </FrontNote>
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
    <FrontNote
      title="Connect your MCP client"
      action={
        <Button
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
      }
    >
      Sign in to choose a workspace and review access.
    </FrontNote>
  );
}

/** Whether an address belongs to an app and not to a web page: opening it leaves this page where it is. */
const opensApp = (address: string) => !/^https?:/.test(address);

/** Who is asking, as far as the address the answer goes back to can tell: a site by its host, an app by its name, or some
    app on this computer. What it calls itself is said apart from this. */
function askerOf({ redirectUri, host, verifiedAs }: { redirectUri: string; host: string; verifiedAs: string | null }) {
  if (redirectUri.startsWith('https:')) return { who: host, back: host };
  if (opensApp(redirectUri) && verifiedAs)
    return { who: verifiedAs, back: verifiedAs, here: `${verifiedAs}, an app on this computer` };
  return { who: 'an app on this computer', back: 'the app that asked', here: 'an app on this computer' };
}

/** Whether `to` goes back to the address this request was registered with, and nowhere else. */
function returnsTo(to: string, redirectUri: string) {
  try {
    const target = new URL(to);
    const registered = new URL(redirectUri);
    return (
      // An app's own scheme has no origin to compare.
      target.protocol === registered.protocol &&
      target.host === registered.host &&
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
    <FrontNote title="This request has ended" action={backToApp}>
      Start the connection again from your MCP client.
    </FrontNote>
  );
}

/** The review's own layout in skeleton bars while the request is read: a title, three rows and the two buttons. */
function LoadingRequest({ action }: { action?: ReactNode }) {
  return (
    <Front kind="form">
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
      {action && <div className="front-acts">{action}</div>}
    </Front>
  );
}

/** The desktop app's connect page in a browser, which is never signed in: the request is answered in the app's
    own window, and this page waits there for the answer and then returns to the client with it. */
function ReviewInApp({ search, redirectUri, handoff }: { search: string; redirectUri: string; handoff: McpHandoff }) {
  const [step, setStep] = useState<'ready' | 'opening' | 'waiting' | 'returning' | 'ended' | 'unavailable'>('ready');
  const [id, setId] = useState('');
  const [message, setMessage] = useState('');
  const [back, setBack] = useState('');
  useEffect(() => {
    if (!id) return;
    const controller = new AbortController();
    handoff.wait(id, controller.signal).then(
      (to) => {
        if (controller.signal.aborted) return;
        if (typeof to === 'string' && returnsTo(to, redirectUri)) {
          setStep('returning');
          setBack(to);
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
      <FrontNote alert title="KRNL OS is not answering" action={<Button onClick={() => void start()}>Start again</Button>}>
        Open the KRNL OS app, then start again.
      </FrontNote>
    );
  if (step === 'waiting' || step === 'returning')
    return (
      <Front>
        <FrontTitle stop="…">
          <span role="status">{step === 'waiting' ? 'Waiting for you in KRNL OS' : 'Returning to your MCP client'}</span>
        </FrontTitle>
        {step === 'waiting' && (
          <p>Choose a workspace and access in the KRNL OS window. This page carries on by itself once you answer there.</p>
        )}
        {step === 'returning' && opensApp(back) && (
          <>
            <p>Your browser may ask before it opens the app. You can then close this page.</p>
            <div className="front-acts">
              <Button render={<a href={back} />}>Open the app</Button>
            </div>
          </>
        )}
      </Front>
    );
  return (
    <Front>
      <FrontTitle>Connect your MCP client</FrontTitle>
      <p>This request is reviewed in the KRNL OS app on this computer, where you choose a workspace and access.</p>
      <p className="front-error" role="alert">
        {message}
      </p>
      <div className="front-acts">
        <Button disabled={step === 'opening'} onClick={() => void start()}>
          Review in KRNL OS
        </Button>
      </div>
    </Front>
  );
}

export function ConnectMcp() {
  const { search, hash } = useLocation();
  const { mcpHandoff } = useAuth();
  if (mcpHandoff?.inWindow) {
    const reviewId = REVIEW_ID.exec(hash)?.[1];
    if (reviewId && !search) return <DesktopReview key={reviewId} reviewId={reviewId} handoff={mcpHandoff} />;
    return (
      <FrontNote title="Connect your MCP client" action={backToApp}>
        Start the connection from your MCP client, then choose Review in KRNL OS in your browser.
      </FrontNote>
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

type Answered = { approved: boolean; back: string; to?: string };

function ReviewAnswered({ approved, back, to, review }: Answered & { review?: Review }) {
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
    <FrontNote
      title={connected ? 'Connected' : approved ? 'Approved' : 'Not connected'}
      action={to ? <Button render={<a href={to} />}>Open {back}</Button> : backToApp}
    >
      <span className="wrap-anywhere">You can go back to {back}.</span>
    </FrontNote>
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
  const [answered, setAnswered] = useState<Answered | 'gone' | null>(null);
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

  const answerBrowser = async (active: NonNullable<typeof review>, decision: McpDecision, back: string) => {
    const result = await active.handoff.answer(active.id, decision);
    if (!stillHere()) return;
    if (result === 'done') setAnswered({ approved: decision.decision === 'approve', back });
    else if (result === 'gone') setAnswered('gone');
    else setError(result.message);
  };
  // An owner or admin can let the client join as its own agent: it checks in, chats and takes issues.
  const run = client?.canWrite ? workspaces?.filter(({ role }) => role === 'owner' || role === 'admin') : undefined;
  const asAgent = as === 'agent' && !!run?.length;
  // An agent is a member of one workspace. Anything else works wherever the person does, if this server can say yes to that.
  const offered = asAgent ? run : workspaces;
  const selected = offered?.find((workspace) => workspace._id === workspaceId) ?? offered?.[0];
  const everywhere = !asAgent && !!client?.everywhere && !!selected;
  // An agent of this name may be here already: connecting again reconnects it, with the access it has.
  const existing = useQuery(
    api.mcpOAuth.existingAgent,
    asAgent && selected && (agentName ?? client?.name ?? '').trim()
      ? { workspaceId: selected._id, name: (agentName ?? client?.name ?? '').trim() }
      : 'skip',
  );
  if (answered === 'gone') return <EndedRequest />;
  if (answered) return <ReviewAnswered {...answered} review={review} />;
  const discard = review && <DiscardRequest review={review} disabled={busy} onBusyChange={setBusy} />;
  if (client === null) return <InvalidRequest action={discard} />;
  if (!client || !workspaces) return <LoadingRequest action={discard} />;
  const { who, back, here } = askerOf(client);
  const leave = (to: string, approved: boolean) => {
    window.location.assign(to);
    if (opensApp(to)) setAnswered({ approved, back, to });
  };
  const name = (agentName ?? client.name).trim();
  const choice = preset ?? (existing ? 'current' : PRESETS[0].key);
  const chosenPerms = choice === 'current' ? undefined : PRESETS.find((p) => p.key === choice)!.perms;
  const deny = () => {
    if (!review)
      return leave(
        mcpCallback(client.redirectUri, state, { error: 'access_denied' }, new URL(client.resource).origin),
        false,
      );
    if (!stillHere()) return;
    setBusy(true);
    setError('');
    void answerBrowser(review, { decision: 'deny' }, back).finally(() => live.current && setBusy(false));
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
        : { workspaceId: selected._id, scope, ...(everywhere && { everywhere }) };
      if (review) {
        await answerBrowser(review, { decision: 'approve', selection }, back);
        return;
      }
      const response = await consent({ ...args, ...selection });
      if (!stillHere()) return;
      leave(mcpCallback(response.redirectUri, state, { code: response.code }, new URL(client.resource).origin), true);
    } catch (failure) {
      if (live.current) setError(errorText(failure));
    } finally {
      if (live.current) setBusy(false);
    }
  };
  return (
    <Front kind="form">
      <FrontTitle stop="?">
        Give {who} access to {everywhere && workspaces.length > 1 ? 'all your spaces' : (selected?.name ?? 'a workspace')}
      </FrontTitle>
      {client.verifiedAs ? (
        <p className="mt-3 flex items-start gap-2 text-base text-muted-foreground">
          <BadgeCheck className="mt-0.5 size-4 shrink-0 text-faint-foreground" aria-hidden />
          <span>
            {here ? `The answer goes back to ${here}.` : `Verified as ${client.verifiedAs}.`} It calls itself &ldquo;{client.name}&rdquo;.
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
      {!!run?.length && (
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
      {everywhere ? (
        <p className="mt-5 text-base text-muted-foreground">
          {workspaces.length > 1 && (
            <>
              It can work in{' '}
              <span className="text-foreground">
                {listed(
                  workspaces.map((workspace) => workspace.name),
                  'and',
                )}
              </span>
              .{' '}
            </>
          )}
          It can also work in spaces you join later. You can switch it off in any of them.
        </p>
      ) : (
        <div className="mt-6 grid gap-1.5">
          <Label htmlFor="mcp-workspace">Workspace</Label>
          <OptionSelect
            id="mcp-workspace"
            className="w-full"
            disabled={busy || !offered?.length}
            value={selected?._id ?? ''}
            onChange={setWorkspaceId}
            options={(offered ?? []).map((workspace) => ({ value: workspace._id, label: workspace.name }))}
          />
          {!workspaces.length && <p className="text-xs text-subtle-foreground">Join or create a workspace first</p>}
        </div>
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
              ? `${name} is already an agent here: this connects ${who} to it.`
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
                label="Read and edit"
                hint="Edit documents, databases and canvases. Post in chat and start agents you may run."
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
      </details>
      {error && (
        <p className="mt-4 text-base text-danger-fg" role="alert">
          {error}
        </p>
      )}
      <div className="front-acts">
        <Button
          requiresServer
          disabled={busy || !selected || (asAgent && (!name || existing === undefined))}
          onClick={() => void allow()}
        >
          {asAgent ? `Allow as ${name || 'agent'}` : scope === 'write' ? 'Allow edit access' : 'Allow read access'}
        </Button>
        <Button variant="ghost" disabled={busy} onClick={deny}>
          Deny
        </Button>
        {discard}
      </div>
      <small>Disconnect it any time in Your AIs.</small>
    </Front>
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

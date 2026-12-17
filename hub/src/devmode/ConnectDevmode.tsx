import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useMutation, useQuery } from 'convex/react';
import { useLocation, useNavigate } from 'react-router';
import { Clock, EyeOff, Lock } from 'lucide-react';
import { toast } from 'sonner';
import { useAuth } from '@/auth';
import { PROBE_TIMEOUT_MS } from '@/backend/client';
import { api } from '../../convex/_generated/api';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { AgentGlyph } from '@/components/texture/AgentGlyph';
import { AuthFrame, AuthHeading } from '@/shell/AuthFrame';
import { LocalHomeOnly } from '@/homes/LocalHomeOnly';
import { errorText } from '@/lib/errors';
import { TAG, type Approval } from './embed/protocol';
import { openerFrame, parseDevmodeRequest, savePendingDevmode, type DevmodeRequest } from './connectRequest';
import { answerHandoff, inAppWindow, pendingHandoff, startHandoff, waitForHandoff, type Outcome, type Refused } from './handoff';
import { fetchHandoffMode, NO_APP_LINE, NO_APP_TITLE } from './handoffMode';

/** The fragment the desktop app opens its window on for a request a browser handed it (krnl-api mcp_handoff/devmode.rs). */
const REVIEW = /^#review-devmode=([A-Za-z0-9_-]{43})$/;

/**
 * A request that cannot go on: what happened in one line, and one way out. In the popup that is Close (it was opened
 * for this alone); in the app's window, which must stay open, it is a way back to the app.
 */
function Stop({ title, children, onClose }: { title: string; children: ReactNode; onClose?: { label: string; run: () => void } }) {
  return (
    <AuthFrame className="max-w-100 text-center">
      <AuthHeading title={title}>{children}</AuthHeading>
      <Button className="mt-7" variant="ghost" onClick={onClose?.run ?? (() => window.close())}>
        {onClose?.label ?? 'Close'}
      </Button>
    </AuthFrame>
  );
}

/** Gives the token to the dev mode frame that opened this popup, then closes it. False when that link is lost. */
function handToFrame(request: DevmodeRequest, origin: string, token: string): boolean {
  const frame = openerFrame();
  if (!frame) return false;
  const approval: Approval = { [TAG]: 'token', site: request.site, origin, token };
  frame.postMessage(approval, window.location.origin);
  setTimeout(() => window.close(), 800);
  return true;
}

/** Signed out: sign in first, then come back here. A desktop app's core instead asks its own window to approve. */
export function DevmodeSignIn() {
  const { search } = useLocation();
  const { mcpHandoff } = useAuth();
  const request = useMemo(() => parseDevmodeRequest(search), [search]);
  if (!request) return <Stop title="This request is not valid">Open dev mode on the site again and press Connect.</Stop>;
  // A core's own UI (the desktop build) may have an app window to hand this to; the hosted web app never does.
  if (mcpHandoff && !inAppWindow()) return <ApproveInApp key={search} request={request} search={search} />;
  return <SignInFirst search={search} />;
}

function SignInFirst({ search }: { search: string }) {
  const { signIn } = useAuth();
  return (
    <AuthFrame className="max-w-100 text-center">
      <AuthHeading title="Connect dev mode">Sign in to pin issues on this site.</AuthHeading>
      <Button
        variant="primary"
        size="lg"
        className="mt-7 w-full"
        onClick={() => {
          if (!savePendingDevmode(search)) {
            toast.error('This browser could not keep the request through sign-in. Allow site data and try again.');
            return;
          }
          void signIn();
        }}
      >
        Sign in
      </Button>
    </AuthFrame>
  );
}

type Step =
  'opening' | 'waiting' | 'connected' | 'sign-in' | 'no-app' | 'lost' | 'refused' | Exclude<Outcome, { token: string }>;

/**
 * The popup in a browser the desktop app never signs in: the request is shown in the app's own window, and this page
 * waits for the answer there, then gives the frame its token. Only a popup the dev mode frame opened starts one, so
 * another page cannot push a request into the window. A core with no window says so at once: on a server the popup
 * signs in as it always has; on a core for one person (krnl-serve started by hand), where a browser cannot sign in,
 * it says to open the app (F22).
 */
function ApproveInApp({ request, search }: { request: DevmodeRequest; search: string }) {
  const [frame] = useState(openerFrame);
  const [step, setStep] = useState<Step>('opening');
  const [refused, setRefused] = useState<Refused>();
  const [id, setId] = useState<string>();
  // A new start, or the same request asked again after the core stopped answering.
  const [starts, setStarts] = useState(0);
  const [waits, setWaits] = useState(0);
  // One start per attempt, even when an effect runs twice: a second start would find the first one waiting.
  const asked = useRef(-1);
  useEffect(() => {
    if (!frame || asked.current === starts) return;
    asked.current = starts;
    void startHandoff(request).then(async (started) => {
      if (started === 'no-window') {
        const stop = new AbortController();
        const timer = setTimeout(() => stop.abort(), PROBE_TIMEOUT_MS);
        try {
          return setStep((await fetchHandoffMode(stop.signal)) === 'app' ? 'no-app' : 'sign-in');
        } finally {
          clearTimeout(timer);
        }
      }
      if ('refused' in started) {
        setRefused(started);
        return setStep('refused');
      }
      setId(started.id);
      setStep('waiting');
    });
  }, [frame, request, starts]);
  useEffect(() => {
    if (!id) return;
    const controller = new AbortController();
    waitForHandoff(id, controller.signal).then(
      (outcome) => {
        if (controller.signal.aborted) return;
        if (typeof outcome === 'object') setStep(handToFrame(request, request.origin, outcome.token) ? 'connected' : 'lost');
        else setStep(outcome);
      },
      () => {},
    );
    return () => controller.abort();
  }, [request, id, waits]);

  if (!frame || step === 'lost')
    return (
      <Stop title="Go back to the site">
        This window lost its link to dev mode. Press Connect on the site again.
      </Stop>
    );
  if (step === 'sign-in') return <SignInFirst search={search} />;
  if (step === 'no-app') return <Stop title={NO_APP_TITLE}>{NO_APP_LINE}</Stop>;
  if (step === 'opening') return <Reading />;
  if (step === 'connected') return <Stop title="Connected">Dev mode is on for this site. You can close this window.</Stop>;
  if (step === 'denied') return <Stop title="Not connected">You cancelled in KRNL OS. You can close this window.</Stop>;
  if (step === 'gone') return <Stop title="This request has ended">Press Connect on the site again.</Stop>;
  if (step === 'refused' && refused?.refused === 'busy')
    return <Stop title="Another request is open in KRNL OS">{refused.message}</Stop>;
  if (step === 'refused' && refused?.refused === 'invalid')
    return <Stop title="This request is not valid">{refused.message}</Stop>;
  if (step === 'refused' || step === 'unavailable')
    return (
      <AuthFrame className="max-w-100 text-center">
        <AuthHeading title={<span role="alert">KRNL OS is not answering</span>}>
          {step === 'refused' ? refused?.message : 'Open the KRNL OS app, then try again.'}
        </AuthHeading>
        <Button
          variant="primary"
          size="lg"
          className="mt-7 w-full"
          onClick={() => {
            // A start that failed starts again; a wait that lost the core asks about the same request again.
            if (step === 'refused') {
              setStep('opening');
              setStarts((n) => n + 1);
            } else {
              setStep('waiting');
              setWaits((n) => n + 1);
            }
          }}
        >
          Try again
        </Button>
      </AuthFrame>
    );
  return (
    <AuthFrame className="max-w-100 text-center">
      <AuthHeading
        title={
          <span className="inline-flex items-center justify-center gap-3" role="status">
            <AgentGlyph state="running" />
            Waiting for you in KRNL OS…
          </span>
        }
      >
        Approve dev mode on <span className="font-mono text-foreground">{request.origin}</span> in the KRNL OS window.
        This page carries on by itself once you answer there.
      </AuthHeading>
      <Button className="mt-7" variant="ghost" onClick={() => window.close()}>
        Cancel
      </Button>
    </AuthFrame>
  );
}

/**
 * Signed in: the approval popup the dev mode frame opens, where approving sends a token for this site and origin to
 * that frame. In the desktop app's own window it is instead the review of a request a browser handed over.
 */
export function ConnectDevmode() {
  const { search, hash } = useLocation();
  const request = useMemo(() => parseDevmodeRequest(search), [search]);
  const review = REVIEW.exec(hash)?.[1];
  if (review && !search && inAppWindow())
    return (
      <LocalHomeOnly>
        <ReviewInWindow key={review} review={review} />
      </LocalHomeOnly>
    );
  if (!request)
    return <Stop title="This request is not valid">Open dev mode on the site again and press Connect.</Stop>;
  return <Approve key={search} request={request} />;
}

/** The app's window, opened on a request a browser handed over: the request as the core keeps it, then Approve. */
function ReviewInWindow({ review }: { review: string }) {
  const navigate = useNavigate();
  const [request, setRequest] = useState<DevmodeRequest | null>();
  useEffect(() => {
    const controller = new AbortController();
    void pendingHandoff(review, controller.signal).then((pending) => {
      if (!controller.signal.aborted) setRequest(pending);
    });
    return () => controller.abort();
  }, [review]);
  if (request === undefined) return <Reading />;
  if (request === null)
    return (
      <Stop title="This request has ended" onClose={{ label: 'Go to KRNL OS', run: () => void navigate('/', { replace: true }) }}>
        Press Connect on the site again.
      </Stop>
    );
  return <Approve request={request} review={review} />;
}

/** What connecting allows, as three compact rows (spec 7, Connect MCP): each one fact with its 16 px icon. */
const TERMS = [
  { icon: Clock, text: 'Only this browser, on this address, for 30 days' },
  { icon: Lock, text: 'The site never sees your KRNL OS sign-in' },
  { icon: EyeOff, text: 'Form fields are blanked out of screenshots' },
];

function Reading() {
  return (
    <AuthFrame className="max-w-100">
      <div role="status" aria-label="Reading the request" className="grid gap-4">
        <Skeleton className="h-5 w-3/4" />
        <Skeleton className="h-2.5 w-5/6" />
        <div className="grid gap-3 pt-3">
          {[70, 55, 85].map((w) => (
            <Skeleton key={w} className="h-2.5" style={{ width: `${w}%` }} />
          ))}
        </div>
      </div>
    </AuthFrame>
  );
}

/**
 * Approve one request. In the popup, approving makes the token here and gives it to the frame. With `review`, in the
 * app's window, the core makes it and hands it to the browser that asked, and Cancel tells that browser.
 */
function Approve({ request, review }: { request: DevmodeRequest; review?: string }) {
  const navigate = useNavigate();
  const info = useQuery(api.devmode.connectInfo, { siteId: request.site, origin: request.origin });
  const connect = useMutation(api.devmode.connect);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [ended, setEnded] = useState(false);
  const frame = review ? null : openerFrame();
  // In the window: leave for the app. Cancel answers the browser first, so it stops waiting.
  const leave = review
    ? {
        label: 'Go to KRNL OS',
        run: () => {
          if (!done && !ended) void answerHandoff(review, 'deny');
          void navigate('/', { replace: true });
        },
      }
    : undefined;
  if (info === undefined) return <Reading />;
  if (ended)
    return (
      <Stop title="This request has ended" onClose={leave}>
        Press Connect on the site again.
      </Stop>
    );
  if (info === null)
    return (
      <Stop title="Dev mode is not set up here" onClose={leave}>
        {request.origin} is not one of this site's addresses, or you are not in its workspace.
      </Stop>
    );
  if (!info.allowed)
    return (
      <Stop title="You cannot pin on this site" onClose={leave}>
        You need edit access to {info.project}'s issues. Ask an owner or admin.
      </Stop>
    );
  if (done)
    return review ? (
      <Stop title="Approved" onClose={leave}>
        Your browser connects dev mode on {info.origin} by itself. Go back to it there.
      </Stop>
    ) : (
      <Stop title="Connected">Dev mode is on for {info.site}. You can close this window.</Stop>
    );
  if (!review && !frame)
    return (
      <Stop title="Go back to the site">
        This window lost its link to dev mode, which happens after signing in with another service. Press Connect on{' '}
        {info.site} again.
      </Stop>
    );

  const approve = async () => {
    setBusy(true);
    try {
      if (review) {
        const answered = await answerHandoff(review, 'approve');
        if (answered === 'gone') return setEnded(true);
        if (answered !== 'done') {
          toast.error(answered.message);
          return setBusy(false);
        }
      } else {
        const token = await connect({ siteId: info.siteId, origin: info.origin });
        handToFrame(request, info.origin, token);
      }
      setDone(true);
    } catch (e) {
      toast.error(errorText(e));
      setBusy(false);
    }
  };
  const cancel = async () => {
    if (!review) return window.close();
    setBusy(true);
    const answered = await answerHandoff(review, 'deny');
    // Until the core has the answer, the browser keeps waiting: stay, and say why.
    if (typeof answered === 'object') {
      toast.error(answered.message);
      return setBusy(false);
    }
    void navigate('/', { replace: true });
  };

  return (
    <AuthFrame className="max-w-100">
      <AuthHeading mark={false} title={`Connect dev mode on ${info.site}?`}>
        As {info.member}, you can pin anything on <span className="font-mono text-foreground">{info.origin}</span>. Each
        pin becomes an issue in {info.project}.
      </AuthHeading>
      <ul className="mt-6 grid gap-1">
        {TERMS.map(({ icon: Icon, text }) => (
          <li key={text} className="flex min-h-8 items-center gap-3 text-base text-muted-foreground">
            <Icon className="size-4 shrink-0 text-faint-foreground" aria-hidden />
            {text}
          </li>
        ))}
      </ul>
      <div className="mt-7 flex justify-end gap-2">
        <Button variant="ghost" disabled={busy} onClick={() => void cancel()}>
          Cancel
        </Button>
        <Button variant="primary" disabled={busy} onClick={() => void approve()}>
          Connect
        </Button>
      </div>
    </AuthFrame>
  );
}

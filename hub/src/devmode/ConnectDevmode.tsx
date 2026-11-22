import { useMemo, useState, type ReactNode } from 'react';
import { useMutation, useQuery } from 'convex/react';
import { Link, useLocation } from 'react-router';
import { Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import { useAuth } from '@/auth';
import { api } from '../../convex/_generated/api';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { composing } from '@/lib/keys';
import { Logo } from '@/shell/Logo';
import { errorText } from '@/lib/errors';
import { TAG, type Approval } from './embed/protocol';
import { memberRequest, nativeDevmodeToken, type MemberReview } from './member';
import { openerFrame, parseDevmodeRequest, savePendingDevmode, type DevmodeRequest } from './connectRequest';

function Frame({ children }: { children: ReactNode }) {
  return (
    <main className="min-h-dvh px-5 py-6 sm:px-8">
      <Link to="/" className="inline-flex items-center gap-2 text-md font-semibold tracking-[-0.02em]">
        <Logo className="size-6" />
        KRNL OS
      </Link>
      <div className="mx-auto w-full max-w-md py-8 sm:py-12">{children}</div>
    </main>
  );
}

function Stop({ title, children }: { title: string; children: ReactNode }) {
  return (
    <Frame>
      <h1 className="text-xl font-semibold">{title}</h1>
      <p className="mt-3 text-base text-muted-foreground">{children}</p>
      <Button className="mt-5" variant="outline" onClick={() => window.close()}>
        Close
      </Button>
    </Frame>
  );
}

/** Signed out: sign in first, then come back here. */
export function DevmodeSignIn() {
  const { search } = useLocation();
  const { signIn } = useAuth();
  if (!parseDevmodeRequest(search))
    return <Stop title="This request is not valid">Open dev mode on the site again and press Connect.</Stop>;
  return (
    <Frame>
      <h1 className="text-xl font-semibold">Connect dev mode</h1>
      <p className="mt-3 text-base text-muted-foreground">Sign in to KRNL OS to pin issues on this site.</p>
      <Button
        className="mt-6 w-full"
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
    </Frame>
  );
}

/** The approval popup the dev mode frame opens. Approving sends a token for this site and origin to that frame. */
export function ConnectDevmode() {
  const { search } = useLocation();
  const request = useMemo(() => parseDevmodeRequest(search), [search]);
  const token = nativeDevmodeToken();
  if (token && new URLSearchParams(search).get('member') === '1') return <MemberApproval token={token} />;
  if (!request)
    return <Stop title="This request is not valid">Open dev mode on the site again and press Connect.</Stop>;
  return <Approve key={search} request={request} />;
}

function MemberApproval({ token }: { token: string }) {
  const [code, setCode] = useState('');
  const [review, setReview] = useState<MemberReview | null>(null);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<'approved' | 'refused' | null>(null);
  const [error, setError] = useState('');
  async function send(approve?: boolean) {
    if (busy || !/^\d{8}$/.test(code)) return;
    setBusy(true);
    setError('');
    try {
      if (approve === undefined) {
        const result = await memberRequest<MemberReview>(token, { code });
        if (result) setReview(result);
        else setError('This code is unavailable. Check the code or start a new request on the site.');
      } else if (review) {
        const result = await memberRequest<{ state: 'approved' | 'refused' }>(token, {
          code, answer: { review: review.review, approve },
        });
        setReview(null);
        if (result) setDone(result.state);
        else setError('The request ended. Start a new request on the site.');
      }
    } catch {
      setError('KRNL OS could not finish this request. Try again.');
    } finally {
      setBusy(false);
    }
  }
  return (
    <Frame>
      <Card variant="padded" className="space-y-4">
        {done ? (
          <>
            <h1 className="text-xl font-semibold">{done === 'approved' ? 'Request approved' : 'Request refused'}</h1>
            <p className="text-base text-muted-foreground" role="status">
              {done === 'approved'
                ? 'Return to the site to finish connecting Dev mode.'
                : 'The site will see that you refused this request.'}
            </p>
            <Button variant="outline" onClick={() => { setDone(null); setCode(''); }}>Enter another code</Button>
          </>
        ) : review ? (
          <>
            <h1 className="text-xl font-semibold">Connect Dev mode on {review.site}?</h1>
            <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-2 text-base">
              <dt className="text-muted-foreground">Site address</dt>
              <dd className="min-w-0 break-all font-mono text-sm">{review.origin}</dd>
              <dt className="text-muted-foreground">Project</dt>
              <dd className="min-w-0 break-words">{review.project}</dd>
              <dt className="text-muted-foreground">Connecting as</dt>
              <dd className="min-w-0 break-words">{review.member}</dd>
            </dl>
            <p className="text-base text-muted-foreground">
              This browser can file issues with screenshots and request Dev mode passes for this address.
            </p>
            <div className="flex flex-wrap gap-2">
              <Button disabled={busy} onClick={() => void send(true)}>Approve</Button>
              <Button variant="outline" disabled={busy} onClick={() => void send(false)}>Refuse</Button>
            </div>
          </>
        ) : (
          <form onSubmit={(event) => { event.preventDefault(); void send(); }} className="space-y-4">
            <h1 className="text-xl font-semibold">Connect Dev mode</h1>
            <p className="text-base text-muted-foreground">
              Enter the eight-digit code shown by Dev mode on the site you want to connect.
            </p>
            <div className="space-y-1.5">
              <Label htmlFor="devmode-code">Connection code</Label>
              <Input
                id="devmode-code"
                className="font-mono"
                value={code}
                onChange={(event) => setCode(event.target.value.replace(/\D/g, '').slice(0, 8))}
                onKeyDown={(event) => { if (event.key === 'Enter' && composing(event)) event.preventDefault(); }}
                inputMode="numeric"
                autoComplete="off"
                maxLength={8}
                required
              />
            </div>
            <Button type="submit" disabled={busy || code.length !== 8}>{busy ? 'Checking…' : 'Review request'}</Button>
          </form>
        )}
        {error && <p role="alert" className="text-base text-destructive">{error}</p>}
      </Card>
    </Frame>
  );
}

function Approve({ request }: { request: DevmodeRequest }) {
  const info = useQuery(api.devmode.connectInfo, { siteId: request.site, origin: request.origin });
  const connect = useMutation(api.devmode.connect);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const frame = openerFrame();
  if (info === undefined)
    return (
      <Frame>
        <p className="flex items-center gap-2 text-base" role="status">
          <Loader2 className="size-4 animate-spin" aria-hidden /> Loading…
        </p>
      </Frame>
    );
  if (info === null)
    return (
      <Stop title="Dev mode is not set up here">
        {request.origin} is not one of this site's addresses, or you are not in its workspace.
      </Stop>
    );
  if (!info.allowed)
    return (
      <Stop title="You cannot pin on this site">
        You need edit access to {info.project}'s issues. Ask an owner or admin of the workspace.
      </Stop>
    );
  if (done) return <Stop title="Connected">Dev mode is on for {info.site}. You can close this window.</Stop>;
  if (!frame)
    return (
      <Stop title="Go back to the site">
        This window lost its link to dev mode, which happens after signing in with another service. Press Connect on{' '}
        {info.site} again.
      </Stop>
    );

  const approve = async () => {
    setBusy(true);
    try {
      const token = await connect({ siteId: info.siteId, origin: info.origin });
      const approval: Approval = { [TAG]: 'token', site: request.site, origin: info.origin, token };
      frame.postMessage(approval, window.location.origin);
      setDone(true);
      setTimeout(() => window.close(), 800);
    } catch (e) {
      toast.error(errorText(e));
      setBusy(false);
    }
  };

  return (
    <Frame>
      <h1 className="text-xl font-semibold">Connect dev mode on {info.site}?</h1>
      <p className="mt-3 text-base text-muted-foreground">
        As {info.member}, you will be able to pin anything on{' '}
        <span className="font-medium text-foreground">{info.origin}</span>. Each pin becomes an issue in {info.project},
        with screenshots of the page.
      </p>
      <ul className="mt-4 list-disc space-y-1 pl-5 text-base text-muted-foreground">
        <li>Only this browser, on this address, for 30 days.</li>
        <li>The site never sees your KRNL OS sign-in.</li>
        <li>Form fields are blanked out of screenshots.</li>
      </ul>
      <div className="mt-6 flex gap-2">
        <Button className="flex-1" disabled={busy} onClick={() => void approve()}>
          {busy && <Loader2 className="size-4 animate-spin" aria-hidden />}
          Connect
        </Button>
        <Button variant="outline" disabled={busy} onClick={() => window.close()}>
          Cancel
        </Button>
      </div>
    </Frame>
  );
}

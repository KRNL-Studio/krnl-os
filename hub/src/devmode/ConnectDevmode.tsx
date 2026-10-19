import { useMemo, useState, type ReactNode } from 'react';
import { useMutation, useQuery } from 'convex/react';
import { Link, useLocation } from 'react-router';
import { Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import { useAuth } from '@/auth';
import { api } from '../../convex/_generated/api';
import { Button } from '@/components/ui/button';
import { Logo } from '@/shell/Logo';
import { errorText } from '@/lib/errors';
import { TAG, type Approval } from './embed/protocol';
import { openerFrame, parseDevmodeRequest, savePendingDevmode, type DevmodeRequest } from './connectRequest';

function Frame({ children }: { children: ReactNode }) {
  return (
    <main className="min-h-dvh px-5 py-6 sm:px-8">
      <Link to="/" className="inline-flex items-center gap-2 font-display text-lg font-bold">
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
      <h1 className="font-display text-xl font-bold">{title}</h1>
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
      <h1 className="font-display text-xl font-bold">Connect dev mode</h1>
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
  if (!request)
    return <Stop title="This request is not valid">Open dev mode on the site again and press Connect.</Stop>;
  return <Approve key={search} request={request} />;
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
      <h1 className="font-display text-xl font-bold">Connect dev mode on {info.site}?</h1>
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

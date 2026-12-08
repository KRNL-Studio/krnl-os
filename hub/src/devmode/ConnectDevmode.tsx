import { useMemo, useState, type ReactNode } from 'react';
import { useMutation, useQuery } from 'convex/react';
import { useLocation } from 'react-router';
import { Clock, EyeOff, Lock } from 'lucide-react';
import { toast } from 'sonner';
import { useAuth } from '@/auth';
import { api } from '../../convex/_generated/api';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { AuthFrame, AuthHeading } from '@/shell/AuthFrame';
import { errorText } from '@/lib/errors';
import { TAG, type Approval } from './embed/protocol';
import { openerFrame, parseDevmodeRequest, savePendingDevmode, type DevmodeRequest } from './connectRequest';

/** A request that cannot go on: what happened in one line, and Close (the popup was opened for this alone). */
function Stop({ title, children }: { title: string; children: ReactNode }) {
  return (
    <AuthFrame className="max-w-100 text-center">
      <AuthHeading title={title}>{children}</AuthHeading>
      <Button className="mt-7" variant="ghost" onClick={() => window.close()}>
        Close
      </Button>
    </AuthFrame>
  );
}

/** Signed out: sign in first, then come back here. */
export function DevmodeSignIn() {
  const { search } = useLocation();
  const { signIn } = useAuth();
  if (!parseDevmodeRequest(search))
    return <Stop title="This request is not valid">Open dev mode on the site again and press Connect.</Stop>;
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

/** The approval popup the dev mode frame opens. Approving sends a token for this site and origin to that frame. */
export function ConnectDevmode() {
  const { search } = useLocation();
  const request = useMemo(() => parseDevmodeRequest(search), [search]);
  if (!request)
    return <Stop title="This request is not valid">Open dev mode on the site again and press Connect.</Stop>;
  return <Approve key={search} request={request} />;
}

/** What connecting allows, as three compact rows (spec 7, Connect MCP): each one fact with its 16 px icon. */
const TERMS = [
  { icon: Clock, text: 'Only this browser, on this address, for 30 days' },
  { icon: Lock, text: 'The site never sees your KRNL OS sign-in' },
  { icon: EyeOff, text: 'Form fields are blanked out of screenshots' },
];

function Approve({ request }: { request: DevmodeRequest }) {
  const info = useQuery(api.devmode.connectInfo, { siteId: request.site, origin: request.origin });
  const connect = useMutation(api.devmode.connect);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const frame = openerFrame();
  if (info === undefined)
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
  if (info === null)
    return (
      <Stop title="Dev mode is not set up here">
        {request.origin} is not one of this site's addresses, or you are not in its workspace.
      </Stop>
    );
  if (!info.allowed)
    return (
      <Stop title="You cannot pin on this site">
        You need edit access to {info.project}'s issues. Ask an owner or admin.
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
        <Button variant="ghost" disabled={busy} onClick={() => window.close()}>
          Cancel
        </Button>
        <Button variant="primary" disabled={busy} onClick={() => void approve()}>
          Connect
        </Button>
      </div>
    </AuthFrame>
  );
}

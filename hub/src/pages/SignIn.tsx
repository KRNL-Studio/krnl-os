import { useEffect, useRef, useState } from 'react';
import { Navigate, useParams, useSearchParams } from 'react-router';
import { REGEXP_ONLY_DIGITS } from 'input-otp';
import { ArrowLeft } from 'lucide-react';
import { useAuth } from '@/auth';
import { authPost } from '@/auth/api';
import { Button, buttonVariants } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { InputOTP, InputOTPGroup, InputOTPSlot } from '@/components/ui/input-otp';
import { Label } from '@/components/ui/label';
import { savePendingCode } from '@/lib/pending';
import { cn } from '@/lib/utils';
import { composing } from '@/lib/keys';
import { SSO_RESUME_PATH } from '../../shared/sso';
import { AuthFrame } from '@/shell/AuthFrame';
import { Loading } from '@/shell/Loading';
import { Logo } from '@/shell/Logo';

/** Seconds before another code can be sent to the same address. */
const RESEND_AFTER = 30;

/** Where to come back to: ?return= on /signin, otherwise the page that asked for sign-in. */
function returnPath(params: URLSearchParams) {
  const asked = params.get('return');
  if (asked && asked.startsWith('/') && !asked.startsWith('//')) return asked;
  const here = window.location.pathname;
  return here === '/signin' ? '/' : here + window.location.search;
}

/** Signing in to another app through KRNL OS ends at a server address, which the browser must load afresh:
 *  this app's own router has no page there. */
const endsOnTheServer = (back: string) => back === SSO_RESUME_PATH;

/** /signin for someone who is already signed in: on to the app, or, if another app sent them here, back to it.
 *  With ?again=1 it signs them in afresh, which deleting a workspace or an account asks for (KOB-17). */
export function AlreadySignedIn() {
  const [params] = useSearchParams();
  const again = params.get('again') === '1';
  const resume = !again && endsOnTheServer(returnPath(params));
  useEffect(() => {
    if (resume) window.location.replace(SSO_RESUME_PATH);
  }, [resume]);
  if (again) return <SignIn again />;
  return resume ? <Loading /> : <Navigate to="/" replace />;
}

export function SignIn({ joining = false, again = false }: { joining?: boolean; again?: boolean }) {
  const { accept, user } = useAuth();
  const { code: roomCode } = useParams();
  const [params] = useSearchParams();
  const back = returnPath(params);
  const [email, setEmail] = useState(again ? (user?.email ?? '') : '');
  const [sentTo, setSentTo] = useState<string | null>(null);
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(params.get('error'));
  const [wait, setWait] = useState(0);
  const emailField = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!wait) return;
    const t = setTimeout(() => setWait((w) => w - 1), 1000);
    return () => clearTimeout(t);
  }, [wait]);

  // A room code survives the trip to Google or GitHub, and the app opens the room afterwards.
  const keepRoom = () => {
    if (joining && roomCode) savePendingCode(roomCode);
  };

  const send = async (to = email.trim()) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await authPost('email', { email: to });
      setSentTo(to);
      setCode('');
      setWait(RESEND_AFTER);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const verify = async (value = code) => {
    if (busy || !sentTo || value.length !== 6) return;
    setBusy(true);
    setError(null);
    try {
      const session = await authPost('verify', { email: sentTo, code: value });
      keepRoom();
      // Signing in again starts a new session, which the app picks up by loading afresh.
      if (again || endsOnTheServer(back)) {
        // The session cookie is set. Leave this page for the server's, and stay busy until it unloads.
        window.location.assign(back);
        return;
      }
      if (back !== window.location.pathname + window.location.search) window.history.replaceState(null, '', back);
      accept(session);
    } catch (e) {
      setError((e as Error).message);
      setCode('');
      setBusy(false);
    }
  };

  const provider = (name: 'google' | 'github') => `/api/auth/start?provider=${name}&return=${encodeURIComponent(back)}`;

  return (
    <AuthFrame className="text-center">
      <Logo className="mx-auto size-11 drop-shadow-[0_8px_24px_var(--glow)]" />
      {sentTo === null ? (
        <>
          <h1 className="mt-6 font-display text-[1.75rem] leading-tight font-bold tracking-[-0.03em]">
            {again ? 'Sign in again to confirm' : joining ? 'Sign in to enter the room' : 'Sign in to KRNL OS'}
          </h1>
          <p className="mt-2 text-base text-balance text-muted-foreground">
            {again
              ? 'Deleting needs a sign-in from the last 10 minutes. Afterwards you go back to where you were.'
              : joining
                ? 'Someone invited you. Sign in and you go straight in.'
                : 'Chat, issues, docs and boards for you, your team and your agents, in one place.'}
          </p>
          <div className="mt-7 grid gap-2">
            <a
              href={provider('google')}
              onClick={keepRoom}
              className={cn(buttonVariants({ variant: 'outline', size: 'lg' }), 'h-10 w-full')}
            >
              <GoogleIcon /> Continue with Google
            </a>
            <a
              href={provider('github')}
              onClick={keepRoom}
              className={cn(buttonVariants({ variant: 'outline', size: 'lg' }), 'h-10 w-full')}
            >
              <GitHubIcon /> Continue with GitHub
            </a>
          </div>
          <div className="my-5 flex items-center gap-3 text-xs text-muted-foreground" role="separator">
            <span className="h-px flex-1 bg-border" /> or <span className="h-px flex-1 bg-border" />
          </div>
          <form
            className="grid gap-2 text-left"
            onSubmit={(e) => {
              e.preventDefault();
              void send();
            }}
          >
            <Label htmlFor="signin-email">Email</Label>
            <Input
              id="signin-email"
              ref={emailField}
              type="email"
              autoComplete="email"
              inputMode="email"
              placeholder="you@company.com"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && composing(e)) e.preventDefault();
              }}
              aria-invalid={!!error}
              aria-describedby={error ? 'signin-error' : undefined}
              className="h-10"
              required
            />
            <Button type="submit" size="lg" className="mt-1 h-10 w-full" disabled={busy || !email.trim()}>
              {busy ? 'Sending…' : 'Email me a code'}
            </Button>
          </form>
          <p id="signin-error" role="alert" className="mt-3 mb-2 min-h-5 text-sm text-destructive">
            {error}
          </p>
          {again ? (
            <a href={back} className={cn(buttonVariants({ variant: 'ghost', size: 'sm' }))}>
              <ArrowLeft aria-hidden /> Not now
            </a>
          ) : (
            <p className="text-xs text-muted-foreground">
              No password needed. New here? The same steps make your account.
            </p>
          )}
        </>
      ) : (
        <>
          <h1 className="mt-6 font-display text-[1.75rem] leading-tight font-bold tracking-[-0.03em]">
            Check your email
          </h1>
          <p className="mt-2 text-base text-balance text-muted-foreground">
            We sent a 6-digit code to <span className="font-medium text-foreground">{sentTo}</span>. It works for 10
            minutes.
          </p>
          <form
            className="mt-7 flex flex-col items-center gap-4"
            onSubmit={(e) => {
              e.preventDefault();
              void verify();
            }}
          >
            <label htmlFor="signin-code" className="sr-only">
              Sign-in code
            </label>
            <InputOTP
              id="signin-code"
              maxLength={6}
              value={code}
              onChange={(v) => {
                setCode(v);
                setError(null);
              }}
              onComplete={(v: string) => void verify(v)}
              pattern={REGEXP_ONLY_DIGITS}
              inputMode="numeric"
              autoComplete="one-time-code"
              autoFocus
              aria-invalid={!!error}
              aria-describedby={error ? 'signin-error' : undefined}
              disabled={busy}
            >
              <InputOTPGroup>
                {[0, 1, 2, 3, 4, 5].map((i) => (
                  <InputOTPSlot key={i} index={i} className="size-11 font-mono text-lg sm:size-12" />
                ))}
              </InputOTPGroup>
            </InputOTP>
            <p id="signin-error" role="alert" className="min-h-5 text-sm text-destructive">
              {error}
            </p>
            <Button type="submit" size="lg" className="h-10 w-full" disabled={busy || code.length !== 6}>
              {busy ? 'Signing in…' : 'Sign in'}
            </Button>
          </form>
          <div className="mt-4 flex items-center justify-between gap-2 text-sm">
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                setSentTo(null);
                setError(null);
                setTimeout(() => emailField.current?.focus());
              }}
            >
              <ArrowLeft aria-hidden /> Different email
            </Button>
            <Button variant="ghost" size="sm" disabled={busy || wait > 0} onClick={() => void send(sentTo)}>
              {wait > 0 ? `Send again in ${wait}s` : 'Send a new code'}
            </Button>
          </div>
        </>
      )}
    </AuthFrame>
  );
}

function GoogleIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden className="size-4">
      <path
        fill="#4285F4"
        d="M23.5 12.3c0-.8-.1-1.6-.2-2.3H12v4.5h6.5a5.6 5.6 0 0 1-2.4 3.6v3h3.9c2.2-2.1 3.5-5.1 3.5-8.8Z"
      />
      <path fill="#34A853" d="M12 24c3.2 0 6-1.1 7.9-2.9l-3.9-3a7.2 7.2 0 0 1-10.8-3.8h-4v3.1A12 12 0 0 0 12 24Z" />
      <path fill="#FBBC05" d="M5.2 14.3a7.2 7.2 0 0 1 0-4.6V6.6h-4a12 12 0 0 0 0 10.8l4-3.1Z" />
      <path fill="#EA4335" d="M12 4.8c1.8 0 3.4.6 4.6 1.8l3.4-3.4A12 12 0 0 0 1.2 6.6l4 3.1A7.2 7.2 0 0 1 12 4.8Z" />
    </svg>
  );
}

function GitHubIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden className="size-4" fill="currentColor">
      <path d="M12 .3a12 12 0 0 0-3.8 23.4c.6.1.8-.3.8-.6v-2.2c-3.3.7-4-1.4-4-1.4-.6-1.4-1.4-1.8-1.4-1.8-1-.7.1-.7.1-.7 1.2.1 1.8 1.2 1.8 1.2 1 1.8 2.8 1.3 3.5 1 .1-.8.4-1.3.7-1.6-2.7-.3-5.5-1.3-5.5-6 0-1.2.5-2.3 1.2-3.1-.1-.4-.5-1.6.1-3.2 0 0 1-.3 3.3 1.2a11.5 11.5 0 0 1 6 0c2.3-1.5 3.3-1.2 3.3-1.2.6 1.6.2 2.8.1 3.2.8.8 1.2 1.9 1.2 3.1 0 4.6-2.8 5.6-5.5 5.9.5.4.8 1.1.8 2.2v3.3c0 .3.2.7.8.6A12 12 0 0 0 12 .3Z" />
    </svg>
  );
}

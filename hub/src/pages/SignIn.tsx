import { useState } from 'react';
import { useAuthActions } from '@convex-dev/auth/react';
import { Link, useParams, useSearchParams } from 'react-router';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { savePendingCode } from '@/lib/pending';
import { errorText } from '@/lib/errors';
import { Logo } from '@/shell/Logo';

export function SignIn({ joining = false }: { joining?: boolean }) {
  const { signIn } = useAuthActions();
  const { code } = useParams();
  const [search] = useSearchParams();
  const [flow, setFlow] = useState<'signIn' | 'signUp'>(joining || search.get('mode') === 'signup' ? 'signUp' : 'signIn');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const signingUp = flow === 'signUp';

  return (
    <main className="flex min-h-dvh flex-col items-center justify-center px-4">
      <div className="w-full max-w-sm">
        <Link to="/" aria-label="Atlas home" className="mx-auto mb-8 block w-fit">
          <Logo className="size-10" />
        </Link>
        <h1 className="text-center text-2xl font-semibold tracking-tight">
          {joining ? 'Sign in to enter the room' : 'Atlas'}
        </h1>
        <p className="mt-3 text-center text-balance text-muted-foreground">
          {joining
            ? 'Someone invited you. Sign in and you go straight in.'
            : 'Chat, issues, docs and canvases for you, your team and your agents — in one place.'}
        </p>
        <form
          className="mt-8 space-y-4"
          onSubmit={async (e) => {
            e.preventDefault();
            setError('');
            setBusy(true);
            if (joining && code) savePendingCode(code);
            const form = new FormData(e.currentTarget);
            form.set('flow', flow);
            try {
              await signIn('password', form);
            } catch (err) {
              const text = errorText(err);
              setError(
                /InvalidSecret|InvalidAccountId|Invalid password/i.test(text)
                  ? signingUp
                    ? 'That email already has an account. Sign in instead.'
                    : 'Wrong email or password.'
                  : /already exists/i.test(text)
                    ? 'That email already has an account. Sign in instead.'
                    : text,
              );
            } finally {
              setBusy(false);
            }
          }}
        >
          {signingUp && (
            <div className="space-y-2">
              <Label htmlFor="name">Your name</Label>
              <Input id="name" name="name" autoComplete="name" placeholder="How people here will see you" />
            </div>
          )}
          <div className="space-y-2">
            <Label htmlFor="email">Email</Label>
            <Input id="email" name="email" type="email" autoComplete="email" required autoFocus />
          </div>
          <div className="space-y-2">
            <Label htmlFor="password">Password</Label>
            <Input
              id="password"
              name="password"
              type="password"
              autoComplete={signingUp ? 'new-password' : 'current-password'}
              minLength={8}
              required
              aria-describedby={signingUp ? 'password-hint' : undefined}
            />
            {signingUp && <p id="password-hint" className="text-xs text-muted-foreground">At least 8 characters.</p>}
          </div>
          {error && (
            <p className="text-sm text-destructive" role="alert">
              {error}
            </p>
          )}
          <Button type="submit" size="lg" className="w-full" disabled={busy}>
            {signingUp ? (joining ? 'Create account and join' : 'Create account') : joining ? 'Sign in and join' : 'Sign in'}
          </Button>
        </form>
        <p className="mt-4 text-center text-sm text-muted-foreground">
          {signingUp ? 'Have an account?' : 'New here?'}{' '}
          <button
            type="button"
            className="font-medium text-foreground underline-offset-4 hover:underline"
            onClick={() => {
              setFlow(signingUp ? 'signIn' : 'signUp');
              setError('');
            }}
          >
            {signingUp ? 'Sign in' : 'Create an account'}
          </button>
        </p>
      </div>
    </main>
  );
}

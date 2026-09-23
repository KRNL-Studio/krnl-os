import { useAuth } from '@workos-inc/authkit-react';
import { useParams } from 'react-router';
import { Button } from '@/components/ui/button';
import { savePendingCode } from '@/lib/pending';
import { Logo } from '@/shell/Logo';

export function SignIn({ joining = false }: { joining?: boolean }) {
  const { signIn } = useAuth();
  const { code } = useParams();
  const go = () => {
    if (joining && code) savePendingCode(code);
    void signIn();
  };
  return (
    <main className="flex min-h-dvh flex-col items-center justify-center px-4">
      <div className="w-full max-w-sm text-center">
        <Logo className="mx-auto mb-8 size-10" />
        <h1 className="text-2xl font-semibold tracking-tight">
          {joining ? 'Sign in to enter the room' : 'Atlas'}
        </h1>
        <p className="mt-3 text-balance text-muted-foreground">
          {joining
            ? 'Someone invited you. Sign in and you go straight in.'
            : 'Chat, issues, docs and canvases for you, your team and your agents — in one place.'}
        </p>
        <Button size="lg" className="mt-8 w-full" onClick={go}>
          {joining ? 'Sign in and join' : 'Sign in'}
        </Button>
        <p className="mt-4 text-xs text-muted-foreground">Email, Google or GitHub. No password needed.</p>
      </div>
    </main>
  );
}

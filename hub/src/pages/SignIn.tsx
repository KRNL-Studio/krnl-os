import { useAuth } from '@workos-inc/authkit-react';
import { useParams } from 'react-router';
import { Button } from '@/components/ui/button';
import { savePendingCode } from '@/lib/pending';
import { AuthFrame } from '@/shell/AuthFrame';
import { Logo } from '@/shell/Logo';

export function SignIn({ joining = false }: { joining?: boolean }) {
  const { signIn } = useAuth();
  const { code } = useParams();
  const go = () => {
    if (joining && code) savePendingCode(code);
    void signIn();
  };
  return (
    <AuthFrame className="text-center">
      <Logo className="mx-auto size-11 drop-shadow-[0_8px_24px_var(--glow)]" />
      <h1 className="mt-6 font-display text-[1.75rem] leading-tight font-bold tracking-[-0.03em]">
        {joining ? 'Sign in to enter the room' : 'Sign in to KRNL OS'}
      </h1>
      <p className="mt-2 text-base text-balance text-muted-foreground">
        {joining
          ? 'Someone invited you. Sign in and you go straight in.'
          : 'Chat, issues, docs and boards for you, your team and your agents, in one place.'}
      </p>
      <Button size="lg" className="mt-7 h-10 w-full" onClick={go}>
        {joining ? 'Sign in and join' : 'Continue'}
      </Button>
      <p className="mt-4 text-xs text-muted-foreground">Email, Google or GitHub. No password needed.</p>
    </AuthFrame>
  );
}

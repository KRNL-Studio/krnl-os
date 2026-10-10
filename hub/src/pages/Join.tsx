import { useEffect, useRef, useState } from 'react';
import { useMutation } from 'convex/react';
import { Link, useNavigate, useParams } from 'react-router';
import { REGEXP_ONLY_DIGITS_AND_CHARS } from 'input-otp';
import { api } from '../../convex/_generated/api';
import { Button } from '@/components/ui/button';
import { InputOTP, InputOTPGroup, InputOTPSeparator, InputOTPSlot } from '@/components/ui/input-otp';
import { errorText } from '@/lib/errors';
import { Logo } from '@/shell/Logo';
import { AuthFrame } from '@/shell/AuthFrame';

const clean = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);

/** Enter a room code, like an old game lobby: eight characters and you're in. */
export function Join({ embedded = false }: { embedded?: boolean }) {
  const params = useParams();
  const [code, setCode] = useState(clean(params.code ?? ''));
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const enter = useMutation(api.rooms.enter);
  const navigate = useNavigate();
  const tried = useRef('');

  const submit = async (value = code) => {
    if (value.length !== 8 || busy) return;
    tried.current = value;
    setBusy(true);
    setError(null);
    try {
      const r = await enter({ code: value });
      if (!r.ok) {
        setError(r.error);
        setBusy(false);
        return;
      }
      navigate(r.projectId ? `/w/${r.workspaceId}/p/${r.projectId}` : `/w/${r.workspaceId}/inbox`, { replace: true });
    } catch (e) {
      setError(errorText(e));
      setBusy(false);
    }
  };

  // A code that arrived in the link goes straight through.
  useEffect(() => {
    if (code.length === 8 && tried.current !== code) void submit(code);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const body = (
    <div className="w-full max-w-md text-center">
      {!embedded && <Logo className="mx-auto mb-8 size-10" />}
      <h1 className="font-display text-[2rem] leading-tight font-bold tracking-[-0.03em]">Enter a room code</h1>
      <p className="mt-2 text-muted-foreground">Eight letters and numbers, from whoever invited you.</p>
      <form
        className="mt-8 flex flex-col items-center gap-6"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <label htmlFor="room-code" className="sr-only">Room code</label>
        <InputOTP
          id="room-code"
          maxLength={8}
          value={code}
          onChange={(v) => {
            setCode(clean(v));
            setError(null);
          }}
          onComplete={(v: string) => void submit(clean(v))}
          pattern={REGEXP_ONLY_DIGITS_AND_CHARS}
          pasteTransformer={clean}
          autoFocus
          aria-invalid={!!error}
          aria-describedby={error ? 'room-code-error' : undefined}
          disabled={busy}
        >
          <InputOTPGroup>
            {[0, 1, 2, 3].map((i) => (
              <InputOTPSlot key={i} index={i} className="size-12 font-mono text-xl uppercase sm:size-14 sm:text-xl" />
            ))}
          </InputOTPGroup>
          <InputOTPSeparator />
          <InputOTPGroup>
            {[4, 5, 6, 7].map((i) => (
              <InputOTPSlot key={i} index={i} className="size-12 font-mono text-xl uppercase sm:size-14 sm:text-xl" />
            ))}
          </InputOTPGroup>
        </InputOTP>
        <p id="room-code-error" role="alert" className="min-h-5 text-base text-destructive">
          {error}
        </p>
        <Button type="submit" size="lg" className="w-full max-w-xs" disabled={code.length !== 8 || busy}>
          {busy ? 'Opening…' : 'Enter'}
        </Button>
      </form>
      {!embedded && (
        <p className="mt-8 text-base text-muted-foreground">
          No code? <Link className="text-primary underline-offset-4 hover:underline" to="/welcome">Start your own workspace</Link>
        </p>
      )}
    </div>
  );
  if (embedded) return body;
  return <AuthFrame className="max-w-lg">{body}</AuthFrame>;
}

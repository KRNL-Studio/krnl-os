import { useEffect, useRef, useState } from 'react';
import { useMutation } from 'convex/react';
import { Link, useNavigate, useParams } from 'react-router';
import { REGEXP_ONLY_DIGITS_AND_CHARS } from 'input-otp';
import { ArrowLeft } from 'lucide-react';
import { api } from '../../convex/_generated/api';
import { Button } from '@/components/ui/button';
import { InputOTP, InputOTPGroup, InputOTPSeparator, InputOTPSlot } from '@/components/ui/input-otp';
import { errorText } from '@/lib/errors';
import { useEscapeGoesBack, useGoBack } from '@/lib/back';
import { AuthFrame, AuthHeading, authCodeSlotClass, authLinkClass } from '@/shell/AuthFrame';
import { ROOM_CODE_LENGTH, normaliseRoomCode } from '../../shared/roomCode';

const HALF = ROOM_CODE_LENGTH / 2;

/**
 * Join with a code (docs/design/kernel-ui-spec.md 7, Sign-in and join): one mono code field, slot by slot, read as
 * XXXX-XXXX. Whatever is pasted (with the dash, spaces, lower case, a typographic dash) is cleaned by the same function
 * the server uses, so a code that joins from one client joins from every client. A whole code joins at once.
 */
export function Join({ embedded = false }: { embedded?: boolean }) {
  const params = useParams();
  const [code, setCode] = useState(() => normaliseRoomCode(params.code ?? '').slice(0, ROOM_CODE_LENGTH));
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const enter = useMutation(api.rooms.enter);
  const navigate = useNavigate();
  const tried = useRef('');
  const field = useRef<HTMLInputElement>(null);
  // Reached from the account menu or the command menu, outside the shell: Back and Escape return there.
  const back = useGoBack();
  useEscapeGoesBack(back, !embedded && !busy);

  const submit = async (value = code) => {
    if (busy) return;
    if (value.length !== ROOM_CODE_LENGTH) {
      setError(`An invite code has ${ROOM_CODE_LENGTH} letters and numbers.`);
      return;
    }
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

  // The field is disabled while a join runs, which takes its focus. When the code is refused, focus goes back to it,
  // so the person can correct the code without finding the field again.
  useEffect(() => {
    if (error && !busy) field.current?.focus();
  }, [error, busy]);

  // A code that arrived in the link goes straight through.
  useEffect(() => {
    if (code.length === ROOM_CODE_LENGTH && tried.current !== code) void submit(code);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const body = (
    <div className="w-full text-center">
      <AuthHeading title="Join with a code" mark={!embedded}>
        Paste or type the code you were sent.
      </AuthHeading>
      <form
        className="mt-8 flex flex-col items-center gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <label htmlFor="room-code" className="sr-only">
          Invite code
        </label>
        <InputOTP
          ref={field}
          id="room-code"
          maxLength={ROOM_CODE_LENGTH}
          value={code}
          onChange={(v) => {
            setCode(normaliseRoomCode(v));
            setError(null);
          }}
          onComplete={(v: string) => {
            const whole = normaliseRoomCode(v);
            if (tried.current !== whole) void submit(whole);
          }}
          pattern={REGEXP_ONLY_DIGITS_AND_CHARS}
          pasteTransformer={(pasted) => normaliseRoomCode(pasted).slice(0, ROOM_CODE_LENGTH)}
          autoFocus
          autoComplete="off"
          autoCapitalize="characters"
          autoCorrect="off"
          aria-invalid={!!error}
          aria-describedby={error ? 'room-code-error' : undefined}
          disabled={busy}
        >
          <InputOTPGroup>
            {Array.from({ length: HALF }, (_, i) => (
              <InputOTPSlot key={i} index={i} className={authCodeSlotClass} />
            ))}
          </InputOTPGroup>
          <InputOTPSeparator className="px-1 text-faint-foreground" />
          <InputOTPGroup>
            {Array.from({ length: HALF }, (_, i) => (
              <InputOTPSlot key={i} index={HALF + i} className={authCodeSlotClass} />
            ))}
          </InputOTPGroup>
        </InputOTP>
        <p id="room-code-error" role="alert" className="min-h-5 text-sm text-danger-fg">
          {error}
        </p>
        <Button type="submit" size="lg" className="w-full" disabled={code.length !== ROOM_CODE_LENGTH || busy}>
          {busy ? 'Joining…' : 'Join'}
        </Button>
      </form>
      {!embedded && (
        <p className="auth-links mt-6 flex items-center justify-center gap-4">
          <Button variant="link" size="sm" className={authLinkClass} onClick={back}>
            <ArrowLeft aria-hidden /> Back
          </Button>
          <Link className={authLinkClass} to="/welcome">
            Start your own workspace
          </Link>
        </p>
      )}
    </div>
  );
  if (embedded) return body;
  return <AuthFrame>{body}</AuthFrame>;
}

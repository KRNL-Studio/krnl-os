import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery } from 'convex/react';
import { Link, useNavigate, useParams } from 'react-router';
import { REGEXP_ONLY_DIGITS_AND_CHARS } from 'input-otp';
import { api } from '../../shared/api';
import { useServerReason } from '@/components/serverAction';
import { Button } from '@/components/ui/button';
import { InputOTP, InputOTPGroup, InputOTPSeparator, InputOTPSlot } from '@/components/ui/input-otp';
import { errorText } from '@/lib/errors';
import { useEscapeGoesBack, useGoBack } from '@/lib/back';
import { Front, FrontTitle } from '@/shell/Front';
import { keep } from '@/start/kept';
import { ROOM_CODE_LENGTH, normaliseRoomCode } from '../../shared/roomCode';

const HALF = ROOM_CODE_LENGTH / 2;

/**
 * Join with a code (docs/design/kernel-ui-spec.md 7, Sign-in and join): one mono code field, slot by slot, read as
 * XXXX-XXXX. Whatever is pasted (with the dash, spaces, lower case, a typographic dash) is cleaned by the same function
 * the server uses, so a code that joins from one client joins from every client. A whole code joins at once.
 */
export function Join() {
  const params = useParams();
  const [code, setCode] = useState(() => normaliseRoomCode(params.code ?? '').slice(0, ROOM_CODE_LENGTH));
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const reason = useServerReason();
  const enter = useMutation(api.rooms.enter);
  const me = useQuery(api.users.me);
  const mine = useQuery(api.workspaces.mine);
  const navigate = useNavigate();
  const tried = useRef('');
  const field = useRef<HTMLInputElement>(null);
  // Reached from the account menu or the command menu, outside the shell: Back and Escape return there.
  const back = useGoBack();
  useEscapeGoesBack(back, !busy);

  const submit = async (value = code) => {
    if (busy) return;
    if (reason) return setError(reason);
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
      const to = r.projectId ? `/w/${r.workspaceId}/p/${r.projectId}` : `/w/${r.workspaceId}/today`;
      // Their first workspace: first run asks what it needs to, then opens this.
      if (me && mine?.length === 0) keep(me._id, { workspaceId: r.workspaceId, to });
      navigate(me && mine?.length === 0 ? '/' : to, { replace: true });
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

  // A code that arrived in the link goes straight through, once it is known whether this is their first workspace.
  const known = !!me && !!mine;
  const [linked] = useState(code);
  useEffect(() => {
    if (known && linked.length === ROOM_CODE_LENGTH && tried.current !== linked) void submit(linked);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [known]);

  const half = (from: number) => (
    <InputOTPGroup>
      {Array.from({ length: HALF }, (_, i) => (
        <InputOTPSlot key={i} index={from + i} className="front-slot" />
      ))}
    </InputOTPGroup>
  );
  return (
    <Front>
      <FrontTitle>Join with a code</FrontTitle>
      <p>Paste or type the code you were sent.</p>
      <form
        className="front-code"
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
          {half(0)}
          <InputOTPSeparator />
          {half(HALF)}
        </InputOTP>
        <p id="room-code-error" role="alert" className="front-error">
          {error}
        </p>
        <div className="front-acts">
          <Button type="submit" disabled={code.length !== ROOM_CODE_LENGTH || busy}>
            {busy ? 'Joining…' : 'Join'}
          </Button>
        </div>
      </form>
      <div className="front-more">
        <Button variant="link" onClick={back}>
          Back
        </Button>
        <Link to="/welcome">Start your own workspace</Link>
      </div>
    </Front>
  );
}

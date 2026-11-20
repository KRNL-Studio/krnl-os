import { useEffect, useRef, useState } from 'react';
import { useMutation } from 'convex/react';
import { Link, useNavigate, useParams } from 'react-router';
import { ArrowLeft } from 'lucide-react';
import { api } from '../../convex/_generated/api';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { errorText } from '@/lib/errors';
import { composing } from '@/lib/keys';
import { useEscapeGoesBack, useGoBack } from '@/lib/back';
import { Logo } from '@/shell/Logo';
import { AuthFrame } from '@/shell/AuthFrame';
import { ROOM_CODE_LENGTH, normaliseRoomCode } from '../../shared/roomCode';

/** Enter a room code, like an old game lobby: eight characters and you're in. The field keeps what
 *  was typed or pasted, dash and spaces included; the code is cleaned only to join, by the same
 *  function the server uses. */
export function Join({ embedded = false }: { embedded?: boolean }) {
  const params = useParams();
  const [text, setText] = useState(params.code ?? '');
  const code = normaliseRoomCode(text);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const enter = useMutation(api.rooms.enter);
  const navigate = useNavigate();
  const tried = useRef('');
  // Reached from the account menu or the command menu, outside the shell: Back and Escape return there.
  const back = useGoBack();
  useEscapeGoesBack(back, !embedded && !busy);

  const submit = async (value = code) => {
    if (busy) return;
    if (value.length !== ROOM_CODE_LENGTH) {
      setError(`A room code has ${ROOM_CODE_LENGTH} letters and numbers.`);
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

  // A code that arrived in the link goes straight through.
  useEffect(() => {
    if (code.length === ROOM_CODE_LENGTH && tried.current !== code) void submit(code);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const body = (
    <div className="w-full max-w-md text-center">
      {!embedded && (
        <button
          type="button"
          onClick={back}
          className="-mt-2 mb-4 flex items-center gap-2 text-base text-muted-foreground hover:text-foreground"
        >
          <ArrowLeft className="size-4" aria-hidden /> Back
        </button>
      )}
      {!embedded && <Logo className="mx-auto mb-8 size-10" />}
      <h1 className="font-display text-2xl leading-tight font-bold tracking-[-0.03em]">Enter a room code</h1>
      <p className="mt-2 text-muted-foreground">Eight letters and numbers, from whoever invited you. Paste it with or without the dash.</p>
      <form
        className="mt-8 flex flex-col items-center gap-6"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <label htmlFor="room-code" className="sr-only">Room code</label>
        <Input
          id="room-code"
          value={text}
          onChange={(e) => {
            setText(e.target.value);
            setError(null);
          }}
          onKeyDown={(e) => {
            if (e.key !== 'Enter') return;
            // Enter joins, like the button. While an input method is composing it accepts the word instead.
            e.preventDefault();
            if (!composing(e)) void submit();
          }}
          placeholder="XXXX-XXXX"
          autoFocus
          autoComplete="off"
          autoCapitalize="characters"
          autoCorrect="off"
          spellCheck={false}
          aria-invalid={!!error}
          aria-describedby={error ? 'room-code-error' : undefined}
          readOnly={busy}
          className="h-14 max-w-xs text-center font-mono text-2xl tracking-[0.2em] uppercase placeholder:tracking-[0.2em] md:text-2xl"
        />
        <p id="room-code-error" role="alert" className="min-h-5 text-base text-destructive">
          {error}
        </p>
        <Button type="submit" size="lg" className="w-full max-w-xs" disabled={code.length !== ROOM_CODE_LENGTH || busy}>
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

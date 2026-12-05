import { useCallback, useEffect, useState } from 'react';
import { useLocation, useNavigate } from 'react-router';
import { ArrowRightLeft, Check, Circle, CircleAlert, Loader2, PauseCircle, ShieldCheck, TriangleAlert, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Label } from '@/components/ui/label';
import { OptionSelect } from '@/components/OptionSelect';
import { switchHome, useHomeList, useHomesContext } from '@/homes/context';
import {
  MOVE_STEPS,
  canMove,
  cancelMove,
  finishMove,
  homeAt,
  moveTargets,
  interruptedMove,
  moveStatus,
  resumeMove,
  startMove,
  stepState,
  type InterruptedMove,
  type MoveDirection,
  type MoveProgress,
  type MoveState,
} from '@/homes/move';
import { isRemote, LOCAL_HOME_ID, type WorkspaceHome } from '@/homes/types';
import { SettingsGroup, SettingsRow } from '@/pages/SettingsSection';
import { useAuth } from '@/auth';
import { activeHomeClient, fetchOn } from '@/homes/active';
import { HOME_BEARER } from '@/homes/transport';
import { isMac } from '@/lib/keys';
import { cn } from '@/lib/utils';

/*
 * Settings, Move: move this computer's home to a server it is signed in to, or bring it back (krnl-api moves.rs).
 * The desktop app runs the move. Only its window shows this, and only where the open home's core answers
 * /api/admin/move for its admin. In a browser, on an older core or for someone else, nothing is drawn.
 *
 * In the settings page it is one group of 56 px rows (spec 7, Settings). The move itself runs in a `md` dialog
 * (spec 3.11) that keeps one layout from start to end: what will happen, then each step with the bytes sent, then
 * how it ended in one plain line, so a long and risky wait reads calmly.
 */

const THIS_COMPUTER = isMac ? 'this Mac' : 'this computer';

const size = (n: number) =>
  n >= 1024 * 1024 * 1024
    ? `${(n / 1024 / 1024 / 1024).toFixed(1)} GB`
    : n >= 1024 * 1024
      ? `${(n / 1024 / 1024).toFixed(1)} MB`
      : `${Math.max(1, Math.round(n / 1024))} KB`;

export function SettingsMoveWorkspace() {
  const homes = useHomesContext();
  if (!homes || !canMove()) return null;
  return <MoveGroup />;
}

function MoveGroup() {
  const ctx = useHomesContext()!;
  const list = useHomeList(ctx.registry);
  const { getAccessToken } = useAuth();
  const location = useLocation();
  const navigate = useNavigate();
  const [state, setState] = useState<MoveState | null>(null);
  const [loads, setLoads] = useState(0);
  const [open, setOpen] = useState(false);

  // The open home's own answer, signed as the person: on a remote home its transport signs it.
  const read = useCallback(async (): Promise<MoveState | null> => {
    const client = activeHomeClient();
    const token = client?.transport.remote ? HOME_BEARER : await getAccessToken();
    if (!token) return null;
    const res = await fetchOn(client, '/api/admin/move', { headers: { Authorization: `Bearer ${token}` } });
    return res.ok ? ((await res.json()) as MoveState) : null;
  }, [getAccessToken]);
  useEffect(() => {
    let gone = false;
    read()
      .catch(() => null)
      .then((s) => !gone && setState(s))
      .catch(() => {});
    return () => {
      gone = true;
    };
  }, [read, ctx.home.id, loads]);

  // A move still running (the window reloads when a workspace comes back here) opens the dialog.
  useEffect(() => {
    void moveStatus()
      .then((p) => p?.standing === 'running' && setOpen(true))
      .catch(() => {});
  }, []);
  // A move that did not end (the app quit in the middle, or putting things back could not reach a home).
  const [interrupted, setInterrupted] = useState<InterruptedMove | null>(null);
  useEffect(() => {
    let gone = false;
    void interruptedMove().then((m) => !gone && setInterrupted(m));
    return () => {
      gone = true;
    };
  }, [loads, open]);

  if (interrupted)
    return (
      <SettingsGroup title="Move" id="move">
        <InterruptedNotice move={interrupted} onSorted={() => setLoads((n) => n + 1)} />
      </SettingsGroup>
    );
  if (!state) return null;
  // Asked for from the workspace menu.
  const showing = open || location.hash === '#move';
  const remote = isRemote(ctx.home);
  const servers = moveTargets(list);
  const movedTo = state.movedTo;
  const there = movedTo ? homeAt(list, movedTo.url) : undefined;

  return (
    <SettingsGroup title="Move" id="move" data-testid="move-card">
      {movedTo ? (
        <SettingsRow
          icon={ArrowRightLeft}
          title={`Moved to ${movedTo.name || movedTo.url}`}
          description="This copy is read-only here"
        >
          {there && (
            <Button variant="secondary" size="sm" onClick={() => switchHome(ctx.registry, there.id)}>
              Open it there
            </Button>
          )}
        </SettingsRow>
      ) : remote ? (
        <SettingsRow
          icon={ArrowRightLeft}
          title="Bring this home back"
          description={`Every workspace on ${ctx.home.name} moves to ${THIS_COMPUTER}`}
          help={`${ctx.home.name} keeps a read-only copy, marked as moved. Changes pause on both while the copy is sent and checked.`}
        >
          <Button variant="secondary" size="sm" onClick={() => setOpen(true)}>
            Bring it back
          </Button>
        </SettingsRow>
      ) : (
        <SettingsRow
          icon={ArrowRightLeft}
          title="Move this home"
          description={
            servers.length === 0
              ? 'Add a server from the workspace menu first'
              : `Every workspace on ${THIS_COMPUTER} moves to a server you are signed in to`
          }
          help={`Changes pause while it moves, and ${THIS_COMPUTER} keeps a read-only copy, marked as moved.`}
        >
          {servers.length > 0 && (
            <Button variant="secondary" size="sm" onClick={() => setOpen(true)}>
              Move
            </Button>
          )}
        </SettingsRow>
      )}
      {showing && (remote || servers.length > 0) && (
        <MoveDialog
          direction={remote ? 'back' : 'away'}
          servers={remote ? [ctx.home] : servers}
          onClose={() => {
            setOpen(false);
            if (location.hash)
              void navigate({ pathname: location.pathname, search: location.search }, { replace: true });
            setLoads((n) => n + 1);
          }}
          onOpen={(home) => switchHome(ctx.registry, home?.id ?? LOCAL_HOME_ID)}
        />
      )}
    </SettingsGroup>
  );
}

/** A move that did not end: resume checks both homes, then finishes the move or puts both back. If the
 *  other home cannot be reached, the person may resume here alone, told what that risks. */
export function InterruptedNotice({ move, onSorted }: { move: InterruptedMove; onSorted: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const other = move.direction === 'away' ? move.target : move.source;
  const resume = async (anyway: boolean) => {
    setBusy(true);
    setError(null);
    try {
      const how = await resumeMove(anyway);
      setDone(
        how === 'finished'
          ? `The move is finished. The workspace now lives in ${move.target}.`
          : `Nothing moved. ${move.source} takes changes again.`,
      );
      onSorted();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div data-testid="move-interrupted">
      <SettingsRow
        icon={TriangleAlert}
        title="A move did not finish"
        description={`The move to ${move.target} stopped part way, and changes are paused`}
        help={`Resume checks both homes. If the copy in ${move.target} is complete and marked, the move finishes. If not, ${move.source} takes changes again. Until then nothing is written in two places.`}
        below={
          (done || error) && (
            <div className="grid gap-2 pl-7 max-md:pl-0">
              {done && (
                <p className="flex items-center gap-2 text-sm text-foreground" role="status">
                  <Check className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                  {done}
                </p>
              )}
              {error && (
                <>
                  <p className="text-sm text-danger-fg" role="alert">
                    {error}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    If {other} is gone for good, you can let {move.source} take changes without checking it. Only do
                    this if you will never open {other} again: a copy there could otherwise be written as well.
                  </p>
                  <div>
                    <Button variant="ghost" size="sm" className="-ml-2" onClick={() => void resume(true)} disabled={busy}>
                      Resume {move.source} anyway
                    </Button>
                  </div>
                </>
              )}
            </div>
          )
        }
      >
        {!done && (
          <Button variant="secondary" size="sm" onClick={() => void resume(false)} disabled={busy}>
            Resume
          </Button>
        )}
      </SettingsRow>
    </div>
  );
}

const ENDED: Record<string, string> = {
  done: 'Moved',
  unfinished: 'Almost there',
  failed: 'The move stopped',
  cancelled: 'The move was cancelled',
};

/** One step of the move: a 16 px glyph, its name, and for the copy, the bytes sent with a 2 px bar. */
function StepRow({
  label,
  at,
  stopped,
  running,
  bytes,
}: {
  label: string;
  at: 'done' | 'now' | 'later';
  stopped: boolean;
  running: boolean;
  bytes?: { sent: number; total: number };
}) {
  const share = bytes && bytes.total > 0 ? Math.min(1, bytes.sent / bytes.total) : 0;
  return (
    <li data-state={stopped ? 'stopped' : at} className="grid">
      <div className="flex h-8 items-center gap-3 max-md:h-11">
        <span className="flex size-4 shrink-0 items-center justify-center" aria-hidden>
          {stopped ? (
            <X className="size-4 text-danger-fg" />
          ) : at === 'done' ? (
            <Check className="size-4 text-muted-foreground" />
          ) : at === 'now' && running ? (
            <Loader2 className="size-3.5 animate-spin text-foreground" />
          ) : (
            <Circle className="size-3.5 text-faint-foreground" />
          )}
        </span>
        <span
          className={cn(
            'min-w-0 flex-1 truncate text-sm',
            at === 'now' && !stopped ? 'font-medium text-foreground' : at === 'done' ? 'text-muted-foreground' : 'text-subtle-foreground',
          )}
        >
          {label}
        </span>
        {bytes && bytes.total > 0 && at !== 'later' && (
          <span className="shrink-0 font-mono text-xs text-subtle-foreground tabular-nums">
            {size(bytes.sent)} of {size(bytes.total)}
          </span>
        )}
      </div>
      {bytes && bytes.total > 0 && at === 'now' && (
        <div className="mb-1 ml-7 h-0.5 overflow-hidden rounded-full bg-fill-selected" aria-hidden>
          <div className="h-full bg-foreground transition-[width] duration-(--dur-base) ease-out" style={{ width: `${share * 100}%` }} />
        </div>
      )}
    </li>
  );
}

export function MoveDialog({
  direction,
  servers,
  onClose,
  onOpen,
}: {
  direction: MoveDirection;
  servers: WorkspaceHome[];
  onClose: () => void;
  /** Open the moved home: a server, or null for this computer's own. */
  onOpen: (home: WorkspaceHome | null) => void;
}) {
  const [chosen, setChosen] = useState(servers[0]?.id ?? '');
  const [progress, setProgress] = useState<MoveProgress | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const server = servers.find((s) => s.id === chosen) ?? servers[0];
  const running = progress?.standing === 'running';
  const [asked, setAsked] = useState(0);

  // A move already running (this window reloaded) is shown where it stands.
  useEffect(() => {
    let gone = false;
    void moveStatus()
      .then((p) => {
        if (!gone && p?.standing === 'running') setProgress(p);
      })
      .catch(() => {});
    return () => {
      gone = true;
    };
  }, []);
  // While it runs, ask the app how it stands. A refusal is asked again: the core here may be starting again
  // with the moved workspace.
  useEffect(() => {
    if (!running) return;
    const timer = setTimeout(() => {
      void moveStatus()
        .then((p) => setProgress(p))
        .catch(() => {})
        .finally(() => setAsked((n) => n + 1));
    }, 400);
    return () => clearTimeout(timer);
  }, [running, asked]);

  const start = async () => {
    if (!server) return;
    setBusy(true);
    setError(null);
    try {
      setProgress(await startMove(direction, server));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  const finish = async () => {
    if (!server) return;
    setBusy(true);
    try {
      await finishMove(direction, server);
      setProgress((p) =>
        p ? { ...p, standing: 'done', step: 'done', message: `The workspace now lives in ${p.target}.` } : p,
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const to = direction === 'away' ? (server?.name ?? 'the server') : THIS_COMPUTER;
  const from = direction === 'away' ? THIS_COMPUTER : (server?.name ?? 'the server');
  const stopped = progress?.standing === 'failed' || progress?.standing === 'cancelled';

  return (
    <Dialog open onOpenChange={(o) => !o && !running && onClose()}>
      {/* While a move runs it is not closed from the corner: Cancel stops it, or it runs to the end. */}
      <DialogContent data-testid="move-dialog" size="md" showCloseButton={!running}>
        <DialogHeader>
          <DialogTitle>
            {progress ? (ENDED[progress.standing] ?? `Moving to ${progress.target}`) : `Move to ${to}`}
          </DialogTitle>
          <DialogDescription>{progress ? progress.message : 'Every workspace in this home moves together.'}</DialogDescription>
        </DialogHeader>

        {!progress && (
          <ul className="grid gap-2.5 text-sm text-muted-foreground" data-testid="move-explains">
            <li className="flex gap-3">
              <PauseCircle className="mt-px size-4 shrink-0 text-faint-foreground" aria-hidden />
              <span>Changes pause in {from} while a copy is sent and checked.</span>
            </li>
            <li className="flex gap-3">
              <ArrowRightLeft className="mt-px size-4 shrink-0 text-faint-foreground" aria-hidden />
              <span>
                {to} then takes changes, and {from} keeps a read-only copy marked as moved.
              </span>
            </li>
            <li className="flex gap-3">
              <ShieldCheck className="mt-px size-4 shrink-0 text-faint-foreground" aria-hidden />
              <span>If anything goes wrong before that, {from} takes changes again and nothing is lost.</span>
            </li>
          </ul>
        )}

        {!progress && direction === 'away' && servers.length > 1 && (
          <div className="grid gap-1.5">
            <Label htmlFor="move-to">Move to</Label>
            <OptionSelect
              id="move-to"
              value={chosen}
              onChange={setChosen}
              options={servers.map((s) => ({ value: s.id, label: s.name }))}
            />
          </div>
        )}

        {progress && (
          <ol className="grid" data-testid="move-steps" aria-label="Steps">
            {MOVE_STEPS.map(({ step, label }) => {
              const at = progress.standing === 'done' ? 'done' : stepState(step, progress.step);
              return (
                <StepRow
                  key={step}
                  label={label}
                  at={at}
                  stopped={at === 'now' && progress.standing !== 'running' && progress.standing !== 'unfinished'}
                  running={running}
                  bytes={step === 'transfer' ? { sent: progress.sent, total: progress.total } : undefined}
                />
              );
            })}
          </ol>
        )}

        {progress?.error && !running && (
          <p
            className={cn(
              'flex gap-2 rounded-lg px-3 py-2.5 text-sm',
              stopped && progress.sourceResumed ? 'bg-raised text-foreground' : 'bg-danger-bg text-danger-fg',
            )}
            role="alert"
          >
            <CircleAlert className="mt-px size-4 shrink-0" aria-hidden />
            <span>
              {progress.error}
              {stopped && progress.sourceResumed && ` Nothing was lost: ${progress.source} takes changes again.`}
            </span>
          </p>
        )}
        {error && (
          <p className="text-sm text-danger-fg" role="alert">
            {error}
          </p>
        )}

        <DialogFooter>
          {!progress && (
            <>
              <Button variant="ghost" onClick={onClose}>
                Not now
              </Button>
              <Button variant="primary" onClick={() => void start()} disabled={busy || !server}>
                Move
              </Button>
            </>
          )}
          {running && (
            <Button variant="secondary" disabled={!progress.cancellable} onClick={() => void cancelMove()}>
              {progress.cancellable ? 'Cancel' : 'Too late to cancel'}
            </Button>
          )}
          {progress?.standing === 'unfinished' && (
            <>
              <Button variant="ghost" onClick={onClose}>
                Close
              </Button>
              <Button variant="primary" onClick={() => void finish()} disabled={busy}>
                Open it in {progress.target}
              </Button>
            </>
          )}
          {stopped && (
            <Button variant="primary" onClick={onClose}>
              Close
            </Button>
          )}
          {progress?.standing === 'done' && (
            <>
              <Button variant={server ? 'ghost' : 'primary'} onClick={onClose}>
                Close
              </Button>
              {server && (
                <Button variant="primary" onClick={() => onOpen(direction === 'away' ? server : null)}>
                  {direction === 'away' ? 'Open it there' : `Open it on ${THIS_COMPUTER}`}
                </Button>
              )}
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

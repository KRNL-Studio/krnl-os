import { WorkingIcon } from '@/components/WorkingIcon';
import { useCallback, useEffect, useState } from 'react';
import { useLocation, useNavigate } from 'react-router';
import { Check, Circle } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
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
import { SettingsList } from '@/pages/SettingsSection';
import { size } from '@/lib/size';
import { useAuth } from '@/auth';
import { activeHomeClient, fetchOn } from '@/homes/active';
import { HOME_BEARER } from '@/homes/transport';

/*
 * Settings, Move: move this computer's home to a server it has added, or bring it back (krnl-api moves.rs).
 * The desktop app runs the move. Only its window shows this, and only where the open home's core answers
 * /api/admin/move for its admin. In a browser nothing is drawn. On an older core, or for someone else, nothing is
 * either, unless the workspace menu asked for it: then it says why there is nothing to press.
 */

const THIS_COMPUTER = /Mac/.test(typeof navigator === 'undefined' ? '' : navigator.platform)
  ? 'this Mac'
  : 'this computer';

export function SettingsMoveWorkspace() {
  const homes = useHomesContext();
  if (!homes || !canMove(homes.home)) return null;
  return <MoveCard />;
}

function MoveCard() {
  const ctx = useHomesContext()!;
  const list = useHomeList(ctx.registry);
  const { getAccessToken } = useAuth();
  const location = useLocation();
  const navigate = useNavigate();
  // Undefined until the home has answered, and null when it would not.
  const [state, setState] = useState<MoveState | null>();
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
      <SettingsList title="A move did not finish">
        <p className="mb-3 text-xs text-subtle-foreground">
          Changes stay paused until it is sorted out, so the workspace is never written in two places.
        </p>
        <InterruptedNotice move={interrupted} onSorted={() => setLoads((n) => n + 1)} />
      </SettingsList>
    );
  // Asked for from the workspace menu.
  const asked = location.hash === '#move';
  const remote = isRemote(ctx.home);
  const title = remote ? 'Bring this home back' : 'Move this home';
  if (!state)
    return state === null && asked ? (
      <SettingsList title={title}>
        <p role="status" className="text-xs text-subtle-foreground">
          {remote ? ctx.home.name : 'KRNL OS'} did not say that you can move this. Only the person who runs it can, on an
          up to date version.
        </p>
      </SettingsList>
    ) : null;
  const servers = moveTargets(list);
  const movedTo = state.movedTo;
  const showing = open || (asked && !movedTo);
  const there = movedTo ? homeAt(list, movedTo.url) : undefined;

  return (
    <SettingsList title={title}>
      <p className="mb-3 text-xs text-subtle-foreground">
        {remote
          ? `Move every workspace on ${ctx.home.name} back to ${THIS_COMPUTER}. ${ctx.home.name} keeps a read-only copy.`
          : `Move every workspace on ${THIS_COMPUTER} to a server you have added. Changes pause while it moves, and ${THIS_COMPUTER} keeps a read-only copy.`}
      </p>
      <Card variant="padded" className="flex flex-wrap items-center gap-3" data-testid="move-card">
        {movedTo ? (
          <>
            <p className="flex-1 text-base">
              This copy moved to <span className="font-medium">{movedTo.name || movedTo.url}</span>. It is read-only
              here.
            </p>
            {there && (
              <Button variant="secondary" size="sm" onClick={() => switchHome(ctx.registry, there.id)}>
                Open it there
              </Button>
            )}
          </>
        ) : remote ? (
          <Button variant="secondary" size="sm" onClick={() => setOpen(true)}>
            Bring it back to {THIS_COMPUTER}
          </Button>
        ) : servers.length === 0 ? (
          <p className="text-base text-muted-foreground">
            Add your server first: in the workspace menu, choose Add a remote home. Then you can move this home to it.
          </p>
        ) : (
          <Button variant="secondary" size="sm" onClick={() => setOpen(true)}>
            Move this workspace to…
          </Button>
        )}
      </Card>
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
    </SettingsList>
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
    <Card variant="padded" className="grid gap-3" data-testid="move-interrupted">
      <p className="text-base">
        A move from {move.source} to {move.target} stopped before it ended, and changes are paused. Resume checks both
        homes. If the copy in {move.target} is complete and marked, the move finishes. If not, {move.source} takes
        changes again.
      </p>
      {done && (
        <p className="text-base" role="status">
          {done}
        </p>
      )}
      {error && (
        <>
          <p className="text-base text-destructive" role="alert">
            {error}
          </p>
          <p className="text-base text-muted-foreground">
            If {other} is gone for good, you can let {move.source} take changes without checking it. Only do this if you
            will never open {other} again: a copy there could otherwise be written as well.
          </p>
        </>
      )}
      <div className="flex flex-wrap gap-2">
        <Button size="sm" onClick={() => void resume(false)} disabled={busy}>
          Resume
        </Button>
        {error && (
          <Button variant="secondary" size="sm" onClick={() => void resume(true)} disabled={busy}>
            Resume {move.source} anyway
          </Button>
        )}
      </div>
    </Card>
  );
}

const ENDED: Record<string, string> = {
  done: 'Moved',
  unfinished: 'Almost there',
  failed: 'The move stopped',
  cancelled: 'The move was cancelled',
};

/** Misses in a row before the dialog says it lost track: with the back-off, about a minute. */
const LOST_AFTER_MISSES = 15;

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
  // Answers in a row that said nothing: a refusal, or no move at all while one was running.
  const [misses, setMisses] = useState(0);
  const lost = running && misses >= LOST_AFTER_MISSES;
  // While it runs, ask the app how it stands. A refusal is asked again: the core here may be starting again
  // with the moved workspace. Each miss waits longer, up to a few seconds, and after about a minute of them the
  // dialog says so and can be closed. An empty answer keeps the last progress, so the dialog never falls back to
  // its first screen (and its Move button) while a move is running.
  useEffect(() => {
    if (!running) return;
    const timer = setTimeout(
      () => {
        void moveStatus()
          .then((p) => {
            if (!p) throw new Error('No move');
            setProgress(p);
            setMisses(0);
          })
          .catch(() => setMisses((n) => n + 1))
          .finally(() => setAsked((n) => n + 1));
      },
      Math.min(400 * 2 ** misses, 5000),
    );
    return () => clearTimeout(timer);
  }, [running, asked, misses]);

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

  return (
    <Dialog open onOpenChange={(o) => !o && (!running || lost) && onClose()}>
      {/* While a move runs it is not closed from the corner: Cancel stops it, or it runs to the end. */}
      <DialogContent data-guard data-testid="move-dialog" showCloseButton={!running || lost}>
        <DialogHeader>
          <DialogTitle>
            {progress ? (ENDED[progress.standing] ?? `Moving to ${progress.target}`) : `Move to ${to}`}
          </DialogTitle>
          <DialogDescription>
            {progress
              ? progress.message
              : `Every workspace in this home moves together. Changes pause in ${from} while a copy is sent and checked. ${to} then takes changes, and ${from} keeps a read-only copy marked as moved. If anything goes wrong before that, ${from} takes changes again and nothing is lost.`}
          </DialogDescription>
        </DialogHeader>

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
          <ol className="grid gap-1.5 text-base" data-testid="move-steps">
            {MOVE_STEPS.map(({ step, label }) => {
              const at = progress.standing === 'done' ? 'done' : stepState(step, progress.step);
              const failedHere = at === 'now' && progress.standing !== 'running';
              return (
                <li key={step} className="flex items-center gap-2" data-state={failedHere ? 'stopped' : at}>
                  {at === 'done' ? (
                    <Check className="size-4 text-primary" aria-hidden />
                  ) : at === 'now' && running ? (
                    <WorkingIcon label="In progress" className="size-4" />
                  ) : (
                    <Circle className="size-4 text-muted-foreground" aria-hidden />
                  )}
                  <span className={at === 'later' || failedHere ? 'text-muted-foreground' : undefined}>{label}</span>
                  {step === 'transfer' && progress.total > 0 && at !== 'later' && (
                    <span className="ml-auto font-mono text-sm text-muted-foreground">
                      {size(progress.sent)} of {size(progress.total)}
                    </span>
                  )}
                </li>
              );
            })}
          </ol>
        )}

        {progress?.error && progress.standing !== 'running' && (
          <p className="text-base" role="alert">
            {progress.error}
            {(progress.standing === 'failed' || progress.standing === 'cancelled') &&
              progress.sourceResumed &&
              ` Nothing was lost: ${progress.source} takes changes again.`}
          </p>
        )}
        {error && (
          <p className="text-base text-destructive" role="alert">
            {error}
          </p>
        )}
        {lost && (
          <p className="text-base" role="alert">
            KRNL OS has not heard how the move stands for about a minute. It may still be running. You can close this
            and open Move this home again to see where it got to.
          </p>
        )}

        <DialogFooter>
          {!progress && (
            <>
              <Button variant="ghost" onClick={onClose}>
                Not now
              </Button>
              <Button onClick={() => void start()} disabled={busy || !server}>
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
            <Button onClick={() => void finish()} disabled={busy}>
              Open it in {progress.target}
            </Button>
          )}
          {lost && (
            <Button variant="ghost" onClick={onClose}>
              Close
            </Button>
          )}
          {progress && !running && (
            <Button variant={progress.standing === 'done' ? 'secondary' : 'primary'} onClick={onClose}>
              Close
            </Button>
          )}
          {progress?.standing === 'done' && server && (
            <Button onClick={() => onOpen(direction === 'away' ? server : null)}>
              {direction === 'away' ? 'Open it there' : `Open it on ${THIS_COMPUTER}`}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

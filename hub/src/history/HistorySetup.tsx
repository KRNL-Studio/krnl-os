// The History page's setup (KOB-57): how to turn the watcher on, for someone whose watcher has never said it is on,
// and who labels their sessions once it has.
import { useQuery } from 'convex/react';
import { api } from '../../convex/_generated/api';
import { Copyable } from '@/components/Copyable';
import { Card } from '@/components/ui/card';

const WATCH_COMMAND = 'sh ~/.atlas/install.sh history';
const KEY_COMMAND = 'node ~/.atlas/atlas-history.mjs set-typesafe-key';

/** Nothing while loading; the setup until a watcher has said it is on; then a line on labels where there is
 *  something to do about them. */
export function HistorySetup() {
  const watcher = useQuery(api.history.watcher);
  if (watcher === undefined) return null;
  if (watcher === null)
    return (
      <Card render={<section />} aria-labelledby="history-setup" className="mb-5 space-y-3 p-4">
        <h2 id="history-setup" className="text-base font-semibold">
          Bring in your Claude Code and Codex chats
        </h2>
        <p className="text-base text-muted-foreground">
          The history watcher runs on your computer. As you work, it sends what you and your assistant say in Claude
          Code and Codex here, so you can search it. Passwords and keys are taken out before anything leaves your
          computer, and only you can see your history. It is off until you turn it on.
        </p>
        <p className="text-base text-muted-foreground">
          On a computer you have connected to KRNL OS (Agents, Connect a device), run:
        </p>
        <Copyable text={WATCH_COMMAND} label="command that turns the history watcher on" />
        <Labelling />
      </Card>
    );
  if (!watcher.claude)
    return (
      <p className="mb-4 text-sm text-muted-foreground">
        The history watcher is on, but it found no Claude Code on that computer, so it can't label sessions.
      </p>
    );
  if (!watcher.jev)
    return (
      <div className="mb-5">
        <Labelling />
      </div>
    );
  return null;
}

function Labelling() {
  return (
    <div className="space-y-2">
      <p className="text-sm text-muted-foreground">
        Labelled by your Claude: each session gets a summary, a topic, its kind and how it ended. Add a TypeSafe key to
        have Jev check them. The key stays on your computer.
      </p>
      <Copyable text={KEY_COMMAND} label="command that adds a TypeSafe key" />
    </div>
  );
}

/** Who answered a session's kind and outcome. */
export function LabelledBy({ by }: { by?: 'claude' | 'jev' }) {
  if (!by) return null;
  return (
    <span className="text-xs text-muted-foreground">{by === 'jev' ? 'Checked by Jev' : 'Labelled by your Claude'}</span>
  );
}

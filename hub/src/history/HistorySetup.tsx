// Claude Code and Codex history comes through the watcher on your computer (KOB-57). Its commands live in the
// Import dialog's Claude Code tab, not on the page (docs/design/kernel-ui-spec.md 7, History).
import { useQuery } from 'convex/react';
import { api } from '../../convex/_generated/api';
import { Copyable } from '@/components/Copyable';
import { KEY_COMMAND, WATCH_COMMAND, watcherLine } from './model';

/** The Claude Code tab: the command that turns the watcher on, and the one that has Jev check the labels. */
export function ClaudeCodeSetup() {
  const watcher = useQuery(api.history.watcher);
  const line = watcherLine(watcher);
  return (
    <div className="grid gap-4" aria-label="Bring in your Claude Code and Codex chats" role="group">
      <div className="grid gap-2">
        <p className="text-sm text-muted-foreground">
          On a computer connected to KRNL OS, run this. Your Claude Code and Codex chats then arrive as you work, with passwords and keys taken out first.
        </p>
        <Copyable text={WATCH_COMMAND} label="command that turns the history watcher on" />
      </div>
      {line && (
        <p data-slot="watcher-state" className="text-sm text-muted-foreground">
          {line}
        </p>
      )}
      {!watcher?.jev && (
        <div className="grid gap-2">
          <p className="text-sm text-muted-foreground">To have Jev check the labels, add a TypeSafe key. It stays on your computer.</p>
          <Copyable text={KEY_COMMAND} label="command that adds a TypeSafe key" />
        </div>
      )}
    </div>
  );
}

/** Who answered a session's kind and outcome. */
export function LabelledBy({ by }: { by?: 'claude' | 'jev' }) {
  if (!by) return null;
  return <span>{by === 'jev' ? 'Checked by Jev' : 'Labelled by your Claude'}</span>;
}

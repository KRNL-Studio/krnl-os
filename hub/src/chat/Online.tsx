import { aiName } from '@/lib/aiName';
import { Avatar } from '@/shell/Avatar';
import { useLocality } from '@/shell/locality';
import { useOnline } from '@/shell/presence';
import { useWorkspace } from '@/shell/workspace';
import { useMentionables } from './mentionables';

/**
 * Who is here right now: one presence room per workspace, as a stack of three avatars (spec 7, Chat). Hosted only:
 * a local workspace is one person, so presence says nothing there.
 */
export function Online() {
  const people = useMentionables();
  const w = useWorkspace();
  // Others only: you know you are here.
  const online = [...(useOnline() ?? [])].filter((id) => id !== w.me._id);
  const local = useLocality() === 'local';
  if (local || !online.length) return null;
  const shown = online.slice(0, 3);
  const names = online.map((id) => aiName(people.find((p) => p.id === id)?.name ?? '')).filter(Boolean).join(', ');
  return (
    <div role="group" data-online className="flex items-center px-1 max-md:hidden" aria-label={`${online.length} online: ${names}`} title={names}>
      {shown.map((id) => {
        const p = people.find((x) => x.id === id);
        return (
          <span key={id} className="-ml-1 rounded-full ring-2 ring-background first:ml-0">
            <Avatar name={p?.name ?? '?'} url={p?.avatarUrl} agent={p?.kind === 'agent'} size="sm" />
          </span>
        );
      })}
      {online.length > shown.length && <span className="ml-1 text-xs text-subtle-foreground tabular-nums">+{online.length - shown.length}</span>}
    </div>
  );
}

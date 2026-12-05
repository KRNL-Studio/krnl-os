import { formatDistanceToNowStrict } from 'date-fns';
import { Archive, ArchiveRestore, Play, RotateCcw, SquareTerminal, type LucideIcon } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { ListRow } from '@/components/ui/list-row';
import { Hint } from '@/components/Hint';
import { useIsMobile } from '@/hooks/use-mobile';
import { rowAction } from '@/lib/labels';
import type { MenuItemSpec } from '@/components/ui/context-menu';
import { Avatar } from '@/shell/Avatar';
import { useWorkspace } from '@/shell/workspace';
import { cn } from '@/lib/utils';
import { agentState, ONLINE_MS, runsAs, type Archived, type Member, type Session } from './model';
import './agents.css';

/** An agent's avatar: an ink square, with the presence ring while it is online (spec 2.5). */
export function AgentMark({ name, online }: { name: string; online?: boolean }) {
  return <Avatar name={name} agent size="md" className={cn(online && 'agent-online')} />;
}

export type AgentRowProps = {
  m: Member;
  agents: Member[];
  now: number;
  guest: boolean;
  canUse: boolean;
  access: { allowed: boolean; reason?: string } | undefined;
  onSummon: () => void;
  /** Owners and admins only. */
  onArchive?: () => void;
};

/**
 * One agent: a two-line row with its avatar, its name, and on the second line what it is doing or when it was last
 * seen, and which device agent it runs through. Start a run and Archive are in its menu.
 */
export function AgentRow({ m, agents, now, guest, canUse, access, onSummon, onArchive }: AgentRowProps) {
  const st = agentState(m, now);
  const via = m.member.agent?.hostId
    ? runsAs(agents, m.member.agent.hostId, guest)
    : m.status?.runner
      ? 'can be started'
      : null;
  const facts = [st.label, via, st.summonable && access?.reason].filter((x): x is string => !!x);
  const menu: MenuItemSpec[] = [
    ...(canUse && st.summonable
      ? [{ id: 'run', label: 'Start a run', icon: Play, disabled: !access?.allowed, onSelect: onSummon }]
      : []),
    ...(onArchive ? [{ id: 'archive', label: 'Archive', icon: Archive, onSelect: onArchive }] : []),
  ];
  return (
    <ListRow
      title={m.member.name}
      titleWeight={500}
      secondary={facts.join(' · ')}
      lead={[<AgentMark key="a" name={m.member.name} online={st.online} />]}
      menu={menu.length ? menu : undefined}
      menuLabel={`Actions for ${m.member.name}`}
      onOpen={canUse && st.summonable && access?.allowed ? onSummon : undefined}
      className="agent-row"
    />
  );
}

/** One of your own devices' Claude Code or Codex sessions this week (KOB-13): the agent and its handle, the issue it
 *  holds and its folder, and when it last called. Nobody else's are listed. */
export function SessionRow({ x, agent, now }: { x: Session; agent: string; now: number }) {
  const w = useWorkspace();
  return (
    <ListRow
      title={
        <>
          {agent}
          <span className="ml-1.5 font-mono text-subtle-foreground">#{x.handle}</span>
        </>
      }
      meta={[x.issue?.key, x.cwd].filter(Boolean).join(' · ') || undefined}
      lead={[<SquareTerminal key="i" className="size-4 text-faint-foreground" aria-hidden />]}
      trailing={[
        <span key="t" className="whitespace-nowrap">
          {now - x.lastSeenAt < ONLINE_MS ? 'Active' : formatDistanceToNowStrict(x.lastSeenAt, { addSuffix: true })}
        </span>,
      ]}
      href={x.issue ? `/w/${w.workspace._id}/p/${x.issue.projectId}/issues/${x.issue._id}` : undefined}
    />
  );
}

/** An archived agent, for owners and admins to bring back: Restore is in its menu. */
export function ArchivedRow({ a, restore }: { a: Archived; restore: () => void }) {
  return (
    <ListRow
      title={a.name}
      secondary={[
        `Archived ${formatDistanceToNowStrict(a.archivedAt, { addSuffix: true })}${a.by ? ` by ${a.by}` : ''}`,
        a.runsAs && `runs as ${a.runsAs}`,
      ]
        .filter(Boolean)
        .join(' · ')}
      lead={[<AgentMark key="a" name={a.name} />]}
      persistentActions={<RowAction label="Restore" subject={a.name} icon={ArchiveRestore} onClick={restore} />}
    />
  );
}

/** An agent this browser starts runs of without asking first (KOB-66), with Ask again on its row. */
export function NotAskedRow({ m, askAgain }: { m: Member; askAgain: () => void }) {
  return (
    <ListRow
      title={m.member.name}
      secondary="Starts without asking in this browser"
      lead={[<AgentMark key="a" name={m.member.name} />]}
      persistentActions={<RowAction label="Ask again" subject={m.member.name} icon={RotateCcw} onClick={askAgain} />}
    />
  );
}

/** The one thing a folded-away row is there for, as a ghost xs button that says which row it is on. */
function RowAction({
  label,
  subject,
  icon: Icon,
  onClick,
}: {
  label: string;
  subject: string;
  icon: LucideIcon;
  onClick: () => void;
}) {
  const mobile = useIsMobile();
  return (
    <Hint label={mobile ? label : undefined}>
      <Button variant="ghost" size={mobile ? 'icon-sm' : 'xs'} aria-label={rowAction(label, subject)} onClick={onClick}>
        <Icon />
        {!mobile && label}
      </Button>
    </Hint>
  );
}

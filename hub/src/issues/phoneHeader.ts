import { Bot, GitBranch } from 'lucide-react';
import type { MenuItemSpec } from '@/components/ui/context-menu';

/** Why no agent can be started now, from run access as `runLimits:availability` gives it; null while it is still being
 *  asked, or when one can. */
export function runRefusal(availability: { access: { allowed: boolean; reason?: string } }[] | undefined) {
  if (!availability || availability.some((a) => a.access.allowed)) return null;
  return availability[0]?.access.reason ?? 'No agent can be started now';
}

/**
 * What an issue page's header shows as bare icons on a computer, as rows of its "⋯" on a phone, where no Hint names an
 * icon: Copy branch name, and Assign agent for someone who may run agents. While no agent can start, Assign agent is
 * greyed under a line that says why, since a phone shows no Hint. They go before the rest of the menu.
 */
export function phoneHeaderItems({
  copyBranch,
  run,
}: {
  copyBranch: () => void;
  run?: { onSelect: () => void; blocked: string | null };
}): MenuItemSpec[] {
  return [
    { id: 'copy-branch', label: 'Copy branch name', icon: GitBranch, onSelect: copyBranch },
    ...(run?.blocked ? [{ group: run.blocked }] : []),
    ...(run
      ? [
          {
            id: 'assign-agent',
            label: 'Assign agent',
            icon: Bot,
            disabled: run.blocked !== null,
            onSelect: run.onSelect,
          },
        ]
      : []),
    { separator: true },
  ];
}

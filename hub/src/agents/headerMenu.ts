import { History, Laptop, Play } from 'lucide-react';
import type { MenuItemSpec } from '@/components/ui/context-menu';

/** The Agents header's "⋯" on a phone: Start a run (greyed while no agent can start one, under a line that says
 *  why, since a phone shows no Hint), Connect a device for an admin, and History, each with its name. */
export function phoneMore({
  run,
  connect,
  history,
  navigate,
}: {
  run?: { onSelect: () => void; blocked: string | null };
  connect?: () => void;
  history: string;
  navigate: (to: string) => void;
}): MenuItemSpec[] {
  return [
    ...(run?.blocked ? [{ group: run.blocked }] : []),
    ...(run ? [{ id: 'run', label: 'Start a run', icon: Play, disabled: run.blocked !== null, onSelect: run.onSelect }] : []),
    ...(connect ? [{ id: 'connect', label: 'Connect a device', icon: Laptop, onSelect: connect }] : []),
    { id: 'history', label: 'History', icon: History, onSelect: () => navigate(history) },
  ];
}

import { CrumbMark } from '@/components/ui/breadcrumb';

/** A project's name with its 8 px mark (docs/design/kernel-ui-spec.md 2.5): a circle, never a coloured tile, and
 *  never orange or red (markColour). */
export function ProjectMark({ name, color }: { name: string; color?: string }) {
  return (
    <span className="flex min-w-0 items-center gap-2">
      {color && <CrumbMark colour={color} />}
      <span className="truncate">{name}</span>
    </span>
  );
}

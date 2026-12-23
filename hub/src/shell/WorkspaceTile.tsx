import { cn } from '@/lib/utils';

/** A workspace's initial on a grey tile. Its colour stays out of the frame, where colour means a project. */
export function WorkspaceTile({ name, className }: { name: string; className?: string }) {
  return (
    <span
      aria-hidden
      className={cn('flex size-5 shrink-0 items-center justify-center rounded-xs bg-fill-selected text-2xs font-semibold text-foreground', className)}
    >
      {name.slice(0, 1).toUpperCase()}
    </span>
  );
}

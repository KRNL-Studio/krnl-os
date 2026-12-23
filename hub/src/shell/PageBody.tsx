import { cn } from '@/lib/utils';
import { useTitleBar } from './desktopWindow';
import '@/theme/reading.css';

/** A tab already has a way home in the project cover. */
export function PageHeading({ title, actions, chips }: { title: React.ReactNode; actions?: React.ReactNode; chips?: React.ReactNode }) {
  const { platform } = useTitleBar();
  return (
    <header className="page-heading" data-tauri-drag-region={platform === 'macos' ? 'deep' : undefined}>
      <h1>{title}</h1>
      {actions && <div data-header-actions className="ml-auto flex items-center gap-1">{actions}</div>}
      {chips && <div className="flex w-full gap-2 overflow-x-auto no-scrollbar">{chips}</div>}
    </header>
  );
}

/** Page body widths (spec 2.7): narrow 400, read 720, list 960, full edge to edge. */
export type PageWidth = 'narrow' | 'read' | 'list' | 'full';

const WIDTH: Record<PageWidth, string> = { narrow: 'max-w-100', read: 'max-w-180', list: 'max-w-240', full: '' };

/**
 * The one page body (spec 2.7, 3.4): 24 px sides (16 on a phone), 24 top, 64 bottom. A `narrow`, `read` or `list`
 * column starts at the panel's left padding, never centred with empty space both sides wider than itself; from
 * 1440 px it centres in what is left of a wide panel. `full` runs edge to edge.
 */
export function PageBody({
  width = 'list',
  className,
  children,
}: {
  width?: PageWidth;
  className?: string;
  children?: React.ReactNode;
}) {
  return (
    <div
      data-slot="page-body"
      data-width={width}
      className={cn('w-full px-6 pt-6 pb-16 max-md:px-4', width !== 'full' && 'mx-auto', WIDTH[width], className)}
    >
      {children}
    </div>
  );
}

/**
 * A section of a page (spec 3.4): a 15/500 heading, an optional text-3 count and one right-aligned ghost action,
 * 32 px above and 12 px to its content. No description. A section with nothing in it is not rendered: pass
 * `empty` (or leave it out).
 */
export function PageSection({
  title,
  count,
  action,
  empty,
  className,
  children,
}: {
  title: string;
  count?: number;
  action?: React.ReactNode;
  empty?: boolean;
  className?: string;
  children?: React.ReactNode;
}) {
  if (empty) return null;
  return (
    <section data-slot="page-section" aria-label={title} className={cn('mt-8 first:mt-0', className)}>
      <div className="mb-3 flex min-h-(--work-tile) items-center gap-2">
        <h2 className="type-section">{title}</h2>
        {count !== undefined && <span className="font-mono text-2xs text-subtle-foreground tabular-nums">{count}</span>}
        {action && <div className="ml-auto flex items-center">{action}</div>}
      </div>
      {children}
    </section>
  );
}

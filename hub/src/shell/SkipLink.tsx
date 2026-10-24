import { cn } from '@/lib/utils';
import { MAIN_ID, focusMain } from './skipTarget';

/**
 * "Skip to content": the first stop in the Tab order on every signed-in page, so a keyboard user does not
 * walk the whole sidebar (thirty or more stops) to reach the page. Hidden until it has focus.
 */
export function SkipLink({ className }: { className?: string }) {
  return (
    <a
      href={`#${MAIN_ID}`}
      onClick={(e) => {
        // Moving focus keeps the address clean; the hash would only be a second route change.
        if (focusMain()) e.preventDefault();
      }}
      className={cn(
        'sr-only focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-[100] focus:flex focus:min-h-11 focus:items-center focus:rounded-lg focus:bg-primary-fill focus:px-4 focus:text-base focus:font-medium focus:text-primary-foreground focus:shadow-panel',
        className,
      )}
    >
      Skip to content
    </a>
  );
}

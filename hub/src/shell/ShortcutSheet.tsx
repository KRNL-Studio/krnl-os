import { useRef } from 'react';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { ShortcutKeys } from '@/components/Hint';
import { keysText, shortcutGroupLabel, shortcutsIn, type ShortcutGroup } from '@/lib/shortcuts';

/**
 * The sheet's two columns, balanced by rows: what you press anywhere, then what a list, an issue, the editor and a
 * board take.
 */
const COLUMNS: readonly (readonly ShortcutGroup[])[] = [
  ['General', 'Navigation'],
  ['Lists', 'Issue', 'Editor', 'Board'],
];

/**
 * Every shortcut, grouped (docs/design/kernel-ui-spec.md 4.5): opened with `?` outside a field, from Keyboard
 * shortcuts in the avatar menu, or from the command menu. Its rows are lib/shortcuts.ts, so the sheet cannot drift
 * from the keys. A `lg` dialog; rows are 32 px, the label in text-2 and its keys as caps on the right.
 */
export function ShortcutSheet({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  // Focus lands on the sheet, not on its close button: a ring there on every ? would be the loudest thing in it.
  const body = useRef<HTMLDivElement>(null);
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent size="lg" className="gap-0 p-0" data-shortcut-sheet="" initialFocus={body}>
        <div ref={body} tabIndex={-1} className="outline-none">
          <DialogHeader className="px-5 pt-5 pb-2">
            <DialogTitle>Keyboard shortcuts</DialogTitle>
            <DialogDescription className="sr-only">Every key KRNL OS answers, by where it works.</DialogDescription>
          </DialogHeader>
          <Shortcuts />
        </div>
      </DialogContent>
    </Dialog>
  );
}

/** A component of its own, so its rows are only made while the sheet is open. */
function Shortcuts() {
  return (
    <div className="grid gap-x-8 px-5 pb-5 sm:grid-cols-2">
      {COLUMNS.map((groups, i) => (
        <div key={i} className="min-w-0">
          {groups.map((group) => (
            <section key={group} aria-labelledby={`shortcuts-${group}`} className="pt-3">
              <h3 id={`shortcuts-${group}`} className="type-label flex h-7 items-center select-none">
                {shortcutGroupLabel(group)}
              </h3>
              <ul>
                {shortcutsIn(group).map((s) => (
                  <li
                    key={s.id}
                    data-shortcut={s.id}
                    className="flex h-8 items-center justify-between gap-4 text-sm text-muted-foreground select-none"
                  >
                    <span className="min-w-0 truncate">{s.label}</span>
                    <span className="sr-only">{keysText(s.id)}</span>
                    <span aria-hidden className="shrink-0">
                      <ShortcutKeys id={s.id} />
                    </span>
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>
      ))}
    </div>
  );
}

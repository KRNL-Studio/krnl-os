import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { ShortcutKeys } from '@/components/Hint';
import { SHORTCUT_GROUPS, SHORTCUTS } from '@/lib/shortcuts';

/**
 * Every shortcut, grouped (docs/design/kernel-ui-spec.md 4.5): opened with `?` outside a field, or Keyboard
 * shortcuts in the avatar menu. Its rows are lib/shortcuts.ts, so the sheet cannot drift from the keys.
 *
 * Contract from wave 2.0 with a plain working sheet; wave 2f owns it.
 */
export function ShortcutSheet({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent size="lg">
        <DialogHeader>
          <DialogTitle>Keyboard shortcuts</DialogTitle>
        </DialogHeader>
        <div className="grid gap-6 sm:grid-cols-2">
          {SHORTCUT_GROUPS.map((group) => (
            <section key={group}>
              <h3 className="type-label flex h-7 items-center">{group}</h3>
              <ul>
                {SHORTCUTS.filter((s) => s.group === group).map((s) => (
                  <li key={s.id} className="flex h-8 items-center justify-between gap-4 text-sm text-muted-foreground">
                    <span className="truncate">{s.label}</span>
                    <ShortcutKeys id={s.id} />
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>
      </DialogContent>
    </Dialog>
  );
}

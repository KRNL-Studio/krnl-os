import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { BoardThumbnail } from './BoardThumbnail';
import { BOARD_TEMPLATES, templatePreview, type BoardTemplate } from './templates';
import './boards.css';

/** New board (KOB-106): a blank canvas, or one of the templates to start from, each shown as it will open. */
export function NewBoardDialog({
  open,
  onOpenChange,
  onPick,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onPick: (template: BoardTemplate | null) => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const pick = async (t: BoardTemplate | null) => {
    setBusy(true);
    try {
      await onPick(t);
    } finally {
      setBusy(false);
    }
  };
  const choices: { id: string; name: string; description: string; template: BoardTemplate | null }[] = [
    { id: 'blank', name: 'Blank canvas', description: 'Nothing on it yet', template: null },
    ...BOARD_TEMPLATES.map((t) => ({ id: t.id, name: t.name, description: t.description, template: t })),
  ];
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent size="lg" className="max-h-[90dvh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>New canvas</DialogTitle>
          <DialogDescription className="sr-only">Start from an empty canvas or a template.</DialogDescription>
        </DialogHeader>
        <ul className="grid gap-3 sm:grid-cols-2" aria-label="Ways to start">
          {choices.map((c) => (
            <li key={c.id}>
              <Button
                variant="ghost"
                disabled={busy}
                aria-label={c.name}
                aria-describedby={`new-board-${c.id}`}
                onClick={() => void pick(c.template)}
                className="board-card h-auto w-full flex-col items-stretch gap-0 overflow-hidden p-0 text-left font-normal hover:bg-transparent"
              >
                {/* The button sizes a bare svg as an icon: a size- class keeps the thumbnail its box. */}
                <span aria-hidden className="block h-28 border-b border-border">
                  <BoardThumbnail cards={c.template ? templatePreview(c.template) : []} className="size-full" />
                </span>
                <span className="block px-3 pt-2 pb-2.5">
                  <span className="block truncate text-sm font-medium text-foreground">{c.name}</span>
                  <span id={`new-board-${c.id}`} className="mt-0.5 block truncate text-xs text-subtle-foreground">
                    {c.description}
                  </span>
                </span>
              </Button>
            </li>
          ))}
        </ul>
      </DialogContent>
    </Dialog>
  );
}

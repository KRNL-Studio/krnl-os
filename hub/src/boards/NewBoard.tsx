import { useState } from 'react';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { BoardThumbnail } from './BoardThumbnail';
import { BOARD_TEMPLATES, templatePreview, type BoardTemplate } from './templates';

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
    { id: 'blank', name: 'Blank board', description: 'An empty canvas.', template: null },
    ...BOARD_TEMPLATES.map((t) => ({ id: t.id, name: t.name, description: t.description, template: t })),
  ];
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>New board</DialogTitle>
          <DialogDescription>
            Start from an empty canvas or a template. Everything in a template can be changed.
          </DialogDescription>
        </DialogHeader>
        <ul className="grid gap-3 sm:grid-cols-2" aria-label="Ways to start">
          {choices.map((c) => (
            <li key={c.id}>
              <button
                type="button"
                disabled={busy}
                aria-label={c.name}
                aria-describedby={`new-board-${c.id}`}
                onClick={() => void pick(c.template)}
                className="group block w-full rounded-xl bg-card p-3 text-left shadow-raised transition-[transform,box-shadow] duration-200 hover:-translate-y-0.5 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:opacity-60"
              >
                <div aria-hidden>
                  <BoardThumbnail cards={c.template ? templatePreview(c.template) : []} className="mb-3 h-28" />
                </div>
                <span className="block px-1 text-base font-medium tracking-tight">{c.name}</span>
                <span id={`new-board-${c.id}`} className="block px-1 pb-0.5 text-xs text-muted-foreground">
                  {c.description}
                </span>
              </button>
            </li>
          ))}
        </ul>
      </DialogContent>
    </Dialog>
  );
}

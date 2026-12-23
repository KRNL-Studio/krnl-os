import { useState } from 'react';
import { ArrowDown, ArrowUp } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { Switch } from '@/components/ui/switch';
import { moveRail } from './railChoice';
import type { useRail } from './useRail';

type Props = { rail: ReturnType<typeof useRail> };

export function CustomiseRail({ rail, open, onOpenChange }: Props & { open: boolean; onOpenChange: (open: boolean) => void }) {
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent className="overflow-y-auto">
        <SheetHeader>
          <SheetTitle>Arrange the sidebar</SheetTitle>
          <SheetDescription>What it shows, and in what order, in this workspace on this device.</SheetDescription>
        </SheetHeader>
        <Choices rail={rail} />
      </SheetContent>
    </Sheet>
  );
}

/** A component of its own, so its rows are only made while the window is open. */
function Choices({ rail }: Props) {
  const { choice, save } = rail;
  const [dragging, setDragging] = useState<string>();
  const rows = (items: typeof rail.items | typeof rail.projects) =>
    items.map(({ id, label, icon: Icon }, i) => (
      <div
        key={id}
        className="flex items-center gap-2 py-1"
        draggable
        onDragStart={() => setDragging(id)}
        onDragEnd={() => setDragging(undefined)}
        onDragOver={(event) => {
          if (dragging) event.preventDefault();
        }}
        onDrop={(event) => {
          if (!dragging) return;
          event.preventDefault();
          save(moveRail(choice, dragging, id));
          setDragging(undefined);
        }}
      >
        <Icon className="size-4 text-muted-foreground" aria-hidden />
        <span className="min-w-0 flex-1 truncate text-sm">{label}</span>
        <Button
          variant="ghost"
          size="icon"
          aria-label={'Move ' + label + ' up'}
          disabled={!i}
          onClick={() => save(moveRail(choice, id, items[i - 1].id))}
        >
          <ArrowUp />
        </Button>
        <Button
          variant="ghost"
          size="icon"
          aria-label={'Move ' + label + ' down'}
          disabled={i === items.length - 1}
          onClick={() => save(moveRail(choice, id, items[i + 1].id))}
        >
          <ArrowDown />
        </Button>
        <Switch
          aria-label={'Show ' + label}
          checked={!choice.hidden.includes(id)}
          onCheckedChange={(checked) =>
            save({ ...choice, hidden: checked ? choice.hidden.filter((key) => key !== id) : [...choice.hidden, id] })
          }
        />
      </div>
    ));
  return (
    <div className="px-4">
      {rows(rail.items)}
      {rail.projects.length > 0 && (
        <>
          <h3 className="mt-4 mb-2 font-mono text-xs text-muted-foreground uppercase">Projects</h3>
          {rows(rail.projects)}
        </>
      )}
    </div>
  );
}

import { useId, useState } from 'react';
import { useQuery } from 'convex/react';
import { ChevronRight } from 'lucide-react';
import { toast } from 'sonner';
import { api, type AboutMe, type AboutMode, type Id } from '../../shared/api';
import { Button } from '@/components/ui/button';
import { SegmentedControl } from '@/components/ui/segmented';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { Switch } from '@/components/ui/switch';
import { toastError } from '@/lib/errors';
import { useWorkspace } from '@/shell/workspace';
import { readersSaid } from './words';
import { useSetMode, useShare } from './useAboutMe';

const MODES: { value: AboutMode; label: string; said: string }[] = [
  { value: 'write', label: 'Write', said: 'They can write here, and you can undo what they wrote.' },
  { value: 'suggest', label: 'Ask first', said: 'They ask you before anything changes.' },
  { value: 'read', label: 'Only read', said: 'They cannot change it.' },
];

/** Who can read the page right now, in one sentence that is always there. It opens on the settings behind it. */
export function AboutReaders({ page }: { page: AboutMe }) {
  const w = useWorkspace();
  const mine = useQuery(api.workspaces.mine, {});
  const share = useShare();
  const setMode = useSetMode();
  const [open, setOpen] = useState(false);
  const [reading, setReading] = useState(false);
  const [asking, setAsking] = useState<Id<'workspaces'>>();
  const id = useId();
  if (!mine) return null;
  const shared = mine.filter((ws) => page.sharedWith.includes(ws._id));
  // The arrow stays on the line of the last word.
  const said = `${readersSaid(shared.map((ws) => ws.name))} ${MODES.find((m) => m.value === page.mode)!.said}`.split(' ');

  const change = async (workspaceId: Id<'workspaces'>, name: string, on: boolean) => {
    setAsking(workspaceId);
    try {
      await share({ workspaceId, shared: on });
      toast(on ? `The members of ${name} can read this now` : `${name} can no longer read this`);
    } catch (e) {
      toastError(e);
    } finally {
      setAsking(undefined);
    }
  };
  return (
    <div className="memory-readers">
      <Button variant="ghost" className="memory-by" aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}>
        <span>
          {said.slice(0, -1).join(' ')}{' '}
          <span className="whitespace-nowrap">
            {said[said.length - 1]}
            <ChevronRight aria-hidden />
          </span>
        </span>
      </Button>
      {open && (
        <ul data-guard id={id} className="memory-settings">
          {mine.map((ws) => (
            <li key={ws._id}>
              <label htmlFor={`${id}-${ws._id}`}>
                <b>{ws.name}</b>
                <small>Its members and their AIs can read this page. Guests cannot, and nobody else can write here.</small>
              </label>
              <Switch
                id={`${id}-${ws._id}`}
                checked={page.sharedWith.includes(ws._id)}
                disabled={asking === ws._id}
                onCheckedChange={(on) => void change(ws._id, ws.name, on)}
              />
            </li>
          ))}
          <li>
            <div>
              <b>Your AIs</b>
              <small>What an AI you have connected can do on this page.</small>
            </div>
            <SegmentedControl
              aria-label="What your AIs can do here"
              value={page.mode}
              items={MODES}
              onValueChange={(mode) => void setMode({ mode }).catch(toastError)}
            />
          </li>
          <li>
            <div>
              <b>What they are told</b>
              <small>The same words an AI gets when it starts in {w.workspace.name}.</small>
            </div>
            <Button variant="secondary" onClick={() => setReading(true)}>
              Read it
            </Button>
          </li>
        </ul>
      )}
      {reading && <Told onClose={() => setReading(false)} />}
    </div>
  );
}

function Told({ onClose }: { onClose: () => void }) {
  const w = useWorkspace();
  const brief = useQuery(api.brief.read, { workspaceId: w.workspace._id });
  return (
    <Sheet open onOpenChange={(open) => !open && onClose()}>
      <SheetContent className="memory-side">
        <SheetHeader>
          <SheetTitle>What they are told</SheetTitle>
          <SheetDescription>An AI reads this first, then asks for more as it needs it.</SheetDescription>
        </SheetHeader>
        {brief !== undefined && <pre>{brief?.text ?? 'Nothing yet'}</pre>}
      </SheetContent>
    </Sheet>
  );
}

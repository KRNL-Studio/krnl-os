import { useState } from 'react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { aiNameOn } from '@/lib/aiName';
import { useSpaces } from '@/spaces/context';
import { ClientRecipe } from './ClientRecipe';
import { mcpServerUrl } from './setupCommand';
import { alreadyHere, newlyHere, type Grant } from './connections';

export function ConnectAI({
  grants,
  address,
  hasDevice,
  onChoose,
  onClose,
}: {
  grants: Grant[];
  /** The server to connect to. */
  address: string;
  hasDevice: boolean;
  onChoose: (grant: Grant) => void;
  onClose: () => void;
}) {
  const [before] = useState(() => alreadyHere(grants));
  const added = newlyHere(grants, before);
  const many = useSpaces().others.length > 0;
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent data-guard size="md">
        <DialogHeader>
          <DialogTitle aria-live="polite" className="wrap-anywhere">
            {added ? aiNameOn(added.name) + ' is connected.' : 'Connect an AI'}
          </DialogTitle>
          {!added && (
            <DialogDescription>
              {many
                ? 'It can then read and work in all your spaces. You choose what it may do in each.'
                : 'It can then read and work here. You choose what it may do.'}
            </DialogDescription>
          )}
        </DialogHeader>
        {added ? (
          <DialogFooter>
            <Button onClick={() => onChoose(added)}>Choose what it can do</Button>
          </DialogFooter>
        ) : (
          <ClientRecipe api={address} hasDevice={hasDevice} />
        )}
      </DialogContent>
    </Dialog>
  );
}

// A denied clipboard write needs a persistent, selectable address, including when the menu has closed.
export function useServerUrlCopy(server: string) {
  const [manual, setManual] = useState<string>();
  const copy = async () => {
    const address = mcpServerUrl(server);
    try {
      await navigator.clipboard.writeText(address);
      toast.success('Server URL copied');
    } catch {
      setManual(address);
    }
  };
  const fallback = manual && (
    <Dialog open onOpenChange={(open) => !open && setManual(undefined)}>
      <DialogContent size="sm">
        <DialogHeader>
          <DialogTitle>Copy server URL</DialogTitle>
          <DialogDescription>Could not copy automatically. Select the address and copy it by hand.</DialogDescription>
        </DialogHeader>
        <Input
          aria-label="Server URL"
          readOnly
          value={manual}
          onFocus={(event) => event.currentTarget.select()}
          onMouseDown={(event) => {
            // A click inside the selected address would otherwise clear the selection.
            if (event.button === 0) event.preventDefault();
          }}
          onClick={(event) => event.currentTarget.select()}
        />
      </DialogContent>
    </Dialog>
  );
  return { copy, fallback };
}

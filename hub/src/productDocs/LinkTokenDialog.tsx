import { useState } from 'react';
import { useAction } from 'convex/react';
import { ConvexError } from 'convex/values';
import { toast } from 'sonner';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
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
import { Label } from '@/components/ui/label';
import { errorText } from '@/lib/errors';

/** Links a self-hosted what's true? with a product token someone made there. Owners and admins only. */
export function LinkTokenDialog({ projectId, done }: { projectId: Id<'projects'>; done: () => void }) {
  const link = useAction(api.whatsTrue.link);
  const [origin, setOrigin] = useState('');
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function save(event: React.FormEvent) {
    event.preventDefault();
    if (!origin.trim() || !token.trim() || busy) return;
    setBusy(true);
    setError('');
    try {
      const made = await link({ projectId, origin: origin.trim(), token: token.trim() });
      setToken('');
      toast.success(`Docs are linked to ${made.name}.`);
      done();
    } catch (e) {
      setError(
        e instanceof ConvexError
          ? errorText(e)
          : 'Could not link docs. Check the address and the token, then try again.',
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open onOpenChange={(open) => !open && !busy && done()}>
      <DialogContent className="max-h-[calc(100dvh-2rem)] grid-cols-[minmax(0,1fr)] overflow-y-auto sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Link with a token</DialogTitle>
          <DialogDescription>
            For a what's true? you run yourself. Make a product token there, then paste it here with its address.
          </DialogDescription>
        </DialogHeader>
        <form id="docs-token-form" className="space-y-4" onSubmit={(e) => void save(e)}>
          <div className="space-y-1.5">
            <Label htmlFor="docs-origin">what's true? address</Label>
            <Input
              id="docs-origin"
              value={origin}
              inputMode="url"
              autoComplete="off"
              spellCheck={false}
              placeholder="https://true.example.com"
              disabled={busy}
              onChange={(e) => {
                setOrigin(e.target.value);
                setError('');
              }}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="docs-token">Product token</Label>
            <Input
              id="docs-token"
              type="password"
              value={token}
              autoComplete="off"
              spellCheck={false}
              placeholder="wt_…"
              disabled={busy}
              onChange={(e) => {
                setToken(e.target.value);
                setError('');
              }}
            />
          </div>
          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
        </form>
        <DialogFooter>
          <Button variant="ghost" disabled={busy} onClick={() => done()}>
            Cancel
          </Button>
          <Button type="submit" form="docs-token-form" disabled={busy || !origin.trim() || !token.trim()}>
            {busy ? 'Linking…' : 'Link docs'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

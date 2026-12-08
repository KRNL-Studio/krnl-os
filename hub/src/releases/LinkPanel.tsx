import { useState } from 'react';
import { useAction } from 'convex/react';
import { ConvexError } from 'convex/values';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { errorText } from '@/lib/errors';
import { productLabel, type LinkedProduct } from './model';

/** Asks before Unlink, here and in the Enable releases dialog: revoking the product's token cannot be taken back. */
export function UnlinkQuestion({ product, open, onOpenChange, onConfirm }: { product: LinkedProduct; open: boolean; onOpenChange: (open: boolean) => void; onConfirm: () => unknown }) {
  return (
    <ConfirmDialog
      open={open}
      onOpenChange={onOpenChange}
      title={`Unlink ${productLabel(product)}?`}
      description="Its token is revoked, so this project stops reading and writing its log. The product keeps what it has published."
      confirmLabel="Unlink"
      destructive
      onConfirm={onConfirm}
    />
  );
}

/** What the server said when it refused (it writes these for people); our own words only when the call never got an answer. */
const said = (e: unknown, fallback: string) => (e instanceof ConvexError ? errorText(e) : fallback);

/** Link a product of the changelog service to this project with a product-scoped token: another one, or a new token
 *  for one it links already. Owners and admins only. `current` is the product on screen, which Unlink removes. `done`
 *  is called when the person is finished, with a notice when unlinking left something to do. With `form`, only the
 *  fields and Save link are drawn, for the Self-hosted tab of the Enable releases dialog; otherwise it is a dialog. */
export function LinkPanel({ projectId, current, done, form = false }: { projectId: Id<'projects'>; current: LinkedProduct | null; done: (notice?: string | null) => void; form?: boolean }) {
  const link = useAction(api.whatChanged.link);
  const unlink = useAction(api.whatChanged.unlink);
  const [origin, setOrigin] = useState('');
  const [product, setProduct] = useState('');
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [asking, setAsking] = useState(false);
  const ready = !busy && !!origin && !!product && !!token;

  async function save(event?: React.FormEvent) {
    event?.preventDefault();
    if (!ready) return;
    setBusy(true);
    setError('');
    try {
      await link({ projectId, origin, productId: product, token });
      setToken('');
      done();
    } catch (e) {
      setError(said(e, 'Could not link this product. Check the service address, the product ID and the token.'));
    } finally {
      setBusy(false);
    }
  }
  async function remove() {
    if (!current) return;
    setBusy(true);
    setError('');
    try {
      const result = await unlink({ projectId, productId: current.productId });
      done(result.notice);
    } catch (e) {
      setError(said(e, 'Could not unlink this product.'));
    } finally {
      setBusy(false);
    }
  }

  const fields = (
    <form id="link-product-form" className="space-y-4" onSubmit={(e) => void save(e)}>
      <div className="space-y-1.5">
        <Label htmlFor="link-origin">Service address</Label>
        <Input id="link-origin" value={origin} onChange={(e) => setOrigin(e.target.value)} placeholder="https://changes.example.com" autoComplete="off" spellCheck={false} />
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="link-product">Product ID</Label>
        <Input id="link-product" value={product} onChange={(e) => setProduct(e.target.value)} autoComplete="off" spellCheck={false} />
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="link-token">Product token</Label>
        <Input id="link-token" type="password" autoComplete="off" value={token} onChange={(e) => setToken(e.target.value)} />
      </div>
      {error && <p role="alert" className="text-sm text-danger-fg">{error}</p>}
    </form>
  );

  if (form)
    return (
      <div className="space-y-4">
        <p className="text-sm text-muted-foreground">For a changelog service you run yourself. Make a product token there with publish access, then paste it here.</p>
        {fields}
        <Button type="submit" form="link-product-form" variant="primary" disabled={!ready}>{busy ? 'Saving' : 'Save link'}</Button>
      </div>
    );

  return (
    <Dialog open onOpenChange={(open) => !open && !busy && done()}>
      <DialogContent size="md">
        <DialogHeader>
          <DialogTitle>{current ? 'Link another product' : 'Set up releases'}</DialogTitle>
          <DialogDescription>Make a product token with publish access in the changelog service, then paste it here.</DialogDescription>
        </DialogHeader>
        {fields}
        <DialogFooter>
          {current && <Button variant="ghost" className="sm:mr-auto" aria-haspopup="dialog" disabled={busy} onClick={() => setAsking(true)}>Unlink {productLabel(current)}</Button>}
          <Button variant="ghost" disabled={busy} onClick={() => done()}>Cancel</Button>
          <Button type="submit" form="link-product-form" variant="primary" disabled={!ready}>{busy ? 'Saving' : 'Save link'}</Button>
        </DialogFooter>
        {current && <UnlinkQuestion product={current} open={asking} onOpenChange={setAsking} onConfirm={remove} />}
      </DialogContent>
    </Dialog>
  );
}

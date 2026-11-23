import { useState } from 'react';
import { useAction } from 'convex/react';
import { ConvexError } from 'convex/values';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { errorText } from '@/lib/errors';
import { productLabel, unlinkUnconfirmed, type LinkedProduct } from './model';

/** Asks before Unlink, here and in the Enable releases dialog: revoking the product's token cannot be taken back. */
export function UnlinkQuestion({ product, open, onOpenChange, onConfirm }: { product: LinkedProduct; open: boolean; onOpenChange: (open: boolean) => void; onConfirm: () => unknown }) {
  return (
    <ConfirmDialog
      open={open}
      onOpenChange={onOpenChange}
      title={`Unlink ${productLabel(product)}?`}
      description="Its token is revoked, so this project no longer reads or writes its log. The product stays in what changed? with everything it has published."
      confirmLabel="Unlink"
      destructive
      onConfirm={onConfirm}
    />
  );
}

/** What the server said when it refused (it writes these for people); our own words only when the call never got an answer. */
const said = (e: unknown, fallback: string) => (e instanceof ConvexError ? errorText(e) : fallback);

/** Link a what changed? product to this project with a product-scoped credential: another one, or a new token for one
 *  it links already. Owners and admins only. `current` is the product on screen, which Unlink removes. `done` is
 *  called when the panel is finished with, and with a notice when unlinking left something to do. With `form`, only
 *  the fields and Save link are drawn, for the Self-hosted what changed? tab of the Enable releases dialog. */
export function LinkPanel({ projectId, current, done, form = false }: { projectId: Id<'projects'>; current: LinkedProduct | null; done: (notice?: string | null) => void; form?: boolean }) {
  const link = useAction(api.whatChanged.link);
  const unlink = useAction(api.whatChanged.unlink);
  const [origin, setOrigin] = useState('');
  const [product, setProduct] = useState('');
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [asking, setAsking] = useState(false);

  async function save() {
    setBusy(true);
    setError('');
    try {
      await link({ projectId, origin, productId: product, token });
      setToken('');
      done();
    } catch (e) {
      setError(said(e, 'Could not link this product. Check the approved service address, the product ID and the credential.'));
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
      setError(said(e, unlinkUnconfirmed));
    } finally {
      setBusy(false);
    }
  }

  const fields = (
    <>
      <label className="block space-y-1.5 text-sm font-medium">
        <span>Service address</span>
        <Input value={origin} onChange={(e) => setOrigin(e.target.value)} placeholder="https://changes.example.com" />
      </label>
      <label className="block space-y-1.5 text-sm font-medium">
        <span>Product ID</span>
        <Input value={product} onChange={(e) => setProduct(e.target.value)} />
      </label>
      <label className="block space-y-1.5 text-sm font-medium">
        <span>Product token</span>
        <Input type="password" autoComplete="off" value={token} onChange={(e) => setToken(e.target.value)} />
      </label>
    </>
  );
  const alert = error && <p role="alert" className="text-sm text-destructive">{error}</p>;
  if (form)
    return (
      <div className="space-y-4">
        <p className="text-sm text-muted-foreground">
          For a what changed? you run yourself. Create a product token there with publish access, then paste it here. People in this project read and write through their own project access, never more.
        </p>
        {fields}
        {alert}
        <Button disabled={busy || !origin || !product || !token} onClick={() => void save()}>{busy ? 'Saving…' : 'Save link'}</Button>
      </div>
    );

  return (
    <Card render={<section />} className="animate-rise mx-auto w-full max-w-lg space-y-4 p-6" aria-label="Link what changed?">
      <div>
        <h2 className="font-display text-lg font-bold tracking-[-0.02em]">{current ? 'Link another product' : 'Link a what changed? product'}</h2>
        <p className="mt-1 text-sm text-muted-foreground">
          Create a product token in what changed? with publish access, then paste it here.{current && ' Each product keeps its own changelog. Link one again to replace its token.'} People in this project read and write through their own project access, never more.
        </p>
      </div>
      {fields}
      <div className="flex flex-wrap gap-2">
        <Button disabled={busy || !origin || !product || !token} onClick={() => void save()}>{busy ? 'Saving…' : 'Save link'}</Button>
        {current && <Button variant="outline" aria-haspopup="dialog" disabled={busy} onClick={() => setAsking(true)}>Unlink {productLabel(current)}</Button>}
        <Button variant="ghost" disabled={busy} onClick={() => done()}>Cancel</Button>
      </div>
      {alert}
      {current && <UnlinkQuestion product={current} open={asking} onOpenChange={setAsking} onConfirm={remove} />}
    </Card>
  );
}

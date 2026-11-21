import { useEffect, useRef, useState } from 'react';
import { useAction } from 'convex/react';
import { ConvexError } from 'convex/values';
import { toast } from 'sonner';
import { ArrowUpRight, Loader2 } from 'lucide-react';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import { Button, buttonVariants } from '@/components/ui/button';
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
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { OptionSelect } from '@/components/OptionSelect';
import { errorText } from '@/lib/errors';
import { webHref } from '@/releases/model';
import { validAddress, type Workspace } from './model';

type Mode = 'new' | 'existing';

/** What the server said when it refused (it writes these for people). Our own words only when no answer came. */
const said = (e: unknown, fallback: string) => (e instanceof ConvexError ? errorText(e) : fallback);

/** Enable docs: KRNL OS makes the product and its token in what's true? with the person's own rights there, or
 *  links one of their products, with nothing to paste. Owners and admins only, and only where this KRNL OS is set
 *  up for it (`provisioning` in `whatsTrue.status`). */
export function EnableDocsDialog({
  projectId,
  projectName,
  origin,
  done,
}: {
  projectId: Id<'projects'>;
  projectName: string;
  origin: string;
  done: () => void;
}) {
  const list = useAction(api.whatsTrue.products);
  const enable = useAction(api.whatsTrue.enable);
  const [found, setFound] = useState<{ workspaces: Workspace[]; signUp: string | null } | null>(null);
  const [loadError, setLoadError] = useState('');
  const [workspaceId, setWorkspaceId] = useState('');
  const [mode, setMode] = useState<Mode>('new');
  const [name, setName] = useState(projectName);
  const [address, setAddress] = useState('');
  const [productId, setProductId] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const started = useRef(false);

  async function load() {
    setLoadError('');
    setFound(null);
    try {
      const answer = await list({ projectId });
      setFound(answer);
      setWorkspaceId(answer.workspaces[0]?.id ?? '');
    } catch (e) {
      setLoadError(said(e, "Could not reach what's true? just now. Try again in a moment."));
    }
  }
  useEffect(() => {
    // Once: each time the list is asked for, WorkOS and what's true? are asked.
    if (started.current) return;
    started.current = true;
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function run(args: { productId: string } | { name: string; slug?: string }) {
    setBusy(true);
    setError('');
    try {
      const made = await enable({ projectId, workspaceId, ...args });
      toast.success(`Docs are linked to ${made.name}.`);
      done();
    } catch (e) {
      setError(said(e, 'Could not enable docs. Nothing was saved. Try again in a moment.'));
    } finally {
      setBusy(false);
    }
  }

  const host = origin.replace(/^https?:\/\//, '');
  const workspaces = found?.workspaces ?? [];
  const workspace = workspaces.find((w) => w.id === workspaceId);
  const signUp = found && !workspaces.length ? webHref(found.signUp) : undefined;
  const ready = !!found && workspaces.length > 0;
  const addressOk = !address || validAddress(address);
  const chosen = workspace?.products.find((p) => p.id === productId && !p.linkedElsewhere);

  return (
    <Dialog open onOpenChange={(open) => !open && !busy && done()}>
      <DialogContent className="max-h-[calc(100dvh-2rem)] grid-cols-[minmax(0,1fr)] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Enable docs</DialogTitle>
          <DialogDescription>
            KRNL OS sets up the product in what's true? and links it, so there is nothing to copy or paste. Fixes are
            approved in what's true?, never here.
          </DialogDescription>
        </DialogHeader>

        {!found && !loadError && (
          <p className="flex items-center gap-2 text-sm text-muted-foreground" role="status">
            <Loader2 className="size-4 animate-spin" aria-hidden /> Checking your what's true? workspaces…
          </p>
        )}
        {loadError && (
          <div className="space-y-2">
            <p role="alert" className="text-sm text-destructive">
              {loadError}
            </p>
            <Button variant="outline" size="sm" onClick={() => void load()}>
              Try again
            </Button>
          </div>
        )}

        {found && !workspaces.length && (
          <div className="space-y-3 text-sm">
            <p>You do not own a what's true? workspace yet. Make one there, then come back and enable docs.</p>
            <div className="flex flex-wrap gap-2">
              {signUp && (
                <a href={signUp} target="_blank" rel="noreferrer" className={buttonVariants({ size: 'sm' })}>
                  Make a workspace <ArrowUpRight aria-hidden />
                </a>
              )}
              <Button variant="outline" size="sm" onClick={() => void load()}>
                Check again
              </Button>
            </div>
          </div>
        )}

        {ready && (
          <>
            {workspaces.length > 1 ? (
              <div className="space-y-1.5">
                <Label htmlFor="docs-workspace">what's true? workspace</Label>
                <OptionSelect
                  id="docs-workspace"
                  className="w-full"
                  value={workspaceId}
                  disabled={busy}
                  onChange={(id) => {
                    setWorkspaceId(id);
                    setProductId('');
                    setError('');
                  }}
                  options={workspaces.map((w) => ({ value: w.id, label: w.name }))}
                />
              </div>
            ) : (
              <p className="text-sm text-muted-foreground">In your workspace {workspace?.name}.</p>
            )}

            <Tabs
              value={mode}
              onValueChange={(value) => {
                setMode(value as Mode);
                setError('');
              }}
            >
              <TabsList className="w-full">
                <TabsTrigger value="new">New product</TabsTrigger>
                <TabsTrigger value="existing">Existing product</TabsTrigger>
              </TabsList>

              <TabsContent value="new" className="mt-4 space-y-4">
                <div className="space-y-1.5">
                  <Label htmlFor="docs-name">Product name</Label>
                  <Input
                    id="docs-name"
                    value={name}
                    maxLength={100}
                    autoComplete="off"
                    disabled={busy}
                    onChange={(e) => {
                      setName(e.target.value);
                      setError('');
                    }}
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="docs-address">Address (optional)</Label>
                  <Input
                    id="docs-address"
                    value={address}
                    maxLength={60}
                    autoComplete="off"
                    spellCheck={false}
                    disabled={busy}
                    aria-invalid={!addressOk || undefined}
                    aria-describedby="docs-address-help"
                    onChange={(e) => {
                      setAddress(e.target.value.toLowerCase());
                      setError('');
                    }}
                  />
                  <p
                    id="docs-address-help"
                    className={addressOk ? 'text-xs text-muted-foreground' : 'text-xs text-destructive'}
                  >
                    {addressOk
                      ? `The product opens at ${host}/app/p/<address>. Leave it empty to make one from the name.`
                      : 'Use 2 to 60 lowercase letters, numbers and hyphens, starting with a letter or number.'}
                  </p>
                </div>
              </TabsContent>

              <TabsContent value="existing" className="mt-4">
                {workspace && !workspace.products.length ? (
                  <p className="text-sm text-muted-foreground">
                    {workspace.name} has no products yet. Make a new one instead.
                  </p>
                ) : (
                  <RadioGroup
                    value={productId}
                    onValueChange={(id) => {
                      setProductId(String(id));
                      setError('');
                    }}
                    aria-label="Product"
                  >
                    {workspace?.products.map((p) => (
                      <label
                        key={p.id}
                        className="flex items-center gap-3 rounded-lg border border-border px-3 py-2 text-sm has-data-checked:border-primary has-disabled:opacity-60"
                      >
                        <RadioGroupItem value={p.id} disabled={busy || p.linkedElsewhere} />
                        <span className="min-w-0 flex-1">
                          <span className="block truncate font-medium">{p.name}</span>
                          <span className="block truncate text-xs text-muted-foreground">
                            {p.linkedElsewhere ? 'Taken: linked to another KRNL OS project' : `${host}/app/p/${p.slug}`}
                          </span>
                        </span>
                      </label>
                    ))}
                  </RadioGroup>
                )}
              </TabsContent>
            </Tabs>
          </>
        )}

        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}

        <DialogFooter>
          <Button variant="ghost" disabled={busy} onClick={() => done()}>
            Cancel
          </Button>
          {ready && mode === 'new' && (
            <Button
              disabled={busy || !workspaceId || !name.trim() || !addressOk}
              onClick={() => void run({ name: name.trim(), ...(address ? { slug: address } : {}) })}
            >
              {busy ? 'Enabling…' : 'Enable docs'}
            </Button>
          )}
          {ready && mode === 'existing' && (
            <Button
              disabled={busy || !workspaceId || !chosen}
              onClick={() => chosen && void run({ productId: chosen.id })}
            >
              {busy ? 'Linking…' : 'Use this product'}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

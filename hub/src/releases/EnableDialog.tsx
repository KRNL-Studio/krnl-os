import { useEffect, useRef, useState } from 'react';
import { useAction } from 'convex/react';
import { ConvexError } from 'convex/values';
import { toast } from 'sonner';
import { Loader2 } from 'lucide-react';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { NativeSelect } from '@/components/NativeSelect';
import { errorText } from '@/lib/errors';
import { LinkPanel } from './LinkPanel';
import { changelogAddress, validAddress } from './model';

type Choice = { id: string; name: string; products: { id: string; name: string; slug: string; linkedElsewhere: boolean }[] };
type Mode = 'new' | 'existing' | 'manual';
/** The three tabs sit in a row where they fit and stack on a phone. */
const TAB = 'max-sm:h-8 max-sm:w-full';

/** What the server said, written for people, and the free address it suggested when one was taken. Our own words
 *  only when the call never got an answer. */
function problem(e: unknown, fallback: string): { message: string; suggestion?: string } {
  if (!(e instanceof ConvexError)) return { message: fallback };
  const data = e.data as { suggestion?: unknown } | string;
  return { message: errorText(e), ...(typeof data === 'object' && typeof data?.suggestion === 'string' ? { suggestion: data.suggestion } : {}) };
}

/** Enable releases: KRNL OS makes the changelog in what changed? and links it, with no token to paste. Owners and
 *  admins only, and only where this KRNL OS is set up for it (the page offers the manual form otherwise). */
export function EnableDialog({
  projectId,
  projectName,
  origin,
  linkedProductId,
  done,
}: {
  projectId: Id<'projects'>;
  projectName: string;
  /** The what changed? address that Enable releases uses, which the public changelog is under. */
  origin: string;
  linkedProductId: string | null;
  done: (notice?: string | null) => void;
}) {
  const list = useAction(api.whatChanged.products);
  const enable = useAction(api.whatChanged.enable);
  const unlink = useAction(api.whatChanged.unlink);
  const linked = !!linkedProductId;
  const [mode, setMode] = useState<Mode>(linked ? 'existing' : 'new');
  const [choices, setChoices] = useState<Choice[] | null>(null);
  const [loadError, setLoadError] = useState('');
  const [workspaceId, setWorkspaceId] = useState('');
  const [address, setAddress] = useState(() => changelogAddress(projectName));
  const [productId, setProductId] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ message: string; suggestion?: string } | null>(null);
  const started = useRef(false);

  async function load() {
    setLoadError('');
    setChoices(null);
    try {
      const found = (await list({ projectId })) as Choice[];
      setChoices(found);
      // The linked product's workspace if it is one of theirs, else their own, which comes first.
      const home = found.find((w) => w.products.some((p) => p.id === linkedProductId)) ?? found[0];
      setWorkspaceId(home?.id ?? '');
      if (home?.products.some((p) => p.id === linkedProductId)) setProductId(linkedProductId ?? '');
    } catch (e) {
      setLoadError(problem(e, 'what changed? could not be reached. Try again in a moment.').message);
    }
  }
  useEffect(() => {
    // Once: each time the list is asked for, WorkOS and what changed? are asked.
    if (started.current) return;
    started.current = true;
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const workspace = choices?.find((w) => w.id === workspaceId);
  const host = origin.replace(/^https?:\/\//, '');

  async function run(args: { productId?: string; slug?: string }) {
    setBusy(true);
    setError(null);
    try {
      // A new product publishes in the person's own zone, as one made in what changed? does (KOB-53).
      const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
      const made = await enable({ projectId, workspaceId, timezone, ...args });
      toast.success(`Releases are on. The changelog is at ${host}/${made.slug}.`);
      done(made.notice);
    } catch (e) {
      setError(problem(e, 'Could not enable releases. Nothing was saved. Try again in a moment.'));
    } finally {
      setBusy(false);
    }
  }
  async function remove() {
    setBusy(true);
    setError(null);
    try {
      const result = await unlink({ projectId });
      done(result.notice);
    } catch (e) {
      setError(problem(e, 'Could not unlink this product.'));
    } finally {
      setBusy(false);
    }
  }

  const picker = choices && choices.length > 1 && (
    <div className="space-y-1.5">
      <Label htmlFor="enable-workspace">what changed? workspace</Label>
      <NativeSelect
        id="enable-workspace"
        className="w-full"
        value={workspaceId}
        onChange={(id) => {
          setWorkspaceId(id);
          setProductId('');
          setError(null);
        }}
        options={choices.map((w, i) => ({ value: w.id, label: i === 0 ? `${w.name} (yours)` : w.name }))}
      />
    </div>
  );
  const waiting = !choices && !loadError;
  const addressOk = validAddress(address);

  return (
    <Dialog open onOpenChange={(open) => !open && !busy && done()}>
      <DialogContent className="max-h-[calc(100dvh-2rem)] grid-cols-[minmax(0,1fr)] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>{linked ? 'Change the linked product' : 'Enable releases'}</DialogTitle>
          <DialogDescription>
            KRNL OS sets up the changelog in what changed? and links it for you, so there is nothing to copy or paste. People in this project read and write through their own project access, never more.
          </DialogDescription>
        </DialogHeader>

        <Tabs value={mode} onValueChange={(value) => { setMode(value as Mode); setError(null); }}>
          <TabsList className="w-full max-sm:h-auto! max-sm:flex-col">
            {!linked && <TabsTrigger value="new" className={TAB}>New changelog</TabsTrigger>}
            <TabsTrigger value="existing" className={TAB}>Use an existing product</TabsTrigger>
            <TabsTrigger value="manual" className={TAB}>Self-hosted what changed?</TabsTrigger>
          </TabsList>

          {mode !== 'manual' && waiting && (
            <p className="mt-4 flex items-center gap-2 text-sm text-muted-foreground" role="status"><Loader2 className="size-4 animate-spin" aria-hidden /> Checking your what changed? workspaces…</p>
          )}
          {mode !== 'manual' && loadError && (
            <div className="mt-4 space-y-2">
              <p role="alert" className="text-sm text-destructive">{loadError}</p>
              <Button variant="outline" size="sm" onClick={() => void load()}>Try again</Button>
            </div>
          )}

          {!linked && (
            <TabsContent value="new" className="mt-4 space-y-4">
              {choices && (
                <>
                  {picker}
                  <div className="space-y-1.5">
                    <Label htmlFor="enable-address">Changelog address</Label>
                    <div className="flex items-center overflow-hidden rounded-md border border-input bg-background focus-within:ring-3 focus-within:ring-ring">
                      <span className="shrink-0 pl-2.5 text-sm text-muted-foreground">{host}/</span>
                      <Input
                        id="enable-address"
                        className="h-8 min-w-0 flex-1 rounded-none border-0 bg-transparent px-1 shadow-none focus-visible:ring-0"
                        value={address}
                        autoComplete="off"
                        spellCheck={false}
                        onChange={(e) => {
                          setAddress(e.target.value.toLowerCase());
                          setError(null);
                        }}
                      />
                    </div>
                    <p className="text-xs text-muted-foreground">Anyone can read it. Lowercase letters, numbers and hyphens.</p>
                  </div>
                </>
              )}
            </TabsContent>
          )}

          <TabsContent value="existing" className="mt-4 space-y-4">
            {choices && (
              <>
                {picker}
                {workspace && workspace.products.length === 0 ? (
                  <p className="text-sm text-muted-foreground">{workspace.name} has no products yet.{!linked && ' Make a new changelog instead.'}</p>
                ) : (
                  <RadioGroup value={productId} onValueChange={(id) => { setProductId(String(id)); setError(null); }} aria-label="Product">
                    {workspace?.products.map((p) => (
                      <label key={p.id} className="flex items-center gap-3 rounded-lg border border-border px-3 py-2 text-sm has-data-checked:border-primary has-disabled:opacity-60">
                        <RadioGroupItem value={p.id} disabled={p.linkedElsewhere} />
                        <span className="min-w-0 flex-1">
                          <span className="block truncate font-medium">{p.name}</span>
                          <span className="block truncate text-xs text-muted-foreground">
                            {host}/{p.slug}
                            {p.id === linkedProductId && ' · linked now'}
                            {p.linkedElsewhere && ' · used by another KRNL OS project'}
                          </span>
                        </span>
                      </label>
                    ))}
                  </RadioGroup>
                )}
              </>
            )}
          </TabsContent>

          <TabsContent value="manual" className="mt-4">
            <LinkPanel form projectId={projectId} linked={linked} done={done} />
          </TabsContent>
        </Tabs>

        {error && mode !== 'manual' && (
          <div role="alert" className="space-y-2 text-sm text-destructive">
            <p>{error.message}</p>
            {error.suggestion && mode === 'new' && (
              <Button variant="outline" size="sm" onClick={() => { setAddress(error.suggestion ?? ''); setError(null); }}>Use {error.suggestion}</Button>
            )}
          </div>
        )}

        <DialogFooter>
          {linked && <Button variant="outline" className="sm:mr-auto" disabled={busy} onClick={() => void remove()}>Unlink</Button>}
          <Button variant="ghost" disabled={busy} onClick={() => done()}>Cancel</Button>
          {mode === 'new' && !linked && (
            <Button disabled={busy || !choices || !workspaceId || !addressOk} onClick={() => void run({ slug: address })}>{busy ? 'Enabling…' : 'Enable'}</Button>
          )}
          {mode === 'existing' && (
            <Button disabled={busy || !choices || !workspaceId || !productId} onClick={() => void run({ productId })}>{busy ? 'Saving…' : 'Use this product'}</Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

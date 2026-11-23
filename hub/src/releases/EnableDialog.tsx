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
import { OptionSelect } from '@/components/OptionSelect';
import { errorText } from '@/lib/errors';
import { LinkPanel, UnlinkQuestion } from './LinkPanel';
import { changelogAddress, productLabel, unlinkUnconfirmed, validAddress, type LinkedProduct } from './model';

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

/** Enable releases: KRNL OS makes the changelog in what changed? and links it, with no token to paste. A project can
 *  link several products, each with its own changelog and credential (KOB-43), so once one is linked this adds
 *  another. Owners and admins only, and only where this KRNL OS is set up for it (the page offers the manual form
 *  otherwise). */
export function EnableDialog({
  projectId,
  projectName,
  origin,
  linked,
  current,
  done,
}: {
  projectId: Id<'projects'>;
  projectName: string;
  /** The what changed? address that Enable releases uses, which the public changelog is under. */
  origin: string;
  /** The products this project links already. */
  linked: LinkedProduct[];
  /** The product on screen, which Unlink removes. */
  current: LinkedProduct | null;
  done: (notice?: string | null) => void;
}) {
  const list = useAction(api.whatChanged.products);
  const enable = useAction(api.whatChanged.enable);
  const unlink = useAction(api.whatChanged.unlink);
  const adding = linked.length > 0;
  const here = new Set(linked.map((p) => p.productId));
  const [mode, setMode] = useState<Mode>('new');
  const [choices, setChoices] = useState<Choice[] | null>(null);
  const [loadError, setLoadError] = useState('');
  const [workspaceId, setWorkspaceId] = useState('');
  // The first changelog is named after the project. Another one needs a name of its own.
  const [name, setName] = useState(adding ? '' : projectName);
  const [address, setAddress] = useState(() => (adding ? '' : changelogAddress(projectName)));
  const [addressTyped, setAddressTyped] = useState(false);
  const [productId, setProductId] = useState('');
  const [busy, setBusy] = useState(false);
  const [asking, setAsking] = useState(false);
  const [error, setError] = useState<{ message: string; suggestion?: string } | null>(null);
  const started = useRef(false);

  async function load() {
    setLoadError('');
    setChoices(null);
    try {
      const found = (await list({ projectId })) as Choice[];
      setChoices(found);
      // The workspace of a product linked here if one is theirs, else their own, which comes first.
      const home = found.find((w) => w.products.some((p) => here.has(p.id))) ?? found[0];
      setWorkspaceId(home?.id ?? '');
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

  async function run(args: { productId?: string; slug?: string; name?: string }) {
    setBusy(true);
    setError(null);
    try {
      // A new product publishes in the person's own zone, as one made in what changed? does (KOB-53).
      const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
      const made = await enable({ projectId, workspaceId, timezone, ...args });
      toast.success(`Releases are on. The changelog is at ${host}/${made.slug}.`);
      done(made.notice);
    } catch (e) {
      setError(problem(e, 'Could not confirm whether releases were enabled. Check the project’s releases before trying again.'));
    } finally {
      setBusy(false);
    }
  }
  async function remove() {
    if (!current) return;
    setBusy(true);
    setError(null);
    try {
      const result = await unlink({ projectId, productId: current.productId });
      done(result.notice);
    } catch (e) {
      setError(problem(e, unlinkUnconfirmed));
    } finally {
      setBusy(false);
    }
  }

  const picker = choices && choices.length > 1 && (
    <div className="space-y-1.5">
      <Label htmlFor="enable-workspace">what changed? workspace</Label>
      <OptionSelect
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
  const nameOk = !!name.trim();

  return (
    <Dialog open onOpenChange={(open) => !open && !busy && done()}>
      <DialogContent className="max-h-[calc(100dvh-2rem)] grid-cols-[minmax(0,1fr)] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>{adding ? 'Add a product' : 'Enable releases'}</DialogTitle>
          <DialogDescription>
            KRNL OS sets up the changelog in what changed? and links it for you, so there is nothing to copy or paste.{adding && ' Each product keeps its own changelog, and the Releases page switches between them.'} People in this project read and write through their own project access, never more.
          </DialogDescription>
        </DialogHeader>

        <Tabs value={mode} onValueChange={(value) => { setMode(value as Mode); setError(null); }}>
          <TabsList className="w-full max-sm:h-auto! max-sm:flex-col">
            <TabsTrigger value="new" className={TAB}>New changelog</TabsTrigger>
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

          <TabsContent value="new" className="mt-4 space-y-4">
              {choices && (
                <>
                  {picker}
                  <div className="space-y-1.5">
                    <Label htmlFor="enable-name">Product name</Label>
                    <Input
                      id="enable-name"
                      value={name}
                      maxLength={200}
                      autoComplete="off"
                      onChange={(e) => {
                        setName(e.target.value);
                        // The address follows the name until it is typed in.
                        if (!addressTyped) setAddress(changelogAddress(e.target.value));
                        setError(null);
                      }}
                    />
                  </div>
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
                          setAddressTyped(true);
                          setError(null);
                        }}
                      />
                    </div>
                    <p className="text-xs text-muted-foreground">Anyone can read it. Lowercase letters, numbers and hyphens.</p>
                  </div>
                </>
              )}
          </TabsContent>

          <TabsContent value="existing" className="mt-4 space-y-4">
            {choices && (
              <>
                {picker}
                {workspace && workspace.products.length === 0 ? (
                  <p className="text-sm text-muted-foreground">{workspace.name} has no products yet. Make a new changelog instead.</p>
                ) : (
                  <RadioGroup value={productId} onValueChange={(id) => { setProductId(String(id)); setError(null); }} aria-label="Product">
                    {workspace?.products.map((p) => (
                      <label key={p.id} className="flex items-center gap-3 rounded-lg border border-border px-3 py-2 text-sm has-data-checked:border-primary has-disabled:opacity-60">
                        <RadioGroupItem value={p.id} disabled={p.linkedElsewhere || here.has(p.id)} />
                        <span className="min-w-0 flex-1">
                          <span className="block truncate font-medium">{p.name}</span>
                          <span className="block truncate text-xs text-muted-foreground">
                            {host}/{p.slug}
                            {here.has(p.id) && ' · linked here'}
                            {p.linkedElsewhere && !here.has(p.id) && ' · used by another KRNL OS project'}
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
            <LinkPanel form projectId={projectId} current={current} done={done} />
          </TabsContent>
        </Tabs>

        {error && mode !== 'manual' && (
          <div role="alert" className="space-y-2 text-sm text-destructive">
            <p>{error.message}</p>
            {error.suggestion && mode === 'new' && (
              <Button variant="outline" size="sm" onClick={() => { setAddress(error.suggestion ?? ''); setAddressTyped(true); setError(null); }}>Use {error.suggestion}</Button>
            )}
          </div>
        )}

        <DialogFooter>
          {current && <Button variant="outline" className="sm:mr-auto" aria-haspopup="dialog" disabled={busy} onClick={() => setAsking(true)}>Unlink {productLabel(current)}</Button>}
          <Button variant="ghost" disabled={busy} onClick={() => done()}>Cancel</Button>
          {mode === 'new' && (
            <Button disabled={busy || !choices || !workspaceId || !addressOk || !nameOk} onClick={() => void run({ slug: address, name: name.trim() })}>{busy ? 'Enabling…' : adding ? 'Add' : 'Enable'}</Button>
          )}
          {mode === 'existing' && (
            <Button disabled={busy || !choices || !workspaceId || !productId} onClick={() => void run({ productId })}>{busy ? 'Saving…' : 'Use this product'}</Button>
          )}
        </DialogFooter>
        {/* Nested in this dialog, so Escape closes only the question. It draws nothing here: it opens over the dialog. */}
        {current && <UnlinkQuestion product={current} open={asking} onOpenChange={setAsking} onConfirm={remove} />}
      </DialogContent>
    </Dialog>
  );
}

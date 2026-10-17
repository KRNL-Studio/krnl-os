import { useEffect, useRef, useState } from 'react';
import { useAction, useQuery } from 'convex/react';
import { Link, useParams } from 'react-router';
import { api } from '../../convex/_generated/api';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { PageHeader } from '@/shell/PageHeader';
import { homeCrumb } from '@/shell/crumbs';
import { useProject, useWorkspace } from '@/shell/workspace';
import { commandRequest } from './bridge';

export function ReleasesPage() {
  const { projectId } = useParams();
  const { project } = useProject(projectId)!;
  const w = useWorkspace();
  const status = useQuery(api.whatChanged.status, { projectId: project._id });
  const command = useAction(api.whatChanged.command);
  const link = useAction(api.whatChanged.link);
  const unlink = useAction(api.whatChanged.unlink);
  const frame = useRef<HTMLIFrameElement>(null);
  const [origin, setOrigin] = useState('');
  const [product, setProduct] = useState('');
  const [token, setToken] = useState('');
  const [manage, setManage] = useState(false);
  const [capture, setCapture] = useState(false);
  const [captured, setCaptured] = useState<Record<string, boolean>>({});
  const [captureMessage, setCaptureMessage] = useState('');
  const issues = useQuery(
    api.issues.list,
    capture && status?.linked ? { projectId: project._id, closedLimit: 20 } : 'skip',
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [loadedSource, setLoadedSource] = useState('');
  const [slowSource, setSlowSource] = useState('');
  const linkedOrigin = status?.origin;
  const linkedProduct = status?.productId;
  useEffect(() => {
    if (!linkedOrigin) return;
    const pending = new Set<string>();
    let active = true;
    const receive = async (event: MessageEvent) => {
      const request = commandRequest(event, linkedOrigin, frame.current?.contentWindow ?? null);
      if (!request || pending.has(request.id) || pending.size >= 20) return;
      pending.add(request.id);
      const source = event.source as Window;
      let timeout: ReturnType<typeof setTimeout> | undefined;
      try {
        const result = await Promise.race([
          command({ projectId: project._id, command: request.command, args: request.args }),
          new Promise<never>((_, reject) => {
            timeout = setTimeout(
              () => reject(new Error('Request timed out. Check the saved state before retrying.')),
              30_000,
            );
          }),
        ]);
        if (active) source.postMessage({ type: 'wc:result', id: request.id, ...result }, linkedOrigin);
      } catch {
        if (active)
          source.postMessage(
            {
              type: 'wc:result',
              id: request.id,
              ok: false,
              error: {
                code: 'integration_error',
                message: 'The request could not be completed. Check the saved state before retrying.',
              },
            },
            linkedOrigin,
          );
      } finally {
        clearTimeout(timeout);
        pending.delete(request.id);
      }
    };
    const listener = (event: MessageEvent) => {
      void receive(event);
    };
    window.addEventListener('message', listener);
    return () => {
      active = false;
      window.removeEventListener('message', listener);
    };
  }, [linkedOrigin, linkedProduct, command, project._id]);
  useEffect(() => {
    if (!linkedOrigin || !linkedProduct) return;
    const timer = setTimeout(() => setSlowSource(`${linkedOrigin}:${linkedProduct}`), 15_000);
    return () => clearTimeout(timer);
  }, [linkedOrigin, linkedProduct]);
  const src =
    linkedOrigin && linkedProduct
      ? `${linkedOrigin}/integrations/krnl?${new URLSearchParams({ parentOrigin: window.location.origin, productId: linkedProduct })}`
      : undefined;
  async function save() {
    setBusy(true);
    setError('');
    try {
      await link({ projectId: project._id, origin, productId: product, token });
      setToken('');
      setManage(false);
    } catch {
      setError('Could not link this product. Check the approved service origin, product ID and scoped credential.');
    } finally {
      setBusy(false);
    }
  }
  const releaseActions = (
    <>
      <Link className="text-sm underline" to={`/w/${w.workspace._id}/p/${project._id}/changelog`}>
        GitHub changelog
      </Link>
      {status?.linked && status.role !== 'viewer' && (
        <Button variant="outline" size="sm" onClick={() => setCapture(!capture)}>
          Capture completed issues
        </Button>
      )}
      {status?.canManage && (
        <Button variant="outline" size="sm" onClick={() => setManage(!manage)}>
          {status.linked ? 'Manage link' : 'Link product'}
        </Button>
      )}
    </>
  );
  return (
    <>
      <PageHeader trail={[homeCrumb(w, project._id), { label: 'what changed?' }]}>
        <div className="hidden items-center gap-2 sm:flex">{releaseActions}</div>
      </PageHeader>
      <div className="flex flex-wrap items-center gap-2 px-6 py-3 sm:hidden" aria-label="Release actions">
        {releaseActions}
      </div>
      {status === undefined ? (
        <p className="p-6" role="status">
          Loading…
        </p>
      ) : (
        <>
          <p className="px-6 py-2 text-xs text-muted-foreground">
            {status.linked
              ? `Linked to product ${status.productId}`
              : 'No product linked. An owner or admin can link an existing what changed? product.'}
          </p>
          {manage && status.canManage && (
            <section className="mx-auto max-w-xl space-y-3 p-6" aria-label="Link what changed?">
              <p className="text-sm">
                Use a product-scoped integration credential. The full workspace opens here using your current project
                permissions.
              </p>
              <label className="block text-sm">
                Service origin
                <Input
                  value={origin}
                  onChange={(e) => setOrigin(e.target.value)}
                  placeholder="https://changes.example.com"
                />
              </label>
              <label className="block text-sm">
                Product ID
                <Input value={product} onChange={(e) => setProduct(e.target.value)} />
              </label>
              <label className="block text-sm">
                Integration credential
                <Input type="password" autoComplete="off" value={token} onChange={(e) => setToken(e.target.value)} />
              </label>
              <Button disabled={busy || !origin || !product || !token} onClick={() => void save()}>
                {busy ? 'Saving…' : 'Save link'}
              </Button>
              {status.linked && (
                <Button
                  variant="outline"
                  disabled={busy}
                  onClick={async () => {
                    setBusy(true);
                    setError('');
                    try {
                      await unlink({ projectId: project._id });
                      setManage(false);
                    } catch {
                      setError('Could not unlink this product.');
                    } finally {
                      setBusy(false);
                    }
                  }}
                >
                  Unlink
                </Button>
              )}
              {error && (
                <p role="alert" className="text-sm text-destructive">
                  {error}
                </p>
              )}
            </section>
          )}
          {capture && status.linked && status.role !== 'viewer' && (
            <section className="mx-auto max-w-3xl space-y-3 p-6" aria-label="Capture completed issues">
              <h2 className="font-medium">Capture completed issues</h2>
              <p className="text-sm text-muted-foreground">
                Add a completed issue to the private work log. Nothing is announced. Matching source references prevent
                duplicates.
              </p>
              {issues === undefined ? (
                <p role="status">Loading completed issues…</p>
              ) : !issues?.rows.some((row) => row.issue.status === 'done') ? (
                <p>No completed issues to capture.</p>
              ) : (
                issues.rows
                  .filter((row) => row.issue.status === 'done')
                  .map((row) => (
                    <div key={row.issue._id} className="flex items-center justify-between gap-3 border-b py-2">
                      <span className="text-sm">
                        {row.key} · {row.issue.title}
                      </span>
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={busy || captured[row.issue._id]}
                        onClick={() => {
                          void (async () => {
                            setBusy(true);
                            setCaptureMessage('');
                            try {
                              const result = await command({
                                projectId: project._id,
                                command: 'entry.create',
                                args: {
                                  title: row.issue.title,
                                  body: row.issue.description ?? '',
                                  kind: 'improvement',
                                  sources: [
                                    {
                                      type: 'krnl',
                                      id: `issue:${row.issue._id}`,
                                      url: `${window.location.origin}/w/${w.workspace._id}/p/${project._id}/issues/${row.issue._id}`,
                                      label: row.key,
                                    },
                                  ],
                                },
                              });
                              if (!result.ok) throw new Error('Capture failed');
                              setCaptured((previous) => ({ ...previous, [row.issue._id]: true }));
                              setCaptureMessage(`${row.key} saved privately. Refresh the release workspace to see it.`);
                            } catch {
                              setCaptureMessage('The issue could not be captured. Check the work log before retrying.');
                            } finally {
                              setBusy(false);
                            }
                          })();
                        }}
                      >
                        {captured[row.issue._id] ? 'Captured' : 'Capture privately'}
                      </Button>
                    </div>
                  ))
              )}
              {captureMessage && (
                <p role="status" className="text-sm">
                  {captureMessage}
                </p>
              )}
            </section>
          )}
          {src && (
            <>
              {loadedSource !== src && (
                <p role="status" className="px-6 py-2 text-sm">
                  {slowSource === `${linkedOrigin}:${linkedProduct}`
                    ? 'The linked workspace is taking longer to open. Check the service is available and permits embedding by KRNL OS.'
                    : 'Opening linked workspace…'}
                </p>
              )}
              <iframe
                key={src}
                ref={frame}
                src={src}
                title="what changed? workspace"
                className="h-[calc(100dvh-11rem)] min-h-96 w-full border-0"
                sandbox="allow-scripts allow-same-origin allow-forms allow-downloads allow-popups"
                referrerPolicy="no-referrer"
                onLoad={() => setLoadedSource(src)}
              />
            </>
          )}
        </>
      )}
    </>
  );
}

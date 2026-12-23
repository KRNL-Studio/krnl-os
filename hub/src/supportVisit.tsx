// Visits never enter the normal sign-in, offline queue or browser storage.
import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { ListSkeleton } from '@/components/ui/skeleton';
import { TooltipProvider } from '@/components/ui/tooltip';
import { ThemeProvider } from '@/lib/theme';
import { PageBody } from '@/shell/PageBody';

type Project = { id: string; name: string };
type Workspace = { name: string; visitor: string; projects: Project[]; edit: boolean; until: number };
type Item = { id: string; kind: 'doc' | 'issue' | 'board' | 'database' | 'channel'; title: string };
type Detail = { title: string; body: string };
const NAMES = { doc: 'Page', issue: 'Issue', board: 'Canvas', database: 'Table', channel: 'Chat' };

async function request<T>(args: object): Promise<T> {
  const reply = await fetch('/api/support', {
    method: 'POST',
    credentials: 'omit',
    redirect: 'error',
    cache: 'no-store',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(args),
  });
  if (!reply.ok) throw new Error('Visit unavailable');
  return reply.json() as Promise<T>;
}

function Visit({ session, workspace, end }: { session: string; workspace: Workspace; end: () => void }) {
  const [project, setProject] = useState<Project>();
  const [items, setItems] = useState<Item[]>([]);
  const [item, setItem] = useState<Item>();
  const [detail, setDetail] = useState<Detail>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  useEffect(() => {
    const check = () => void request({ action: 'workspace', session }).catch(end);
    const timer = setInterval(check, 10000);
    window.addEventListener('focus', check);
    return () => {
      clearInterval(timer);
      window.removeEventListener('focus', check);
    };
  }, [session, end]);
  async function run(operation: () => Promise<void>) {
    setBusy(true);
    setError(false);
    try {
      await operation();
    } catch {
      setError(true);
      await request({ action: 'workspace', session }).catch(end);
    } finally {
      setBusy(false);
    }
  }
  async function choose(p: Project) {
    const rows = await request<Item[]>({ action: 'project', session, project: p.id });
    setProject(p);
    setItems(rows);
    setItem(undefined);
  }
  async function show(row: Item) {
    const data = await request<Detail>({ action: 'read', session, id: row.id, kind: row.kind });
    setOriginal(data.body);
    setDetail(data);
    setItem(row);
  }
  const editBody = item?.kind === 'issue' || item?.kind === 'database';
  const edit = workspace.edit && item?.kind !== 'channel';
  async function save() {
    if (!item || !detail || !project) return;
    await request({
      action: 'change',
      session,
      id: item.id,
      kind: item.kind,
      title: detail.title,
      description: editBody && detail.body !== original ? detail.body : undefined,
    });
    await choose(project);
  }
  const [original, setOriginal] = useState('');
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-3 border-b pb-4">
        <div>
          <h1 className="type-title">{workspace.name}</h1>
          <p className="mt-1 text-muted-foreground">
            {workspace.visitor} · {workspace.edit ? 'Look and change' : 'Look only'}
          </p>
          <p className="text-xs text-muted-foreground">Until {new Date(workspace.until).toLocaleString()}</p>
        </div>
        <Button variant="secondary" onClick={end}>
          Close visit
        </Button>
      </div>
      {error && (
        <p role="alert" className="mt-4 text-danger-fg">
          Could not complete this request. Check your access and try again.
        </p>
      )}
      <div className="my-4 flex flex-wrap items-center gap-2">
        {project && (
          <Button
            variant="secondary"
            disabled={busy}
            onClick={() => {
              setItem(undefined);
              setProject(undefined);
            }}
          >
            Projects
          </Button>
        )}
        {item && (
          <Button variant="secondary" disabled={busy} onClick={() => setItem(undefined)}>
            {project?.name}
          </Button>
        )}
        <h2 className="type-section">{item ? NAMES[item.kind] : (project?.name ?? 'Projects')}</h2>
      </div>
      {!project ? (
        <div className="grid gap-1">
          {workspace.projects.map((p) => (
            <Button
              variant="ghost"
              className="justify-start"
              key={p.id}
              disabled={busy}
              onClick={() => void run(() => choose(p))}
            >
              {p.name}
            </Button>
          ))}
          {!workspace.projects.length && <p>No projects available</p>}
        </div>
      ) : item && detail ? (
        <div className="grid gap-4">
          {edit ? (
            <>
              <Label htmlFor="visit-title">Title</Label>
              <Input
                id="visit-title"
                disabled={busy}
                value={detail.title}
                onChange={(e) => setDetail({ ...detail, title: e.target.value })}
              />
            </>
          ) : (
            <h2 className="type-section">{detail.title}</h2>
          )}
          {edit && editBody ? (
            <>
              <Label htmlFor="visit-body">Description</Label>
              <Textarea
                id="visit-body"
                disabled={busy}
                value={detail.body}
                onChange={(e) => setDetail({ ...detail, body: e.target.value })}
              />
            </>
          ) : (
            <p className="whitespace-pre-wrap wrap-anywhere">{detail.body}</p>
          )}
          {edit && (
            <Button
              requiresServer
              className="justify-self-start"
              disabled={busy}
              why={
                !detail.title.trim()
                  ? 'Enter a title.'
                  : detail.title === item.title && detail.body === original
                    ? 'Make a change first.'
                    : undefined
              }
              onClick={() => void run(save)}
            >
              Save changes
            </Button>
          )}
        </div>
      ) : (
        <div className="grid gap-1">
          {items.map((row) => (
            <Button
              variant="ghost"
              key={row.id}
              className="justify-between text-left"
              disabled={busy}
              onClick={() => void run(() => show(row))}
            >
              {row.title}
              <span className="text-xs text-muted-foreground">{NAMES[row.kind]}</span>
            </Button>
          ))}
          {!items.length && <p>No shared items</p>}
        </div>
      )}
    </>
  );
}
export function startVisit(code: string) {
  const root = createRoot(document.getElementById('root')!);
  const end = () =>
    root.render(
      <PageBody>
        <p>This visit has ended or the link is no longer available.</p>
      </PageBody>,
    );
  root.render(
    <PageBody>
      <ListSkeleton rows={3} />
    </PageBody>,
  );
  void request<{ session: string }>({ action: 'open', code })
    .then(async ({ session }) => {
      const workspace = await request<Workspace>({ action: 'workspace', session });
      root.render(
        <ThemeProvider>
          <TooltipProvider>
            <main className="h-dvh overflow-y-auto">
              <PageBody width="read">
                <Visit session={session} workspace={workspace} end={end} />
              </PageBody>
            </main>
          </TooltipProvider>
        </ThemeProvider>,
      );
    })
    .catch(end);
}

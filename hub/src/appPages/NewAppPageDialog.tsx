import { useState } from 'react';
import { useMutation, useQuery } from 'convex/react';
import { useNavigate } from 'react-router';
import { Bot, Check, Copy, Database, LayoutTemplate } from 'lucide-react';
import { api } from '../../convex/_generated/api';
import type { Doc, Id } from '../../convex/_generated/dataModel';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Label } from '@/components/ui/label';
import { SegmentedControl } from '@/components/ui/segmented';
import { List, ListRow } from '@/components/ui/list-row';
import { ListSkeleton, Skeleton } from '@/components/ui/skeleton';
import { OptionSelect } from '@/components/OptionSelect';
import { useCopy } from '@/lib/clipboard';
import { errorText } from '@/lib/errors';
import { useSkeletonDelay } from '@/shell/QueryState';
import { useWorkspace } from '@/shell/workspace';
import {
  agentPrompt,
  appPageUrl,
  createAppPage,
  databasePageSpec,
  errorCode,
  installTemplate,
  listTemplates,
  type AppTemplate,
} from './core';
import { appPagePlaces, type AppPagePlace } from './places';
import { useOptionalQuery } from './useOptionalQuery';

export type { AppPagePlace };

type Way = 'template' | 'database' | 'agent';
const WAYS = [
  { value: 'template' as const, label: 'Template', icon: LayoutTemplate },
  { value: 'database' as const, label: 'Database', icon: Database },
  { value: 'agent' as const, label: 'Agent', icon: Bot },
];

/**
 * New app page (spec 3.11, a 520 px dialog): install a built-in template, or show a database as a page with a row
 * count and a table. Anything more is an agent's to build, and the third way gives the words to ask with. The new
 * page opens once it is made.
 */
export function NewAppPageDialog({
  open,
  onOpenChange,
  place,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  place: AppPagePlace;
}) {
  const w = useWorkspace();
  const places = appPagePlaces(w);
  // A place the member cannot make pages in (a folder link, a project they only read) falls back to the first one.
  const start = places.some((p) => p.value === (place.projectId ?? '')) ? (place.projectId ?? '') : places[0]?.value;
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent size="md">
        <DialogHeader>
          <DialogTitle>New app page</DialogTitle>
        </DialogHeader>
        {open && start !== undefined ? (
          <Making
            key={`${start}:${place.folderId ?? ''}`}
            places={places}
            start={start}
            folderId={start === place.projectId ? place.folderId : undefined}
            onDone={() => onOpenChange(false)}
          />
        ) : (
          <p className="text-sm text-muted-foreground">You cannot make pages here</p>
        )}
      </DialogContent>
    </Dialog>
  );
}

function Making({
  places,
  start,
  folderId,
  onDone,
}: {
  places: { value: string; label: string }[];
  start: string;
  folderId?: string;
  onDone: () => void;
}) {
  const w = useWorkspace();
  const navigate = useNavigate();
  const installFn = useMutation(installTemplate);
  const createFn = useMutation(createAppPage);
  const { copied, copy } = useCopy();
  const [way, setWay] = useState<Way>('template');
  const [where, setWhere] = useState(start);
  const [database, setDatabase] = useState<Doc<'databases'> | undefined>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const projectId = where || undefined;
  const filed = { workspaceId: w.workspace._id, ...(projectId ? { projectId } : {}) };
  const inFolder = projectId && where === start && folderId ? { folderId } : {};
  const placeName = places.find((p) => p.value === where)?.label ?? 'this workspace';
  const prompt = agentPrompt(placeName);

  const opened = (id: string) => {
    onDone();
    navigate(appPageUrl({ _id: id, workspaceId: w.workspace._id, projectId: projectId as Id<'projects'> | undefined }));
  };
  const run = async (make: () => Promise<string | undefined>) => {
    setBusy(true);
    setError(null);
    try {
      const id = await make();
      if (id) opened(id);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  async function install(t: AppTemplate): Promise<string | undefined> {
    const call = (slug?: string) =>
      installFn({ ...filed, ...inFolder, template: t.template, ...(slug ? { slug } : {}) });
    let made;
    try {
      made = await call();
    } catch (e) {
      // The template's own name is taken by an install somewhere else: this one takes a name of its own.
      if (errorCode(e) !== 'conflict') throw e;
      made = await call(`${t.key}-${Math.random().toString(36).slice(2, 7)}`);
    }
    return made.pages[0]?.id;
  }

  async function fromDatabase(db: Doc<'databases'>): Promise<string> {
    const made = await createFn({ ...filed, ...inFolder, title: db.name, spec: databasePageSpec(db) });
    return made.id;
  }

  return (
    <>
      <div className="flex min-w-0 flex-col gap-4">
        <SegmentedControl<Way>
          block
          aria-label="How to make it"
          value={way}
          onValueChange={(next) => {
            setWay(next);
            setError(null);
          }}
          items={WAYS}
        />
        {places.length > 1 && (
          <div className="flex flex-col gap-2">
            <Label>Where</Label>
            <OptionSelect
              className="w-full"
              aria-label="Where the page goes"
              value={where}
              onChange={(next) => {
                setWhere(next);
                setDatabase(undefined);
                setError(null);
              }}
              options={places}
            />
          </div>
        )}
        {way === 'template' && <FromTemplate busy={busy} onInstall={(t) => void run(() => install(t))} />}
        {way === 'database' && (
          <FromDatabase key={where} projectId={projectId} chosen={database} onChoose={setDatabase} />
        )}
        {way === 'agent' && (
          <div className="flex flex-col gap-2">
            <p className="text-sm text-muted-foreground">
              Give this to an agent connected to KRNL OS, with what you want to see.
            </p>
            <pre className="rounded-lg border border-border bg-raised p-3 font-mono text-xs break-words whitespace-pre-wrap text-foreground">
              {prompt}
            </pre>
          </div>
        )}
        {error && (
          <p role="alert" className="text-sm text-danger-fg">
            {error}
          </p>
        )}
      </div>
      <DialogFooter>
        <Button variant="ghost" onClick={onDone}>
          Cancel
        </Button>
        {way === 'database' && (
          <Button disabled={!database || busy} onClick={() => database && void run(() => fromDatabase(database))}>
            Create page
          </Button>
        )}
        {way === 'agent' && (
          <Button onClick={() => void copy(prompt)}>
            {copied ? <Check aria-hidden /> : <Copy aria-hidden />}
            {copied ? 'Copied' : 'Copy prompt'}
          </Button>
        )}
      </DialogFooter>
    </>
  );
}

const count = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

/** The template picker: one two-line row per template, its size in text-3, and Install on the right. */
function FromTemplate({ busy, onInstall }: { busy: boolean; onInstall: (t: AppTemplate) => void }) {
  const w = useWorkspace();
  const templates = useOptionalQuery(listTemplates, { workspaceId: w.workspace._id });
  const late = useSkeletonDelay(templates.status === 'loading');
  if (templates.status === 'loading') return late ? <ListSkeleton density="two-line" rows={2} layout="flush" /> : null;
  if (templates.status !== 'ok' || !templates.value.length)
    return <p className="text-sm text-muted-foreground">No templates can be installed here</p>;
  return (
    <List aria-label="Templates" density="two-line" layout="flush">
      {templates.value.map((t) => (
        <ListRow
          key={t.template}
          title={t.name}
          titleWeight={500}
          meta={`${count(t.databases, 'database')} · ${count(t.pages, 'page')}`}
          secondary={t.description}
          persistentActions={
            <Button
              size="sm"
              variant="secondary"
              disabled={busy}
              onClick={() => onInstall(t)}
              aria-label={`Install ${t.name}`}
            >
              Install
            </Button>
          }
        />
      ))}
    </List>
  );
}

/** A database here, shown as a page with how many rows it has and a table of them. */
function FromDatabase({
  projectId,
  chosen,
  onChoose,
}: {
  projectId?: string;
  chosen?: Doc<'databases'>;
  onChoose: (database: Doc<'databases'> | undefined) => void;
}) {
  const w = useWorkspace();
  const databases = useQuery(api.databases.list, {
    workspaceId: w.workspace._id,
    ...(projectId ? { projectId: projectId as Id<'projects'> } : {}),
  });
  const late = useSkeletonDelay(databases === undefined);
  if (!databases) return late ? <Skeleton className="h-8 w-full" /> : null;
  if (!databases.length) return <p className="text-sm text-muted-foreground">No databases here yet</p>;
  return (
    <div className="flex flex-col gap-2">
      <Label>Database</Label>
      <OptionSelect
        className="w-full"
        aria-label="Choose a database"
        value={chosen?._id ?? ''}
        onChange={(id) => onChoose(databases.find((d) => d._id === id))}
        options={[
          { value: '', label: 'Choose a database' },
          ...databases.map((d) => ({ value: d._id, label: d.name })),
        ]}
      />
      <p className="text-xs text-subtle-foreground">A count of its rows over a table of them.</p>
    </div>
  );
}

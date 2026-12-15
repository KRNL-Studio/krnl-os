import { useState } from 'react';
import { useMutation, useQuery } from 'convex/react';
import { useNavigate } from 'react-router';
import { Bot, Check, Copy, Database, LayoutTemplate } from 'lucide-react';
import { api } from '../../convex/_generated/api';
import type { Doc, Id } from '../../convex/_generated/dataModel';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Label } from '@/components/ui/label';
import { Skeleton } from '@/components/ui/skeleton';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { OptionSelect } from '@/components/OptionSelect';
import { useCopy } from '@/lib/clipboard';
import { errorText } from '@/lib/errors';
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

/**
 * Makes an App Page without an agent: install a built-in template, or show a database as a page with a row count
 * and a table. Anything more is the agent's to build, and the last tab gives the words to ask with. The new page
 * opens once it is made.
 */
export type { AppPagePlace };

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
          <DialogDescription>A live page of your databases, in Knowledge.</DialogDescription>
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
          <p className="text-sm text-muted-foreground">You cannot make pages here.</p>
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
  const [where, setWhere] = useState(start);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const projectId = where || undefined;
  const filed = { workspaceId: w.workspace._id, ...(projectId ? { projectId } : {}) };
  const inFolder = projectId && where === start && folderId ? { folderId } : {};
  const placeName = places.find((p) => p.value === where)?.label ?? 'this workspace';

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

  return (
    <div className="flex min-w-0 flex-col gap-4">
      {places.length > 1 && (
        <div className="flex flex-col gap-1.5">
          <Label>Where</Label>
          <OptionSelect
            className="w-full max-md:min-h-11"
            aria-label="Where the page goes"
            value={where}
            onChange={(next) => {
              setWhere(next);
              setError(null);
            }}
            options={places}
          />
        </div>
      )}
      <Tabs defaultValue="template">
        <TabsList variant="line" className="max-w-full overflow-x-auto max-sm:[&_svg]:hidden">
          <TabsTrigger value="template">
            <LayoutTemplate /> From a template
          </TabsTrigger>
          <TabsTrigger value="database">
            <Database /> From a database
          </TabsTrigger>
          <TabsTrigger value="agent">
            <Bot /> Ask an agent
          </TabsTrigger>
        </TabsList>
        <TabsContent value="template" className="pt-3">
          <FromTemplate busy={busy} onInstall={(t) => run(() => install(t))} />
        </TabsContent>
        <TabsContent value="database" className="pt-3">
          <FromDatabase key={where} projectId={projectId} busy={busy} onCreate={(db) => run(() => fromDatabase(db))} />
        </TabsContent>
        <TabsContent value="agent" className="pt-3">
          <AskAgent placeName={placeName} />
        </TabsContent>
      </Tabs>
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
    </div>
  );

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

  async function fromDatabase(database: Doc<'databases'>): Promise<string> {
    const made = await createFn({ ...filed, ...inFolder, title: database.name, spec: databasePageSpec(database) });
    return made.id;
  }
}

function FromTemplate({ busy, onInstall }: { busy: boolean; onInstall: (t: AppTemplate) => void }) {
  const w = useWorkspace();
  const templates = useOptionalQuery(listTemplates, { workspaceId: w.workspace._id });
  if (templates.status === 'loading')
    return (
      <p role="status" className="text-sm text-muted-foreground">
        Loading templates…
      </p>
    );
  // A list that failed to load (offline, a server error) is not a backend without templates: saying there are
  // none would send the person away from something that works once the connection is back.
  if (templates.status === 'error')
    return (
      <p role="alert" className="text-sm text-destructive">
        The templates could not be read: {errorText(templates.error)}
      </p>
    );
  if (templates.status !== 'ok')
    return <p className="text-sm text-muted-foreground">No templates can be installed here.</p>;
  return (
    <ul className="flex flex-col gap-2">
      {templates.value.map((t) => (
        <li key={t.template}>
          <Card className="flex flex-row items-start gap-3 p-3">
            <div className="min-w-0 flex-1">
              <p className="text-sm font-medium">{t.name}</p>
              {t.description && <p className="text-sm text-muted-foreground">{t.description}</p>}
              <p className="mt-1 text-xs text-muted-foreground">
                Makes {t.databases} {t.databases === 1 ? 'database' : 'databases'} and {t.pages}{' '}
                {t.pages === 1 ? 'page' : 'pages'}.
              </p>
            </div>
            <Button size="sm" disabled={busy} onClick={() => onInstall(t)} aria-label={`Install ${t.name}`}>
              Install
            </Button>
          </Card>
        </li>
      ))}
    </ul>
  );
}

function FromDatabase({
  projectId,
  busy,
  onCreate,
}: {
  projectId?: string;
  busy: boolean;
  onCreate: (database: Doc<'databases'>) => void;
}) {
  const w = useWorkspace();
  const databases = useQuery(api.databases.list, {
    workspaceId: w.workspace._id,
    ...(projectId ? { projectId: projectId as Id<'projects'> } : {}),
  });
  const [chosen, setChosen] = useState('');
  const database = databases?.find((d) => d._id === chosen);
  if (!databases)
    return (
      <div role="status" aria-busy className="space-y-2">
        <span className="sr-only">Reading databases</span>
        <Skeleton className="h-9 w-full" />
        <Skeleton className="h-4 w-2/3" />
      </div>
    );
  if (!databases.length) return <p className="text-sm text-muted-foreground">There are no databases here yet.</p>;
  return (
    <div className="flex flex-col gap-3">
      <p className="text-sm text-muted-foreground">A page with how many rows the database has, and a table of them.</p>
      <OptionSelect
        className="w-full max-md:min-h-11"
        aria-label="Choose a database"
        value={chosen}
        onChange={setChosen}
        options={[
          { value: '', label: 'Choose a database' },
          ...databases.map((d) => ({ value: d._id, label: d.name })),
        ]}
      />
      <div>
        <Button size="sm" disabled={!database || busy} onClick={() => database && onCreate(database)}>
          {busy ? 'Creating…' : 'Create page'}
        </Button>
      </div>
    </div>
  );
}

function AskAgent({ placeName }: { placeName: string }) {
  const { copied, copy } = useCopy();
  const prompt = agentPrompt(placeName);
  return (
    <div className="flex flex-col gap-3">
      <p className="text-sm text-muted-foreground">
        An agent connected to KRNL OS can build any page you describe, and change it later. Give it this, with what you
        want to see.
      </p>
      <pre className="whitespace-pre-wrap break-words rounded-md border bg-muted/50 p-3 font-mono text-xs">
        {prompt}
      </pre>
      <div>
        <Button size="sm" variant="secondary" onClick={() => void copy(prompt)}>
          {copied ? <Check /> : <Copy />}
          {copied ? 'Copied' : 'Copy prompt'}
        </Button>
      </div>
    </div>
  );
}

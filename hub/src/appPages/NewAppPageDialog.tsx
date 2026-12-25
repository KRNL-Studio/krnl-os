import { lazy, Suspense, useEffect, useId, useRef, useState } from 'react';
import { useMutation, useQuery } from 'convex/react';
import { ArrowUp, Check, ChevronLeft, Copy } from 'lucide-react';
import { useNavigate } from 'react-router';
import { api } from '../../shared/api';
import type { Id } from '../../shared/api';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import { OptionSelect } from '@/components/OptionSelect';
import { useCopy } from '@/lib/clipboard';
import { errorText } from '@/lib/errors';
import { useSkeletonDelay } from '@/shell/QueryState';
import { useWorkspace } from '@/shell/workspace';
import { AppPic } from './AppPic';
import { agentPrompt, appPageUrl, createAppPage, errorCode, installTemplate, listTemplates, type AppTemplate } from './core';
import { appOfTable, type AppTable } from './fromTable';
import { useLook } from './look';
import { appPagePlaces, type AppPagePlace } from './places';
import { useAsk } from './useAsk';
import { useOptionalQuery } from './useOptionalQuery';
import './new-app.css';

export type { AppPagePlace };

const draft = () => import('./AppDraft');
/** An app is drawn before it is made. What draws it comes while the gallery is looked at. */
const TemplateDraft = lazy(() => draft().then((m) => ({ default: m.TemplateDraft })));
const TableDraft = lazy(() => draft().then((m) => ({ default: m.TableDraft })));

/**
 * Makes an app: by asking an AI for it, from a template, or from a table as it is. A template and a table are tried first, in the same
 * window, and the app opens once it is made.
 */
export function NewAppPageDialog({ open, onOpenChange, place }: { open: boolean; onOpenChange: (open: boolean) => void; place: AppPagePlace }) {
  const w = useWorkspace();
  const places = appPagePlaces(w);
  // A place the member cannot make pages in (a folder link, a project they only read) falls back to the first one.
  const start = places.some((p) => p.value === (place.projectId ?? '')) ? (place.projectId ?? '') : places[0]?.value;
  if (start === undefined)
    return (
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>New app</DialogTitle>
            <DialogDescription>You cannot make apps here.</DialogDescription>
          </DialogHeader>
        </DialogContent>
      </Dialog>
    );
  return (
    <Making
      key={`${start}:${place.folderId ?? ''}`}
      open={open}
      places={places}
      start={start}
      folderId={start === place.projectId ? place.folderId : undefined}
      onOpenChange={onOpenChange}
    />
  );
}

type Trying = { kind: 'template'; template: AppTemplate } | { kind: 'table'; table?: AppTable };

function Making({ open, places, start, folderId, onOpenChange }: { open: boolean; places: { value: string; label: string }[]; start: string; folderId?: string; onOpenChange: (open: boolean) => void }) {
  const w = useWorkspace();
  const navigate = useNavigate();
  const installFn = useMutation(installTemplate);
  const createFn = useMutation(createAppPage);
  const [where, setWhere] = useState(start);
  const [trying, setTrying] = useState<Trying | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const projectId = (where || undefined) as Id<'projects'> | undefined;
  const filed = { workspaceId: w.workspace._id, ...(projectId ? { projectId } : {}) };
  const inFolder = projectId && where === start && folderId ? { folderId } : {};
  const placeName = places.find((p) => p.value === where)?.label ?? 'this workspace';
  const about = agentPrompt(placeName, projectId);

  const close = () => {
    onOpenChange(false);
    setTrying(null);
    setError(null);
  };
  const { ask, window: asking } = useAsk(open ? about : undefined, projectId, close);
  const back = () => {
    setTrying(null);
    setError(null);
  };
  useEffect(() => {
    if (open) void draft();
  }, [open]);

  const make = async () => {
    if (!trying) return;
    setBusy(true);
    setError(null);
    try {
      const id = trying.kind === 'template' ? await install(trying.template) : trying.table && (await create(trying.table));
      if (!id) return;
      close();
      void navigate(appPageUrl({ _id: id, workspaceId: w.workspace._id, projectId }));
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  async function install(t: AppTemplate): Promise<string | undefined> {
    const call = (slug?: string) => installFn({ ...filed, ...inFolder, template: t.template, ...(slug ? { slug } : {}) });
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
  async function create(table: AppTable): Promise<string> {
    const spec = appOfTable(table);
    return (await createFn({ ...filed, ...inFolder, title: spec.title, spec })).id;
  }

  const ready = trying?.kind === 'template' || !!trying?.table;
  if (asking) return asking;
  return (
    <Dialog
      open={open}
      // Escape goes back to the gallery before it closes the window.
      onOpenChange={(next, { reason }) => (next ? onOpenChange(true) : reason === 'escape-key' && trying ? back() : close())}
    >
      <DialogContent
        size="xl"
        className="new-app p-0"
        // Opened by touch, a field that takes the focus would bring the keyboard up over the gallery.
        initialFocus={(by) => (by === 'touch' ? true : (document.querySelector<HTMLElement>('.new-app-ask input') ?? true))}
      >
        <DialogHeader className="new-app-head">
          {trying && (
            <Button variant="ghost" size="icon" aria-label="All templates" onClick={back} autoFocus>
              <ChevronLeft aria-hidden />
            </Button>
          )}
          <DialogTitle>{trying ? (trying.kind === 'template' ? trying.template.name : 'From a table') : 'New app'}</DialogTitle>
          <DialogDescription className="sr-only">An app is a live page made out of your tables.</DialogDescription>
          {places.length > 1 && (
            <OptionSelect
              size="sm"
              className="new-app-where"
              aria-label="Where the app goes"
              value={where}
              onChange={(next) => {
                setWhere(next);
                setError(null);
              }}
              options={places}
            />
          )}
        </DialogHeader>
        <div className="new-app-body" hidden={!!trying}>
          <Ask about={about} ask={ask} />
          <Gallery busy={busy} onTry={setTrying} />
        </div>
        {trying && (
          <div key={trying.kind} className="new-app-body">
            {trying.kind === 'template' ? (
              <TryTemplate template={trying.template} />
            ) : (
              <TryTable projectId={projectId} table={trying.table} onChoose={(table) => setTrying({ kind: 'table', table })} />
            )}
          </div>
        )}
        {trying && (
          <div className="new-app-foot" data-toast-clear>
            {error ? (
              <p role="alert" className="text-destructive">
                {error}
              </p>
            ) : (
              <p>{noteOf(trying)}</p>
            )}
            <Button requiresServer disabled={!ready || busy} onClick={() => void make()}>
              {busy ? 'Making it…' : 'Make this app'}
            </Button>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

function noteOf(trying: Trying) {
  if (trying.kind === 'table') return trying.table ? 'It shows the table as it is, and nothing in it changes.' : 'Any table can be an app.';
  const { databases, examples } = trying.template;
  const makes = `It makes ${databases} ${databases === 1 ? 'table' : 'tables'}`;
  return examples ? `${makes}. The rows here are made up, and yours starts empty.` : `${makes}, and starts empty.`;
}

/** What the app should be, in the person's own words. With no AI of theirs connected, the words are copied to give to one. */
function Ask({ about, ask }: { about: string; ask?: (words: string) => void }) {
  const { copied, copy } = useCopy();
  const note = useId();
  return (
    <form
      data-field-frame
      className="new-app-ask"
      onSubmit={(e) => {
        e.preventDefault();
        const words = (e.currentTarget.elements.namedItem('ask') as HTMLInputElement).value.trim();
        if (ask) ask(words);
        else void copy(`${about}${words ? `\n\nWhat I want: ${words}` : ''}`);
      }}
    >
      <Input name="ask" aria-label="What should it do?" aria-describedby={ask ? undefined : note} placeholder="What should it do?" autoComplete="off" />
      {ask ? (
        <Button type="submit" requiresServer={false} size="icon-sm" aria-label="Ask for it">
          <ArrowUp aria-hidden />
        </Button>
      ) : (
        <Button type="submit" requiresServer={false} variant="ghost" size="sm">
          {copied ? <Check aria-hidden /> : <Copy aria-hidden />}
          {copied ? 'Copied' : 'Copy for your AI'}
        </Button>
      )}
      {!ask && <p id={note}>Any AI that is connected to KRNL OS can make it. Give it these words.</p>}
    </form>
  );
}

const TILES = [0, 1, 2, 3, 4, 5];

function Gallery({ busy, onTry }: { busy: boolean; onTry: (trying: Trying) => void }) {
  const w = useWorkspace();
  const templates = useOptionalQuery(listTemplates, { workspaceId: w.workspace._id });
  const late = useSkeletonDelay(templates.status === 'loading');
  const table = (
    <Tile name="From a table" says="Any table" about="A board, charts, dates and the rows, made from the columns it has." look={{ drawing: 'stairs' }} busy={busy} onOpen={() => onTry({ kind: 'table' })} />
  );
  if (templates.status === 'loading')
    return (
      <div role="status" aria-busy className="new-app-tiles">
        <span className="sr-only">Reading the templates</span>
        {late && TILES.map((i) => <Skeleton key={i} className="new-app-pic" />)}
      </div>
    );
  return (
    <>
      {/* A list that failed to load (offline, a server error) is not a workspace without templates: saying there are none would
          send the person away from something that works once the connection is back. */}
      {templates.status === 'error' && (
        <p role="alert" className="text-sm text-destructive">
          The templates could not be read: {errorText(templates.error)}
        </p>
      )}
      {templates.status === 'missing' && <p className="text-sm text-muted-foreground">No templates can be installed here.</p>}
      <ul className="new-app-tiles">
        {templates.status === 'ok' &&
          templates.value.map((t) => (
            <Tile key={t.template} name={t.name} about={t.description} look={t} busy={busy} onOpen={() => onTry({ kind: 'template', template: t })} />
          ))}
        {table}
      </ul>
    </>
  );
}

function Tile({ name, says = name, about, look, busy, onOpen }: { name: string; says?: string; about?: string; look: Pick<AppTemplate, 'colour' | 'drawing'>; busy: boolean; onOpen: () => void }) {
  const words = useId();
  return (
    <li>
      <Button variant="ghost" className="new-app-tile" disabled={busy} aria-label={name} aria-describedby={about && words} onClick={onOpen}>
        <span className="new-app-pic">
          <AppPic look={useLook(name, look)} says={says} />
        </span>
      </Button>
      {about && <p id={words}>{about}</p>}
    </li>
  );
}

function TryTemplate({ template }: { template: AppTemplate }) {
  const look = useLook(template.name, template);
  return (
    <Suspense fallback={null}>
      <TemplateDraft template={template} look={look} />
    </Suspense>
  );
}

function TryTable({ projectId, table, onChoose }: { projectId?: Id<'projects'>; table?: AppTable; onChoose: (table?: AppTable) => void }) {
  const w = useWorkspace();
  const project = w.projects.find((p) => p.project._id === projectId)?.project;
  const tables = useQuery(api.databases.list, { workspaceId: w.workspace._id, ...(projectId ? { projectId } : {}) });
  // The one chosen as it is now, and none once it is not in the place chosen.
  const chosen = table && tables?.find((t) => t._id === table._id);
  const gone = !!table && !!tables && !chosen;
  const drop = useRef(onChoose);
  useEffect(() => {
    drop.current = onChoose;
  });
  useEffect(() => {
    if (gone) drop.current(undefined);
  }, [gone]);
  const look = useLook(chosen?.name ?? '', undefined, project?.color);
  if (!tables)
    return (
      <div role="status" aria-busy className="new-app-choose">
        <span className="sr-only">Reading the tables</span>
        <Skeleton className="h-9 w-full" />
      </div>
    );
  if (!tables.length) return <p className="app-draft-none">There are no tables here yet.</p>;
  return (
    <>
      <div className="new-app-choose">
        <OptionSelect
          className="w-full max-md:min-h-11"
          aria-label="Choose a table"
          value={chosen?._id ?? ''}
          onChange={(id) => onChoose(tables.find((t) => t._id === id))}
          options={[{ value: '', label: 'Choose a table' }, ...tables.map((t) => ({ value: t._id, label: t.name || 'Untitled table' }))]}
        />
      </div>
      {chosen && (
        <Suspense fallback={null}>
          <TableDraft key={chosen._id} table={chosen} look={look} />
        </Suspense>
      )}
    </>
  );
}

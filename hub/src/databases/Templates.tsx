import { lazy, Suspense, useImperativeHandle, useRef, useState, useSyncExternalStore, type Ref, type RefObject } from 'react';
import { useMutation, useQuery } from 'convex/react';
import { toast } from 'sonner';
import { useAuth } from '@/auth';
import { api } from '../../convex/_generated/api';
import type { Doc, Id } from '../../convex/_generated/dataModel';
import { automatic, type Values } from '../../shared/databases';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetDescription } from '@/components/ui/sheet';
import { Cell } from './Cell';
import { OptionSelect } from '@/components/OptionSelect';
import { cellMembers } from './presentation';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { errorText } from '@/lib/errors';
import { cn } from '@/lib/utils';
import { uploadDocumentAttachment } from '@/knowledge/attachments';
import { ChevronDown, Plus } from 'lucide-react';
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubTrigger,
  DropdownMenuSubContent,
} from '@/components/ui/dropdown-menu';

const Editor = lazy(() => import('@/docs/DocEditor').then((m) => ({ default: m.DocEditor })));

/** What the database's actions menu reaches in TemplateMenu: a new row from a template, and the Templates sheet. */
export type TemplateActions = { create: (template?: string) => void; manage: () => void };

/** The template chooser: a blank row, a row from each template, and Manage templates. */
function TemplateChoices({ database, actions }: { database: Doc<'databases'>; actions: TemplateActions }) {
  const templates = useQuery(api.databaseTemplates.list, { databaseId: database._id });
  return (
    <>
      <DropdownMenuItem onClick={() => actions.create('')}>Blank row</DropdownMenuItem>
      {templates?.map((t) => (
        <DropdownMenuItem key={t._id} onClick={() => actions.create(t.name)}>
          {t.name}
          {database.defaultTemplateId === t._id ? ' · Default' : ''}
        </DropdownMenuItem>
      ))}
      <DropdownMenuSeparator />
      <DropdownMenuItem onClick={actions.manage}>Manage templates</DropdownMenuItem>
    </>
  );
}

// The toolbar's end (New and the template chooser) gives its room to search below 640px (tableViews.css).
const narrowToolbar = '(max-width: 639px)';
function useNarrowToolbar() {
  return useSyncExternalStore(
    (change) => {
      const query = window.matchMedia(narrowToolbar);
      query.addEventListener('change', change);
      return () => query.removeEventListener('change', change);
    },
    () => window.matchMedia(narrowToolbar).matches,
  );
}

/** Where the toolbar hides the template chooser, the database's actions menu holds the same chooser as Templates. */
export function TemplatesSubmenu({ database, actions }: { database: Doc<'databases'>; actions: RefObject<TemplateActions | null> }) {
  const narrow = useNarrowToolbar();
  if (!narrow) return null;
  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger>Templates</DropdownMenuSubTrigger>
      <DropdownMenuSubContent className="min-w-56">
        <TemplateChoices
          database={database}
          actions={{ create: (template) => actions.current?.create(template), manage: () => actions.current?.manage() }}
        />
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  );
}

export function TemplateMenu({
  database,
  added,
  ref,
}: {
  database: Doc<'databases'>;
  added: (batch: string) => void;
  ref?: Ref<TemplateActions>;
}) {
  const templates = useQuery(api.databaseTemplates.list, { databaseId: database._id });
  const add = useMutation(api.databases.rowsAdd);
  const save = useMutation(api.databaseTemplates.save);
  const configure = useMutation(api.databaseTemplates.configure);
  const duplicate = useMutation(api.databaseTemplates.duplicate);
  const remove = useMutation(api.databaseTemplates.remove);
  const [managing, setManaging] = useState(false);
  const [selected, setSelected] = useState<Id<'databaseTemplates'>>();
  const active = templates?.find((t) => t._id === selected);
  const run = async (fn: () => Promise<unknown>) => {
    try {
      await fn();
    } catch (e) {
      toast.error(errorText(e));
    }
  };
  // One row per press: a second press while the first is pending is ignored, and nothing retries it.
  const [creating, setCreating] = useState(false);
  const inFlight = useRef(false);
  const create = (template?: string) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setCreating(true);
    void run(async () => {
      const r = await add({ databaseId: database._id, rows: [{}], template });
      added(r.batchId);
    }).finally(() => {
      inFlight.current = false;
      setCreating(false);
    });
  };
  const [doomed, setDoomed] = useState<Doc<'databaseTemplates'> | null>(null);
  useImperativeHandle(ref, () => ({ create, manage: () => setManaging(true) }));
  return (
    <>
      <Button size="sm" disabled={creating} onClick={() => create()}>
        New
      </Button>
      <DropdownMenu>
        <DropdownMenuTrigger render={<Button size="icon-sm" variant="outline" />} aria-label="Choose a template">
          <ChevronDown />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="min-w-56">
          <TemplateChoices database={database} actions={{ create, manage: () => setManaging(true) }} />
        </DropdownMenuContent>
      </DropdownMenu>
      <Sheet open={managing} onOpenChange={setManaging}>
        <SheetContent className="w-full! max-w-2xl! overflow-y-auto">
          <SheetHeader>
            <SheetTitle>Templates</SheetTitle>
            <SheetDescription>Preset properties and notes for new rows.</SheetDescription>
          </SheetHeader>
          <div className="p-5 space-y-3">
            <Button
              size="sm"
              variant="outline"
              onClick={() =>
                void run(async () => {
                  let name = 'New template';
                  for (let i = 2; templates?.some((t) => t.name === name); i++) name = `New template ${i}`;
                  setSelected(await save({ databaseId: database._id, name, values: {} }));
                })
              }
            >
              <Plus />
              New template
            </Button>
            {templates?.length === 0 && (
              <p className="text-sm text-muted-foreground">No templates yet. New rows start blank.</p>
            )}
            {!!templates?.length && (
              <Card variant="list" render={<ul />} aria-label="Templates">
                {templates.map((t, i) => (
                  <li
                    key={t._id}
                    className={cn('flex flex-wrap items-center gap-1 py-1 pr-1 pl-3', selected === t._id && 'bg-muted')}
                  >
                    <button
                      className="min-h-8 flex-1 text-left text-sm font-medium"
                      aria-current={selected === t._id ? 'true' : undefined}
                      onClick={() => setSelected(t._id)}
                    >
                      {t.name}
                    </button>
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() =>
                        void run(() =>
                          configure({
                            databaseId: database._id,
                            defaultId: database.defaultTemplateId === t._id ? null : t._id,
                          }),
                        )
                      }
                    >
                      {database.defaultTemplateId === t._id ? 'Default ✓' : 'Set default'}
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={i === 0}
                      onClick={() =>
                        void run(() => {
                          const order = templates.map((t) => t._id);
                          [order[i - 1], order[i]] = [order[i], order[i - 1]];
                          return configure({ databaseId: database._id, order });
                        })
                      }
                    >
                      Move up
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() =>
                        void run(async () =>
                          setSelected(await duplicate({ databaseId: database._id, templateId: t._id })),
                        )
                      }
                    >
                      Duplicate
                    </Button>
                    <Button size="sm" variant="ghost" onClick={() => setDoomed(t)}>
                      Delete
                    </Button>
                  </li>
                ))}
              </Card>
            )}
          </div>
          {active && <TemplateContent key={active._id} database={database} template={active} />}
        </SheetContent>
      </Sheet>
      <ConfirmDialog
        open={!!doomed}
        onOpenChange={(open) => !open && setDoomed(null)}
        title={`Delete “${doomed?.name ?? 'template'}”?`}
        description="The template is removed. Rows already created from it are not changed."
        confirmLabel="Delete template"
        destructive
        onConfirm={() => run(() => remove({ databaseId: database._id, templateId: doomed!._id }))}
      />
    </>
  );
}
function TemplateContent({ database, template }: { database: Doc<'databases'>; template: Doc<'databaseTemplates'> }) {
  const [name, setName] = useState(template.name);
  const [values, setValues] = useState<Values>(template.values);
  const save = useMutation(api.databaseTemplates.save);
  const { getAccessToken } = useAuth();
  const members = useQuery(api.members.list, { workspaceId: database.workspaceId });
  return (
    <div className="space-y-4 pb-6">
      <div className="px-5 space-y-3">
        <div className="space-y-2">
          <Label htmlFor="template-name">Template name</Label>
          <Input id="template-name" value={name} onChange={(e) => setName(e.target.value)} />
        </div>
        <p className="text-xs text-muted-foreground">
          Text can include @today or @now. Date and person presets can follow the creator.
        </p>
        {database.properties
          .filter((p) => !automatic(p.type))
          .map((p) => (
            <div key={p.id} className="flex flex-wrap items-center gap-3 min-h-9">
              <span className="w-28 shrink-0 text-sm text-muted-foreground">{p.name}</span>
              <div className="db-property-value flex min-w-0 flex-1 items-center rounded-md px-2">
                <Cell
                  property={p}
                  value={values[p.id]}
                  editable
                  members={cellMembers(members)}
                  commit={(v) => setValues({ ...values, [p.id]: v })}
                  upload={
                    template.pageId
                      ? (files) => {
                          void Promise.all(
                            files.map((file) => uploadDocumentAttachment(template.pageId!, file, getAccessToken)),
                          ).then(
                            (uploaded) =>
                              setValues((current) => ({
                                ...current,
                                [p.id]: [
                                  ...(Array.isArray(current[p.id]) ? (current[p.id] as string[]) : []),
                                  ...uploaded.map((a) => a.storageId),
                                ],
                              })),
                            (e) => toast.error(errorText(e)),
                          );
                        }
                      : undefined
                  }
                />
              </div>
              {['date', 'person'].includes(p.type) && (
                <OptionSelect
                  size="sm"
                  aria-label={`Dynamic ${p.name}`}
                  className="w-28 min-w-0"
                  value=""
                  onChange={(value) => {
                    if (value) setValues({ ...values, [p.id]: p.type === 'date' ? { start: value } : ['@me'] });
                  }}
                  options={[
                    { value: '', label: 'Preset…' },
                    ...(p.type === 'date'
                      ? [
                          { value: '@today', label: 'Today' },
                          { value: '@now', label: 'Now' },
                        ]
                      : [{ value: '@me', label: 'Me' }]),
                  ]}
                />
              )}
              {p.type === 'files' && Array.isArray(values[p.id]) && (
                <Button size="sm" variant="ghost" onClick={() => setValues({ ...values, [p.id]: [] })}>
                  Clear preset
                </Button>
              )}
            </div>
          ))}
        <Button
          size="sm"
          onClick={() =>
            void save({ databaseId: database._id, templateId: template._id, name, values }).then(
              () => toast.success('Template saved'),
              (e) => toast.error(errorText(e)),
            )
          }
        >
          Save properties
        </Button>
      </div>
      {template.pageId && (
        <Suspense fallback={<p className="p-5 text-base">Opening notes…</p>}>
          <Editor docId={template.pageId} workspaceId={database.workspaceId} editable />
        </Suspense>
      )}
    </div>
  );
}

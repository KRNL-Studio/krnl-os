import { useServerReason } from '@/components/serverAction';
import { Suspense, useImperativeHandle, useRef, useState, type Ref } from 'react';
import { DocEditor as Editor } from '@/lib/lazyPages';
import { useMutation, useQuery } from 'convex/react';
import { toast } from 'sonner';
import { useAuth } from '@/auth';
import { api } from '../../shared/api';
import type { Doc, Id } from '../../shared/api';
import { automatic, type Values } from '../../shared/databases';
import { Button } from '@/components/ui/button';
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
import { Check, Plus } from 'lucide-react';
import { DropdownMenuItem, DropdownMenuSeparator } from '@/components/ui/dropdown-menu';
import { Hint } from '@/components/Hint';
import { PageSkeleton } from '@/components/ui/skeleton';

/** What the database's actions menu reaches in TemplateMenu: a new row from a template, and the Templates sheet. */
export type TemplateActions = { create: (template?: string) => void; manage: () => void };

/** The template chooser: a blank row, a row from each template, and Manage templates. */
export function TemplateChoices({ database, actions }: { database: Doc<'databases'>; actions: TemplateActions }) {
  const reason = useServerReason();
  const templates = useQuery(api.databaseTemplates.list, { databaseId: database._id });
  return (
    <>
      <DropdownMenuItem why={reason} onClick={() => actions.create('')}>Blank row</DropdownMenuItem>
      {templates?.map((t) => (
        <DropdownMenuItem why={reason} key={t._id} onClick={() => actions.create(t.name)}>
          <span className="min-w-0 flex-1 truncate">{t.name}</span>
          {database.defaultTemplateId === t._id && <span className="text-xs text-subtle-foreground">Default</span>}
        </DropdownMenuItem>
      ))}
      <DropdownMenuSeparator />
      <DropdownMenuItem onClick={actions.manage}>Manage templates</DropdownMenuItem>
    </>
  );
}

export function TemplateMenu({
  database,
  create,
  creating,
  ref,
}: {
  database: Doc<'databases'>;
  create: (template?: string) => void;
  creating: boolean;
  ref?: Ref<TemplateActions>;
}) {
  const templates = useQuery(api.databaseTemplates.list, { databaseId: database._id });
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
  const [doomed, setDoomed] = useState<Doc<'databaseTemplates'> | null>(null);
  // New template picks a free name from the list as it stands, and the list has not caught up between two quick
  // clicks: one template at a time, or a double click made two called "New template".
  const adding = useRef(false);
  const [addingTemplate, setAddingTemplate] = useState(false);
  const addTemplate = async () => {
    if (adding.current) return;
    adding.current = true;
    setAddingTemplate(true);
    try {
      let name = 'New template';
      for (let i = 2; templates?.some((t) => t.name === name); i++) name = `New template ${i}`;
      setSelected(await save({ databaseId: database._id, name, values: {} }));
    } finally {
      adding.current = false;
      setAddingTemplate(false);
    }
  };
  useImperativeHandle(ref, () => ({ create, manage: () => setManaging(true) }));
  return (
    <>
      <Hint label="New row">
        <Button requiresServer variant="primary" size="sm" aria-label="New" disabled={creating} onClick={() => create()}>
          <Plus />
          <span className="max-md:hidden">New row</span>
        </Button>
      </Hint>
      <Sheet open={managing} onOpenChange={setManaging}>
        <SheetContent className="w-full! max-w-2xl! overflow-y-auto">
          <SheetHeader>
            <SheetTitle>Templates</SheetTitle>
            <SheetDescription>Preset properties and notes for new rows.</SheetDescription>
          </SheetHeader>
          <div className="space-y-3 p-5">
            <Button requiresServer size="sm" variant="ghost" disabled={addingTemplate} onClick={() => void run(addTemplate)}>
              <Plus />
              New template
            </Button>
            {templates?.length === 0 && <p className="text-sm text-muted-foreground">No templates yet</p>}
            {!!templates?.length && (
              <ul aria-label="Templates" className="-mx-3 flex flex-col">
                {templates.map((t, i) => (
                  <li
                    key={t._id}
                    className={cn(
                      'group/template flex min-h-9 items-center gap-1 rounded-md pr-1 pl-3 hover:bg-fill-hover',
                      selected === t._id && 'bg-fill-selected hover:bg-fill-selected',
                    )}
                  >
                    <Button
                      variant="ghost"
                      size="sm"
                      className="min-w-0 flex-1 justify-start px-0 text-foreground hover:bg-transparent"
                      aria-current={selected === t._id ? 'true' : undefined}
                      onClick={() => setSelected(t._id)}
                    >
                      <span className="truncate">{t.name}</span>
                      {database.defaultTemplateId === t._id && (
                        <span className="text-xs font-normal text-subtle-foreground">Default</span>
                      )}
                    </Button>
                    <Button
                      size="xs"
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
                      {database.defaultTemplateId === t._id ? (
                        <>
                          <Check />
                          Default
                        </>
                      ) : (
                        'Set default'
                      )}
                    </Button>
                    <Button
                      size="xs"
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
                      size="xs"
                      variant="ghost"
                      onClick={() =>
                        void run(async () =>
                          setSelected(await duplicate({ databaseId: database._id, templateId: t._id })),
                        )
                      }
                    >
                      Duplicate
                    </Button>
                    <Button size="xs" variant="ghost" onClick={() => setDoomed(t)}>
                      Delete
                    </Button>
                  </li>
                ))}
              </ul>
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
        // ConfirmDialog says what went wrong and stays open; caught here, a failed delete closed it as if it had worked.
        onConfirm={() => remove({ databaseId: database._id, templateId: doomed!._id })}
      />
    </>
  );
}
function TemplateContent({ database, template }: { database: Doc<'databases'>; template: Doc<'databaseTemplates'> }) {
  const [name, setName] = useState(template.name);
  const [values, setValues] = useState<Values>(template.values);
  const save = useMutation(api.databaseTemplates.save);
  const { getAccessToken } = useAuth();
  const members = useQuery(api.members.mentionable, { workspaceId: database.workspaceId });
  return (
    <div className="space-y-4 pb-6">
      <div className="px-5 space-y-3">
        <div className="space-y-2">
          <Label htmlFor="template-name">Template name</Label>
          <Input id="template-name" value={name} onChange={(e) => setName(e.target.value)} />
        </div>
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
          variant="primary"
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
        <Suspense fallback={<PageSkeleton kind="doc" />}>
          <Editor docId={template.pageId} workspaceId={database.workspaceId} editable />
        </Suspense>
      )}
    </div>
  );
}

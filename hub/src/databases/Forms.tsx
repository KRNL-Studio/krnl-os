import { useState } from 'react';
import { useMutation, useQuery } from 'convex/react';
import { toast } from 'sonner';
import { api } from '../../convex/_generated/api';
import type { Doc, Id } from '../../convex/_generated/dataModel';
import type { FormField } from '../../convex/databaseForms';
import { automatic, type Values } from '../../shared/databases';
import { FORM_DAILY_DEFAULT, FORM_DAILY_MAX } from '../../shared/databaseFormHtml';
import { DropdownMenuItem } from '@/components/ui/dropdown-menu';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetDescription } from '@/components/ui/sheet';
import { Cell } from './Cell';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { errorText } from '@/lib/errors';
import { cellMembers } from '@/lib/members';

const publicTypes = [
  'title',
  'text',
  'number',
  'select',
  'multi_select',
  'status',
  'date',
  'checkbox',
  'url',
  'email',
  'phone',
];
export function Forms({
  database,
  open: controlledOpen,
  onOpenChange,
  returnFocus,
}: {
  database: Doc<'databases'>;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  returnFocus?: () => HTMLElement | null;
}) {
  const [localOpen, setLocalOpen] = useState(false);
  const open = controlledOpen ?? localOpen;
  const setOpen = onOpenChange ?? setLocalOpen;
  const [selected, setSelected] = useState<Id<'databaseForms'> | 'new'>('new');
  const forms = useQuery(api.databaseForms.list, open ? { databaseId: database._id } : 'skip');
  const form = forms?.find((f) => f._id === selected);
  return (
    <>
      {controlledOpen === undefined && (
        <Button size="sm" variant="outline" onClick={() => setOpen(true)}>
          Forms
        </Button>
      )}
      <Sheet open={open} onOpenChange={setOpen}>
        <SheetContent finalFocus={returnFocus} className="w-full! max-w-2xl! overflow-y-auto">
          <SheetHeader>
            <SheetTitle>Forms</SheetTitle>
            <SheetDescription>Collect responses as rows. Public links start off.</SheetDescription>
          </SheetHeader>
          <div className="p-5 space-y-4 db-controls">
            <select
              aria-label="Choose a form"
              value={selected}
              onChange={(e) => setSelected(e.target.value as Id<'databaseForms'> | 'new')}
            >
              <option value="new">New form</option>
              {forms?.map((f) => (
                <option key={f._id} value={f._id}>
                  {f.name}
                </option>
              ))}
            </select>
            {(selected === 'new' || form) && (
              <FormBuilder key={selected} database={database} form={form} saved={setSelected} />
            )}
          </div>
        </SheetContent>
      </Sheet>
    </>
  );
}
function FormBuilder({
  database,
  form,
  saved,
}: {
  database: Doc<'databases'>;
  form?: Doc<'databaseForms'>;
  saved: (id: Id<'databaseForms'> | 'new') => void;
}) {
  const [name, setName] = useState(form?.name ?? 'Lead capture');
  const [fields, setFields] = useState<FormField[]>(
    form?.fields ??
      database.properties
        .filter((p) => p.type === 'title')
        .map((p) => ({ propertyId: p.id, label: p.name, help: '', required: true })),
  );
  const [defaults, setDefaults] = useState<Values>(form?.defaults ?? {});
  const [thankYou, setThankYou] = useState(form?.thankYou ?? 'Thank you. Your response has been received.');
  const [redirect, setRedirect] = useState(form?.redirect ?? '');
  const [dailyLimit, setDailyLimit] = useState(String(form?.dailyLimit ?? FORM_DAILY_DEFAULT));
  const [busy, setBusy] = useState(false);
  const save = useMutation(api.databaseForms.save);
  const publish = useMutation(api.databaseForms.publish);
  const remove = useMutation(api.databaseForms.remove);
  const [confirm, setConfirm] = useState<'regenerate' | 'delete' | null>(null);
  const members = useQuery(api.members.list, { workspaceId: database.workspaceId });
  const publicationUrl =
    form && 'publicationUrl' in form && typeof form.publicationUrl === 'string' ? form.publicationUrl : undefined;
  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await fn();
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="space-y-5">
      <Input aria-label="Form name" value={name} onChange={(e) => setName(e.target.value)} />
      <fieldset className="space-y-2">
        <legend className="font-medium text-base mb-2">Questions</legend>
        {fields.map((f, i) => (
          <div key={f.propertyId} className="border rounded p-3 space-y-2">
            <Input
              aria-label={`Question ${i + 1} label`}
              value={f.label}
              onChange={(e) => setFields(fields.map((x, j) => (j === i ? { ...x, label: e.target.value } : x)))}
            />
            <Input
              aria-label={`Help for ${f.label}`}
              placeholder="Help text"
              value={f.help}
              onChange={(e) => setFields(fields.map((x, j) => (j === i ? { ...x, help: e.target.value } : x)))}
            />
            <label className="text-base flex gap-2">
              <input
                type="checkbox"
                checked={f.required}
                onChange={(e) => setFields(fields.map((x, j) => (j === i ? { ...x, required: e.target.checked } : x)))}
              />
              Required
            </label>
            <div className="flex gap-2">
              <Button
                size="sm"
                variant="ghost"
                disabled={i === 0}
                onClick={() => {
                  const next = [...fields];
                  [next[i - 1], next[i]] = [next[i], next[i - 1]];
                  setFields(next);
                }}
              >
                Move up
              </Button>
              <Button
                size="sm"
                variant="ghost"
                onClick={() => setFields(fields.filter((x) => x.propertyId !== f.propertyId))}
              >
                Remove
              </Button>
            </div>
          </div>
        ))}
        <select
          aria-label="Add a question"
          value=""
          onChange={(e) => {
            const p = database.properties.find((p) => p.id === e.target.value);
            if (p) {
              setFields([...fields, { propertyId: p.id, label: p.name, help: '', required: false }]);
              const next = { ...defaults };
              delete next[p.id];
              setDefaults(next);
            }
          }}
        >
          <option value="">Add a question…</option>
          {database.properties
            .filter((p) => publicTypes.includes(p.type) && !fields.some((f) => f.propertyId === p.id))
            .map((p) => (
              <option value={p.id} key={p.id}>
                {p.name}
              </option>
            ))}
        </select>
      </fieldset>
      <fieldset className="space-y-3">
        <legend className="text-base font-medium mb-2">Hidden defaults</legend>
        {database.properties
          .filter((p) => !automatic(p.type) && p.type !== 'files' && !fields.some((f) => f.propertyId === p.id))
          .map((p) => (
            <div className="flex gap-3 items-center" key={p.id}>
              <span className="text-base w-28 shrink-0">{p.name}</span>
              <div className="db-property-value min-w-0 flex-1 p-2 rounded">
                <Cell
                  property={p}
                  value={defaults[p.id]}
                  editable
                  members={cellMembers(members)}
                  commit={(v) => {
                    const next = { ...defaults };
                    if (v === null) delete next[p.id];
                    else next[p.id] = v;
                    setDefaults(next);
                  }}
                />
              </div>
            </div>
          ))}
      </fieldset>
      <label className="block text-base space-y-2">
        Thank-you message
        <textarea
          className="block w-full rounded border p-2 bg-background"
          value={thankYou}
          onChange={(e) => setThankYou(e.target.value)}
          maxLength={2000}
        />
      </label>
      <Input
        aria-label="Redirect after submit"
        placeholder="Redirect URL (optional)"
        value={redirect}
        onChange={(e) => setRedirect(e.target.value)}
      />
      <div className="space-y-2">
        <label className="block text-base" htmlFor="form-daily-limit">
          Responses per day
        </label>
        <Input
          id="form-daily-limit"
          type="number"
          inputMode="numeric"
          min={1}
          max={FORM_DAILY_MAX}
          className="max-w-40"
          aria-describedby="form-daily-limit-help"
          value={dailyLimit}
          onChange={(e) => setDailyLimit(e.target.value)}
        />
        <p id="form-daily-limit-help" className="text-sm text-muted-foreground">
          The public link stops taking answers once it has this many in a day. The count starts again every 24 hours.
        </p>
      </div>
      <Button
        disabled={busy}
        size="sm"
        onClick={() =>
          void run(async () => {
            const id = await save({
              databaseId: database._id,
              formId: form?._id,
              name,
              fields,
              defaults,
              thankYou,
              redirect: redirect || undefined,
              dailyLimit: dailyLimit.trim() ? Number(dailyLimit) : FORM_DAILY_DEFAULT,
            });
            saved(id);
            toast.success('Form saved');
          })
        }
      >
        Save form
      </Button>
      {form && (
        <div className="border-t pt-4 space-y-3">
          <p className="text-base">Public link: {form.enabled ? 'On' : 'Off'}</p>
          <div className="flex flex-wrap gap-2">
            <Button
              disabled={busy}
              size="sm"
              variant="outline"
              onClick={() =>
                void run(() => publish({ databaseId: database._id, formId: form._id, enabled: !form.enabled }))
              }
            >
              {form.enabled ? 'Turn link off' : 'Turn public link on'}
            </Button>
            <Button disabled={busy} size="sm" variant="ghost" onClick={() => setConfirm('regenerate')}>
              Regenerate link
            </Button>
            <Button disabled={busy} size="sm" variant="ghost" onClick={() => setConfirm('delete')}>
              Delete form
            </Button>
          </div>
          {form.token && (
            <Input
              aria-label="Public form URL"
              readOnly
              value={publicationUrl ?? `${location.origin}/api/forms/${form.token}`}
              onFocus={(e) => e.target.select()}
            />
          )}
        </div>
      )}
      <ConfirmDialog
        open={confirm === 'regenerate'}
        onOpenChange={(open) => !open && setConfirm(null)}
        title="Regenerate the public link?"
        description="The current link stops working right away. Anyone who has it will need the new one."
        confirmLabel="Regenerate link"
        destructive
        onConfirm={() =>
          run(() => publish({ databaseId: database._id, formId: form!._id, enabled: form!.enabled, regenerate: true }))
        }
      />
      <ConfirmDialog
        open={confirm === 'delete'}
        onOpenChange={(open) => !open && setConfirm(null)}
        title="Delete this form?"
        description="The public link stops working and the form's responses are no longer collected here. Rows already added stay in the database."
        confirmLabel="Delete form"
        destructive
        onConfirm={() =>
          run(async () => {
            await remove({ databaseId: database._id, formId: form!._id });
            saved('new');
          })
        }
      />
    </div>
  );
}

export function WatchDatabase({ databaseId, menu = false }: { databaseId: Id<'databases'>; menu?: boolean }) {
  const watching = useQuery(api.databaseForms.watching, { databaseId });
  const watch = useMutation(api.databaseForms.watch);
  const toggle = () => void watch({ databaseId, watching: !watching }).catch((e) => toast.error(errorText(e)));
  const label = watching ? 'Watching responses ✓' : 'Watch responses';
  return menu ? (
    <DropdownMenuItem onClick={toggle}>{label}</DropdownMenuItem>
  ) : (
    <Button size="sm" variant="ghost" onClick={toggle}>
      {label}
    </Button>
  );
}

import { useState } from 'react';
import { useMutation, useQuery } from 'convex/react';
import { Check, Copy, ExternalLink } from 'lucide-react';
import { toast } from 'sonner';
import { api } from '../../shared/api';
import type { Doc, Id } from '../../shared/api';
import type { FormField } from '../../shared/api';
import { automatic, type Values } from '../../shared/databases';
import { DropdownMenuItem } from '@/components/ui/dropdown-menu';
import { Checkbox } from '@/components/ui/checkbox';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetDescription } from '@/components/ui/sheet';
import { Cell } from './Cell';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { useCopy } from '@/lib/clipboard';
import { errorText } from '@/lib/errors';
import { cellMembers } from './presentation';
import { OptionSelect } from '@/components/OptionSelect';
import { PropertyIcon } from './PropertyIcon';
import { useLocality } from '@/shell/locality';

const FORM_DAILY_DEFAULT = 500;
const FORM_DAILY_MAX = 10_000;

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
  // A Local home serves a form only on this computer unless the core publishes it, so its links are not public.
  const local = useLocality() === 'local';
  const open = controlledOpen ?? localOpen;
  const setOpen = onOpenChange ?? setLocalOpen;
  const [picked, setPicked] = useState<Id<'databaseForms'> | 'new'>();
  const forms = useQuery(api.databaseForms.list, open ? { databaseId: database._id } : 'skip');
  // A form the table has comes before a blank one.
  const selected = picked ?? (forms && (forms[0]?._id ?? 'new'));
  const form = forms?.find((f) => f._id === selected);
  return (
    <>
      {controlledOpen === undefined && (
        <Button size="sm" variant="secondary" onClick={() => setOpen(true)}>
          Forms
        </Button>
      )}
      <Sheet open={open} onOpenChange={setOpen}>
        <SheetContent data-guard finalFocus={returnFocus} className="w-full! max-w-2xl! overflow-y-auto">
          <SheetHeader>
            <SheetTitle className="type-display">Forms</SheetTitle>
            <SheetDescription>
              Collect responses as rows. {local ? 'Links start off.' : 'Public links start off.'}
            </SheetDescription>
          </SheetHeader>
          <div className="p-5 space-y-6 db-controls">
            <OptionSelect
              aria-label="Choose a form"
              className="w-full sm:w-64"
              size="default"
              value={selected ?? ''}
              onChange={(value) => setPicked(value as Id<'databaseForms'> | 'new')}
              options={[
                { value: 'new', label: 'New form' },
                ...(forms ?? []).map((f) => ({ value: f._id, label: f.name })),
              ]}
            />
            {(selected === 'new' || form) && (
              <FormBuilder key={selected} database={database} form={form} saved={setPicked} />
            )}
          </div>
        </SheetContent>
      </Sheet>
    </>
  );
}
export function FormBuilder({
  database,
  form,
  saved,
}: {
  database: Doc<'databases'>;
  form?: Doc<'databaseForms'>;
  saved: (id: Id<'databaseForms'> | 'new') => void;
}) {
  const [name, setName] = useState(form?.name ?? database.name);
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
  const members = useQuery(api.members.mentionable, { workspaceId: database.workspaceId });
  const publicationUrl =
    form && 'publicationUrl' in form && typeof form.publicationUrl === 'string' ? form.publicationUrl : undefined;
  // The local app serves its forms at its own loopback address, which no one else can reach. It shows a link only
  // when the core publishes the form to the internet (publicationUrl).
  const local = useLocality() === 'local';
  // Whether its link reaches anyone but this computer.
  const reachable = !local || !!publicationUrl;
  const link = publicationUrl ?? `${location.origin}/api/forms/${form?.token}`;
  const { copied, copy } = useCopy();
  // For a ConfirmDialog: a failure goes back to the dialog, which says what went wrong and stays open. Caught here,
  // a failed Regenerate link or Delete form closed the dialog as if it had worked.
  const confirmed = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await fn();
    } finally {
      setBusy(false);
    }
  };
  const run = (fn: () => Promise<unknown>) => confirmed(fn).catch((e) => toast.error(errorText(e)));
  return (
    <div className="space-y-5">
      <div className="space-y-2">
        <Label htmlFor="form-name">Form name</Label>
        <Input id="form-name" value={name} onChange={(e) => setName(e.target.value)} />
      </div>
      <fieldset className="space-y-3">
        <legend className="mb-2 text-md font-medium">Questions</legend>
        {fields.length > 0 && (
          <ol className="divide-y divide-border">
            {fields.map((f, i) => {
              const property = database.properties.find((p) => p.id === f.propertyId);
              return (
                <li key={f.propertyId} className="space-y-2 py-4">
                  {property && (
                    <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
                      <PropertyIcon type={property.type} className="size-3.5" />
                      {property.name}
                    </p>
                  )}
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
                  <div className="flex flex-wrap items-center gap-2">
                    <label className="mr-auto flex min-h-8 items-center gap-2 text-sm">
                      <Checkbox
                        checked={f.required}
                        onCheckedChange={(checked) =>
                          setFields(fields.map((x, j) => (j === i ? { ...x, required: checked } : x)))
                        }
                      />
                      Required
                    </label>
                    {/* The first question has nowhere to move up to, so it offers no Move up. */}
                    {i > 0 && (
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => {
                          const next = [...fields];
                          [next[i - 1], next[i]] = [next[i], next[i - 1]];
                          setFields(next);
                        }}
                      >
                        Move up
                      </Button>
                    )}
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => setFields(fields.filter((x) => x.propertyId !== f.propertyId))}
                    >
                      Remove
                    </Button>
                  </div>
                </li>
              );
            })}
          </ol>
        )}
        <OptionSelect
          size="sm"
          aria-label="Add a question"
          className="w-full sm:w-64"
          value=""
          onChange={(value) => {
            const p = database.properties.find((p) => p.id === value);
            if (p) {
              setFields([...fields, { propertyId: p.id, label: p.name, help: '', required: false }]);
              const next = { ...defaults };
              delete next[p.id];
              setDefaults(next);
            }
          }}
          options={[
            { value: '', label: 'Add a question…' },
            ...database.properties
              .filter((p) => publicTypes.includes(p.type) && !fields.some((f) => f.propertyId === p.id))
              .map((p) => ({ value: p.id, label: p.name })),
          ]}
        />
      </fieldset>
      <fieldset className="space-y-2">
        <legend className="mb-1 text-sm font-medium">Hidden defaults</legend>
        <p className="text-xs text-muted-foreground">
          Every response gets these values. Leave one empty to set nothing.
        </p>
        {database.properties
          .filter((p) => !automatic(p.type) && p.type !== 'files' && !fields.some((f) => f.propertyId === p.id))
          .map((p) => (
            <div className="flex items-center gap-3" key={p.id}>
              <span className="w-28 shrink-0 text-sm break-words text-muted-foreground">{p.name}</span>
              {/* A field's frame, so an empty default reads as a value to fill in and not as a line of text. */}
              <div className="db-form-default">
                <Cell
                  property={p}
                  value={defaults[p.id]}
                  editable
                  // As on a row page: a click on the value starts editing it, as a field in a form does.
                  wrap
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
      <label className="block space-y-2 text-sm font-medium">
        Thank-you message
        <Textarea
          className="font-normal"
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
        <label className="block text-sm font-medium" htmlFor="form-daily-limit">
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
          The {reachable ? 'public link' : 'link'} stops taking answers once it has this many in a day. The count starts
          again every 24 hours.
        </p>
      </div>
      <Button
        requiresServer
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
          <p className="text-sm">
            {reachable ? 'Public link' : 'Link'}: {form.enabled ? 'On' : 'Off'}
          </p>
          <div className="flex flex-wrap gap-2">
            <Button
              requiresServer
              disabled={busy}
              size="sm"
              variant="secondary"
              onClick={() =>
                void run(() => publish({ databaseId: database._id, formId: form._id, enabled: !form.enabled }))
              }
            >
              {form.enabled ? 'Turn link off' : reachable ? 'Turn public link on' : 'Turn link on'}
            </Button>
            <Button disabled={busy} size="sm" variant="ghost" onClick={() => setConfirm('regenerate')}>
              Regenerate link
            </Button>
            <Button disabled={busy} size="sm" variant="ghost" onClick={() => setConfirm('delete')}>
              Delete form
            </Button>
          </div>
          {form.token &&
            (!reachable ? (
              <p className="text-sm text-muted-foreground">Only this computer can open this form.</p>
            ) : (
              <div className="flex items-center gap-2">
                <Input
                  aria-label="Public form URL"
                  className="min-w-0 flex-1"
                  readOnly
                  value={link}
                  onFocus={(e) => e.target.select()}
                />
                <Button variant="secondary" size="icon" aria-label="Copy link" onClick={() => void copy(link)}>
                  {copied ? <Check /> : <Copy />}
                </Button>
                {form.enabled && (
                  <Button
                    variant="secondary"
                    size="icon"
                    aria-label="Open form"
                    render={<a href={link} target="_blank" rel="noreferrer" />}
                  >
                    <ExternalLink />
                  </Button>
                )}
              </div>
            ))}
        </div>
      )}
      <ConfirmDialog
        open={confirm === 'regenerate'}
        onOpenChange={(open) => !open && setConfirm(null)}
        title={reachable ? 'Regenerate the public link?' : 'Regenerate the link?'}
        description="The current link stops working right away. Anyone who has it will need the new one."
        confirmLabel="Regenerate link"
        destructive
        onConfirm={() =>
          confirmed(() =>
            publish({ databaseId: database._id, formId: form!._id, enabled: form!.enabled, regenerate: true }),
          )
        }
      />
      <ConfirmDialog
        open={confirm === 'delete'}
        onOpenChange={(open) => !open && setConfirm(null)}
        title="Delete this form?"
        description={`The ${reachable ? 'public link' : 'link'} stops working and the form's responses are no longer collected here. Rows already added stay in the database.`}
        confirmLabel="Delete form"
        destructive
        onConfirm={() =>
          confirmed(async () => {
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
  const label = watching ? (
    <>
      Watching responses <Check />
    </>
  ) : (
    'Watch responses'
  );
  return menu ? (
    <DropdownMenuItem onClick={toggle}>{label}</DropdownMenuItem>
  ) : (
    <Button size="sm" variant="ghost" onClick={toggle}>
      {label}
    </Button>
  );
}

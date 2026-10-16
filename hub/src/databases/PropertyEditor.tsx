import { FormulaEditor } from './FormulaEditor';
import { useEffect, useState, type ComponentType, type DragEvent } from 'react';
import { useConvex, useMutation, useQuery } from 'convex/react';
import { toast } from 'sonner';
import {
  ArrowLeft,
  ChevronRight,
  CircleDot,
  Clock,
  Fingerprint,
  GripVertical,
  Hash,
  Link2,
  ListChecks,
  Mail,
  Paperclip,
  Pencil,
  Phone,
  Plus,
  Search,
  Sigma,
  SquareCheck,
  Trash2,
  Type,
  UserRound,
  Calendar,
  CircleDashed,
  Globe,
  Users,
  Binary,
  X,
  type LucideProps,
} from 'lucide-react';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetDescription } from '@/components/ui/sheet';
import { useIsMobile } from '@/hooks/use-mobile';
import { errorText } from '@/lib/errors';
import { ConfirmDialog } from './Confirm';
import { cn } from '@/lib/utils';
import { nextOptionColour, OPTION_COLOURS, optionSwatch } from './presentation';
import { propertyTypes, rollupOperations, resultType, type Property, type PropertyType } from '../../shared/databases';

/* One place for each type's label, icon and hint, used by the picker, the list and the editor. */
type TypeMeta = { label: string; hint: string; icon: ComponentType<LucideProps>; group: 'Basic' | 'Advanced' };
const typeMeta: Partial<Record<PropertyType, TypeMeta>> = {
  text: { label: 'Text', hint: 'Free text, one line or long', icon: Type, group: 'Basic' },
  number: { label: 'Number', hint: 'Whole numbers or decimals', icon: Hash, group: 'Basic' },
  select: { label: 'Select', hint: 'Pick one option from a list', icon: CircleDot, group: 'Basic' },
  multi_select: { label: 'Multi-select', hint: 'Pick several options', icon: ListChecks, group: 'Basic' },
  status: { label: 'Status', hint: 'To do, In progress or Done', icon: CircleDashed, group: 'Basic' },
  date: { label: 'Date', hint: 'A day, with optional time', icon: Calendar, group: 'Basic' },
  checkbox: { label: 'Checkbox', hint: 'On or off', icon: SquareCheck, group: 'Basic' },
  person: { label: 'Person', hint: 'A member or agent in KRNL', icon: UserRound, group: 'Basic' },
  url: { label: 'URL', hint: 'Web address, opens in a tab', icon: Globe, group: 'Basic' },
  email: { label: 'Email', hint: 'Address, opens a new message', icon: Mail, group: 'Basic' },
  phone: { label: 'Phone', hint: 'Number with a tel link', icon: Phone, group: 'Basic' },
  relation: { label: 'Relation', hint: 'Link rows from another database', icon: Link2, group: 'Advanced' },
  rollup: { label: 'Rollup', hint: 'Sum, count or average of a relation', icon: Sigma, group: 'Advanced' },
  formula: { label: 'Formula', hint: 'Calculated from other properties', icon: Binary, group: 'Advanced' },
  files: { label: 'Files', hint: 'Attach uploads to each row', icon: Paperclip, group: 'Advanced' },
  created_time: { label: 'Created time', hint: 'Set once when the row is made', icon: Clock, group: 'Advanced' },
  edited_time: { label: 'Last edited time', hint: 'Updates on every change', icon: Clock, group: 'Advanced' },
  created_by: { label: 'Created by', hint: 'Who made the row', icon: Users, group: 'Advanced' },
  edited_by: { label: 'Last edited by', hint: 'Who changed the row last', icon: Users, group: 'Advanced' },
  unique_id: { label: 'ID', hint: 'Automatic number with a prefix', icon: Fingerprint, group: 'Advanced' },
};
const typeLabel = (type: PropertyType) => typeMeta[type]?.label ?? (type === 'title' ? 'Title' : type);
const pickable = propertyTypes.filter((t) => t !== 'title');

function colorInputValue(color: string) {
  return optionSwatch(color).hex;
}

type View = { step: 'list' } | { step: 'type' } | { step: 'edit' };

export function PropertyEditor({
  databaseId,
  properties,
  conversion,
  open: controlledOpen,
  onOpenChange,
  returnFocus,
}: {
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  returnFocus?: () => HTMLElement | null;
  databaseId: Id<'databases'>;
  properties: Property[];
  conversion?: { target: Property; batchId: string; cursor: string | null };
}) {
  const [localOpen, setLocalOpen] = useState(false);
  const open = controlledOpen ?? localOpen;
  const setOpen = onOpenChange ?? setLocalOpen;
  const mobile = useIsMobile();
  const [view, setView] = useState<View>({ step: 'list' });
  const [draft, setDraft] = useState<Property | null>(null);
  const [isNew, setIsNew] = useState(false);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState(0);
  const [confirming, setConfirming] = useState(false);
  const [removal, setRemoval] = useState<{ id: string; name: string; count: number } | null>(null);
  const convex = useConvex();
  const [query, setQuery] = useState('');
  const targets = useQuery(api.databaseRelations.targets, { databaseId });
  const update = useMutation(api.databases.properties);
  const convert = useMutation(api.databases.convertProperty);
  const cancelConversion = useMutation(api.databases.cancelConversion);
  const cancel = async () => {
    setBusy(true);
    try {
      await cancelConversion({ databaseId });
      toast.success('Conversion cancelled. No values changed.');
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  const back = () => {
    setDraft(null);
    setView({ step: 'list' });
  };
  // The sheet is one scroll container, so each step starts at its top rather than where the last one ended.
  useEffect(() => {
    document.querySelector<HTMLElement>('[data-slot="sheet-content"]')?.scrollTo({ top: 0 });
  }, [view.step]);
  const save = async () => {
    const target = conversion?.target ?? draft;
    if (!target) return;
    setBusy(true);
    setProgress(0);
    try {
      const old = properties.find((p) => p.id === target.id);
      if (old && old.type !== target.type) {
        let cursor: string | undefined = conversion?.cursor ?? undefined;
        let cleared = 0;
        const batchId = conversion?.batchId ?? crypto.randomUUID();
        do {
          const page = await convert({ databaseId, property: target, cursor, batchId });
          cursor = page.cursor ?? undefined;
          cleared += page.cleared;
          setProgress((p) => p + 100);
        } while (cursor);
        toast.success(cleared ? `Property changed. ${cleared} values kept in history.` : 'Property changed');
      } else
        await update({
          databaseId,
          properties: old ? properties.map((p) => (p.id === target.id ? target : p)) : [...properties, target],
        });
      back();
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  // An option that rows use asks first. The removal takes effect with the property save, which clears it from those rows.
  const removeOption = async (option: { id: string; name: string }) => {
    try {
      const saved = draft && properties.some((p) => p.id === draft.id);
      const usage = saved
        ? ((await convex.query(api.databases.optionUsage, { databaseId, propertyId: draft.id })) as Record<string, number>)
        : {};
      const count = usage[option.id] ?? 0;
      if (count) setRemoval({ id: option.id, name: option.name, count });
      else setOptions(options.filter((o) => o.id !== option.id));
    } catch (e) {
      toast.error(errorText(e));
    }
  };
  const remove = async () => {
    if (!draft) return;
    try {
      await update({ databaseId, properties: properties.filter((p) => p.id !== draft.id) });
      setConfirming(false);
      back();
    } catch (e) {
      toast.error(errorText(e));
    }
  };
  const settings = draft?.settings ?? {};
  const setSettings = (value: Partial<NonNullable<Property['settings']>>) => {
    if (draft) setDraft({ ...draft, settings: { ...settings, ...value } });
  };
  const options = settings.options ?? [];
  const setOptions = (next: NonNullable<Property['settings']>['options']) => setSettings({ options: next });
  const moveOption = (from: number, to: number) => {
    if (to < 0 || to >= options.length || from === to) return;
    const next = [...options];
    const [item] = next.splice(from, 1);
    next.splice(to, 0, item);
    setOptions(next);
  };
  const [dragging, setDragging] = useState<number | null>(null);
  const dropAt = (event: DragEvent, to: number) => {
    event.preventDefault();
    if (dragging !== null) moveOption(dragging, to);
    setDragging(null);
  };
  const pick = (type: PropertyType) => {
    if (draft && isNew) setDraft({ ...draft, type, settings: undefined });
    else if (draft) setDraft({ ...draft, type });
    else
      setDraft({
        id: `p_${crypto.randomUUID().replace(/-/g, '')}`,
        name: typeLabel(type),
        type,
      });
    setQuery('');
    setView({ step: 'edit' });
  };
  const beginNew = () => {
    setIsNew(true);
    setDraft({ id: `p_${crypto.randomUUID().replace(/-/g, '')}`, name: 'New property', type: 'text' });
    setQuery('');
    setView({ step: 'type' });
  };
  const beginEdit = (p: Property) => {
    setIsNew(false);
    setDraft(structuredClone(p));
    setView({ step: 'edit' });
  };
  const choosing = pickable.filter((type) => {
    const label = typeLabel(type).toLowerCase();
    return (
      !query ||
      label.includes(query.toLowerCase()) ||
      (typeMeta[type]?.hint ?? '').toLowerCase().includes(query.toLowerCase())
    );
  });
  return (
    <>
      {controlledOpen === undefined && (
        <Button size="sm" variant="outline" onClick={() => setOpen(true)}>
          Properties
        </Button>
      )}
      <Sheet
        open={open}
        onOpenChange={(next) => {
          setOpen(next);
          if (!next) back();
        }}
      >
        <SheetContent
          side={mobile ? 'bottom' : 'right'}
          finalFocus={returnFocus}
          className={cn(
            'overflow-y-auto',
            mobile ? 'max-h-[92dvh] w-full rounded-t-2xl' : 'w-full! max-w-lg! sm:max-w-md!',
          )}
        >
          <SheetHeader className="pr-12">
            <div className="flex items-center gap-2">
              {view.step !== 'list' && (
                <Button
                  size="icon"
                  variant="ghost"
                  className="max-md:size-11"
                  aria-label={view.step === 'type' ? 'Back to property' : 'Back to properties'}
                  onClick={() => {
                    if (view.step === 'type' && draft && !isNew && properties.some((p) => p.id === draft.id))
                      setView({ step: 'edit' });
                    else back();
                  }}
                >
                  <ArrowLeft />
                </Button>
              )}
              <SheetTitle>
                {view.step === 'list'
                  ? 'Properties'
                  : view.step === 'type'
                    ? 'Choose a type'
                    : isNew
                      ? 'New property'
                      : 'Edit property'}
              </SheetTitle>
            </div>
            <SheetDescription>
              {view.step === 'list'
                ? 'Names can change. Row values keep their history.'
                : view.step === 'type'
                  ? 'The type decides what a value can hold.'
                  : 'Changes apply to every row once saved.'}
            </SheetDescription>
          </SheetHeader>
          <div className="space-y-4 px-4 pb-5 db-controls">
            {conversion && (
              <div className="rounded-lg border p-3 space-y-2">
                <p className="text-sm">
                  Conversion paused. Resume to finish changing {conversion.target.name}, or cancel to keep its
                  current type and values.
                </p>
                <div className="flex flex-wrap gap-2">
                  <Button disabled={busy} onClick={() => void save()}>
                    Resume conversion
                  </Button>
                  <Button variant="outline" disabled={busy} onClick={() => void cancel()}>
                    Cancel conversion
                  </Button>
                </div>
              </div>
            )}
            {view.step === 'list' && (
              <div className="space-y-3">
                <ul className="divide-y divide-border/70 rounded-xl border" aria-label="Properties">
                  {properties.map((p) => {
                    const Icon = typeMeta[p.type]?.icon ?? Type;
                    return (
                      <li key={p.id}>
                        <button
                          type="button"
                          className="flex w-full min-h-11 items-center gap-3 px-3 py-2 text-left hover:bg-muted"
                          onClick={() => beginEdit(p)}
                          aria-label={`Edit ${p.name}, ${typeLabel(p.type)}`}
                        >
                          <Icon className="size-4 shrink-0 text-ink-600" aria-hidden />
                          <span className="min-w-0 flex-1 truncate text-sm font-medium">{p.name}</span>
                          <span className="shrink-0 text-xs text-muted-foreground">{typeLabel(p.type)}</span>
                          <ChevronRight className="size-4 shrink-0 text-ink-400" aria-hidden />
                        </button>
                      </li>
                    );
                  })}
                </ul>
                <Button
                  variant="outline"
                  className="w-full max-md:min-h-11"
                  disabled={!!conversion || properties.length >= 100}
                  onClick={beginNew}
                >
                  <Plus />
                  Add property
                </Button>
              </div>
            )}
            {view.step === 'type' && (
              <div className="space-y-3">
                <label className="relative block">
                  <Search
                    className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-ink-500"
                    aria-hidden
                  />
                  <span className="sr-only">Search property types</span>
                  <input
                    className="db-cell-input w-full pl-8 max-md:min-h-11"
                    placeholder="Search property types"
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                  />
                </label>
                {(['Basic', 'Advanced'] as const).map((group) => {
                  const items = choosing.filter((t) => typeMeta[t]?.group === group);
                  if (!items.length) return null;
                  return (
                    <div key={group} role="group" aria-label={group} className="space-y-1">
                      <p className="px-1 pt-1 text-xs font-medium text-muted-foreground">{group}</p>
                      {items.map((type) => {
                        const meta = typeMeta[type]!;
                        const Icon = meta.icon;
                        const current = draft?.type === type;
                        return (
                          <button
                            type="button"
                            key={type}
                            aria-current={current ? 'true' : undefined}
                            className={cn(
                              'flex w-full min-h-11 items-center gap-3 rounded-lg px-2 py-1.5 text-left hover:bg-muted',
                              current && 'bg-accent',
                            )}
                            onClick={() => pick(type)}
                          >
                            <span className="grid size-7 shrink-0 place-items-center rounded-md bg-ink-100 text-ink-700">
                              <Icon className="size-4" aria-hidden />
                            </span>
                            <span className="min-w-0">
                              <span className="block text-sm font-medium">{meta.label}</span>
                              <span className="block text-xs text-muted-foreground">{meta.hint}</span>
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  );
                })}
                {!choosing.length && <p className="px-1 text-sm text-muted-foreground">No type matches “{query}”.</p>}
                <p className="px-1 text-xs text-muted-foreground">
                  The first column is always the row title, so it is not in this list.
                </p>
              </div>
            )}
            {view.step === 'edit' && draft && (
              <fieldset disabled={busy || !!conversion} className="space-y-4">
                <div className="flex items-center gap-2">
                  <Badge tone="neutral" variant="outline">
                    {typeLabel(draft.type)}
                  </Badge>
                  {draft.type !== 'title' && (
                    <Button
                      size="sm"
                      variant="ghost"
                      className="max-md:min-h-11"
                      onClick={() => setView({ step: 'type' })}
                    >
                      <Pencil />
                      Change type
                    </Button>
                  )}
                </div>
                <label className="block space-y-1.5">
                  <span className="text-sm font-medium">Name</span>
                  <input
                    className="db-cell-input w-full max-md:min-h-11"
                    aria-label="Property name"
                    value={draft.name}
                    onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                  />
                </label>
                {draft.type === 'relation' && (
                  <label className="block space-y-1.5">
                    <span className="text-sm font-medium">Database</span>
                    <select
                      className="db-cell-input w-full max-md:min-h-11"
                      aria-label="Relation database"
                      value={settings.relation?.databaseId ?? ''}
                      onChange={(e) => setSettings({ relation: { databaseId: e.target.value, twoWay: true } })}
                    >
                      <option value="">Choose database</option>
                      {targets?.map((t: { id: string; name: string }) => (
                        <option key={t.id} value={t.id}>
                          {t.name}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
                {draft.type === 'formula' && (
                  <FormulaEditor
                    databaseId={databaseId}
                    property={draft}
                    properties={properties}
                    change={(formula) => setSettings({ formula })}
                  />
                )}
                {draft.type === 'rollup' && (
                  <div className="space-y-3">
                    <label className="block space-y-1.5">
                      <span className="text-sm font-medium">Relation</span>
                      <select
                        className="db-cell-input w-full max-md:min-h-11"
                        aria-label="Rollup relation"
                        value={settings.rollup?.relationId ?? ''}
                        onChange={(e) =>
                          setSettings({
                            rollup: { relationId: e.target.value, operation: settings.rollup?.operation ?? 'count' },
                          })
                        }
                      >
                        <option value="">Choose relation</option>
                        {properties
                          .filter((p) => p.type === 'relation')
                          .map((p) => (
                            <option key={p.id} value={p.id}>
                              {p.name}
                            </option>
                          ))}
                      </select>
                    </label>
                    <label className="block space-y-1.5">
                      <span className="text-sm font-medium">Calculate</span>
                      <select
                        className="db-cell-input w-full max-md:min-h-11"
                        aria-label="Rollup operation"
                        value={settings.rollup?.operation ?? 'count'}
                        onChange={(e) =>
                          setSettings({
                            rollup: {
                              relationId: settings.rollup?.relationId ?? '',
                              propertyId: settings.rollup?.propertyId,
                              operation: e.target.value as (typeof rollupOperations)[number],
                            },
                          })
                        }
                      >
                        {rollupOperations.map((op) => (
                          <option key={op} value={op}>
                            {op.replace(/_/g, ' ')}
                          </option>
                        ))}
                      </select>
                    </label>
                    {settings.rollup?.operation !== 'count' && (
                      <label className="block space-y-1.5">
                        <span className="text-sm font-medium">Property</span>
                        <select
                          className="db-cell-input w-full max-md:min-h-11"
                          aria-label="Related property"
                          value={settings.rollup?.propertyId ?? ''}
                          onChange={(e) =>
                            setSettings({
                              rollup: {
                                relationId: settings.rollup?.relationId ?? '',
                                operation: settings.rollup?.operation ?? 'count',
                                propertyId: e.target.value,
                              },
                            })
                          }
                        >
                          <option value="">Choose property</option>
                          {targets
                            ?.find(
                              (t: { id: string }) =>
                                t.id ===
                                properties.find((p) => p.id === settings.rollup?.relationId)?.settings?.relation
                                  ?.databaseId,
                            )
                            ?.properties.map((p: Property) => (
                              <option key={p.id} value={p.id}>
                                {p.name}
                              </option>
                            ))}
                        </select>
                      </label>
                    )}
                  </div>
                )}
                {resultType(draft) === 'number' && (
                  <div className="space-y-3">
                    <label className="block space-y-1.5">
                      <span className="text-sm font-medium">Format</span>
                      <select
                        className="db-cell-input w-full max-md:min-h-11"
                        aria-label="Number format"
                        value={settings.format ?? 'plain'}
                        onChange={(e) => setSettings({ format: e.target.value as 'plain' })}
                      >
                        {['plain', 'comma', 'currency', 'percent'].map((v) => (
                          <option key={v} value={v}>
                            {v}
                          </option>
                        ))}
                      </select>
                    </label>
                    {settings.format === 'currency' && (
                      <label className="block space-y-1.5">
                        <span className="text-sm font-medium">Currency</span>
                        <select
                          className="db-cell-input w-full max-md:min-h-11"
                          aria-label="Currency"
                          value={settings.currency ?? '₹'}
                          onChange={(e) => setSettings({ currency: e.target.value as '₹' | '$' })}
                        >
                          <option>₹</option>
                          <option>$</option>
                        </select>
                      </label>
                    )}
                    <div className="flex gap-3">
                      {(['min', 'max'] as const).map((bound) => (
                        <label key={bound} className="block flex-1 space-y-1.5">
                          <span className="text-sm font-medium capitalize">{bound}</span>
                          <input
                            type="number"
                            className="db-cell-input w-full max-md:min-h-11"
                            aria-label={`Number ${bound}`}
                            value={settings[bound] ?? ''}
                            onChange={(e) =>
                              setSettings({ [bound]: e.target.value === '' ? undefined : Number(e.target.value) })
                            }
                          />
                        </label>
                      ))}
                    </div>
                  </div>
                )}
                {draft.type === 'unique_id' && (
                  <label className="block space-y-1.5">
                    <span className="text-sm font-medium">Prefix</span>
                    <input
                      className="db-cell-input w-full max-md:min-h-11"
                      aria-label="ID prefix"
                      value={settings.prefix ?? ''}
                      onChange={(e) => setSettings({ prefix: e.target.value })}
                    />
                  </label>
                )}
                {draft.type === 'date' && (
                  <ToggleRow
                    label="Relative display"
                    hint="Shows “3 days ago” instead of the date"
                    checked={!!settings.relative}
                    onChange={(relative) => setSettings({ relative })}
                  />
                )}
                {['select', 'multi_select', 'status'].includes(draft.type) && (
                  <section aria-label="Options" className="space-y-2">
                    <div className="flex items-baseline justify-between">
                      <span className="text-sm font-medium">Options</span>
                      <span className="text-xs text-muted-foreground">{options.length} · drag to reorder</span>
                    </div>
                    <ul className="space-y-1.5">
                      {options.map((option, i) => {
                        const patch = (value: Partial<typeof option>) =>
                          setOptions(options.map((o, j) => (j === i ? { ...o, ...value } : o)));
                        return (
                          <li
                            key={option.id}
                            draggable
                            onDragStart={() => setDragging(i)}
                            onDragEnd={() => setDragging(null)}
                            onDragOver={(e) => e.preventDefault()}
                            onDrop={(e) => dropAt(e, i)}
                            className={cn(
                              'flex flex-wrap items-center gap-1.5 rounded-lg border bg-card p-1 pl-1',
                              dragging === i && 'opacity-50',
                            )}
                          >
                            <span
                              className="grid size-8 shrink-0 cursor-grab place-items-center text-ink-400 max-md:size-11"
                              aria-hidden
                            >
                              <GripVertical className="size-4" />
                            </span>
                            <ColourPicker
                              name={option.name}
                              value={colorInputValue(option.color)}
                              onPick={(hex) => patch({ color: hex })}
                            />
                            <input
                              aria-label="Option name"
                              className="db-cell-input min-w-40 flex-[1_1_10rem] max-md:min-h-11"
                              value={option.name}
                              onChange={(e) => patch({ name: e.target.value })}
                            />
                            {draft.type === 'status' && (
                              <select
                                aria-label={`Group for ${option.name}`}
                                className="db-cell-input w-32 flex-none max-md:min-h-11"
                                value={option.group ?? 'todo'}
                                onChange={(e) => patch({ group: e.target.value as 'todo' })}
                              >
                                <option value="todo">To do</option>
                                <option value="in_progress">In progress</option>
                                <option value="done">Done</option>
                              </select>
                            )}
                            <span className="flex shrink-0 items-center">
                              <button
                                type="button"
                                aria-label={`Move ${option.name} up`}
                                disabled={i === 0}
                                className="grid size-7 place-items-center rounded-md text-ink-600 hover:bg-muted disabled:opacity-30 max-md:size-11"
                                onClick={() => moveOption(i, i - 1)}
                              >
                                <ChevronRight className="size-4 -rotate-90" aria-hidden />
                              </button>
                              <button
                                type="button"
                                aria-label={`Move ${option.name} down`}
                                disabled={i === options.length - 1}
                                className="grid size-7 place-items-center rounded-md text-ink-600 hover:bg-muted disabled:opacity-30 max-md:size-11"
                                onClick={() => moveOption(i, i + 1)}
                              >
                                <ChevronRight className="size-4 rotate-90" aria-hidden />
                              </button>
                            </span>
                            <button
                              type="button"
                              aria-label={`Remove option ${option.name}`}
                              className="grid size-7 shrink-0 place-items-center rounded-md text-ink-600 hover:bg-muted hover:text-destructive max-md:size-11"
                              onClick={() => void removeOption(option)}
                            >
                              <X className="size-4" aria-hidden />
                            </button>
                          </li>
                        );
                      })}
                    </ul>
                    <Button
                      size="sm"
                      variant="outline"
                      className="max-md:min-h-11"
                      onClick={() =>
                        setOptions([
                          ...options,
                          {
                            id: `o_${crypto.randomUUID().replace(/-/g, '')}`,
                            name: 'New option',
                            color: nextOptionColour(options),
                            ...(draft.type === 'status' ? { group: 'todo' as const } : {}),
                          },
                        ])
                      }
                    >
                      <Plus />
                      Add option
                    </Button>
                  </section>
                )}
                {draft.type !== 'title' && (
                  <ToggleRow
                    label="Hide when empty"
                    hint="Folds into “Show N empty fields” on the row page"
                    checked={settings.hideWhenEmpty !== false}
                    onChange={(hideWhenEmpty) => setSettings({ hideWhenEmpty })}
                  />
                )}
                <div className="flex flex-col-reverse gap-2 border-t pt-4 sm:flex-row sm:items-center sm:justify-between">
                  {properties.some((p) => p.id === draft.id) && draft.type !== 'title' ? (
                    <Button
                      variant="ghost"
                      className="text-destructive max-md:min-h-11"
                      onClick={() => setConfirming(true)}
                    >
                      <Trash2 />
                      Delete property
                    </Button>
                  ) : (
                    <span />
                  )}
                  <div className="flex gap-2">
                    <Button variant="ghost" className="max-md:min-h-11" onClick={back}>
                      Cancel
                    </Button>
                    <Button className="max-md:min-h-11" onClick={() => void save()} disabled={!draft.name.trim()}>
                      {isNew ? 'Add property' : 'Save property'}
                    </Button>
                  </div>
                </div>
              </fieldset>
            )}
            {busy && (
              <p role="status" className="text-sm text-muted-foreground">
                Converting values… {progress.toLocaleString('en-IN')} rows checked
              </p>
            )}
          </div>
        </SheetContent>
      </Sheet>
      <ConfirmDialog
        open={!!removal}
        onOpenChange={(next) => !next && setRemoval(null)}
        title={`Remove “${removal?.name ?? ''}”?`}
        description={`${removal?.count.toLocaleString('en-IN') ?? 0} ${removal?.count === 1 ? 'row uses' : 'rows use'} “${removal?.name ?? ''}”. ${removal?.count === 1 ? 'That row loses' : 'Those rows lose'} this value when you save the property.`}
        confirmLabel="Remove option"
        destructive
        onConfirm={() => {
          if (removal) setOptions(options.filter((o) => o.id !== removal.id));
        }}
      />
      <Dialog open={confirming} onOpenChange={setConfirming}>
        <DialogContent className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle>Delete “{draft?.name}”?</DialogTitle>
            <DialogDescription>
              {draft?.type === 'select' || draft?.type === 'multi_select' || draft?.type === 'status'
                ? `Its ${draft.settings?.options?.length ?? 0} options and the values on every row are removed from every view.`
                : 'Its values on every row are removed from every view.'}{' '}
              This can’t be undone.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="ghost" className="max-md:min-h-11" onClick={() => setConfirming(false)}>
              Cancel
            </Button>
            <Button variant="destructive" className="max-md:min-h-11" onClick={() => void remove()}>
              Delete property
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

function ToggleRow({
  label,
  hint,
  checked,
  onChange,
}: {
  label: string;
  hint: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <div className="flex items-center justify-between gap-3 rounded-lg border px-3 py-2">
      <span className="min-w-0">
        <span className="block text-sm font-medium">{label}</span>
        <span className="block text-xs text-muted-foreground">{hint}</span>
      </span>
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        aria-label={label}
        onClick={() => onChange(!checked)}
        className={cn(
          'relative h-6 w-10 shrink-0 rounded-full transition-colors max-md:h-7 max-md:w-12',
          checked ? 'bg-accent-500' : 'bg-ink-300',
        )}
      >
        <span
          className={cn(
            'absolute top-0.5 left-0.5 size-5 rounded-full bg-white shadow-sm transition-transform max-md:size-6',
            checked && 'translate-x-4 max-md:translate-x-5',
          )}
        />
      </button>
    </div>
  );
}

/** The ten named option colours. The swatch shows the colour the option's pills use. */
function ColourPicker({ name, value, onPick }: { name: string; value: string; onPick: (hex: string) => void }) {
  const [open, setOpen] = useState(false);
  const current = optionSwatch(value);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        aria-label={`Colour for ${name}: ${current.name}`}
        aria-expanded={open}
        className="grid size-7 shrink-0 place-items-center rounded-full max-md:size-11"
      >
        <span className="size-4 rounded-full ring-1 ring-black/10" style={{ background: current.hex }} aria-hidden />
      </PopoverTrigger>
      <PopoverContent align="start" className="w-auto p-2">
        <div role="radiogroup" aria-label={`Colour for ${name}`} className="grid grid-cols-5 gap-2">
          {OPTION_COLOURS.map((swatch) => {
            const selected = swatch.hex === current.hex;
            return (
              <button
                type="button"
                key={swatch.hex}
                role="radio"
                aria-checked={selected}
                aria-label={swatch.name}
                title={swatch.name}
                onClick={() => {
                  onPick(swatch.hex);
                  setOpen(false);
                }}
                className={cn(
                  'grid size-11 place-items-center rounded-full md:size-7',
                  selected && 'ring-2 ring-offset-2 ring-ink-900',
                )}
              >
                <span className="size-6 rounded-full md:size-5" style={{ background: swatch.hex }} aria-hidden />
              </button>
            );
          })}
        </div>
      </PopoverContent>
    </Popover>
  );
}

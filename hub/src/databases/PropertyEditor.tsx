import { FormulaEditor } from './FormulaEditor';
import { useEffect, useId, useRef, useState, type DragEvent, type KeyboardEvent } from 'react';
import { useConvex, useMutation, useQuery } from 'convex/react';
import { toast } from 'sonner';
import {
  AlertCircle,
  ArrowLeft,
  ChevronRight,
  GripVertical,
  Pencil,
  Plus,
  Search,
  Trash2,
  Type,
  X,
} from 'lucide-react';
import { api } from '../../shared/api';
import type { Id } from '../../shared/api';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Card } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { StatusGlyph } from '@/components/StatusGlyph';
import { errorText } from '@/lib/errors';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { cn } from '@/lib/utils';
import { defaultStatusOptions, nextOptionColour, OPTION_COLOURS, optionColours, optionSwatch } from './presentation';
import { typeHint, typeLabel, typeMeta } from './propertyTypes';
import { useLocality } from '@/shell/locality';
import { OptionSelect } from '@/components/OptionSelect';
import { propertyTypes, rollupOperations, resultType, type Property, type PropertyType } from '../../shared/databases';
import { Hint } from '@/components/Hint';
import { canSave, freeName, missingChoice, nameProblem } from './propertyChecks';

const pickable = propertyTypes.filter((t) => t !== 'title');
/** "Sum", "Percent empty": a setting's name as a menu shows it. */
const sentence = (value: string) => value[0].toUpperCase() + value.slice(1).replace(/_/g, ' ');

function colorInputValue(color: string) {
  return optionSwatch(color).hex;
}

const newOptionId = () => `o_${crypto.randomUUID().replace(/-/g, '')}`;

type Option = NonNullable<NonNullable<Property['settings']>['options']>[number];
type StatusGroup = NonNullable<Option['group']>;
/** A status property's groups, in the order the editor lists its options under them. */
const STATUS_GROUPS: { value: StatusGroup; label: string }[] = [
  { value: 'todo', label: 'To do' },
  { value: 'in_progress', label: 'In progress' },
  { value: 'done', label: 'Done' },
];
/** An option saved before groups existed, or with a group the editor does not know, is in To do, as a new one is. */
const groupOf = (option: Option): StatusGroup => STATUS_GROUPS.find((g) => g.value === option.group)?.value ?? 'todo';

type View = { step: 'list' } | { step: 'type' } | { step: 'edit' };

export function PropertyEditor({
  databaseId,
  properties,
  conversion,
  open: controlledOpen,
  onOpenChange,
  returnFocus,
  startNew = false,
}: {
  open?: boolean;
  /** Opens on choosing a new property's type rather than on the list (Add property in a view's Properties). */
  startNew?: boolean;
  onOpenChange?: (open: boolean) => void;
  returnFocus?: () => HTMLElement | null;
  databaseId: Id<'databases'>;
  properties: Property[];
  conversion?: { target: Property; batchId: string; cursor: string | null };
}) {
  const [localOpen, setLocalOpen] = useState(false);
  const locality = useLocality();
  const open = controlledOpen ?? localOpen;
  const setOpen = onOpenChange ?? setLocalOpen;
  const body = useRef<HTMLDivElement>(null);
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
  // The dialog is one scroll container, so each step starts at its top rather than where the last one ended.
  useEffect(() => {
    body.current?.closest<HTMLElement>('[data-slot="dialog-content"]')?.scrollTo({ top: 0 });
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
        ? ((await convex.query(api.databases.optionUsage, { databaseId, propertyId: draft.id })) as Record<
            string,
            number
          >)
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
    await update({ databaseId, properties: properties.filter((p) => p.id !== draft.id) });
    back();
  };
  const settings = draft?.settings ?? {};
  const setSettings = (value: Partial<NonNullable<Property['settings']>>) => {
    if (draft) setDraft({ ...draft, settings: { ...settings, ...value } });
  };
  const options = settings.options ?? [];
  const status = draft?.type === 'status';
  const badName = draft ? nameProblem(draft, properties) : undefined;
  const nameErrorId = useId();
  // Add stays off until the draft's database or relation is chosen; the line under that field says so.
  const choice = draft ? missingChoice(draft, properties) : undefined;
  const choiceId = useId();
  const choiceLine = choice && (
    <span id={choiceId} className="block text-sm text-muted-foreground">
      {choice}
    </span>
  );
  // Saved in the order they came, which is the order of the board's columns: grouping them is only how the editor
  // lists a status's options, so opening the editor and saving changes no column's place.
  const setOptions = (next: Option[]) => setSettings({ options: next });
  /** Moves an option to `to`. A status option dropped on another group's option joins that group. */
  const moveOption = (from: number, to: number, group?: StatusGroup) => {
    if (to < 0 || to >= options.length || from === to) return;
    const next = [...options];
    const [item] = next.splice(from, 1);
    next.splice(to, 0, group ? { ...item, group } : item);
    setOptions(next);
  };
  /** Where Up or Down takes option `i`: the next option in `step`'s direction, in its own group for a status (its
   *  group control moves it to another). -1 when there is none. */
  const neighbour = (i: number, step: -1 | 1) => {
    for (let j = i + step; j >= 0 && j < options.length; j += step)
      if (!status || groupOf(options[j]) === groupOf(options[i])) return j;
    return -1;
  };
  const [dragging, setDragging] = useState<number | null>(null);
  // The option Add option just made: its name field takes focus once it is on screen, ready to type over.
  const added = useRef<string | null>(null);
  const dropAt = (event: DragEvent, to: number) => {
    event.preventDefault();
    if (dragging !== null) moveOption(dragging, to, status ? groupOf(options[to]) : undefined);
    setDragging(null);
  };
  const pick = (type: PropertyType) => {
    // A formula starts as Text, as its editor shows, so the draft holds the result type the server asks for.
    const formula = { expression: '', resultType: 'text' as const };
    const fresh =
      type === 'status' ? { options: defaultStatusOptions(newOptionId) } : type === 'formula' ? { formula } : undefined;
    if (draft && isNew) setDraft({ ...draft, type, settings: fresh });
    else if (draft)
      setDraft({
        ...draft,
        type,
        settings: type === 'formula' && !draft.settings?.formula ? { ...draft.settings, formula } : draft.settings,
      });
    else
      setDraft({
        id: `p_${crypto.randomUUID().replace(/-/g, '')}`,
        name: freeName(typeLabel(type), properties),
        type,
        settings: fresh,
      });
    setQuery('');
    setView({ step: 'edit' });
  };
  const beginNew = () => {
    setIsNew(true);
    setDraft({
      id: `p_${crypto.randomUUID().replace(/-/g, '')}`,
      name: freeName('New property', properties),
      type: 'text',
    });
    setQuery('');
    setView({ step: 'type' });
  };
  // Each time the sheet opens for a new property, it starts at the type step.
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open && startNew) beginNew();
  }
  const beginEdit = (p: Property) => {
    setIsNew(false);
    setDraft(structuredClone(p));
    setView({ step: 'edit' });
  };
  const backToEdit = view.step === 'type' && draft && !isNew && properties.some((p) => p.id === draft.id);
  const choosing = pickable.filter((type) => {
    const label = typeLabel(type).toLowerCase();
    return (
      !query ||
      label.includes(query.toLowerCase()) ||
      typeHint(type, locality).toLowerCase().includes(query.toLowerCase())
    );
  });
  const optionRow = (option: Option, i: number) => {
    const patch = (value: Partial<Option>) => setOptions(options.map((o, j) => (j === i ? { ...o, ...value } : o)));
    return (
      <li
        key={option.id}
        draggable
        onDragStart={() => setDragging(i)}
        onDragEnd={() => setDragging(null)}
        onDragOver={(e) => e.preventDefault()}
        onDrop={(e) => dropAt(e, i)}
        className={cn('flex items-center gap-1.5 p-1.5 pl-1 max-md:flex-wrap', dragging === i && 'opacity-50')}
      >
        <span className="grid size-8 shrink-0 cursor-grab place-items-center text-ink-400 max-md:size-11" aria-hidden>
          <GripVertical className="size-4" />
        </span>
        <ColourPicker
          name={option.name}
          value={colorInputValue(option.color)}
          onPick={(hex) => patch({ color: hex })}
        />
        <Input
          ref={(input) => {
            if (!input || added.current !== option.id) return;
            added.current = null;
            input.focus();
            input.select();
          }}
          aria-label="Option name"
          className="h-7 min-w-0 flex-1 max-md:min-h-11 max-md:basis-[calc(100%-6.5rem)]"
          value={option.name}
          onChange={(e) => patch({ name: e.target.value })}
        />
        {status && (
          <OptionSelect
            size="sm"
            aria-label={`Group for ${option.name}`}
            className="w-28 min-w-0 flex-none max-md:min-h-11"
            value={groupOf(option)}
            onChange={(value) => patch({ group: value as StatusGroup })}
            options={STATUS_GROUPS}
          />
        )}
        <span className="flex shrink-0 items-center">
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={`Move ${option.name} up`}
            disabled={neighbour(i, -1) < 0}
            className="text-subtle-foreground max-md:size-11"
            onClick={() => moveOption(i, neighbour(i, -1))}
          >
            <ChevronRight className="size-4 -rotate-90" aria-hidden />
          </Button>
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={`Move ${option.name} down`}
            disabled={neighbour(i, 1) < 0}
            className="text-subtle-foreground max-md:size-11"
            onClick={() => moveOption(i, neighbour(i, 1))}
          >
            <ChevronRight className="size-4 rotate-90" aria-hidden />
          </Button>
        </span>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={`Remove option ${option.name}`}
          className="text-subtle-foreground hover:text-danger-fg max-md:size-11"
          onClick={() => void removeOption(option)}
        >
          <X className="size-4" aria-hidden />
        </Button>
      </li>
    );
  };
  /** A new option, ready to type over. A status option starts in the group it was added to. */
  const addOption = (group?: StatusGroup) => {
    const id = newOptionId();
    added.current = id;
    setOptions([...options, { id, name: 'New option', color: nextOptionColour(options), ...(group ? { group } : {}) }]);
  };
  return (
    <>
      {controlledOpen === undefined && (
        <Button size="sm" variant="secondary" onClick={() => setOpen(true)}>
          Properties
        </Button>
      )}
      {/* A form, so the 520 dialog (spec 3.11). On a phone every dialog is a bottom sheet (mobile.css). */}
      <Dialog
        open={open}
        onOpenChange={(next) => {
          setOpen(next);
          if (!next) back();
        }}
      >
        <DialogContent size="md" finalFocus={returnFocus}>
          <DialogHeader className="gap-0.5 pr-8">
            <div className="flex items-center gap-2">
              {view.step !== 'list' && (
                <Hint label={backToEdit ? 'Back to property' : 'Back to properties'}>
                  <Button
                    size="icon"
                    variant="ghost"
                    className="max-md:size-11"
                    aria-label={backToEdit ? 'Back to property' : 'Back to properties'}
                    onClick={() => {
                      if (backToEdit) setView({ step: 'edit' });
                      else back();
                    }}
                  >
                    <ArrowLeft />
                  </Button>
                </Hint>
              )}
              <DialogTitle>
                {view.step === 'list'
                  ? 'Properties'
                  : view.step === 'type'
                    ? 'Choose a type'
                    : isNew
                      ? 'New property'
                      : 'Edit property'}
              </DialogTitle>
            </div>
            <DialogDescription>
              {view.step === 'list'
                ? 'Names can change. Row values keep their history.'
                : view.step === 'type'
                  ? 'The type decides what a value can hold.'
                  : 'Changes apply to every row once saved.'}
            </DialogDescription>
          </DialogHeader>
          <div ref={body} className="min-w-0 space-y-4 db-controls">
            {conversion && (
              <Card variant="padded" className="space-y-2">
                <p className="text-sm">
                  Conversion paused. Resume to finish changing {conversion.target.name}, or cancel to keep its current
                  type and values.
                </p>
                <div className="flex flex-wrap gap-2">
                  <Button requiresServer disabled={busy} onClick={() => void save()}>
                    Resume conversion
                  </Button>
                  <Button variant="secondary" disabled={busy} onClick={() => void cancel()}>
                    Cancel conversion
                  </Button>
                </div>
              </Card>
            )}
            {view.step === 'list' && (
              <div className="space-y-3">
                <Card variant="list" render={<ul />} aria-label="Properties">
                  {properties.map((p) => {
                    const Icon = typeMeta[p.type]?.icon ?? Type;
                    return (
                      <li key={p.id}>
                        <Button
                          variant="ghost"
                          className="h-auto min-h-11 w-full justify-start gap-3 rounded-none px-3 py-2 text-left font-normal"
                          onClick={() => beginEdit(p)}
                          aria-label={`Edit ${p.name}, ${typeLabel(p.type)}`}
                        >
                          <Icon className="size-4 shrink-0 text-subtle-foreground" aria-hidden />
                          <span className="min-w-0 flex-1 truncate text-sm font-medium">{p.name}</span>
                          <span className="shrink-0 text-xs text-muted-foreground">{typeLabel(p.type)}</span>
                          <ChevronRight className="size-4 shrink-0 text-faint-foreground" aria-hidden />
                        </Button>
                      </li>
                    );
                  })}
                </Card>
                <Button
                  variant="secondary"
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
                  <Input
                    className="pl-8 max-md:min-h-11"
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
                          <Button
                            variant="ghost"
                            key={type}
                            aria-current={current ? 'true' : undefined}
                            className={cn(
                              'h-auto min-h-11 w-full justify-start gap-3 px-2 py-1.5 text-left font-normal whitespace-normal',
                              current && 'bg-fill-selected',
                            )}
                            onClick={() => pick(type)}
                          >
                            <span className="grid size-7 shrink-0 place-items-center rounded-md bg-ink-100 text-ink-700">
                              <Icon className="size-4" aria-hidden />
                            </span>
                            <span className="min-w-0">
                              <span className="block text-sm font-medium">{meta.label}</span>
                              <span className="block text-xs text-muted-foreground">{typeHint(type, locality)}</span>
                            </span>
                          </Button>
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
                  <Input
                    className="max-md:min-h-11"
                    aria-label="Property name"
                    maxLength={100}
                    aria-invalid={!!badName}
                    aria-describedby={badName ? nameErrorId : undefined}
                    value={draft.name}
                    onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                  />
                  {badName && (
                    <span id={nameErrorId} role="alert" className="flex items-start gap-1.5 text-sm text-danger-fg">
                      <AlertCircle className="mt-0.5 size-3.5 shrink-0" aria-hidden />
                      <span className="min-w-0 break-words">{badName}</span>
                    </span>
                  )}
                </label>
                {draft.type === 'relation' && (
                  <label className="block space-y-1.5">
                    <span className="text-sm font-medium">Database</span>
                    <OptionSelect
                      aria-label="Relation database"
                      aria-describedby={choice ? choiceId : undefined}
                      className="w-full max-md:min-h-11"
                      size="default"
                      value={settings.relation?.databaseId ?? ''}
                      onChange={(value) => setSettings({ relation: { databaseId: value, twoWay: true } })}
                      options={[
                        { value: '', label: 'No database' },
                        ...(targets ?? []).map((t: { id: string; name: string }) => ({ value: t.id, label: t.name })),
                      ]}
                    />
                    {choiceLine}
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
                      <OptionSelect
                        aria-label="Rollup relation"
                        aria-describedby={choice ? choiceId : undefined}
                        className="w-full max-md:min-h-11"
                        size="default"
                        value={settings.rollup?.relationId ?? ''}
                        onChange={(value) =>
                          setSettings({
                            rollup: { relationId: value, operation: settings.rollup?.operation ?? 'count' },
                          })
                        }
                        options={[
                          { value: '', label: 'No relation' },
                          ...properties
                            .filter((p) => p.type === 'relation')
                            .map((p) => ({ value: p.id, label: p.name })),
                        ]}
                      />
                      {choiceLine}
                    </label>
                    <label className="block space-y-1.5">
                      <span className="text-sm font-medium">Calculate</span>
                      <OptionSelect
                        aria-label="Rollup operation"
                        className="w-full max-md:min-h-11"
                        size="default"
                        value={settings.rollup?.operation ?? 'count'}
                        onChange={(value) =>
                          setSettings({
                            rollup: {
                              relationId: settings.rollup?.relationId ?? '',
                              propertyId: settings.rollup?.propertyId,
                              operation: value as (typeof rollupOperations)[number],
                            },
                          })
                        }
                        options={rollupOperations.map((op) => ({ value: op, label: sentence(op) }))}
                      />
                    </label>
                    {settings.rollup?.operation !== 'count' && (
                      <label className="block space-y-1.5">
                        <span className="text-sm font-medium">Property</span>
                        <OptionSelect
                          aria-label="Related property"
                          className="w-full max-md:min-h-11"
                          size="default"
                          value={settings.rollup?.propertyId ?? ''}
                          onChange={(value) =>
                            setSettings({
                              rollup: {
                                relationId: settings.rollup?.relationId ?? '',
                                operation: settings.rollup?.operation ?? 'count',
                                propertyId: value,
                              },
                            })
                          }
                          options={[
                            { value: '', label: 'Choose property' },
                            ...(
                              targets?.find(
                                (t: { id: string }) =>
                                  t.id ===
                                  properties.find((p) => p.id === settings.rollup?.relationId)?.settings?.relation
                                    ?.databaseId,
                              )?.properties ?? []
                            ).map((p: Property) => ({ value: p.id, label: p.name })),
                          ]}
                        />
                      </label>
                    )}
                  </div>
                )}
                {resultType(draft) === 'number' && (
                  <div className="space-y-3">
                    <label className="block space-y-1.5">
                      <span className="text-sm font-medium">Format</span>
                      <OptionSelect
                        aria-label="Number format"
                        className="w-full max-md:min-h-11"
                        size="default"
                        value={settings.format ?? 'plain'}
                        onChange={(value) => setSettings({ format: value as 'plain' })}
                        options={['plain', 'comma', 'currency', 'percent'].map((v) => ({
                          value: v,
                          label: sentence(v),
                        }))}
                      />
                    </label>
                    {settings.format === 'currency' && (
                      <label className="block space-y-1.5">
                        <span className="text-sm font-medium">Currency</span>
                        <OptionSelect
                          aria-label="Currency"
                          className="w-full max-md:min-h-11"
                          size="default"
                          value={settings.currency ?? '₹'}
                          onChange={(value) => setSettings({ currency: value as '₹' | '$' })}
                          options={[
                            { value: '₹', label: '₹' },
                            { value: '$', label: '$' },
                          ]}
                        />
                      </label>
                    )}
                    <div className="flex gap-3">
                      {(['min', 'max'] as const).map((bound) => (
                        <label key={bound} className="block flex-1 space-y-1.5">
                          <span className="text-sm font-medium capitalize">{bound}</span>
                          <Input
                            type="number"
                            className="max-md:min-h-11"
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
                    <Input
                      className="max-md:min-h-11"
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
                    {status ? (
                      // A status lists its options under their groups, each group in the order the board shows its columns.
                      STATUS_GROUPS.map((g) => {
                        const rows = options.flatMap((option, i) =>
                          groupOf(option) === g.value ? [optionRow(option, i)] : [],
                        );
                        return (
                          <div key={g.value} role="group" aria-label={g.label} className="space-y-1.5">
                            <div className="flex items-center gap-2 px-1 pt-1">
                              <span aria-hidden>
                                <StatusGlyph s={g.value} />
                              </span>
                              <span className="text-xs font-medium text-muted-foreground">{g.label}</span>
                              <span className="text-xs text-subtle-foreground tabular-nums">{rows.length}</span>
                            </div>
                            {rows.length > 0 && (
                              <Card variant="list" render={<ul />}>
                                {rows}
                              </Card>
                            )}
                            <Button
                              size="sm"
                              variant="ghost"
                              className="max-md:min-h-11"
                              onClick={() => addOption(g.value)}
                            >
                              <Plus />
                              Add option
                            </Button>
                          </div>
                        );
                      })
                    ) : (
                      <>
                        <Card variant="list" render={<ul />}>
                          {options.map(optionRow)}
                        </Card>
                        <Button size="sm" variant="secondary" className="max-md:min-h-11" onClick={() => addOption()}>
                          <Plus />
                          Add option
                        </Button>
                      </>
                    )}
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
                      className="text-danger-fg max-md:min-h-11"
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
                    <Button
                      requiresServer
                      className="max-md:min-h-11"
                      onClick={() => void save()}
                      disabled={!canSave(draft, properties)}
                    >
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
        </DialogContent>
      </Dialog>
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
      <ConfirmDialog
        open={confirming}
        onOpenChange={setConfirming}
        title={`Delete “${draft?.name ?? ''}”?`}
        description={`${
          draft?.type === 'select' || draft?.type === 'multi_select' || draft?.type === 'status'
            ? `Its ${draft.settings?.options?.length ?? 0} options and the values on every row are removed from every view.`
            : 'Its values on every row are removed from every view.'
        } This can’t be undone.`}
        confirmLabel="Delete property"
        destructive
        onConfirm={remove}
      />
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
    <label className="flex cursor-pointer items-center justify-between gap-3 py-1">
      <span className="min-w-0">
        <span className="block text-sm font-medium">{label}</span>
        <span className="block text-xs text-muted-foreground">{hint}</span>
      </span>
      <Switch aria-label={label} checked={checked} onCheckedChange={(next) => onChange(next)} />
    </label>
  );
}

/** Arrow keys in the five-column grid of swatches: Left and Right step, Up and Down move a row, Home and End jump. */
const SWATCH_STEPS: Record<string, number> = { ArrowRight: 1, ArrowLeft: -1, ArrowDown: 5, ArrowUp: -5 };

/**
 * The ten named option colours. The swatch shows the colour the option's pills use: its tone's ink, in either theme.
 * The swatches are one Tab stop (the chosen one), and the arrows move between them (spec 3.7). Picking closes the
 * popover, so the arrows only move focus and Enter or Space picks.
 */
export function ColourPicker({ name, value, onPick }: { name: string; value: string; onPick: (hex: string) => void }) {
  const [open, setOpen] = useState(false);
  const current = optionSwatch(value);
  const at = Math.max(
    0,
    OPTION_COLOURS.findIndex((s) => s.hex === current.hex),
  );
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const radios = [...e.currentTarget.querySelectorAll<HTMLElement>('[role=radio]')];
    const from = Math.max(0, radios.indexOf(document.activeElement as HTMLElement));
    const last = radios.length - 1;
    const step = SWATCH_STEPS[e.key];
    let to: number;
    if (e.key === 'Home') to = 0;
    else if (e.key === 'End') to = last;
    else if (step === undefined) return;
    // Past the edge of the grid, focus stays where it is.
    else to = from + step < 0 || from + step > last ? from : from + step;
    e.preventDefault();
    radios[to]?.focus();
  };
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        aria-label={`Colour for ${name}: ${current.name}`}
        aria-expanded={open}
        className="grid size-7 shrink-0 place-items-center rounded-full max-md:size-11"
      >
        <span
          className="size-4 rounded-full ring-1 ring-border"
          style={{ background: optionColours(current.hex).ink }}
          aria-hidden
        />
      </PopoverTrigger>
      <PopoverContent align="start" className="w-auto p-2">
        <div
          role="radiogroup"
          aria-label={`Colour for ${name}`}
          onKeyDown={onKeyDown}
          className="grid grid-cols-5 gap-2"
        >
          {OPTION_COLOURS.map((swatch, i) => {
            const selected = swatch.hex === current.hex;
            return (
              <Hint key={swatch.hex} label={swatch.name}>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  role="radio"
                  aria-checked={selected}
                  aria-label={swatch.name}
                  tabIndex={i === at ? 0 : -1}
                  onClick={() => {
                    onPick(swatch.hex);
                    setOpen(false);
                  }}
                  className={cn(
                    'rounded-full max-md:size-11',
                    selected && 'ring-2 ring-foreground ring-offset-2 ring-offset-popover',
                  )}
                >
                  <span
                    className="size-6 rounded-full md:size-5"
                    style={{ background: optionColours(swatch.hex).ink }}
                    aria-hidden
                  />
                </Button>
              </Hint>
            );
          })}
        </div>
      </PopoverContent>
    </Popover>
  );
}

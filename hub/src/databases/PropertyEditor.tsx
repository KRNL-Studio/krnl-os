import { FormulaEditor } from './FormulaEditor';
import { useState } from 'react';
import { useMutation, useQuery } from 'convex/react';
import { toast } from 'sonner';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import { Button } from '@/components/ui/button';
import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetDescription } from '@/components/ui/sheet';
import { errorText } from '@/lib/errors';
import { propertyTypes, rollupOperations, resultType, type Property } from '../../shared/databases';

function colorInputValue(color: string) {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 1;
  const context = canvas.getContext('2d')!;
  context.fillStyle = '#3b82f6';
  context.fillStyle = color;
  context.fillRect(0, 0, 1, 1);
  return `#${[...context.getImageData(0, 0, 1, 1).data]
    .slice(0, 3)
    .map((value) => value.toString(16).padStart(2, '0'))
    .join('')}`;
}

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
  const [draft, setDraft] = useState<Property | null>(null);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState(0);
  const targets = useQuery(api.databaseRelations.targets, { databaseId });
  const update = useMutation(api.databases.properties);
  const convert = useMutation(api.databases.convertProperty);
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
      setDraft(null);
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  const settings = draft?.settings ?? {};
  const setSettings = (value: Partial<NonNullable<Property['settings']>>) => {
    if (draft) setDraft({ ...draft, settings: { ...settings, ...value } });
  };
  return (
    <>
      {controlledOpen === undefined && (
        <Button size="sm" variant="outline" onClick={() => setOpen(true)}>
          Properties
        </Button>
      )}
      <Sheet open={open} onOpenChange={setOpen}>
        <SheetContent finalFocus={returnFocus} className="w-full! max-w-lg! overflow-y-auto">
          <SheetHeader>
            <SheetTitle>Properties</SheetTitle>
            <SheetDescription>Names can change. Row values keep their history.</SheetDescription>
          </SheetHeader>
          <div className="p-5 space-y-4 db-controls">
            {conversion && (
              <div className="rounded border p-3 space-y-2">
                <p>Conversion paused. Resume to finish changing {conversion.target.name}.</p>
                <Button disabled={busy} onClick={() => void save()}>
                  Resume conversion
                </Button>
              </div>
            )}
            <div className="flex flex-wrap gap-2">
              {properties.map((p) => (
                <Button key={p.id} variant="outline" size="sm" onClick={() => setDraft(structuredClone(p))}>
                  {p.name}
                </Button>
              ))}
              <Button
                size="sm"
                disabled={!!conversion || properties.length >= 100}
                onClick={() =>
                  setDraft({ id: `p_${crypto.randomUUID().replace(/-/g, '')}`, name: 'New property', type: 'text' })
                }
              >
                Add property
              </Button>
            </div>
            {draft && (
              <fieldset disabled={busy || !!conversion} className="space-y-4">
                <label className="block">
                  Name
                  <input
                    className="mt-1 block w-full rounded border p-2"
                    aria-label="Property name"
                    value={draft.name}
                    onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                  />
                </label>
                <label className="block">
                  Type
                  <select
                    className="mt-1 block w-full"
                    aria-label="Property type"
                    disabled={draft.type === 'title'}
                    value={draft.type}
                    onChange={(e) => setDraft({ ...draft, type: e.target.value as Property['type'] })}
                  >
                    {propertyTypes
                      .filter((t) => t !== 'title' || draft.type === 'title')
                      .map((type) => (
                        <option key={type} value={type}>
                          {type.replace(/_/g, ' ')}
                        </option>
                      ))}
                  </select>
                </label>
                {draft.type === 'relation' && (
                  <label>
                    Database
                    <select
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
                  <div className="space-y-2">
                    <label>
                      Relation
                      <select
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
                    <label>
                      Calculate
                      <select
                        aria-label="Rollup operation"
                        value={settings.rollup?.operation ?? 'count'}
                        onChange={(e) =>
                          setSettings({
                            rollup: {
                              relationId: settings.rollup?.relationId ?? '',
                              propertyId: settings.rollup?.propertyId,
                              operation: e.target.value as NonNullable<Property['settings']>['rollup'] extends {
                                operation: infer O;
                              }
                                ? O
                                : never,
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
                      <label>
                        Property
                        <select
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
                  <>
                    <label className="flex gap-2">
                      Format
                      <select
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
                      <label className="flex gap-2">
                        Currency
                        <select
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
                        <label key={bound}>
                          {bound}
                          <input
                            type="number"
                            className="block w-full rounded border p-1"
                            aria-label={`Number ${bound}`}
                            value={settings[bound] ?? ''}
                            onChange={(e) =>
                              setSettings({ [bound]: e.target.value === '' ? undefined : Number(e.target.value) })
                            }
                          />
                        </label>
                      ))}
                    </div>
                  </>
                )}
                {draft.type === 'unique_id' && (
                  <label>
                    Prefix
                    <input
                      aria-label="ID prefix"
                      value={settings.prefix ?? ''}
                      onChange={(e) => setSettings({ prefix: e.target.value })}
                    />
                  </label>
                )}
                {draft.type === 'date' && (
                  <label className="flex gap-2">
                    <input
                      type="checkbox"
                      checked={!!settings.relative}
                      onChange={(e) => setSettings({ relative: e.target.checked })}
                    />
                    Relative display
                  </label>
                )}
                {['select', 'multi_select', 'status'].includes(draft.type) && (
                  <div className="space-y-2">
                    {(settings.options ?? []).map((option, i) => {
                      const patch = (value: Partial<typeof option>) =>
                        setSettings({ options: settings.options?.map((o, j) => (j === i ? { ...o, ...value } : o)) });
                      return (
                        <div className="flex gap-2 items-center" key={option.id}>
                          <input
                            aria-label="Option name"
                            className="min-w-0 flex-1 rounded border p-1"
                            value={option.name}
                            onChange={(e) => patch({ name: e.target.value })}
                          />
                          <input
                            aria-label={`Colour for ${option.name}`}
                            type="color"
                            value={colorInputValue(option.color)}
                            onChange={(e) => patch({ color: e.target.value })}
                          />
                          {draft.type === 'status' && (
                            <select
                              aria-label={`Group for ${option.name}`}
                              value={option.group ?? 'todo'}
                              onChange={(e) => patch({ group: e.target.value as 'todo' })}
                            >
                              <option value="todo">To do</option>
                              <option value="in_progress">In progress</option>
                              <option value="done">Done</option>
                            </select>
                          )}
                          <button
                            aria-label={`Remove ${option.name}`}
                            onClick={() => setSettings({ options: settings.options?.filter((_, j) => j !== i) })}
                          >
                            ×
                          </button>
                        </div>
                      );
                    })}
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() =>
                        setSettings({
                          options: [
                            ...(settings.options ?? []),
                            {
                              id: `o_${crypto.randomUUID().replace(/-/g, '')}`,
                              name: 'New option',
                              color: '#3b82f6',
                              ...(draft.type === 'status' ? { group: 'todo' as const } : {}),
                            },
                          ],
                        })
                      }
                    >
                      Add option
                    </Button>
                  </div>
                )}
                <Button onClick={() => void save()} disabled={!draft.name.trim()}>
                  Save property
                </Button>
                {properties.some((p) => p.id === draft.id) && draft.type !== 'title' && (
                  <Button
                    variant="ghost"
                    onClick={async () => {
                      try {
                        await update({ databaseId, properties: properties.filter((p) => p.id !== draft.id) });
                        setDraft(null);
                      } catch (e) {
                        toast.error(errorText(e));
                      }
                    }}
                  >
                    Remove property
                  </Button>
                )}
              </fieldset>
            )}
            {busy && (
              <p role="status" className="text-base text-muted-foreground">
                Converting values… {progress.toLocaleString('en-IN')} rows checked
              </p>
            )}
          </div>
        </SheetContent>
      </Sheet>
    </>
  );
}

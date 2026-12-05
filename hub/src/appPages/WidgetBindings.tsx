import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { OptionSelect } from '@/components/OptionSelect';
import type { UiAggregation, UiWidgetBinding, UiWidgetRead } from '@/components/intelligent-ui';

/** A database as the doc's picker lists it: enough to bind a widget's reads to it. */
export type BindableDatabase = {
  _id: string;
  name: string;
  properties?: readonly { id: string; name: string; type?: string }[];
};

/** What a person chose for one read slot, before it is a binding. */
export type SlotChoice = { databaseId?: string; aggregation?: UiAggregation; propertyId?: string; value?: string };

const AGGREGATIONS: { value: UiAggregation; label: string }[] = [
  { value: 'count', label: 'Count of rows' },
  { value: 'sum', label: 'Sum' },
  { value: 'avg', label: 'Average' },
  { value: 'min', label: 'Smallest' },
  { value: 'max', label: 'Largest' },
];
/** A spec's property ids follow schema.ts: a letter, digit or underscore, then those and `.:-`. */
const SPEC_ID = /^[A-Za-z0-9_][A-Za-z0-9_.:-]*$/;
/** The columns a rows read is given at most, in the database's own order. */
const ROW_COLUMNS = 12;
const numeric = (type?: string) => type === 'number';

/**
 * The bindings a person's choices make, or null while a slot still needs something. Rows read the database's first
 * columns; an aggregate other than a count needs a number property; a value is the text typed. Each is checked
 * again with the whole spec before the widget runs, and reads as the viewer, so this grants nothing new.
 */
export function bindingsFor(
  reads: readonly UiWidgetRead[],
  choices: Record<string, SlotChoice>,
  databases: readonly BindableDatabase[],
): Record<string, UiWidgetBinding> | null {
  const out: Record<string, UiWidgetBinding> = {};
  for (const read of reads) {
    const c = choices[read.key] ?? {};
    if (read.kind === 'value') {
      out[read.key] = { kind: 'value', value: c.value ?? '' };
      continue;
    }
    const db = databases.find((d) => d._id === c.databaseId);
    if (!db) return null;
    if (read.kind === 'rows') {
      const propertyIds = (db.properties ?? [])
        .map((p) => p.id)
        .filter((id) => SPEC_ID.test(id))
        .slice(0, ROW_COLUMNS);
      out[read.key] = { kind: 'rows', databaseId: db._id, propertyIds };
      continue;
    }
    const aggregation = c.aggregation ?? 'count';
    if (aggregation !== 'count' && !(db.properties ?? []).some((p) => p.id === c.propertyId && numeric(p.type)))
      return null;
    out[read.key] = {
      kind: 'aggregate',
      databaseId: db._id,
      aggregation,
      ...(aggregation !== 'count' ? { propertyId: c.propertyId } : {}),
    };
  }
  return out;
}

/** One field group per read slot the widget declares: where its data comes from. */
export function WidgetBindings({
  reads,
  databases,
  choices,
  onChange,
}: {
  reads: readonly UiWidgetRead[];
  databases: readonly BindableDatabase[];
  choices: Record<string, SlotChoice>;
  onChange: (choices: Record<string, SlotChoice>) => void;
}) {
  const set = (key: string, next: SlotChoice) => onChange({ ...choices, [key]: { ...choices[key], ...next } });
  const dbOptions = [
    { value: '', label: 'Choose a database' },
    ...databases.map((d) => ({ value: d._id, label: d.name })),
  ];
  return (
    <div className="flex flex-col gap-3" data-widget-bindings>
      {reads.map((read) => {
        const c = choices[read.key] ?? {};
        const db = databases.find((d) => d._id === c.databaseId);
        const name = read.description || read.key;
        if (read.kind === 'value')
          return (
            <div key={read.key} className="flex flex-col gap-2">
              <Label>{name}</Label>
              <Input
                className="max-md:min-h-11"
                aria-label={name}
                value={c.value ?? ''}
                onChange={(e) => set(read.key, { value: e.target.value })}
              />
            </div>
          );
        const aggregation = c.aggregation ?? 'count';
        const numbers = (db?.properties ?? []).filter((p) => numeric(p.type));
        return (
          <div key={read.key} className="flex flex-col gap-2">
            <Label>{name}</Label>
            <OptionSelect
              className="w-full max-md:min-h-11"
              aria-label={`${name}: database`}
              value={c.databaseId ?? ''}
              onChange={(databaseId) => set(read.key, { databaseId, propertyId: undefined })}
              options={dbOptions}
            />
            {read.kind === 'aggregate' && db && (
              <div className="grid grid-cols-2 gap-2 max-sm:grid-cols-1">
                <OptionSelect
                  className="w-full max-md:min-h-11"
                  aria-label={`${name}: how`}
                  value={aggregation}
                  onChange={(next) => set(read.key, { aggregation: next as UiAggregation })}
                  options={AGGREGATIONS}
                />
                {aggregation !== 'count' && (
                  <OptionSelect
                    className="w-full max-md:min-h-11"
                    aria-label={`${name}: property`}
                    value={c.propertyId ?? ''}
                    onChange={(propertyId) => set(read.key, { propertyId })}
                    options={[
                      { value: '', label: numbers.length ? 'Choose a number' : 'No number properties' },
                      ...numbers.map((p) => ({ value: p.id, label: p.name })),
                    ]}
                  />
                )}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

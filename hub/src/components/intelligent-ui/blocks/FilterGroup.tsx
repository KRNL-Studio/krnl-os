import { useDeferredValue, useMemo, useState, type ComponentType } from 'react';
import { Input } from '@/components/ui/input';
import { useDebounced } from '@/lib/useDebounced';
import { resultType } from '../../../../shared/databases';
import { AskedFor } from '../Answered';
import { useIntelligentUi } from '../context';
import { useWidth } from '../draw/hooks';
import { asksOf, both, narrowed, type UiProperty } from '../resolve';
import type { FilterGroupBlock, UiBlock, UiFilter } from '../schema';
import { Choose } from './Choose';

/** Typing asks the core once it pauses. */
const PAUSE = 220;

type Choice = { value: string; label: string; filter: UiFilter };
/** What a property can be narrowed to: its options, a tick, or how long ago. */
function choicesFor(property: UiProperty): Choice[] {
  const propertyId = property.id;
  const type = resultType(property);
  const multi = type === 'multi_select';
  if (property.settings?.options)
    return property.settings.options.map((o) => ({ value: o.id, label: o.name, filter: { propertyId, op: multi ? 'contains' : 'equals', value: o.id } }));
  if (type === 'checkbox')
    return [
      { value: 'yes', label: 'Yes', filter: { propertyId, op: 'is_checked' } },
      { value: 'no', label: 'No', filter: { propertyId, op: 'is_unchecked' } },
    ];
  if (type === 'date')
    return [7, 30, 90].map((days) => ({ value: String(days), label: `Last ${days} days`, filter: { propertyId, op: 'within_past_days', value: days } }));
  return [];
}

const ALL = 'any';
/** The blocks with a choice, as JSON, put on them. The same choice is the same blocks, so nothing under it is worked out again. */
function useNarrowed({ children, databaseId }: FilterGroupBlock, key: string): UiBlock[] {
  return useMemo(() => {
    const kept = JSON.parse(key) as UiFilter | null;
    return kept ? children.map((child) => narrowed(child, databaseId, kept)) : children;
  }, [key, children, databaseId]);
}

/** Controls over blocks that read one database: what is chosen here, they show. */
export function FilterGroup({ block, Blocks }: { block: FilterGroupBlock; Blocks: ComponentType<{ blocks: UiBlock[] }> }) {
  const { data, resolve, widgets } = useIntelligentUi();
  const [chosen, setChosen] = useState<Record<string, string>>({});
  const [words, setWords] = useState('');
  const [ref, width] = useWidth<HTMLDivElement>();
  const find = useDebounced(useDeferredValue(words).trim(), PAUSE);
  const database = data.getDatabase(block.databaseId);
  const controls = (block.controls ?? []).flatMap((control) => {
    const property = database?.properties.find((p) => p.id === control.propertyId);
    const choices = property ? choicesFor(property) : [];
    return property && choices.length ? [{ propertyId: property.id, label: control.label ?? property.name, choices }] : [];
  });
  const title = database?.properties.find((p) => p.type === 'title');
  const filter = both(
    ...controls.map((c) => c.choices.find((x) => x.value === chosen[c.propertyId])?.filter),
    find && title ? { propertyId: title.id, op: 'contains', value: find } : undefined,
  );
  const key = JSON.stringify(filter ?? null);
  const blocks = useNarrowed(block, key);
  const asks = useMemo(() => [{ databaseId: block.databaseId }, ...blocks.flatMap((b) => asksOf(b, resolve, widgets))], [block.databaseId, blocks, resolve, widgets]);
  return (
    <div className="ui-filter" data-ui-block="filter_group" data-block-id={block.id}>
      <div ref={ref} className="ui-asks" role="search">
        {controls.map(({ propertyId, label, choices }) => (
          <Choose
            key={propertyId}
            label={label}
            width={width}
            value={chosen[propertyId] ?? ALL}
            onChoose={(v) => setChosen({ ...chosen, [propertyId]: v })}
            items={[{ value: ALL, label: `Any ${label.toLowerCase()}` }, ...choices]}
          />
        ))}
        {block.search && title && <Input type="search" className="ui-find" aria-label={`Find by ${title.name.toLowerCase()}`} placeholder={`Find by ${title.name.toLowerCase()}`} value={words} onChange={(e) => setWords(e.target.value)} />}
      </div>
      <AskedFor asks={asks}>
        <Blocks blocks={blocks} />
      </AskedFor>
    </div>
  );
}

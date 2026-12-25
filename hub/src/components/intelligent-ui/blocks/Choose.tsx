import { SegmentedControl } from '@/components/ui/segmented';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';

/** More choices than this are a list to open, however short their names are. */
const SIDE_BY_SIDE = 6;
/** What a letter and the space round a name take, near enough to tell what fits. */
const LETTER = 7.6;
const ROUND = 20;

type Props = { label: string; value: string; items: { value: string; label: string }[]; onChoose: (value: string) => void; width: number };

/** One of a few things: their names side by side where all of them fit in `width`, and a list to open where they do not. */
export function Choose({ label, value, items, onChoose, width }: Props) {
  const takes = items.reduce((sum, i) => sum + i.label.length * LETTER + ROUND, 0);
  if (items.length <= SIDE_BY_SIDE && (!width || takes <= width)) return <SegmentedControl aria-label={label} value={value} onValueChange={onChoose} items={items} />;
  return (
    <Select value={value} onValueChange={(v) => onChoose(v ?? '')} items={items}>
      <SelectTrigger aria-label={label}>
        <SelectValue placeholder="Choose" />
      </SelectTrigger>
      <SelectContent>
        {items.map((c) => (
          <SelectItem key={c.value} value={c.value}>
            {c.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

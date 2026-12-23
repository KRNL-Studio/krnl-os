import { ChevronRight } from 'lucide-react';
import { OptionSelect } from '@/components/OptionSelect';
import { FEATURE_LABELS, LEVEL_LABELS, PRESETS, presetOf, type Perms } from './access';
import type { Level } from './workspace';

const LEVELS: Level[] = ['none', 'view', 'comment', 'edit'];

/** Pick a preset, or open it up and set each feature on its own. */
export function PermsEditor({ value, onChange, idPrefix }: { value: Perms; onChange: (p: Perms) => void; idPrefix: string }) {
  const preset = presetOf(value);
  const hint = PRESETS.find((p) => p.key === preset)?.hint ?? 'Set per feature below';
  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <label htmlFor={`${idPrefix}-preset`} className="text-sm font-medium">
            Access
          </label>
          <p className="text-xs text-subtle-foreground">{hint}</p>
        </div>
        <OptionSelect
          id={`${idPrefix}-preset`}
          aria-label="Access"
          className="w-56 shrink-0"
          value={preset}
          onChange={(k) => {
            const p = PRESETS.find((x) => x.key === k);
            if (p) onChange(p.perms);
          }}
          options={[...PRESETS.map((p) => ({ value: p.key, label: p.label })), ...(preset === 'custom' ? [{ value: 'custom', label: 'Custom' }] : [])]}
        />
      </div>
      <details className="group rounded-lg border border-border px-3 py-1.5 text-sm">
        <summary className="flex min-h-7 cursor-pointer items-center gap-1.5 text-muted-foreground select-none">
          <ChevronRight className="size-4 transition-transform duration-(--dur-fast) group-open:rotate-90" aria-hidden />
          Per feature
        </summary>
        <div className="mt-2 mb-1.5 grid grid-cols-[1fr_auto] items-center gap-x-3 gap-y-1.5">
          {(Object.keys(FEATURE_LABELS) as (keyof Perms)[]).map((f) => (
            <div key={f} className="contents">
              {/* Seen as "Docs", announced as "Docs access": a list of bare feature names says nothing alone. */}
              <label htmlFor={`${idPrefix}-${f}`}>
                {FEATURE_LABELS[f]}
                <span className="sr-only"> access</span>
              </label>
              <OptionSelect
                id={`${idPrefix}-${f}`}
                aria-label={`${FEATURE_LABELS[f]} access`}
                size="sm"
                className="w-36"
                value={value[f]}
                onChange={(lv) => onChange({ ...value, [f]: lv as Level })}
                options={LEVELS.filter((l) => !(f === 'chat' && l === 'comment' && value.chat !== 'comment')).map((l) => ({ value: l, label: LEVEL_LABELS[l] }))}
              />
            </div>
          ))}
        </div>
      </details>
    </div>
  );
}

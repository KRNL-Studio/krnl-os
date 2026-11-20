import { ChevronRight } from 'lucide-react';
import { OptionSelect } from '@/components/OptionSelect';
import { FEATURE_LABELS, LEVEL_LABELS, PRESETS, presetOf, type Perms } from './access';
import type { Level } from './workspace';

const LEVELS: Level[] = ['none', 'view', 'comment', 'edit'];

/** Pick a preset, or open it up and set each feature on its own. */
export function PermsEditor({ value, onChange, idPrefix }: { value: Perms; onChange: (p: Perms) => void; idPrefix: string }) {
  const preset = presetOf(value);
  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between gap-3">
        <label htmlFor={`${idPrefix}-preset`} className="text-base font-medium">Access</label>
        <OptionSelect
          id={`${idPrefix}-preset`}
          aria-label="Access"
          className="w-56"
          value={preset}
          onChange={(k) => {
            const p = PRESETS.find((x) => x.key === k);
            if (p) onChange(p.perms);
          }}
          options={[...PRESETS.map((p) => ({ value: p.key, label: p.label })), ...(preset === 'custom' ? [{ value: 'custom', label: 'Custom' }] : [])]}
        />
      </div>
      <p className="text-xs text-muted-foreground">{PRESETS.find((p) => p.key === preset)?.hint ?? 'Set per feature below'}</p>
      <details className="group rounded-lg bg-muted px-3 py-2 text-base">
        <summary className="flex cursor-pointer items-center gap-1.5 select-none text-muted-foreground">
          <ChevronRight className="size-4 transition-transform group-open:rotate-90" aria-hidden />
          Per feature
        </summary>
        <div className="mt-3 grid grid-cols-[1fr_auto] items-center gap-2">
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
                options={LEVELS.filter((l) => !(f === 'chat' && l === 'comment')).map((l) => ({ value: l, label: LEVEL_LABELS[l] }))}
              />
            </div>
          ))}
        </div>
      </details>
    </div>
  );
}

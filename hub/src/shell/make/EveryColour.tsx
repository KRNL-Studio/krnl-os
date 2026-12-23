import { memo, useState } from 'react';
import { RotateCcw } from 'lucide-react';
import { Hint } from '@/components/Hint';
import { Button } from '@/components/ui/button';
import { ColourField } from '@/components/ui/colour-field';
import { SegmentedControl } from '@/components/ui/segmented';
import type { Theme } from '@/theme/contract';
import { valueOf, type Moved } from '@/theme/made/make';
import { GROUPS } from '@/theme/made/names';
import { opaque } from '@/theme/world';
import type { Change } from './useMaker';

const SIDES = [
  { value: 'page', label: 'Pages' },
  { value: 'frame', label: 'Round the pages' },
] as const;

/** Every colour of the theme. One that is set here stays. The others go on following the five. */
export function EveryColour({ theme, kept, moved, change, letGo }: { theme: Theme; kept: Readonly<Record<string, string>>; moved: Moved[]; change: Change; letGo: () => void }) {
  const [side, setSide] = useState<'page' | 'frame'>('page');
  const ground = theme.values[side].surfaces.bg;
  return (
    <div className="make-every">
      <SegmentedControl aria-label="Which part of the app" block value={side} items={[...SIDES]} onValueChange={setSide} />
      {GROUPS.map(({ name, roles }) => (
        <section key={name}>
          <h3>{name}</h3>
          <ul>
            {roles.map(([key, label]) => {
              const role = `${side}.${key}`;
              return (
                <Row
                  key={role}
                  role={role}
                  label={label}
                  value={opaque(valueOf(theme, role), ground)}
                  own={role in kept}
                  went={moved.find((m) => m.role === role)?.to}
                  change={change}
                  letGo={letGo}
                />
              );
            })}
          </ul>
        </section>
      ))}
    </div>
  );
}

const Row = memo(function Row({ role, label, value, own, went, change, letGo }: { role: string; label: string; value: string; own: boolean; went?: Moved['to']; change: Change; letGo: () => void }) {
  const drop = ({ kept }: { kept: Readonly<Record<string, string>> }) => ({ kept: Object.fromEntries(Object.entries(kept).filter(([key]) => key !== role)) });
  return (
    <li>
      <ColourField row label={label} value={value} onDone={letGo} onValueChange={(next) => change(({ kept }) => ({ kept: { ...kept, [role]: next } }), role)}>
        <small>{went ? `Went ${went}, to be read` : value}</small>
      </ColourField>
      {own && (
        <Hint label="Let it follow again">
          <Button variant="ghost" size="icon-xs" aria-label={`Let ${label} follow again`} onClick={() => change(drop, `drop ${role}`)}>
            <RotateCcw aria-hidden />
          </Button>
        </Hint>
      )}
    </li>
  );
});

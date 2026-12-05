import { useState } from 'react';
import { Check } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Hint } from '@/components/Hint';
import { CrumbMark } from '@/components/ui/breadcrumb';
import { Saved, useSaved } from '@/pages/SettingsSection';
import { errorText } from '@/lib/errors';
import { cn } from '@/lib/utils';
import { PROJECT_COLOURS } from './projectColour';

/** Up to 5 letters or digits, in capitals: what projects.update keeps of a typed key. */
export const cleanKey = (typed: string) =>
  typed
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .slice(0, 5);

/** The colour names the swatches are announced by, in PROJECT_COLOURS' order. */
export const COLOUR_NAMES = ['Indigo', 'Teal', 'Green', 'Purple', 'Blue', 'Olive', 'Magenta', 'Slate'];

/**
 * The eight project colours of spec 2.4, each shown as the mark it makes. In settings `onChange` saves and returns its
 * promise, and "Saved" shows; in a form it only picks.
 */
export function ColourPicker({ value, onChange, disabled }: { value: string; onChange: (c: string) => Promise<unknown> | void; disabled?: boolean }) {
  const [saved, flash] = useSaved();
  const [chosen, setChosen] = useState(value);
  // A new value from outside (the server, or the form) replaces the one picked here.
  const [given, setGiven] = useState(value);
  if (given !== value) {
    setGiven(value);
    setChosen(value);
  }
  return (
    <div className="flex items-center gap-2">
      <Saved shown={saved} />
      <div role="radiogroup" aria-label="Colour" className="flex flex-wrap gap-0.5 max-md:grid max-md:grid-cols-4">
        {PROJECT_COLOURS.map((c, i) => {
          const on = chosen.toLowerCase() === c;
          return (
            <Hint key={c} label={COLOUR_NAMES[i]}>
              <Button
                variant="ghost"
                size="icon-sm"
                role="radio"
                aria-checked={on}
                aria-label={COLOUR_NAMES[i]}
                disabled={disabled}
                className={cn('relative', on && 'bg-fill-selected')}
                onClick={() => {
                  if (on) return;
                  setChosen(c);
                  const saving = onChange(c);
                  if (saving instanceof Promise)
                    saving.then(
                      () => flash(),
                      (e: unknown) => {
                        setChosen(value);
                        toast.error(errorText(e));
                      },
                    );
                }}
              >
                <CrumbMark colour={c} className="size-4" />
                {on && <Check className="absolute size-2.5 text-foreground" strokeWidth={3} aria-hidden />}
              </Button>
            </Hint>
          );
        })}
      </div>
    </div>
  );
}

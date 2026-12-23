import { useMemo, type ComponentProps, type CSSProperties } from 'react';
import { Input } from '@/components/ui/input';
import { initial } from '@/print/app/initial';
import { ColourPicker } from '@/shell/ColourPicker';
import { activeWorld } from '@/theme/resolver';

/** Letters that fit on the line at full size. */
const FULL = 9;

/** The one answer of a page, as large as its question is not. A longer answer is smaller, so it stays on its line. Front gives it the
 *  focus. */
export function BigField({
  value,
  onChange,
  ...props
}: Omit<ComponentProps<typeof Input>, 'value' | 'onChange'> & { value: string; onChange: (text: string) => void }) {
  const fit = value.length > FULL ? Math.max((FULL + 0.6) / value.length, 0.2) : 1;
  return (
    <Input
      autoComplete="off"
      spellCheck={false}
      {...props}
      className="front-big"
      style={{ '--fit': fit } as CSSProperties}
      value={value}
      onChange={(e) => onChange(e.target.value)}
    />
  );
}

/** A project's name and its colour. */
export function ProjectFields({
  id,
  name,
  colour,
  onName,
  onColour,
  ...props
}: {
  id: string;
  name: string;
  colour: string;
  onName: (name: string) => void;
  onColour: (colour: string) => void;
} & Pick<ComponentProps<typeof Input>, 'placeholder' | 'aria-invalid' | 'aria-describedby'>) {
  return (
    <>
      <BigField id={id} maxLength={80} value={name} onChange={onName} {...props} />
      <ColourPicker large value={colour} onChange={onColour} />
    </>
  );
}

/** What the print shows while a project is being named: its letter in its colour, and the mark before there is one. */
export function useNamedScene(name: string, colour: string) {
  const letter = initial(name);
  // Its colours are mixed here, so a page that is drawn before it is shown has them.
  const project = useMemo(() => (activeWorld(colour), { name: letter, colour }), [letter, colour]);
  return { project, shape: letter ? undefined : 'mark' };
}

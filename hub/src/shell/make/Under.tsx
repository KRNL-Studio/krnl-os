import { useRef, useState } from 'react';
import { Input } from '@/components/ui/input';
import { SegmentedControl } from '@/components/ui/segmented';
import type { Own } from '@/theme/contract';
import type { Parts } from '@/theme/made/make';
import { cutOf, onSheet, SHEET, trace } from '@/theme/made/trace';
import { opened } from '@/theme/made/photo';
import { characters, initial } from '@/print/app/initial';
import { useWorkspace } from '../workspace';
import { Choose } from './Choose';
import { Amount, Part } from './Part';
import type { Change } from './useMaker';

/* What lies under the app: the mark, a letter, a drawing or a picture. */

type Kind = 'mark' | 'letter' | 'drawing' | 'picture';
const KINDS: { value: Kind; label: string }[] = [
  { value: 'mark', label: 'Mark' },
  { value: 'letter', label: 'Letter' },
  { value: 'drawing', label: 'Drawing' },
  { value: 'picture', label: 'Picture' },
];
const WAYS = [
  { value: 'dots', label: 'In dots' },
  { value: 'plain', label: 'As it is' },
] as const;
const FILLS = [
  { value: 'solid', label: 'Filled' },
  { value: 'lines', label: 'Lines' },
] as const;
type Picture = NonNullable<Own['picture']>;

const kindOf = ({ drawing, picture }: Parts['extra']): Kind => (picture ? 'picture' : !drawing ? 'mark' : 'letter' in drawing ? 'letter' : 'drawing');

export function Under({ extra, change, hang }: { extra: Parts['extra']; change: Change; hang: (file: File) => Promise<Picture> }) {
  const { me } = useWorkspace();
  // A picture is kept with the workspace's own files, which a guest adds none to.
  const kinds = me.role === 'guest' ? KINDS.filter(({ value }) => value !== 'picture') : KINDS;
  const { drawing, picture } = extra;
  const now = kindOf(extra);
  // A kind that needs a file shows where to put one first. Nothing under the app changes until there is one.
  const [asked, setAsked] = useState<Kind>();
  const kind = asked ?? now;
  /** What each kind last was, so going to another and back loses nothing. */
  const last = useRef<Parts['extra']>({});
  const ink = useRef<{ sheet: Float32Array; cut: number } | null>(null);
  const [cut, setCut] = useState<number>();

  const put = (next: Pick<Parts['extra'], 'drawing' | 'picture'>, key: string) => {
    setAsked(undefined);
    change(({ extra }) => ({ extra: { ...extra, drawing: undefined, picture: undefined, ...next } }), key);
  };
  const pick = (next: Kind) => {
    if (drawing && !('letter' in drawing)) last.current.drawing = drawing;
    if (picture) last.current.picture = picture;
    if (next === 'mark') put({}, 'under');
    else if (next === 'letter') put({ drawing: { letter: initial(me.name) || 'K' } }, 'under');
    else if (next === 'drawing' && last.current.drawing) put({ drawing: last.current.drawing }, 'under');
    else if (next === 'picture' && last.current.picture) put({ picture: last.current.picture }, 'under');
    else setAsked(next);
  };
  const draw = (sheet: Float32Array, at: number, solid: boolean, key: string) => {
    const lines = trace(sheet, SHEET, at);
    if (!lines) return false;
    put({ drawing: { lines, solid } }, key);
    return true;
  };
  const own = drawing && !('letter' in drawing) ? drawing : undefined;
  return (
    <Part title="Under the app" value={kind} onValueChange={pick} items={kinds}>
      {kind === 'letter' && drawing && 'letter' in drawing && <Letter letter={drawing.letter} onChange={(letter) => put({ drawing: { letter } }, 'letter')} />}
      {kind === 'drawing' && (
        <>
          <Choose
            accept="image/*,.svg"
            onFile={async (file) => {
              const sheet = onSheet(await opened(file));
              const found = cutOf(sheet);
              if (!draw(sheet, found, own?.solid ?? true, 'drawing')) throw new Error('There is nothing in it to draw. A dark shape on a plain ground works best');
              ink.current = { sheet, cut: found };
              setCut(Math.round(found * 100));
            }}
          >
            {own ? 'Another drawing' : 'Drop an SVG or a picture, or choose one'}
          </Choose>
          {own && (
            <div>
              <SegmentedControl aria-label="How it is drawn" block value={own.solid ? 'solid' : 'lines'} items={[...FILLS]} onValueChange={(way) => put({ drawing: { ...own, solid: way === 'solid' } }, 'fill')} />
            </div>
          )}
          {own && cut !== undefined && (
            <Amount
              title="How much of it is drawn"
              min={5}
              max={95}
              value={100 - cut}
              says={`${100 - cut}%`}
              onValueChange={(much) => {
                setCut(100 - much);
                if (ink.current) draw(ink.current.sheet, (100 - much) / 100, own.solid, 'cut');
              }}
            />
          )}
        </>
      )}
      {kind === 'picture' && (
        <>
          <Choose
            accept="image/*"
            onFile={async (file) => {
              const hung = await hang(file);
              put({ picture: picture ? { ...picture, file: hung.file, hash: hung.hash } : hung }, 'picture');
            }}
          >
            {picture ? 'Another picture' : 'Drop a picture, or choose one'}
          </Choose>
          {picture && (
            <>
              <div>
                <SegmentedControl aria-label="How it is printed" block value={picture.way} items={[...WAYS]} onValueChange={(way) => put({ picture: { ...picture, way } }, 'way')} />
              </div>
              <Amount title="Strength" min={5} max={100} value={picture.strength} says={`${picture.strength}%`} onValueChange={(strength) => put({ picture: { ...picture, strength } }, 'strength')} />
              <Amount title="Blur" min={0} max={100} value={picture.blur} says={picture.blur ? `${picture.blur}%` : 'None'} onValueChange={(blur) => put({ picture: { ...picture, blur } }, 'blur')} />
            </>
          )}
        </>
      )}
    </Part>
  );
}

/** One letter. The field can be empty while the next one is typed, and the last one stays until then. */
function Letter({ letter, onChange }: { letter: string; onChange: (letter: string) => void }) {
  const [empty, setEmpty] = useState(false);
  return (
    <Input
      aria-label="Letter"
      value={empty ? '' : letter}
      maxLength={16}
      onFocus={(e) => e.target.select()}
      onBlur={() => setEmpty(false)}
      onChange={(e) => {
        const typed = e.target.value.trim();
        const next = initial(characters(typed).pop() ?? '');
        setEmpty(!typed);
        if (next) onChange(next);
      }}
    />
  );
}

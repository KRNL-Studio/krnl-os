import { useEffect, useId, useState } from 'react';
import { Redo2, Undo2 } from 'lucide-react';
import { toast } from 'sonner';
import { Hint } from '@/components/Hint';
import { OptionSelect } from '@/components/OptionSelect';
import { Button } from '@/components/ui/button';
import { ColourField } from '@/components/ui/colour-field';
import { Input } from '@/components/ui/input';
import { SegmentedControl } from '@/components/ui/segmented';
import { useIsMobile } from '@/hooks/use-mobile';
import { errorText } from '@/lib/errors';
import { modifierShortcut, typingIn } from '@/lib/keys';
import { useTheme } from '@/lib/theme';
import { motionPresets, type Art, type Face, type Seeds, type Theme } from '@/theme/contract';
import { CORNERS, TEXT } from '@/theme/look';
import { newId, takeApart, type Parts } from '@/theme/made/make';
import { opened, sample } from '@/theme/made/photo';
import { fromColour, fromPicture, type Amount as Much } from '@/theme/made/seeds';
import { FACES } from '@/theme/made/wear';
import { MOVEMENTS, movementOf, PROJECT_COLOURS, SPACES } from '@/theme/options';
import { keepTried } from '@/theme/made/wear';
import { setLook } from '@/theme/resolver';
import { Choose } from './Choose';
import { CssEditor } from './CssEditor';
import { EveryColour } from './EveryColour';
import { Amount, Part } from './Part';
import { useWorkspace } from '../workspace';
import { hang, useKeep } from './pictures';
import { Under } from './Under';
import { useMaker, type Change } from './useMaker';
import './make.css';

/* Make a theme. The app behind the panel is the preview: it wears every change in the frame it is made. */

const VIEWS = [
  { value: 'look', label: 'The look' },
  { value: 'colours', label: 'Every colour' },
  { value: 'css', label: 'CSS' },
] as const;
const FIVE: { value: keyof Seeds; label: string }[] = [
  { value: 'ground', label: 'Ground' },
  { value: 'paper', label: 'Paper' },
  { value: 'ink', label: 'Ink' },
  { value: 'action', label: 'Action' },
  { value: 'spark', label: 'Spark' },
];
const PRINT: { value: Art['print']; label: string }[] = [
  { value: 'full', label: 'Full' },
  { value: 'quiet', label: 'Quiet' },
  { value: 'off', label: 'Plain' },
];
const LETTERS = Object.entries(FACES).map(([value, { label }]) => ({ value, label }));

export type MakerProps = {
  begin: Parts;
  /** The panel is open. When it starts to close, the app is as it was. */
  live: boolean;
  /** What a new theme can start from. */
  themes: readonly Theme[];
  /** The theme it began as is in the account, and saving changes it there. */
  exists: boolean;
  onDone: () => void;
};

export default function Maker({ begin, live, themes, exists, onDone }: MakerProps) {
  const phone = useIsMobile();
  const { wear } = useTheme();
  const guest = useWorkspace().me.role === 'guest';
  const keep = useKeep();
  const { body, parts, theme, moved, hidden, change, letGo, undo, redo, done } = useMaker(begin, live);
  const [view, setView] = useState<(typeof VIEWS)[number]['value']>('look');
  const [busy, setBusy] = useState(false);
  const { seeds, art, extra } = parts;

  useEffect(() => {
    const press = (e: KeyboardEvent) => {
      // A field that is being typed in has steps of its own.
      if (typingIn(e.target)) return;
      if (modifierShortcut(e, 'z')) undo?.();
      else if (modifierShortcut(e, 'z', true) || modifierShortcut(e, 'y')) redo?.();
    };
    window.addEventListener('keydown', press);
    return () => window.removeEventListener('keydown', press);
  }, [undo, redo]);

  async function save(id = parts.id) {
    setBusy(true);
    try {
      const kept = await keep({ ...theme, id });
      done();
      keepTried();
      // Its own size and corners are in it now.
      setLook({ text: TEXT.own, corners: null });
      wear({ themeId: id, mode: 'mixed', density: kept.values.space.density, custom: kept });
      toast.success(`${kept.name} is saved`);
      onDone();
    } catch (e) {
      toast.error(errorText(e));
      setBusy(false);
    }
  }
  const ink = moved.find((m) => m.role === 'ink');
  return (
    // One drag of a slider is one step to undo, and so is all that is typed in a field.
    <div ref={body} className="tune make" onPointerUp={letGo} onBlur={letGo} onKeyUp={(e) => e.target instanceof HTMLInputElement && e.target.type === 'range' && letGo()}>
      <div className="make-top">
        <Input
          aria-label="Name"
          maxLength={60}
          value={parts.name}
          onFocus={(e) => e.target.select()}
          onChange={(e) => change({ name: e.target.value.replace(/[(){};<>]/g, '') }, 'name')}
        />
        <Hint label="Undo">
          <Button variant="ghost" size="icon" aria-label="Undo" disabled={!undo} onClick={undo}>
            <Undo2 aria-hidden />
          </Button>
        </Hint>
        <Hint label="Redo">
          <Button variant="ghost" size="icon" aria-label="Redo" disabled={!redo} onClick={redo}>
            <Redo2 aria-hidden />
          </Button>
        </Hint>
      </div>
      {!phone && <SegmentedControl aria-label="What to change" block className="mt-4" value={view} items={[...VIEWS]} onValueChange={setView} />}
      {(phone || view === 'look') && (
        <>
          <Start seeds={seeds} themes={themes} change={change} letGo={letGo} hangs={!guest} />
          <section role="group" aria-label="Colours">
            <h3 aria-hidden>Colours</h3>
            <div className="make-five">
              {FIVE.map(({ value, label }) => (
                <ColourField key={value} label={label} value={seeds[value]} onDone={letGo} onValueChange={(next) => change(({ seeds }) => ({ seeds: { ...seeds, [value]: next } }), value)} />
              ))}
            </div>
            <p aria-live="polite">{ink ? `The ink is ${ink.to} than you chose, so words can be read on the paper.` : 'Every other colour comes from these five.'}</p>
          </section>
          <Part title="Art" value={art.print} items={PRINT} onValueChange={(print) => change(({ art }) => ({ art: { ...art, print } }), 'print')} />
          {art.print !== 'off' && <Under extra={extra} change={change} hang={hang} />}
          <Letters letters={extra.letters} change={change} />
          <Amount
            title="Corners"
            min={CORNERS.least}
            max={CORNERS.most}
            value={parts.corners}
            says={parts.corners ? `${parts.corners} pixels` : 'Square'}
            onValueChange={(corners) => change({ corners }, 'corners')}
          />
          <Amount
            title="Text size"
            min={TEXT.least}
            max={TEXT.most}
            value={parts.text}
            says={`${Math.round((parts.text / TEXT.own) * 100)}%`}
            onValueChange={(text) => change({ text }, 'text')}
          />
          <Part title="Space" value={parts.density} items={SPACES} onValueChange={(density) => change({ density }, 'space')} />
          <Part title="Movement" value={movementOf(parts.motion) ?? ''} items={MOVEMENTS} onValueChange={(way) => way && change({ motion: motionPresets[way] }, 'motion')} />
          <Part title="Project colours" value={art.colours} items={PROJECT_COLOURS} onValueChange={(colours) => change(({ art }) => ({ art: { ...art, colours } }), 'projects')} />
        </>
      )}
      {!phone && view === 'colours' && <EveryColour theme={theme} kept={parts.kept} moved={moved} change={change} letGo={letGo} />}
      {!phone && view === 'css' && <CssEditor css={extra.css ?? ''} theme={theme} change={change} />}
      <footer>
        {hidden && (
          <p role="alert" className="make-wrong">
            Your CSS hides this panel or the button that opens it, so it is off. Change it to go on.
          </p>
        )}
        <Button size="lg" disabled={busy || hidden} onClick={() => void save()}>
          Save
        </Button>
        {exists && (
          <Button variant="secondary" size="lg" disabled={busy || hidden} onClick={() => void save(newId())}>
            Save as a new one
          </Button>
        )}
        <Button variant="ghost" size="lg" onClick={onDone}>
          Back
        </Button>
      </footer>
    </div>
  );
}

const WAYS = [
  { value: 'colour', label: 'A colour' },
  { value: 'picture', label: 'A picture' },
  { value: 'theme', label: 'A theme' },
] as const;
const MUCH: { value: Much; label: string }[] = [
  { value: 'little', label: 'A little' },
  { value: 'some', label: 'Some' },
  { value: 'all', label: 'All of it' },
];

/** The three ways to begin. Each sets the five colours, and lets go of those that were set by hand. */
function Start({ seeds, themes, change, letGo, hangs }: { seeds: Seeds; themes: readonly Theme[]; change: Change; letGo: () => void; hangs: boolean }) {
  const [way, setWay] = useState<(typeof WAYS)[number]['value']>('colour');
  const [colour, setColour] = useState(seeds.action);
  const [much, setMuch] = useState<Much>('some');
  const [from, setFrom] = useState('');
  const [picture, setPicture] = useState<File>();
  const begin = (next: Seeds) => change({ seeds: next, kept: {} }, 'begin');
  return (
    <Part title="Start from" value={way} items={[...WAYS]} onValueChange={setWay}>
      {way === 'colour' && (
        <div className="make-one">
          <ColourField
            label="Your colour"
            value={colour}
            onDone={letGo}
            onValueChange={(next) => {
              setColour(next);
              begin(fromColour(next, much));
            }}
          />
          <SegmentedControl
            aria-label="How much of it"
            block
            value={much}
            items={MUCH}
            onValueChange={(next) => {
              setMuch(next);
              begin(fromColour(colour, next));
              letGo();
            }}
          />
        </div>
      )}
      {way === 'picture' && (
        <>
          <Choose
            accept="image/*"
            onFile={async (file) => {
              const found = fromPicture(sample(await opened(file)));
              if (!found) throw new Error('There are no colours in this picture');
              begin(found);
              letGo();
              setPicture(file);
            }}
          >
            Drop a picture, or choose one
          </Choose>
          <p>Its colours are worked out on this device. The picture is not sent anywhere.</p>
          {picture && hangs && (
            <Button
              variant="secondary"
              onClick={() =>
                void hang(picture).then(
                  (picture) => change(({ extra }) => ({ extra: { ...extra, drawing: undefined, picture } }), 'hang'),
                  (e) => toast.error(errorText(e)),
                )
              }
            >
              Put it under the app too
            </Button>
          )}
        </>
      )}
      {way === 'theme' && (
        <OptionSelect
          aria-label="Theme to start from"
          className="w-full"
          value={from}
          options={[{ value: '', label: 'Choose a theme', disabled: true }, ...themes.map(({ id, name }) => ({ value: id, label: name }))]}
          onChange={(id) => {
            const theme = themes.find((t) => t.id === id);
            if (!theme) return;
            setFrom(id);
            change(({ id, name }) => takeApart(theme, id, name), 'theme');
            letGo();
          }}
        />
      )}
    </Part>
  );
}

function Letters({ letters = { words: 'geist', titles: 'geist' }, change }: { letters?: { words: Face; titles: Face }; change: Change }) {
  const id = useId();
  const set = (next: Partial<typeof letters>) => {
    const both = { ...letters, ...next };
    change(({ extra }) => ({ extra: { ...extra, letters: both.words === 'geist' && both.titles === 'geist' ? undefined : both } }), 'letters');
  };
  return (
    <section role="group" aria-label="Letters">
      <h3 aria-hidden>Letters</h3>
      <div className="make-letters">
        <label htmlFor={`${id}-t`}>Titles</label>
        <OptionSelect id={`${id}-t`} value={letters.titles} options={LETTERS} onChange={(titles) => set({ titles: titles as Face })} />
        <label htmlFor={`${id}-w`}>Words</label>
        <OptionSelect id={`${id}-w`} value={letters.words} options={LETTERS} onChange={(words) => set({ words: words as Face })} />
      </div>
    </section>
  );
}

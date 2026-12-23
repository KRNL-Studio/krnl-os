import { lazy, Suspense, useDeferredValue, useEffect, useId, useState, type ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import { SegmentedControl, type SegmentedControlProps } from '@/components/ui/segmented';
import { SidePanel } from '@/components/ui/side-panel';
import { Slider } from '@/components/ui/slider';
import { Switch } from '@/components/ui/switch';
import { useIsMobile, useMediaQuery } from '@/hooks/use-mobile';
import { useTheme } from '@/lib/theme';
import { dark } from '@/theme/builtins';
import { motionPresets } from '@/theme/contract';
import { CORNERS, TEXT, type Look } from '@/theme/look';
import { MOVEMENTS, movementOf, PROJECT_COLOURS, SPACES } from '@/theme/options';
import { setLook } from '@/theme/resolver';
import { useLook } from '@/theme/useLook';
import { coloursOf } from '@/theme/variables';
import { ART } from '@/world/ArtPicture';
import { insist, useDevice } from '@/world/device';
import type { ShellLayout } from '../layout';
import { LayoutChoice } from '../LayoutChoice';
import { useLayoutChoice } from '../useLayoutChoice';
import { useShellActions } from '../workspace';
import { Themes, type Making } from './Themes';
import './tune-panel.css';

const Maker = lazy(() => import('../make/Maker'));

/* Everything about how the app looks. What a person picks shows behind the panel at once, and is kept as it is picked. The panel keeps
   one dark dress of its own, so it holds still while the app changes. */

const DRESS: Record<string, string> = { ...coloursOf(dark, 'page'), '--background': dark.values.page.text.inverted };

export function Tune({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const [making, setMaking] = useState<Making>();
  return (
    <SidePanel open={open} onOpenChange={onOpenChange} title={making ? 'Make a theme' : 'Make it yours'} style={DRESS}>
      {making ? (
        <Suspense fallback={null}>
          <Maker {...making} live={open} onDone={() => setMaking(undefined)} />
        </Suspense>
      ) : (
        <div className="tune">
          <Inside onMake={setMaking} />
        </div>
      )}
      <Closed then={() => setMaking(undefined)} />
    </SidePanel>
  );
}

/** What is in the panel leaves when it has closed. */
function Closed({ then }: { then: () => void }) {
  // eslint-disable-next-line react-hooks/exhaustive-deps -- once, at the end
  useEffect(() => then, []);
  return null;
}

/** The panel comes in with its title. What is in it is drawn as it moves, in pieces that hold nothing up. */
const Inside = ({ onMake }: { onMake: (making: Making) => void }) => useDeferredValue(true, false) && <Choices onMake={onMake} />;

function Choices({ onMake }: { onMake: (making: Making) => void }) {
  const phone = useIsMobile();
  const { choice, art, setArt, setDensity, motion, setMotion } = useTheme();
  const layout = useLayoutChoice().navigation;
  const calm = useMediaQuery('(prefers-reduced-motion: reduce)');
  return (
    <>
      <Themes onMake={onMake} />
      <Part title="Art" className="pictures" value={art.print} onValueChange={(print) => setArt({ print })} items={ART}>
        {art.print !== 'off' && <OnThisDevice />}
      </Part>
      <Part title="Project colours" value={art.colours} onValueChange={(colours) => setArt({ colours })} items={PROJECT_COLOURS} />
      <Part title="Space" value={choice.density} onValueChange={setDensity} items={SPACES} />
      <Sizes made={(choice.custom ?? dark).values.shape.panel} />
      {!phone && <Sidebar layout={layout} />}
      {!phone && (
        <section>
          <h3>Layout</h3>
          <LayoutChoice />
        </section>
      )}
      <Part title="Movement" value={movementOf(motion) ?? ''} onValueChange={(value) => value && setMotion(motionPresets[value])} items={MOVEMENTS}>
        {calm && <p>This device asks for less movement, so nothing slides or morphs on it.</p>}
      </Part>
    </>
  );
}

function Part<V extends string>({ title, children, ...choice }: { title: string; children?: ReactNode } & SegmentedControlProps<V>) {
  return (
    <section>
      <h3 aria-hidden>{title}</h3>
      <SegmentedControl aria-label={title} block {...choice} />
      {children}
    </section>
  );
}

/** What this device does with the print, when that is not simply to draw it. */
function OnThisDevice() {
  const { state, asked } = useDevice();
  const [line, act] =
    state === 'picture'
      ? ['There is no graphics card to draw with here, so you see a picture of it.', asked ? undefined : 'Draw it anyway']
      : state === 'slow'
        ? ['It holds still on this device, to keep the app quick.', 'Let it move']
        : asked
          ? ['It moves on this device because you asked for it.', 'Leave it to the app']
          : [];
  if (!line) return null;
  return (
    <p>
      {line}{' '}
      {act && (
        <Button variant="link" onClick={() => insist(!asked)}>
          {act}
        </Button>
      )}
    </p>
  );
}

/** On this device only, like the sidebar and the layout. */
function Sizes({ made }: { made: number }) {
  const { text, corners } = useLook();
  return (
    <>
      <section>
        <h3 aria-hidden>Text size</h3>
        <Slider
          aria-label="Text size"
          min={TEXT.least}
          max={TEXT.most}
          value={text}
          says={`${Math.round((text / TEXT.own) * 100)}%`}
          onValueChange={(next) => setLook({ text: next })}
        />
      </section>
      <section>
        <h3 aria-hidden>Corners</h3>
        {/* Where the theme has them, they follow the theme. */}
        <Slider
          aria-label="Corners"
          min={CORNERS.least}
          max={CORNERS.most}
          value={corners ?? made}
          says={corners === 0 ? 'Square' : `${corners ?? made} pixels`}
          onValueChange={(next) => setLook({ corners: next === made ? null : next })}
        />
      </section>
    </>
  );
}

const SIDES: { value: Look['side']; label: string }[] = [
  { value: 'left', label: 'Left' },
  { value: 'right', label: 'Right' },
];

function Sidebar({ layout }: { layout: ShellLayout['navigation'] }) {
  const { side, words } = useLook();
  const { arrange } = useShellActions();
  const id = useId();
  if (layout === 'path') return null;
  return (
    <Part title="Sidebar" value={side} onValueChange={(next) => setLook({ side: next })} items={SIDES}>
      {layout === 'rail' && (
        <div className="tune-row">
          <label htmlFor={id}>Words beside the icons</label>
          <Switch id={id} checked={words} onCheckedChange={(on) => setLook({ words: on })} />
        </div>
      )}
      <Button variant="secondary" aria-haspopup="dialog" onClick={arrange}>
        Arrange the sidebar
      </Button>
    </Part>
  );
}

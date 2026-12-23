import { useEffect, useState, useSyncExternalStore, type CSSProperties } from 'react';
import type { SegmentedItem } from '@/components/ui/segmented';
import { shipped } from '@/theme/builtins';
import { artOf, type Art, type Theme } from '@/theme/contract';
import { THEMES } from '@/theme/options';
import { activeWorld, subscribeTheme } from '@/theme/resolver';
import { world } from '@/theme/world';
import { useLevelPicture, useThemePicture } from './stills';
import './art-picture.css';

const Words = () => (
  <>
    <b />
    <b />
    <b />
  </>
);
const Print = ({ src }: { src?: string }) => <i style={{ backgroundImage: src && `url("${src}")` }} />;
/** A picture is of its own theme, whatever it stands on. */
const inColours = ({ values: { frame, page } }: Theme, words = page) =>
  ({ '--sidebar': frame.surfaces.bg, '--background': page.surfaces.bg, '--foreground': words.text.fg }) as CSSProperties;
const home = () => activeWorld(null).theme;

/**
 * The app in small with this much art, in the colours it has now: `full`, `quiet` or `off`. It is only the picture, so its label belongs
 * beside it. It fills the width it is given, and needs no workspace. Give a SegmentedControl `className="pictures"` to show several.
 */
export function ArtPicture({ level }: { level: Art['print'] }) {
  const plain = level === 'off';
  const src = useLevelPicture(level);
  const theme = useSyncExternalStore(subscribeTheme, home);
  return (
    <span aria-hidden className="art-picture" data-level={level} style={inColours(theme, plain ? undefined : theme.values.frame)}>
      {!plain && <Print src={src} />}
      <span>
        <Words />
      </span>
    </span>
  );
}

export const ART: SegmentedItem<Art['print']>[] = [
  { value: 'full', label: 'Full', preview: <ArtPicture level="full" /> },
  { value: 'quiet', label: 'Quiet', preview: <ArtPicture level="quiet" /> },
  { value: 'off', label: 'Plain', preview: <ArtPicture level="off" /> },
];

/** The picture a theme has in place of a drawing. */
function useHung(theme: Theme): string | undefined {
  const [src, setSrc] = useState<string>();
  const picture = theme.own?.picture;
  useEffect(() => {
    if (!picture) return;
    let gone = false;
    void import('@/theme/made/wear')
      .then(({ inSmall }) => inSmall(picture, world(theme).print, 300, 242))
      // Without its file it shows its ground.
      .then((next) => gone || setSrc(next), () => {});
    return () => {
      gone = true;
    };
  }, [picture, theme]);
  return picture && src;
}

/** A theme's own print, or without one its page in small. */
export function ThemePicture({ theme }: { theme: Theme }) {
  const hung = useHung(theme);
  const drawn = useThemePicture(theme);
  const src = theme.own?.picture ? hung : drawn;
  const plain = artOf(theme).print === 'off';
  return (
    <span aria-hidden className="art-picture" data-level={plain ? 'off' : 'theme'} style={inColours(theme)}>
      {plain ? (
        <span>
          <Words />
        </span>
      ) : (
        <Print src={src} />
      )}
    </span>
  );
}

const pictureOf = (id: string) => {
  const theme = shipped.themes.find((t) => t.id === id);
  return theme && <ThemePicture theme={theme} />;
};
/** Every theme there is to pick, with its picture. */
export const THEME_PICTURES: SegmentedItem<string>[] = THEMES.map(({ value, label }) => ({
  value,
  label,
  preview: pictureOf(value) ?? (
    <span className="art-pair">
      {pictureOf(shipped.system.light)}
      {pictureOf(shipped.system.dark)}
    </span>
  ),
}));

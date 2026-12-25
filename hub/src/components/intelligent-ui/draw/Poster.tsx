import { useEffect, useRef, useState, useSyncExternalStore, type CSSProperties } from 'react';
import { activeWorld, subscribeTheme } from '@/theme/resolver';
import { tile } from '@/theme/world';
import { useCardPrint } from '@/world/stills';
import { Flat } from './Flat';
import { usePlain } from './hooks';
import { shapeText } from './shape';

/** A printed card for anything with a name, a drawing and a colour. It is painted once, when it is about to be seen. */
export function Poster({ title, captions, drawing, colour }: { title: string; captions: string[]; drawing: string; colour?: string }) {
  const card = useRef<HTMLSpanElement>(null);
  const [near, setNear] = useState(false);
  const plain = usePlain();
  const src = useCardPrint(shapeText(drawing), colour ?? null, near && !plain);
  const { theme, print } = useSyncExternalStore(subscribeTheme, () => activeWorld(colour));
  useEffect(() => {
    if (near || typeof IntersectionObserver === 'undefined') return;
    const seen = new IntersectionObserver(([entry]) => entry.isIntersecting && setNear(true), { rootMargin: '400px' });
    seen.observe(card.current!);
    return () => seen.disconnect();
  }, [near]);
  const flat = tile(colour ?? print.hot, theme.values.frame.surfaces.bg);
  const longest = title.split(/\s+/).reduce((m, word) => Math.max(m, word.length), 0);
  const look = {
    '--ground': plain ? flat.fill : print.bg,
    '--ink': plain ? flat.ink : theme.values.frame.text.fg,
    '--letters': Math.max(4, longest, title.length / 2.6),
  } as CSSProperties;
  return (
    <span ref={card} className="ui-poster" style={look} aria-hidden>
      {plain ? (
        <Flat drawing={drawing} box="-128 -128 256 384" />
      ) : (
        src && <img src={src} alt="" draggable={false} />
      )}
      <span className="ui-poster-words">
        <b>{title}</b>
        {captions.length > 0 && (
          <small>
            {captions.slice(0, 2).map((c, i) => (
              <span key={i}>{c}</span>
            ))}
          </small>
        )}
      </span>
    </span>
  );
}

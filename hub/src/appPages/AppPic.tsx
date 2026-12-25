import { useMemo, useState, type CSSProperties } from 'react';
import { Flat } from '@/components/intelligent-ui/draw/Flat';
import { headline } from '@/shell/title';
import { cn } from '@/lib/utils';
import { usePrintLevel } from '@/theme/useLook';
import { usePosterPrint, useSmallPrint } from '@/world/stills';
import { usePosterColours, type AppLook } from './look';
import './app-pic.css';

/** An app as a picture: its drawing on its colour, and what it has to say now. As wide as what it is put in. */
export function AppPic({ look, says, className }: { look: AppLook; says?: string; className?: string }) {
  const plain = usePrintLevel() === 'off';
  const src = usePosterPrint(look.shape, look.colour, !plain);
  // One drawn before is there in the first frame. One drawn just now comes up.
  const [late] = useState(!src);
  const words = useMemo(() => (says ? headline(says) : undefined), [says]);
  return (
    <span className={cn('app-pic', className)} style={usePosterColours(look.colour)} data-plain={plain || undefined}>
      {plain ? <Flat drawing={look.drawing} /> : src && <img src={src} alt="" draggable={false} decoding="async" data-late={late || undefined} />}
      {words && (
        <b dir="auto" style={{ '--wide': words.wide, '--lines': words.lines.length } as CSSProperties}>
          {words.lines.map((line, i) => (
            <span key={i}>
              {line}
              {i < words.lines.length - 1 ? ' ' : /[\p{L}\p{N}\p{M}]$/u.test(line) && <i aria-hidden>.</i>}
            </span>
          ))}
        </b>
      )}
    </span>
  );
}

/** The same in small, beside its name. */
export function AppMark({ look, className }: { look: AppLook; className?: string }) {
  const src = useSmallPrint(look.shape, look.colour);
  const colours = usePosterColours(look.colour);
  if (src) return <img src={src} alt="" draggable={false} className={cn('project-print', className)} />;
  return (
    <span aria-hidden className={cn('project-print app-mark', className)} style={colours}>
      <Flat drawing={look.drawing} />
    </span>
  );
}

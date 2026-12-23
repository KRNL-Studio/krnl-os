import { initial } from '@/print/app/initial';
import { artOf } from '@/theme/contract';
import { activeWorld } from '@/theme/resolver';
import { tile } from '@/theme/world';
import { cn } from '@/lib/utils';
import { useStill } from './stills';

/** A project's print, small: beside its name in the sidebar, on a list and in the command menu. Until it is drawn, and in a theme without
 *  art, it is the project's letter on its colour. Its name is always next to it, so a screen reader skips it. */
export function ProjectPrint({ name, color, className }: { name: string; color: string; className?: string }) {
  const src = useStill(name, color);
  if (src) return <img src={src} alt="" draggable={false} className={cn('project-print', className)} />;
  const { theme, print } = activeWorld(color);
  const { fill, ink } =
    artOf(theme).print === 'off' ? tile(color, theme.values.frame.surfaces.bg) : { fill: print.bg, ink: theme.values.frame.text.fg };
  return (
    <span aria-hidden className={cn('project-print', className)} style={{ '--print-ground': fill, '--print-ink': ink } as React.CSSProperties}>
      {initial(name)}
    </span>
  );
}

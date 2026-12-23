import { File, Image, type LucideIcon } from 'lucide-react';
import type { ReactElement, SVGProps } from 'react';
import type { LibraryKind } from '../../shared/api';
import { DocsGlyph } from '@/shell/glyphs';
import { cn } from '@/lib/utils';

/* The four kinds in the pen of src/shell/glyphs.tsx: a 24 px box, a 1.75 px round line and no fill. */
const pen = { viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.75, strokeLinecap: 'round', strokeLinejoin: 'round' } as const;

export const TableGlyph = (props: SVGProps<SVGSVGElement>) => (
  <svg {...pen} aria-hidden {...props}>
    <path d="M4 5h16v14H4zM4 10h16M10 10v9" />
  </svg>
);
export const CanvasGlyph = (props: SVGProps<SVGSVGElement>) => (
  <svg {...pen} aria-hidden {...props}>
    <path d="M4 18c4-9 6 4 9-3s4-9 7-9" />
    <circle cx={6} cy={7} r={2.2} />
  </svg>
);
export const AppGlyph = (props: SVGProps<SVGSVGElement>) => (
  <svg {...pen} aria-hidden {...props}>
    <rect x={4} y={4} width={16} height={16} rx={4} />
    <path d="M8.5 15v-3M12 15V8.5M15.5 15v-4.5" />
  </svg>
);
/** Decisions: one after another, the newest settled. */
export const DecidedGlyph = (props: SVGProps<SVGSVGElement>) => (
  <svg {...pen} aria-hidden {...props}>
    <path d="m4.5 7 1.6 1.6L9 5.6M12.5 7H20M5 13h15M5 18.5h10" />
  </svg>
);

const GLYPH: Record<LibraryKind, LucideIcon | ((props: SVGProps<SVGSVGElement>) => ReactElement)> = {
  page: DocsGlyph,
  table: TableGlyph,
  canvas: CanvasGlyph,
  app: AppGlyph,
  file: File,
};

/** What a thing is: the emoji someone gave it, or the sign of its kind. */
export function KindIcon({ kind, icon, picture, className }: { kind: LibraryKind; icon?: string; picture?: boolean; className?: string }) {
  if (icon)
    return (
      <span aria-hidden className={cn('kind-icon', className)}>
        {icon}
      </span>
    );
  const Glyph = picture ? Image : GLYPH[kind];
  return <Glyph aria-hidden strokeWidth={1.75} className={cn('kind-icon', className)} />;
}

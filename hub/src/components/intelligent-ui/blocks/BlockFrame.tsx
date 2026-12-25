import { createContext, useContext, type ReactNode } from 'react';
import { cn } from '@/lib/utils';

/** Set inside a section, whose own title stands over those of its blocks. */
export const InSection = createContext(false);

/** A line or two under a block's title, when it stands for a whole section. */
export const Under = createContext<string | undefined>(undefined);

/** A block on the page: its title, what stands across from it, and what it draws. It has no box round it. */
export function BlockFrame({
  title,
  aside,
  children,
  className,
  blockId,
  kind,
}: {
  title?: string;
  aside?: ReactNode;
  children: ReactNode;
  className?: string;
  blockId: string;
  kind: string;
}) {
  const Title = useContext(InSection) ? 'h3' : 'h2';
  const under = useContext(Under);
  return (
    <section data-ui-block={kind} data-block-id={blockId} className={cn('ui-block', className)}>
      {(title || aside) && (
        <header>
          {title && <Title>{title}</Title>}
          {aside && <div className="ui-aside">{aside}</div>}
          {under && <p>{under}</p>}
        </header>
      )}
      {children}
    </section>
  );
}

/** A quiet line for a block with nothing to show yet. */
export function EmptyLine({ children }: { children: ReactNode }) {
  return <p className="ui-note">{children}</p>;
}

/** A number, what it counts, and how it compares. */
export function Figure({ value, unit, note }: { value: string; unit?: string; note?: ReactNode }) {
  return (
    <p className="ui-figure">
      <output data-kpi-value style={{ '--letters': Math.max(1, value.length) } as React.CSSProperties}>
        {value}
      </output>
      {unit && <span>{unit}</span>}
      {note && <small>{note}</small>}
    </p>
  );
}

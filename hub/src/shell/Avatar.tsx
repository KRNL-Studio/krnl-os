import type { CSSProperties } from 'react';
import { cn } from '@/lib/utils';
import { hueOf } from '@/lib/identity';

/**
 * A person's picture or initials. Initials sit on the person's identity tint (src/lib/identity.ts).
 * People are round, agents are rounded squares with their initials in mono: the shape says which.
 */
export function Avatar({
  name,
  url,
  agent = false,
  size = 24,
  className,
}: {
  name: string;
  url?: string;
  agent?: boolean;
  size?: number;
  className?: string;
}) {
  if (url && !agent) {
    return <img src={url} alt="" className={cn('shrink-0 rounded-full object-cover', className)} style={{ width: size, height: size }} />;
  }
  const initials = name
    .split(/[\s@._-]+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0].toUpperCase())
    .join('');
  const style = { width: size, height: size, '--h': hueOf(name) } as CSSProperties;
  return (
    <span
      aria-hidden
      className={cn(
        // On the type scale: 10 up to 26 px (text-3xs is for these only), then 11, then 12. Before leading-none,
        // which a size class after it would replace.
        size <= 26 ? 'text-3xs' : size <= 30 ? 'text-2xs' : 'text-xs',
        'id-tint inline-flex shrink-0 items-center justify-center leading-none font-semibold tracking-[0.01em]',
        agent ? 'rounded-[30%] font-mono font-medium' : 'rounded-full',
        className,
      )}
      style={style}
    >
      {initials}
    </span>
  );
}

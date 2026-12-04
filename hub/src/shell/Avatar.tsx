import type { CSSProperties } from 'react';
import { cn } from '@/lib/utils';
import { hueOf } from '@/lib/identity';

/** The four avatar sizes (docs/design/kernel-ui-spec.md 3.16). */
export const AVATAR_PX = { xs: 16, sm: 20, md: 24, lg: 32 } as const;
export type AvatarSize = keyof typeof AVATAR_PX;

/**
 * A size in pixels from older callers lands on the nearest of the four, so rows stop drifting between 18, 22, 26
 * and 30 px. Wave 5 moves every caller to the names and drops the numbers.
 */
export function avatarPx(size: AvatarSize | number): number {
  if (typeof size === 'string') return AVATAR_PX[size];
  if (size <= 17) return 16;
  if (size <= 21) return 20;
  if (size <= 27) return 24;
  return 32;
}

/**
 * A person's picture or initials. Initials sit on the person's identity tint (src/lib/identity.ts).
 * People are round, agents are squares with a 4 px radius: the shape says which.
 */
export function Avatar({
  name,
  url,
  agent = false,
  size = 'md',
  className,
}: {
  name: string;
  url?: string;
  agent?: boolean;
  size?: AvatarSize | number;
  className?: string;
}) {
  const px = avatarPx(size);
  if (url && !agent) {
    return <img data-slot="avatar" src={url} alt="" className={cn('shrink-0 rounded-full object-cover', className)} style={{ width: px, height: px }} />;
  }
  const initials = name
    .split(/[\s@._-]+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0].toUpperCase())
    .join('');
  const style = { width: px, height: px, '--h': hueOf(name) } as CSSProperties;
  return (
    <span
      data-slot="avatar"
      aria-hidden
      className={cn(
        // Initials are 10 px in the 16 and 20 px avatars and 12 px in the 24 and 32 px ones. Before leading-none,
        // which a size class after it would replace.
        px <= 20 ? 'text-3xs' : 'text-xs',
        'id-tint inline-flex shrink-0 items-center justify-center leading-none font-semibold',
        agent ? 'rounded-xs' : 'rounded-full',
        className,
      )}
      style={style}
    >
      {initials}
    </span>
  );
}

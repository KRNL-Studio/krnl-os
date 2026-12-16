import type { CSSProperties } from 'react';
import { cn } from '@/lib/utils';
import { hueOf } from '@/lib/identity';

/** The four avatar sizes (docs/design/kernel-ui-spec.md 3.16). */
export const AVATAR_PX = { xs: 16, sm: 20, md: 24, lg: 32 } as const;
export type AvatarSize = keyof typeof AVATAR_PX;

/** An avatar's side in pixels. Sizes are names only, so rows never drift between 18, 22, 26 and 30 px again. */
export function avatarPx(size: AvatarSize): number {
  return AVATAR_PX[size];
}

/**
 * The letters an avatar shows: two initials, or one in the 16 px avatar, where two 10 px capitals ("MW") ran past
 * the circle's edge.
 */
export function initialsOf(name: string, size: AvatarSize): string {
  return name
    .split(/[\s@._-]+/)
    .filter(Boolean)
    .slice(0, size === 'xs' ? 1 : 2)
    .map((w) => w[0].toUpperCase())
    .join('');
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
  size?: AvatarSize;
  className?: string;
}) {
  const px = avatarPx(size);
  if (url && !agent) {
    return <img data-slot="avatar" src={url} alt="" className={cn('shrink-0 rounded-full object-cover', className)} style={{ width: px, height: px }} />;
  }
  const initials = initialsOf(name, size);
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

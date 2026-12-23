import { workDensity } from '@/theme/density';
import type { CSSProperties } from 'react';
import { cn } from '@/lib/utils';
import { hueOf } from '@/lib/identity';
import { initialsOf } from './initials';

/** The four avatar sizes (docs/design/kernel-ui-spec.md 3.16). */
export const AVATAR_PX = { xs: 16, sm: 20, md: 24, lg: 32 } as const;
export type AvatarSize = keyof typeof AVATAR_PX;
const CORNER: Record<AvatarSize, string> = { xs: 'rounded-xs', sm: 'rounded-md', md: 'rounded-md', lg: 'rounded-lg' };

/** An avatar's side in pixels. Sizes are names only, so rows never drift between 18, 22, 26 and 30 px again. */
export function avatarPx(size: AvatarSize): number {
  return AVATAR_PX[size];
}

/**
 * A person's picture or initials. Initials sit on the person's identity tint (src/lib/identity.ts).
 * A person is round. Every AI has the same face, a cursor on a tile.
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
  if (agent) {
    return (
      <span
        data-slot="avatar"
        aria-hidden
        className={cn('ai-tint inline-grid shrink-0 place-items-center', CORNER[size], workDensity.avatar[size], className)}
      >
        <svg viewBox="0 0 28 36" className="h-[54%] fill-current">
          <path d="M3 2v28l7.2-7 5.4 11 5.4-2.5-5-10.8H26z" />
        </svg>
      </span>
    );
  }
  if (url) {
    return <img data-slot="avatar" src={url} alt="" className={cn('shrink-0 rounded-full object-cover', className)} style={{ width: px, height: px }} />;
  }
  const initials = initialsOf(name);
  const style = { width: px, height: px, '--h': hueOf(name) } as CSSProperties;
  return (
    <span
      data-slot="avatar"
      aria-hidden
      className={cn(
        size === 'xs' ? 'text-(length:--text-shell-initial)' : size === 'sm' ? 'text-3xs' : 'text-xs',
        'id-tint inline-flex shrink-0 items-center justify-center leading-none font-semibold',
        'rounded-full shadow-none',
        className,
      )}
      style={style}
    >
      {initials}
    </span>
  );
}

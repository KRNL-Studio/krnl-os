import type { AvatarSize } from './Avatar';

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

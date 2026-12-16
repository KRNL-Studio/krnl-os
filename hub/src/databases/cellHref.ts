import type { Property } from '../../shared/databases';

/** Where a URL, email or phone cell's value links to. Email and phone open the system's mail and phone apps; in the
 *  desktop window the shell hands them over on a click (krnl-desktop navigation.rs). A phone number loses its spaces,
 *  which a `tel:` address may not hold. */
export function cellHref(type: Property['type'], value: unknown): string | undefined {
  if (typeof value !== 'string' || !value.trim()) return undefined;
  if (type === 'url') return value;
  if (type === 'email') return `mailto:${value.trim()}`;
  if (type === 'phone') return `tel:${value.replace(/\s+/g, '')}`;
  return undefined;
}

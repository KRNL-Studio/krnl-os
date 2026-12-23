import { useWorkspace } from '@/shell/workspace';
import { useSpaces } from './context';

/** The space that this part of the page is about, by name, when the person has more than one. */
export function useSpaceName(): string | undefined {
  const { name } = useWorkspace().workspace;
  return useSpaces().others.length ? name : undefined;
}

/** Where something is: "Website", or "Website in KRNL Studio" when the space is named too. */
export const placed = (place: string | undefined, space?: string) => (place && space ? `${place} in ${space}` : place || space || '');

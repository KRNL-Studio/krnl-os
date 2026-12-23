import type { Doc } from '../../shared/api';

type Known = {
  status: Doc<'projects'>['status'];
  /** The AIs at work in it. Undefined until the server has said. */
  working?: readonly string[];
  /** Its open issues, counted to 100. Undefined until the server has said, and null for someone who cannot see issues here. */
  open?: number | null;
};

/** One true line about a project: what is going on in it now. Undefined while that is not known, and empty when there is nothing this person can be told. */
export function projectNow({ status, working, open }: Known): string | undefined {
  if (status === 'archived') return 'Archived';
  if (working?.length) {
    const who = working.length > 2 ? `${working.length} AIs` : working.join(' and ');
    return `${who} ${working.length > 1 ? 'are' : 'is'} working`;
  }
  if (status === 'paused') return 'Paused';
  if (status === 'done') return 'Done';
  if (open) return `${open > 99 ? '99+' : open} open`;
  if (!working || open === undefined) return undefined;
  return open === null ? '' : 'Nothing open';
}

/** A name is set smaller when it, or a word in it, would not fit beside the print. */
export const isLongName = (name: string) => name.length > 12 || name.split(/\s+/).some((word) => word.length > 8);

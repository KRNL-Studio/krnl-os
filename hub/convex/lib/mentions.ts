import type { Id } from '../_generated/dataModel';

// A mention in a body is written `<@memberId>`; the UI renders it as @Name.
const MENTION = /<@([a-z0-9]{10,64})>/g;

export function mentionIds(body: string): string[] {
  const out = new Set<string>();
  for (const m of body.matchAll(MENTION)) out.add(m[1]);
  return [...out];
}

/** Plain text for notifications and search: mentions become @Name. */
export function plain(body: string, names: Map<string, string>) {
  return body.replace(MENTION, (_, id: string) => '@' + (names.get(id as Id<'members'>) ?? 'someone'));
}

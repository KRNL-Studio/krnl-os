/** A way to bring something in, and what it is called in a sentence. */
export type Way = keyof typeof WAYS;
const WAYS = { pages: 'pages', chats: 'chats', issues: 'GitHub issues' };

/** The ways that are open to a person, in order. */
export const waysOf = (may: Record<Way, boolean>) => (Object.keys(WAYS) as Way[]).filter((way) => may[way]);

/** "Pages, chats or GitHub issues" */
export function listWays(ways: readonly Way[]): string {
  const words = ways
    .map((way) => WAYS[way])
    .join(', ')
    .replace(/, ([^,]*)$/, ' or $1');
  return words.charAt(0).toUpperCase() + words.slice(1);
}

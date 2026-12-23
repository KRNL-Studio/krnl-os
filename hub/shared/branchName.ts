// The branch name KRNL OS suggests for an issue, the same one on the server (what claiming an issue
// returns, convex/agentApi.ts) and on the page (Copy branch name). GitHub linking reads a pull
// request's branch as well as its title and body (convex/github.ts, issueKeys in convex/lib/github.ts),
// so a branch that starts with the issue key links the work even when the title forgets it.

/** GitHub accepts far more, but a branch that fits in a terminal line is one people leave alone. */
export const BRANCH_MAX = 50;
const WORDS_MAX = 4;

// Words that say nothing in a branch name. "Agents name the issue key in branches" is
// agents-name-issue-key.
const SKIPPED = new Set([
  'a', 'an', 'the', 'and', 'or', 'of', 'to', 'in', 'on', 'for', 'with', 'at', 'by', 'is', 'are', 'be', 'from', 'as', 'it', 'this', 'that',
]);

// Latin letters that do not break into a letter and a mark, so normalising alone would drop them.
const LATIN: Record<string, string> = { 'ß': 'ss', 'ø': 'o', 'æ': 'ae', 'œ': 'oe', 'đ': 'd', 'ł': 'l' };

/**
 * `<key in lower case>-<up to four words of the title>`, at most 50 characters, ASCII only, with no
 * trailing hyphen: `kob-22-agents-name-issue-key`. A title with nothing usable in it (only symbols,
 * or a script this cannot spell in ASCII) gives the key alone, `kob-22`, which still links.
 *
 * A word that starts with a digit is left out. After a hyphen it would read as the number of another
 * issue key ("top-10" is TOP-10, "v2-3d" is V2-3), and GitHub linking would attach the pull request
 * to that issue as well. Only the first key, at the front, is meant.
 */
export function branchName(key: string, title: string): string {
  const prefix = key.toLowerCase().replace(/[^a-z0-9-]/g, '');
  const words = (
    title
      .normalize('NFKD')
      .replace(/\p{M}/gu, '')
      .toLowerCase()
      .replace(/[ßøæœđł]/g, (c) => LATIN[c])
      .match(/[a-z0-9]+/g) ?? []
  ).filter((word) => !/^\d/.test(word));
  const meaningful = words.filter((word) => !SKIPPED.has(word));
  let name = prefix;
  for (const word of (meaningful.length ? meaningful : words).slice(0, WORDS_MAX)) {
    const room = BRANCH_MAX - name.length - 1;
    if (room < 1) break;
    if (word.length <= room) name += `-${word}`;
    else {
      // One word longer than the branch may be: cut it, but only when it is the first.
      if (name === prefix) name += `-${word.slice(0, room)}`;
      break;
    }
  }
  return name.replace(/-+$/, '');
}

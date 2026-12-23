/* What to call an AI. One that runs on a device signs its work `claude-code@rog`: the tool, at the device (caller.rs, `device_of`).
   People read the name the tool goes by, and the device only where two would look the same. */

const TOOLS: Record<string, string> = {
  'claude-code': 'Claude Code',
  claude: 'Claude',
  codex: 'Codex',
  cursor: 'Cursor',
  gemini: 'Gemini',
  opencode: 'OpenCode',
  agent: 'AI',
};

/** The tool, the device, and the session a mention may name. What follows must not make it an email address. */
const SIGNED = new RegExp(`(^|[^\\w.+-])(${Object.keys(TOOLS).join('|')})@([\\w-]{1,60})(?:#\\w+)?(?![\\w@-]|\\.\\w)`, 'gi');

/** An AI's name as people read it. It also takes a line the core wrote with names in it, and leaves every other word alone. */
export const aiName = (words: string): string => words.replace(SIGNED, (_, before: string, tool: string) => before + TOOLS[tool.toLowerCase()]);

/** The same with the device, for a list where one tool runs on two: "Claude Code on rog". */
export const aiNameOn = (words: string): string =>
  words.replace(SIGNED, (_, before: string, tool: string, device: string) => `${before}${TOOLS[tool.toLowerCase()]} on ${device}`);

/** The names of a menu's people and AIs: the device stands beside a tool only where the menu has it twice. */
export function aiNames(names: readonly string[]): (name: string) => string {
  const seen = new Map<string, number>();
  for (const name of names) seen.set(aiName(name), (seen.get(aiName(name)) ?? 0) + 1);
  return (name) => ((seen.get(aiName(name)) ?? 0) > 1 ? aiNameOn(name) : aiName(name));
}

/* What each AI may do, and what it tries when a rule is touched. */

export type Level = 'allow' | 'ask' | 'off';
export const AIS = ['Claude', 'Codex', 'ChatGPT'] as const;
export type Ai = (typeof AIS)[number];

export const LEVELS = [
  { value: 'allow', label: 'Allow' },
  { value: 'ask', label: 'Ask me' },
  { value: 'off', label: 'Off' },
] as const;

type Rule = {
  name: string;
  /** What the AI tries, and how that is said before and after: "wants to delete", "deleted". */
  thing: string;
  kind: string;
  wants: string;
  did: string;
  /** What a new connection has, and so where the demo starts. */
  start: Level;
};

/** Six of the groups a connection has settings for, by the names and defaults they have in the product (docs/remote-mcp.md). */
export const RULES: Rule[] = [
  { name: 'Issues', thing: 'CLP-56 Fix the About page', kind: 'New issue', wants: 'add', did: 'added', start: 'allow' },
  { name: 'Docs', thing: 'Release notes', kind: 'New doc', wants: 'write', did: 'wrote', start: 'allow' },
  { name: 'Chat', thing: 'Edge sampling is done', kind: 'Message', wants: 'post', did: 'posted', start: 'allow' },
  { name: 'Canvases', thing: 'How export works', kind: 'New canvas', wants: 'make', did: 'made', start: 'allow' },
  { name: 'Start agents', thing: 'Claude, on CLP-52', kind: 'Agent', wants: 'start', did: 'started', start: 'ask' },
  { name: 'Delete', thing: 'Old launch plan', kind: 'Doc', wants: 'delete', did: 'deleted', start: 'ask' },
];
/** The one the demo tries first. */
export const DELETING = RULES.findIndex(({ name }) => name === 'Delete');

/** Where one try has got to. */
export type Step = 'coming' | 'reaching' | 'asking' | 'allowed' | 'once' | 'always' | 'blocked' | 'refused';

/** What the card says at each step, or null while the AI is still on its way. */
export function outcome(ai: Ai, { thing, wants, did }: Rule, step: Step): { small: string; text: string } | null {
  const done = `${ai} ${did} “${thing}”.`;
  if (step === 'asking')
    return { small: 'Needs your OK, here or on your phone', text: `${ai} wants to ${wants} “${thing}”.` };
  if (step === 'allowed') return { small: 'You allow this. It’s in the log.', text: done };
  if (step === 'once') return { small: 'You allowed it once', text: done };
  if (step === 'always') return { small: 'Always allowed from now on', text: done };
  if (step === 'blocked') return { small: 'Turned off for this AI', text: `${ai} can’t ${wants} this.` };
  if (step === 'refused') return { small: 'You said no', text: `${ai} left it alone.` };
  return null;
}

export const arrival = (level: Level): Step => (level === 'allow' ? 'allowed' : level === 'off' ? 'blocked' : 'asking');

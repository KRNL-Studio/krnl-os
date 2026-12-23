import type { Client } from '@/agents/ClientRecipe';
import { worksIn, type Grant } from '@/agents/connections';
import { aiName } from '@/lib/aiName';
import type { Id } from '../../shared/api';

/** An AI on the list: one we can say how to connect, or another that found its own way in. */
export type Ai = { id: string; name: string; client?: Client; here: boolean };

/** `far` ones connect from their own servers, which cannot reach a workspace on this computer. */
const KNOWN: { id: string; name: string; client: Client; says: RegExp; far?: boolean }[] = [
  { id: 'claude-code', name: 'Claude Code', client: 'claude-code', says: /claude.?code/i },
  { id: 'claude', name: 'Claude', client: 'other', says: /claude/i, far: true },
  { id: 'codex', name: 'Codex', client: 'codex', says: /codex/i },
  { id: 'chatgpt', name: 'ChatGPT', client: 'other', says: /chatgpt|openai/i, far: true },
  { id: 'cursor', name: 'Cursor', client: 'cursor', says: /cursor|grok.?build/i },
];
/** The row for any AI that is not on the list. */
export const ANOTHER = 'another';

const knownOf = (name: string) => KNOWN.find(({ says }) => says.test(name))?.id;

/** The AIs to offer, each marked only when it has really signed in to this workspace. `near` is a workspace on this computer. */
export function aisOf(grants: readonly Grant[], workspaceId: Id<'workspaces'> | undefined, near: boolean): Ai[] {
  const connected = grants.filter((g) => worksIn(g, workspaceId));
  const here = new Set(connected.map((g) => knownOf(g.name)));
  const others = new Map(connected.filter((g) => !knownOf(g.name)).map((g) => [aiName(g.name), g.id]));
  return [
    ...KNOWN.filter(({ id, far }) => !near || !far || here.has(id)).map(({ id, name, client }) => ({
      id,
      name,
      client,
      here: here.has(id),
    })),
    ...[...others].map(([name, id]) => ({ id, name, here: true })),
    { id: ANOTHER, name: 'Another one', client: 'other' as const, here: false },
  ];
}

import { noticeKind } from '../../shared/inbox';
import { questionText } from '@/agents/model';
import { aiName } from '@/lib/aiName';
import { signedBy } from '@/lib/signed';
import type { Item } from './actions';
import { unkeyed } from './call';

/* What the Inbox says. One place, so its list, its pages and Today call a thing by the same words. What an AI asks to do is said in
   call.ts. */

/** The words of a message without its marks, for a line that is set as a heading. */
export const bare = (text: string) =>
  text
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/(\*\*|__|~~|`+)/g, '')
    .replace(/^\s*(#{1,6}|>|[-*+]|\d+[.)])\s+/gm, '')
    .trim();

/** The longest line that is still a headline. */
const HEADLINE = 110;

/**
 * A message as a headline and what is left to say under it. A short message is all headline. A longer one gives its first
 * sentence. When even that is too long the headline is cut at a word, and the whole message goes under it.
 */
export function headline(text: string): { head: string; rest: string } {
  const all = text.trim();
  const line = bare(all.split('\n').find((l) => bare(l)) ?? '');
  const single = bare(all) === line;
  if (line.length <= HEADLINE) return { head: line, rest: single ? '' : all.slice(all.indexOf('\n') + 1).trim() };
  const sentence = /^.{12,109}?[.!?।。！？](?=\s|$)/u.exec(line)?.[0];
  // Marks in the line would put the cut in the wrong place, so then the whole message is said again under it.
  if (sentence) return { head: sentence, rest: all.startsWith(sentence) ? all.slice(sentence.length).trim() : all };
  const cut = line.slice(0, HEADLINE).replace(/\s+\S*$/, '');
  return { head: `${cut}…`, rest: all };
}

/** Whether "Yes" and "No" answer it: "Is the launch still on Friday?", and not "Friday or Monday?". */
export function yesNo(question: string): boolean {
  const last = bare(question).split(/(?<=[.!?])\s+/).pop() ?? '';
  return (
    /^(is|are|was|were|do|does|did|can|could|may|shall|should|will|would|has|have|had|must)\b/i.test(last) &&
    last.endsWith('?') &&
    !/\bor\b/i.test(last)
  );
}

/** A comment on an issue that is only the app saying what happened to it. */
const EVENT = /(^| )(marked it done|assigned (this|you|themselves) .*|assigned this to (you|themselves))$/;

/** What someone said to me, without my name in front of it. What is left then starts as a sentence does. An AI goes by its name. */
export function spoken(preview: string, me: string, title = '', kind: Item['n']['kind'] = 'reply'): string {
  const text = questionText({ n: { kind, title, preview } }, [me]);
  return aiName(text === preview.trim() ? text : text.replace(/^\p{Ll}(?=\p{Ll}*(?![\p{L}\p{N}]))/u, (c) => c.toUpperCase()));
}

/** What a run is asked to do. An issue given to an AI says who gave it, which stands beside it already. */
export function toRun({ prompt, agent }: { prompt: string; agent: string }): { text: string; issue?: string } {
  const text = spoken(prompt, agent, 'Run ' + agent, 'question').replace(/^\/new(?:\s+|$)/i, '') || 'Run ' + agent;
  const given = /^[^\n]{1,120}? assigned you (?:([A-Z][A-Z0-9]*-\d+): )?(?=\S)/.exec(text);
  return given ? { text: text.slice(given[0].length), issue: given[1] } : { text };
}

export type Subject = {
  /** What it says, or what it is about. */
  text: string;
  /** A person's or an AI's own words, which can be answered. */
  said: boolean;
  /** What happened, when `text` is only what it is about. */
  note?: string;
};

/** What a notice is about, in its sender's own words where it has any. */
export function subjectOf({ n, actor }: Pick<Item, 'n' | 'actor'>, me: string): Subject {
  const kind = noticeKind(n);
  const by = actor && signedBy(n, actor.name);
  const words = (n.preview ?? '').trim();
  // A comment made through a connection says so in its preview. The sender is named beside it already.
  const said = by && words.startsWith(`${by}: `) ? words.slice(by.length + 2) : words;
  const own = () => ({ text: spoken(said, me, n.title, n.kind), said: true });
  if (kind === 'question' || kind === 'reply' || (kind === 'mention' && !n.docId)) return own();
  if (kind === 'comment' && actor && said && !EVENT.test(said) && !n.title.endsWith('ready for review')) return own();
  return { text: aiName(unkeyed(n.title)), said: false, note: aiName(words) || undefined };
}

/** What its row is called. */
export const titleOf = (item: Pick<Item, 'n' | 'actor'>, me: string) => headline(subjectOf(item, me).text).head;

/** Work an AI has finished, put to the person who looks at it. */
export const ready = (title: string) => `${title.replace(/[.?!…\s]+$/, '')} is ready. Does it look right?`;

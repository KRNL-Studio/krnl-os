/* historyWeb: what the History pages need from the browser. An export uploaded and imported as the
   signed-in person (idempotent and resumable: what the server holds is skipped, a batch past the end is
   told where to start, a changed conversation is reported), the counts the page resumes from, the map's
   decisions in one read, the limits, and what someone else gets. Clearing goes last, as it runs on: its
   batches are the scheduler's, so nothing is read after it. History's tables are not in lib.mjs's NAMES,
   so their ids are named by number. */

import { by, m, q, signIn } from './lib.mjs';

const AT = 1_770_000_000_000;
const msg = (role, text, at = AT) => ({ role, text, at });
const conversation = (over = {}) => ({
  source: 'claude.ai',
  id: 'w1',
  title: 'Deploy with DB_PASS=hunter2',
  startedAt: AT,
  from: 0,
  messages: [msg('user', 'Set DB_PASS=hunter2 and deploy'), msg('assistant', 'Deployed.', AT + 1)],
  ...over,
});
const ingest = (...sessions) => m('historyWeb:ingestMine', () => ({ sessions }));

export default [
  q('historyWeb:importedCounts', () => ({ source: 'claude.ai' })),
  q('historyWeb:mapItemsAll', () => ({})),

  // Imported with its secret taken out; again, nothing is added; more, from where the server stands.
  ingest(conversation()),
  ingest(conversation()),
  ingest(conversation({ from: 1, messages: [msg('assistant', 'Deployed.', AT + 1), msg('user', 'Thanks', AT + 2)] })),
  // Past the end, the client learns where to start; a changed answer is reported and left alone.
  ingest(conversation({ from: 9, messages: [msg('user', 'later')] })),
  ingest(conversation({ messages: [msg('user', 'Set DB_PASS=hunter2 and deploy'), msg('assistant', 'Something else.')] }), conversation({ id: 'w2', title: undefined, messages: [msg('user', 'A second one')] })),
  ingest(conversation({ id: 'x'.repeat(90), source: 'claude.ai/with-a-long-source-name', title: 't'.repeat(200), project: 'p'.repeat(70), messages: [] })),
  q('historyWeb:importedCounts', () => ({ source: 'claude.ai' })),
  q('historyWeb:importedCounts', () => ({ source: 'claude.ai/with-a-long-source-name' })),
  q('historyWeb:importedCounts', () => ({ source: 'chatgpt' })),
  q('history:list', () => ({ paginationOpts: { numItems: 10, cursor: null } })),
  q('historyWeb:mapItemsAll', () => ({})),

  // Refused: too many messages at once, a message over 1 MiB, and what the validator refuses.
  ingest(conversation({ id: 'w3', messages: Array.from({ length: 601 }, (_, i) => msg('user', `line ${i}`)) })),
  ingest(conversation({ id: 'w3', messages: [msg('user', 'x'.repeat(1024 * 1024 + 1))] })),
  ingest(conversation({ cwd: '/home/dev/billing' })),
  ingest(conversation({ messages: [{ role: 'system', text: 'no', at: AT }] })),
  m('historyWeb:ingestMine', () => ({})),
  q('historyWeb:importedCounts', () => ({})),
  q('historyWeb:mapItemsAll', () => ({ extra: 1 })),

  // Someone else imports into their own history only, and sees nothing of this one.
  signIn('cy'),
  by('cy', q('historyWeb:importedCounts', () => ({ source: 'claude.ai' }))),
  by('cy', q('historyWeb:mapItemsAll', () => ({}))),
  by('cy', ingest(conversation({ id: 'c-own' }))),
  by('cy', q('historyWeb:importedCounts', () => ({ source: 'claude.ai' }))),
  q('historyWeb:importedCounts', () => ({ source: 'claude.ai' })),

  // Cleared, last.
  m('history:clear', () => ({})),
];

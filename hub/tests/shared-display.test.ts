import { expect, test } from 'vitest';
import { foldIdle } from '../shared/agents';
import { checklistOf } from '../shared/checklist';
import { staleSince, statusSince, STALE_MS } from '../shared/issueView';
import { shownStatus } from '../shared/knowledgeStatus';
import { needsTerms, TERMS_VERSION } from '../shared/legal';

const DESCRIPTION = `Make long work visible.

**Done when:**
- A parent shows "3 of 7 done"
- Each \`Done when\` item can be ticked
  on its own
  - by a person or an agent

Notes after the list.`;

test('a "Done when" list is read from the description, nested items and wrapped lines too', () => {
  expect(checklistOf(DESCRIPTION)).toEqual([
    { text: 'A parent shows "3 of 7 done"', depth: 0 },
    { text: 'Each `Done when` item can be ticked on its own', depth: 0 },
    { text: 'by a person or an agent', depth: 1 },
  ]);
  expect(checklistOf('## Done when\n\n1. One\n2) Two\n- [x] Three')).toEqual([
    { text: 'One', depth: 0 },
    { text: 'Two', depth: 0 },
    { text: 'Three', depth: 0 },
  ]);
  expect(checklistOf('Nothing to tick here.\n- a bullet')).toEqual([]);
});

test('who is asked: nobody while the pages are off; then anyone without the current version', () => {
  expect(needsTerms(false, undefined)).toBe(false);
  expect(needsTerms(true, undefined)).toBe(true);
  expect(needsTerms(true, { version: TERMS_VERSION - 1 })).toBe(true);
  expect(needsTerms(true, { version: TERMS_VERSION })).toBe(false);
});

test('an approval past its review date shows as overdue', () => {
  expect(shownStatus({ status: 'approved', reviewDueAt: 10 }, 9)).toBe('approved');
  expect(shownStatus({ status: 'approved', reviewDueAt: 10 }, 10)).toBe('review_overdue');
  expect(shownStatus({ status: 'in_review', reviewDueAt: 10 }, 20)).toBe('in_review');
  expect(shownStatus({}, 20)).toBe('draft');
});

test('in progress work goes stale after the last activity or status change', () => {
  const issue = { _creationTime: 1, statusAt: 10, status: 'in_progress' };
  expect(statusSince(issue)).toBe(10);
  expect(staleSince(issue, 10 + STALE_MS)).toBeNull();
  expect(staleSince(issue, 11 + STALE_MS)).toBe(10);
  const busy = { ...issue, updatedAt: 30 };
  expect(staleSince(busy, 11 + STALE_MS)).toBeNull();
  expect(staleSince(busy, 31 + STALE_MS)).toBe(30);
});

test('a named agent stays active while its host is active or the agent is new', () => {
  const now = 9 * 24 * 60 * 60_000;
  const host = { member: { _id: 'host', _creationTime: 0 }, status: { lastSeen: now } };
  const codex = { member: { _id: 'codex', _creationTime: 0 } };
  const named = (id: string, hostId: string, made = 0) => ({
    member: { _id: id, _creationTime: made, agent: { hostId } },
  });
  const scout = named('scout', 'host');
  const echo = named('echo', 'codex');
  const fresh = named('fresh', 'codex', now);
  const { active, idle } = foldIdle([host, codex, scout, echo, fresh], now);
  expect(active).toEqual([host, scout, fresh]);
  expect(idle).toEqual([codex, echo]);
});

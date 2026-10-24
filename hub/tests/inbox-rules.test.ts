// The inbox rules that the server and the page share (shared/inbox.ts).
import { expect, test } from 'vitest';
import { formOf, isOlder, isSnoozed, lastActive, noticeKind, snoozeUntil, STALE_AFTER_MS } from '../shared/inbox';

const notice = { kind: 'mention' as const, title: 'x' };
const DAY = 24 * 60 * 60_000;

test('a response to a form is one whether it was written as form_response or, before that existed, as a comment', () => {
  expect(formOf({ kind: 'form_response', title: 'New response to Contact us' })).toBe('Contact us');
  const old = { kind: 'comment' as const, title: 'New response to Contact us', docId: 'page' as never };
  expect(formOf(old)).toBe('Contact us');
  expect(noticeKind(old)).toBe('form_response');
  // A comment on an issue is not one, even if the issue is called that.
  expect(formOf({ ...old, issueId: 'issue' as never })).toBeNull();
  expect(formOf({ kind: 'comment', title: 'New response to Contact us' })).toBeNull();
  expect(noticeKind({ kind: 'comment', title: 'LAU-1 Plan', docId: 'page' as never })).toBe('comment');
  expect(noticeKind(notice)).toBe('mention');
});

test('only a question goes stale, a week after it last had life, and a snooze that ran out counts as life', () => {
  const now = 100 * DAY;
  const question = { kind: 'question' as const, _creationTime: now - STALE_AFTER_MS - 1 };
  expect(isOlder(question, now)).toBe(true);
  expect(isOlder({ ...question, _creationTime: now - STALE_AFTER_MS + 1 }, now)).toBe(false);
  expect(isOlder({ ...question, kind: 'mention' }, now)).toBe(false);
  // Snoozed until yesterday, woken or not: it came back yesterday.
  expect(isOlder({ ...question, snoozedUntil: now - DAY }, now)).toBe(false);
  expect(isOlder({ ...question, returnedAt: now - DAY }, now)).toBe(false);
  expect(lastActive({ ...question, snoozedUntil: now - DAY }, now)).toBe(now - DAY);
  // A snooze still running is not life yet.
  expect(lastActive({ ...question, snoozedUntil: now + DAY }, now)).toBe(question._creationTime);
  expect(isSnoozed({ snoozedUntil: now + 1 }, now)).toBe(true);
  expect(isSnoozed({ snoozedUntil: now }, now)).toBe(false);
  expect(isSnoozed({}, now)).toBe(false);
});

test('a snooze lasts an hour, until eight tomorrow morning, or a week', () => {
  const from = new Date(2030, 2, 1, 21, 30);
  expect(snoozeUntil('hour', from)).toBe(new Date(2030, 2, 1, 22, 30).getTime());
  expect(snoozeUntil('tomorrow', from)).toBe(new Date(2030, 2, 2, 8, 0).getTime());
  // Late at night and early in the morning both mean the morning after.
  expect(snoozeUntil('tomorrow', new Date(2030, 2, 1, 1, 0))).toBe(new Date(2030, 2, 2, 8, 0).getTime());
  expect(snoozeUntil('week', from)).toBe(from.getTime() + 7 * DAY);
  expect(snoozeUntil('tomorrow', new Date(2030, 2, 31, 12))).toBe(new Date(2030, 3, 1, 8, 0).getTime());
});

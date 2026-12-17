import { describe, expect, test, vi } from 'vitest';
import {
  entryMatches,
  feedSummary,
  groupByDay,
  groupDeliveries,
  groupReleases,
  releaseFact,
  releaseState,
  releaseWaits,
  type Delivery,
  type Entry,
  type Release,
} from '../src/releases/model';
import { byWeek, weekLabel } from '../src/github/changelog';
import { managersLine, protection, statusGlyph } from '../src/productDocs/model';

const NOW = new Date(2026, 11, 5, 12).getTime(); // Saturday 5 December 2026, local time
const DAY = 86_400_000;

const release = (id: string, extra: Partial<Release> = {}) =>
  ({
    id,
    title: id,
    state: 'draft',
    revision: 1,
    approvedRevision: null,
    updatedAt: NOW,
    publishedAt: null,
    scheduledAt: null,
    ...extra,
  }) as Release;

const entry = (id: string, extra: Partial<Entry> = {}) =>
  ({ id, title: id, body: '', kind: 'feature', state: 'captured', sources: [], createdAt: NOW, occurredAt: NOW, ...extra }) as Entry;

const delivery = (id: string, state: Delivery['state'], updatedAt = NOW) => ({ id, state, updatedAt }) as Delivery;

describe('releases', () => {
  test('group by state in a fixed order, newest first, and leave empty groups out', () => {
    const groups = groupReleases([
      release('old draft', { updatedAt: NOW - DAY }),
      release('sent', { state: 'published', publishedAt: NOW }),
      release('new draft'),
      release('going', { state: 'publishing' }),
    ]);
    expect(groups.map((g) => g.label)).toEqual(['Drafts', 'On the way', 'Sent']);
    expect(groups[0].items.map((r) => r.id)).toEqual(['new draft', 'old draft']);
  });

  test('only an approved release waits, and only on a publisher', () => {
    expect(releaseWaits({ state: 'approved' }, 'publisher')).toBe(true);
    expect(releaseWaits({ state: 'approved' }, 'editor')).toBe(false);
    expect(releaseWaits({ state: 'draft' }, 'publisher')).toBe(false);
    expect(releaseWaits({ state: 'approved' }, undefined)).toBe(false);
  });

  test('a row states one fact', ({ onTestFinished }) => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(NOW);
    onTestFinished(() => { clock.mockRestore(); });
    expect(releaseFact(release('a', { revision: 3, approvedRevision: 2 }))).toBe('Edited after approval');
    expect(releaseFact(release('a', { state: 'published', publishedAt: NOW }))).toBe('Sent 5 Dec');
    expect(releaseFact(release('a', { state: 'scheduled', scheduledAt: NOW + DAY }))).toBe('Sends 6 Dec');
    expect(releaseFact(release('a', { state: 'published', publishedAt: new Date(2025, 11, 5).getTime() }))).toBe('Sent 5 Dec 2025');
    expect(releaseFact(release('a', { state: 'publishing' }))).toBe('Sending');
    expect(releaseFact(release('a', { revision: 4 }))).toBe('Revision 4');
  });

  test('the header word follows the state', () => {
    expect(releaseState(null, false)).toBe('New draft');
    expect(releaseState(release('a'), true)).toBe('Approved');
    expect(releaseState(release('a'), false)).toBe('Draft');
    expect(releaseState(release('a', { state: 'published' }), true)).toBe('Sent');
  });
});

describe('log', () => {
  test('the type filter honours is and is not, and text reads the title, the body and the author', () => {
    const e = entry('e', { title: 'Faster search', body: 'Indexes now', kind: 'improvement', author: { type: 'person', name: 'Asha' } });
    expect(entryMatches(e, [{ field: 'kind', op: 'is', values: ['improvement'] }])).toBe(true);
    expect(entryMatches(e, [{ field: 'kind', op: 'is not', values: ['improvement'] }])).toBe(false);
    expect(entryMatches(e, [{ field: 'title', op: 'contains', values: ['indexes'] }])).toBe(true);
    expect(entryMatches(e, [{ field: 'title', op: 'contains', values: ['asha'] }])).toBe(true);
    expect(entryMatches(e, [{ field: 'title', op: 'contains', values: ['billing'] }])).toBe(false);
    expect(entryMatches(e, [{ field: 'title', op: 'contains', values: ['  '] }])).toBe(true);
  });

  test('entries fall into day groups, newest first', () => {
    const groups = groupByDay(
      [entry('a', { occurredAt: NOW - DAY }), entry('b', { occurredAt: NOW }), entry('c', { occurredAt: NOW - 30 * DAY })],
      NOW,
    );
    expect(groups.map((g) => g.label)).toEqual(['Today', 'Yesterday', '5 November 2026']);
  });
});

test('deliveries put what needs a look first, and leave empty groups out', () => {
  const groups = groupDeliveries([
    delivery('ok', 'published'),
    delivery('late', 'needs_check', NOW - 1),
    delivery('bad', 'failed'),
  ]);
  expect(groups.map((g) => g.label)).toEqual(['Needs a look', 'Delivered']);
  expect(groups[0].items.map((d) => d.id)).toEqual(['bad', 'late']);
});

test('the GitHub dialog says what the repositories send in one line', () => {
  expect(feedSummary([], 'Acme')).toBe('No repository is connected to this project');
  expect(feedSummary([{ mode: 'off' }], 'Acme')).toBe('Nothing sent to Acme yet');
  expect(feedSummary([{ mode: 'pulls' }], 'Acme')).toBe('1 of 1 repository sends to Acme');
  expect(feedSummary([{ mode: 'pulls' }, { mode: 'off' }], 'Acme')).toBe('1 of 2 repositories send to Acme');
});

describe('changelog weeks', () => {
  test('weeks start on Monday and older ones name their Monday', () => {
    expect(weekLabel(NOW, NOW)).toBe('This week');
    expect(weekLabel(new Date(2026, 10, 30, 9).getTime(), NOW)).toBe('This week'); // Monday
    expect(weekLabel(new Date(2026, 10, 29, 9).getTime(), NOW)).toBe('Last week'); // Sunday before
    expect(weekLabel(new Date(2026, 10, 12).getTime(), NOW)).toBe('Week of 9 Nov');
    expect(weekLabel(new Date(2025, 10, 12).getTime(), NOW)).toBe('Week of 10 Nov 2025');
  });

  test('releases keep their order inside each week', () => {
    const groups = byWeek(
      [
        { id: 'a', publishedAt: NOW },
        { id: 'b', publishedAt: NOW - DAY },
        { id: 'c', publishedAt: NOW - 8 * DAY },
      ],
      NOW,
    );
    expect(groups.map((g) => [g.label, g.items.map((i) => i.id)])).toEqual([
      ['This week', ['a', 'b']],
      ['Last week', ['c']],
    ]);
  });
});

describe('product docs', () => {
  test('stale states map to issue glyphs', () => {
    expect(statusGlyph('open')).toBe('todo');
    expect(statusGlyph('in_progress')).toBe('in_progress');
    expect(statusGlyph('in_review')).toBe('in_review');
    expect(statusGlyph('something_new')).toBe('todo');
  });

  test('protection has a word and a sentence for each answer', () => {
    expect(protection(true)).toMatchObject({ key: 'on', word: 'Protected' });
    expect(protection(false)).toMatchObject({ key: 'off', word: 'Not protected' });
    expect(protection(null)).toMatchObject({ key: 'unknown' });
  });

  test('the managers line names up to three people', () => {
    expect(managersLine([])).toBe('An owner or admin can set them up');
    expect(managersLine(['A', 'B'])).toBe('An owner or admin can set them up: A, B');
    expect(managersLine(['A', 'B', 'C', 'D', 'E'])).toBe('An owner or admin can set them up: A, B, C and 2 more');
  });
});

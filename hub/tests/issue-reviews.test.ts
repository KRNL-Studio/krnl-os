// @vitest-environment happy-dom
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { expect, test, vi } from 'vitest';
import type { Id } from '../convex/_generated/dataModel';
import { IssueReviews } from '../src/issues/IssueReviews';

vi.mock('../src/backend/react', () => ({
  useMutation: () => vi.fn(),
  useQuery: () => ({
    canDecide: true,
    maxRounds: 2,
    extraRounds: 0,
    rounds: [{
      _id: 'review', round: 1, verdict: 'approve', reviewer: 'Lee', at: 1,
      findings: [{ text: 'Check the links' }, { text: 'Check the title', issueId: 'other', issueKey: 'KR-2' }],
    }],
  }),
}));

test('archiving a project hides Make an issue and keeps existing finding links', () => {
  const render = (projectArchived: boolean) => renderToStaticMarkup(createElement(MemoryRouter, null,
    createElement(IssueReviews, {
      issueId: 'issue' as Id<'issues'>, issuesPath: '/issues', recording: false, onRecording: vi.fn(), projectArchived,
    }),
  ));
  expect(render(false)).toContain('Make an issue');
  const archived = render(true);
  expect(archived).not.toContain('Make an issue');
  expect(archived).toContain('Check the links');
  expect(archived).toContain('href="/issues/other"');
});

import { expect, test } from 'vitest';
import { hitPreview } from '../src/knowledge/document';

test.each([
  ['Budget covers the survey.', 'Budget covers the survey.'],
  ['Launch is tomorrow.', 'Launch is tomorrow.'],
  ['Riverwatch\n\n  covers\tthe survey. ', 'Riverwatch covers the survey.'],
  ['Plan Plan for Q1', 'Plan Plan for Q1'],
  [undefined, ''],
])('the preview only tidies white space in %s', (snippet, expected) => {
  expect(hitPreview(snippet)).toBe(expected);
});

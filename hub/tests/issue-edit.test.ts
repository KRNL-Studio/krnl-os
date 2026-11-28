import { expect, test } from 'vitest';
import { normaliseLabels, titleToSave, withLabel } from '../src/issues/edit';

test('labels are kept as the server keeps them: trimmed, lower case, each once', () => {
  expect(normaliseLabels(['  Launch Week ', 'seo', 'SEO', '', '  '])).toEqual(['launch week', 'seo']);
});

test('adding a label already on the issue, in any capitals, changes nothing', () => {
  // The issue page showed it twice until the server answered, and React warned of two children with one key.
  expect(withLabel(['launch week'], 'Launch Week ')).toBeNull();
  expect(withLabel(['seo'], '   ')).toBeNull();
  expect(withLabel(['seo'], ' Launch Week')).toEqual(['seo', 'launch week']);
});

test('a title left blank or unchanged saves nothing, and a changed one is saved trimmed', () => {
  expect(titleToSave('', 'Write the launch checklist')).toBeNull();
  expect(titleToSave('   ', 'Write the launch checklist')).toBeNull();
  expect(titleToSave(' Write the launch checklist ', 'Write the launch checklist')).toBeNull();
  expect(titleToSave('  Write the launch plan ', 'Write the launch checklist')).toBe('Write the launch plan');
});

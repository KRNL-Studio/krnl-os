import { expect, test } from 'vitest';
import { groupId, groupKey, groupLabel, type Property } from '../../shared/databases';

const status: Property = {
  id: 'status',
  name: 'Status',
  type: 'status',
  settings: { options: [{ id: 'new', name: 'New', color: 'blue' }] },
};

test('a group key cuts text to 200 characters, and a list cuts each text, so a row and its chip agree', () => {
  const long = 'a'.repeat(1000);
  expect(groupKey(long)).toBe('a'.repeat(200));
  expect(groupId(long)).toBe(groupId('a'.repeat(200)));
  expect(groupKey(['é'.repeat(300), 'short'])).toEqual(['é'.repeat(200), 'short']);
  expect(groupKey(null)).toBeNull();
  expect(groupKey(undefined)).toBeNull();
  expect(groupId(undefined)).toBe('null');
});

test('a select group names its option, and an option the property no longer has is an unknown option', () => {
  expect(groupLabel('new', status)).toBe('New');
  expect(groupLabel('removed', status)).toBe('Unknown option');
  expect(groupLabel(null, status)).toBe('');
  const tags: Property = {
    id: 'tags',
    name: 'Tags',
    type: 'multi_select',
    settings: { options: [{ id: 'ops', name: 'Ops', color: 'green' }] },
  };
  expect(groupLabel(['ops', 'gone'], tags)).toBe('Ops, Unknown option');
});

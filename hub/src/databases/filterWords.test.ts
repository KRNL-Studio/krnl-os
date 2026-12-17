import { expect, test } from 'vitest';
import type { Property } from '../../shared/databases';
import { chipParts, labelFor } from './filterWords';

const status: Property = {
  id: 'status',
  name: 'Status',
  type: 'status',
  settings: { options: [{ id: 'sent', name: 'Sent', color: '#0f7a57' }] },
};
const owner: Property = { id: 'owner', name: 'Owner', type: 'person' };
const due: Property = { id: 'due', name: 'Due', type: 'date' };
const count: Property = { id: 'count', name: 'Count', type: 'number' };
const members = [{ id: 'u1', name: 'Asha' }];

test('a chip names options and people, never their ids', () => {
  expect(chipParts({ propertyId: 'status', op: 'equals', value: 'sent' }, status, members)).toEqual({
    op: 'is',
    values: ['Sent'],
  });
  expect(chipParts({ propertyId: 'owner', op: 'any_of', value: ['u1', 'gone'] }, owner, members)).toEqual({
    op: 'is any of',
    values: ['Asha', 'gone'],
  });
});

test('a rule with no value gives its last words to the value segment', () => {
  expect(chipParts({ propertyId: 'due', op: 'before_today' }, due, members)).toEqual({
    op: 'is',
    values: ['before today'],
  });
  expect(chipParts({ propertyId: 'due', op: 'not_empty' }, due, members)).toEqual({
    op: 'is not',
    values: ['empty'],
  });
});

test('relative dates read in days, and dates and numbers keep their own wording', () => {
  expect(chipParts({ propertyId: 'due', op: 'within_past', value: 7 }, due, members)).toEqual({
    op: 'is within past',
    values: ['7 days'],
  });
  expect(chipParts({ propertyId: 'due', op: 'gte', value: { start: '2026-12-01T00:00:00Z' } }, due, members)).toEqual({
    op: 'is on or after',
    values: ['1 Dec 2026'],
  });
  expect(labelFor('gt', 'number')).toBe('is greater than');
  expect(labelFor('lte', 'number')).toBe('is at most');
});

test('a rule on a deleted property still makes a chip', () => {
  expect(chipParts({ propertyId: 'gone', op: 'equals', value: 'x' }, undefined, members)).toEqual({
    op: 'is',
    values: [],
  });
  expect(chipParts({ propertyId: 'count', op: 'empty' }, count, members).values).toEqual(['empty']);
});

import { expect, test } from 'vitest';
import type { Property } from '../../shared/databases';
import { canSave, formulaProblem, freeName, missingChoice, nameProblem } from './propertyChecks';

const properties: Property[] = [
  { id: 'title', name: 'Name', type: 'title' },
  { id: 'p_points', name: 'Points', type: 'number' },
  { id: 'p_link', name: 'Project', type: 'relation', settings: { relation: { databaseId: 'db2' } } },
  { id: 'p_new', name: 'New property', type: 'text' },
  { id: 'p_new2', name: 'new property 2', type: 'text' },
];
const formula = (expression: string, extra: Partial<Property> = {}): Property => ({
  id: 'p_f',
  name: 'Total',
  type: 'formula',
  settings: { formula: { expression, resultType: 'number' } },
  ...extra,
});

test('a default name skips the names taken, ignoring case', () => {
  expect(freeName('Score', properties)).toBe('Score');
  expect(freeName('New property', properties)).toBe('New property 3');
});

test('a name is refused when empty or when another property has it in any case', () => {
  expect(nameProblem({ id: 'x', name: '  ', type: 'text' }, properties)).toBe('Give the property a name.');
  expect(nameProblem({ id: 'x', name: 'POINTS', type: 'text' }, properties)).toContain('“Points”');
  // A property keeps its own name when edited.
  expect(nameProblem(properties[1], properties)).toBeUndefined();
  // A new name may not be another property's ID, as the server refuses it.
  expect(nameProblem({ id: 'x', name: 'title', type: 'text' }, properties)).toBe(
    '“title” is the ID of the property Name. Choose a different name.',
  );
});

test('a formula is refused when it does not parse or names a missing property', () => {
  expect(formulaProblem(formula(''), properties)).toBeUndefined();
  expect(formulaProblem(formula('prop("Points") * 2'), properties)).toBeUndefined();
  expect(formulaProblem(formula('prop("Nope") * 2'), properties)).toBe('No property is called “Nope”.');
  expect(formulaProblem(formula('prop("Points") *'), properties)).toBeTruthy();
  expect(formulaProblem(formula('prop("Total") + 1'), properties)).toBe('A formula cannot use its own value.');
  // A name bound to a property's id still counts, as the server reads bindings.
  const bound = formula('prop("Old")');
  bound.settings!.formula!.bindings = { Old: 'p_points' };
  expect(formulaProblem(bound, properties)).toBeUndefined();
});

test('Add is allowed only once the server would accept the property', () => {
  expect(canSave(formula(''), properties)).toBe(false);
  expect(canSave(formula('prop("Nope")'), properties)).toBe(false);
  expect(canSave(formula('prop("Points") + 1'), properties)).toBe(true);
  expect(canSave({ id: 'r', name: 'Link', type: 'relation' }, properties)).toBe(false);
  expect(
    canSave({ id: 'r', name: 'Link', type: 'relation', settings: { relation: { databaseId: '' } } }, properties),
  ).toBe(false);
  expect(
    canSave({ id: 'r', name: 'Link', type: 'relation', settings: { relation: { databaseId: 'db2' } } }, properties),
  ).toBe(true);
  expect(
    canSave(
      { id: 'u', name: 'Count', type: 'rollup', settings: { rollup: { relationId: '', operation: 'count' } } },
      properties,
    ),
  ).toBe(false);
  expect(
    canSave(
      { id: 'u', name: 'Count', type: 'rollup', settings: { rollup: { relationId: 'p_link', operation: 'count' } } },
      properties,
    ),
  ).toBe(true);
  expect(canSave({ id: 'x', name: 'Points', type: 'text' }, properties)).toBe(false);
});

test('a relation or rollup with nothing chosen says what to choose', () => {
  expect(missingChoice({ id: 'r', name: 'Link', type: 'relation' }, properties)).toBe('Choose a database');
  expect(
    missingChoice(
      { id: 'r', name: 'Link', type: 'relation', settings: { relation: { databaseId: 'db2' } } },
      properties,
    ),
  ).toBeUndefined();
  const rollup = (relationId: string): Property => ({
    id: 'u',
    name: 'Count',
    type: 'rollup',
    settings: { rollup: { relationId, operation: 'count' } },
  });
  expect(missingChoice(rollup(''), properties)).toBe('Choose a relation');
  expect(missingChoice(rollup('p_link'), properties)).toBeUndefined();
  const noRelation = properties.filter((p) => p.type !== 'relation');
  expect(missingChoice(rollup(''), noRelation)).toBe('Add a relation property first');
  expect(missingChoice({ id: 't', name: 'Notes', type: 'text' }, properties)).toBeUndefined();
});

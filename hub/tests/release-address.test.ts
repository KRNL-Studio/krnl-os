import { expect, test } from 'vitest';
import { changelogAddress, validAddress } from '../src/releases/model';

test.each([
  ['Launch', 'launch'],
  ['Cube Arena', 'cube-arena'],
  ['  Mobile app (iOS)  ', 'mobile-app-ios'],
  ['Q4 -- Plans!!', 'q4-plans'],
  ['Écran', 'ecran'],
  ['', ''],
  ['A', ''],
  ['日本語', ''],
])('a project called %j suggests the address %j', (name, address) => {
  expect(changelogAddress(name)).toBe(address);
});

test('a long name is cut to 70 characters and never ends in a hyphen', () => {
  const address = changelogAddress(`${'a'.repeat(69)} bcd`);
  expect(address).toBe('a'.repeat(69));
  expect(address.length).toBeLessThanOrEqual(70);
  expect(changelogAddress('x'.repeat(200))).toHaveLength(70);
});

test('every address the name suggests is one the dialog accepts, and an empty one is not', () => {
  for (const name of ['Launch', 'Cube Arena', 'Mobile app (iOS)', 'x'.repeat(200)]) expect(validAddress(changelogAddress(name))).toBe(true);
  expect(validAddress('')).toBe(false);
});

test.each([
  ['ab', true],
  ['a-b', true],
  ['launch-2', true],
  ['0day', true],
  ['a'.repeat(71), true],
  ['a'.repeat(72), false],
  ['a', false],
  ['-ab', false],
  ['Launch', false],
  ['la unch', false],
  ['launch/2', false],
  ['launch.', false],
  ['lau\nnch', false],
])('the address %j is valid: %s', (address, valid) => {
  expect(validAddress(address)).toBe(valid);
});

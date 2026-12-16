// F45: email and phone cells link to the system's mail and phone apps. The desktop window hands those links over on
// a click (krnl-desktop navigation.rs); here, what each cell links to.
import { expect, test } from 'vitest';
import { cellHref } from '../src/databases/cellHref';

test('email and phone cells link to mailto: and tel:, and a phone number loses its spaces', () => {
  expect(cellHref('email', 'lead@acme.test')).toBe('mailto:lead@acme.test');
  expect(cellHref('email', ' lead@acme.test ')).toBe('mailto:lead@acme.test');
  expect(cellHref('phone', '+44 20 7946 0958')).toBe('tel:+442079460958');
  expect(cellHref('phone', '(020) 7946-0958')).toBe('tel:(020)7946-0958');
  expect(cellHref('url', 'https://acme.test/a')).toBe('https://acme.test/a');
});

test('empty values and other types link nowhere', () => {
  for (const [type, value] of [
    ['email', ''],
    ['phone', '   '],
    ['email', undefined],
    ['phone', 12],
    ['text', 'lead@acme.test'],
  ] as const)
    expect(cellHref(type, value)).toBeUndefined();
});

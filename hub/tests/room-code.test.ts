// Room codes (KOB-23): one normaliser for the page and the server, and the safe invite defaults.
import { expect, test } from 'vitest';
import { ROOM_CODE_LENGTH, displayRoomCode, normaliseRoomCode } from '../shared/roomCode';
import { INVITE_DEFAULTS, INVITE_EXPIRY, INVITE_USES, PRESETS, presetOf } from '../src/shell/access';

test.each([
  ['as shown, with its dash', 'K7MQ-2X9D'],
  ['lower case', 'k7mq-2x9d'],
  ['without the dash', 'K7MQ2X9D'],
  ['with spaces around it', '  K7MQ-2X9D  '],
  ['with a line break from a chat', 'K7MQ-2X9D\n'],
  ['with a space instead of the dash', 'K7MQ 2X9D'],
  ['with spaces around the dash', 'K7MQ - 2X9D'],
  ['with a non-breaking hyphen', 'K7MQ‑2X9D'],
  ['with an en dash', 'K7MQ–2X9D'],
  ['with an em dash', 'K7MQ—2X9D'],
  ['with a non-breaking space', 'K7MQ 2X9D'],
  ['with a zero-width space from a copy', 'K7MQ​-2X9D'],
])('a code %s is the stored code', (_name, pasted) => {
  expect(normaliseRoomCode(pasted)).toBe('K7MQ2X9D');
});

test('normalising twice changes nothing', () => {
  const once = normaliseRoomCode(' k7mq-2x9d ');
  expect(normaliseRoomCode(once)).toBe(once);
});

test('the shown form of a code normalises back to the stored code', () => {
  const stored = 'ABCDEFGH';
  expect(stored).toHaveLength(ROOM_CODE_LENGTH);
  expect(displayRoomCode(stored)).toBe('ABCD-EFGH');
  expect(normaliseRoomCode(displayRoomCode(stored))).toBe(stored);
});

test('something that is not a code does not become one', () => {
  expect(normaliseRoomCode('')).toBe('');
  expect(normaliseRoomCode(' - - ')).toBe('');
  expect(normaliseRoomCode('K7MQ-2X9')).toHaveLength(ROOM_CODE_LENGTH - 1);
});

test('a new invite starts as Once, Can comment, In a day', () => {
  const label = (options: { value: string; label: string }[], value: string) => options.find((o) => o.value === value)?.label;
  expect(label(INVITE_USES, INVITE_DEFAULTS.uses)).toBe('Once');
  expect(label(INVITE_EXPIRY, INVITE_DEFAULTS.days)).toBe('In a day');
  expect(PRESETS.find((p) => p.key === presetOf(INVITE_DEFAULTS.perms))?.label).toBe('Can comment');
});

test('no default is the widest choice on offer', () => {
  // The unlimited, never-expiring, full-access code is the one that makes a leak costly.
  expect(INVITE_DEFAULTS.uses).not.toBe('0');
  expect(INVITE_DEFAULTS.days).not.toBe('0');
  expect(presetOf(INVITE_DEFAULTS.perms)).not.toBe('full');
});

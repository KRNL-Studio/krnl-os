// Mentions in a chat draft: who a typed "@Name" addresses, and that it stays that way as the draft changes.
import { expect, test } from 'vitest';
import { decodeMentions, encodeMentions, shiftMentions, type Mention } from '../src/chat/mentionText';

const ALEX = 'alexid00000000000001';
const SAM_A = 'samaaa0000000000001';
const SAM_B = 'sambbb0000000000002';

test('typing on past a picked name does not address the picked person', () => {
  // "@Alex " was picked; the person then types "andra" after it, making "@Alexandra".
  const before = '@Alex ';
  const after = '@Alexandra ';
  const mentions = shiftMentions([{ id: ALEX, name: 'Alex', start: 0, end: 5 }], before, after);
  expect(encodeMentions(after, mentions)).toBe('@Alexandra ');
});

test('a picked name addresses its person when it stands alone', () => {
  const text = 'Hi @Alex ';
  expect(encodeMentions(text, [{ id: ALEX, name: 'Alex', start: 3, end: 8 }])).toBe(`Hi <@${ALEX}> `);
});

test('two people with the same name stay two people', () => {
  const text = '@Sam @Sam ';
  const mentions: Mention[] = [
    { id: SAM_A, name: 'Sam', start: 0, end: 4 },
    { id: SAM_B, name: 'Sam', start: 5, end: 9 },
  ];
  expect(encodeMentions(text, mentions).trim()).toBe(`<@${SAM_A}> <@${SAM_B}>`);
});

test('a mention moves with the text before it', () => {
  const before = 'hi @Sam ';
  const after = 'Oh hi @Sam ';
  const mentions = shiftMentions([{ id: SAM_A, name: 'Sam', start: 3, end: 7 }], before, after);
  expect(encodeMentions(after, mentions)).toBe(`Oh hi <@${SAM_A}> `);
});

test('editing inside a picked name drops the mention', () => {
  const before = 'hi @Sam ';
  const after = 'hi @Sxm ';
  expect(shiftMentions([{ id: SAM_A, name: 'Sam', start: 3, end: 7 }], before, after)).toEqual([]);
  expect(encodeMentions(after, [])).toBe('hi @Sxm ');
});

test('a stored body round-trips through the editor', () => {
  const names = { [ALEX]: 'Alex', [SAM_A]: 'Sam' };
  const body = `<@${ALEX}> and <@${SAM_A}> please`;
  const { text, mentions } = decodeMentions(body, names);
  expect(text).toBe('@Alex and @Sam please');
  expect(encodeMentions(text, mentions)).toBe(body);
});

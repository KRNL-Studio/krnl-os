import { describe, expect, it, vi } from 'vitest';

vi.mock('../src/backend/react', () => ({ useMutation: () => vi.fn(), useQuery: () => undefined }));
vi.mock('../src/lib/reportError', () => ({ reportClientError: vi.fn() }));

const { headline, ready, spoken, subjectOf, toRun, yesNo } = await import('../src/inbox/words');
const { handoffLine } = await import('../src/inbox/model');

describe('a headline', () => {
  it('is the whole of a short message, without its marks', () => {
    expect(headline('Is **the talk** still on [Friday](https://a.b)?')).toEqual({ head: 'Is the talk still on Friday?', rest: '' });
  });
  it('is the first line, with the rest under it as it was written', () => {
    expect(headline('Two rooms are free.\n\n- One\n- Two')).toEqual({ head: 'Two rooms are free.', rest: '- One\n- Two' });
  });
  it('is the first sentence of a long line', () => {
    const more = 'The big one has no stage, so we would have to build it on the day before, with the hall already open to visitors.';
    expect(headline(`Two rooms are free on Friday. ${more}`)).toEqual({ head: 'Two rooms are free on Friday.', rest: more });
  });
  it('is cut at a word when even that is too long, and then says it all again below', () => {
    const long = 'word '.repeat(60).trim();
    const { head, rest } = headline(long);
    expect(head).toMatch(/^(word )+word…$/);
    expect(head.length).toBeLessThanOrEqual(111);
    expect(rest).toBe(long);
  });
});

describe('what a person said', () => {
  it('reads without my name, as a sentence, and with the names of AIs', () => {
    expect(spoken('@Sam Lee shall we take the big room?', 'Sam Lee')).toBe('Shall we take the big room?');
    expect(spoken('iPads are here', 'Sam Lee')).toBe('iPads are here');
    expect(spoken('@Sam Lee ask claude-code@rog first', 'Sam Lee')).toBe('Ask Claude Code first');
  });
  it('can be answered with Yes or No only when that answers it', () => {
    expect(yesNo('Is the talk still on Friday?')).toBe(true);
    expect(yesNo('The hall is free. Shall we take it?')).toBe(true);
    expect(yesNo('Shall we take the big room, or the small one?')).toBe(false);
    expect(yesNo('When do the doors open?')).toBe(false);
    expect(yesNo('Is it on? Tell me by six.')).toBe(false);
  });
  it('is what a notice is about, and the app only fills in where nobody spoke', () => {
    const of = (n: object, name = 'Iris') => subjectOf({ n: { title: 'LAU-4 Taste the menus', ...n }, actor: { name, kind: 'human' } } as never, 'Sam Lee');
    expect(of({ kind: 'comment', preview: 'The second has nuts in it.' })).toEqual({ text: 'The second has nuts in it.', said: true });
    expect(of({ kind: 'comment', preview: 'Claude via Iris: Both can be made.', mcpClient: 'Claude', mcpVia: 'Iris' })).toEqual({ text: 'Both can be made.', said: true });
    expect(of({ kind: 'assigned' })).toEqual({ text: 'Taste the menus', said: false });
    expect(of({ kind: 'comment', preview: 'codex@rog marked it done' })).toEqual({ text: 'Taste the menus', said: false, note: 'Codex marked it done' });
  });
  it('gives an AI the work and not who gave it', () => {
    expect(toRun({ agent: 'codex@rog', prompt: 'Iris assigned you LAU-10: Test the wifi' })).toEqual({ text: 'Test the wifi', issue: 'LAU-10' });
    expect(toRun({ agent: 'codex@rog', prompt: '/new Sum it up' })).toEqual({ text: 'Sum it up' });
  });
});

it('says who left a hand-off, who it is for and who has it', () => {
  const note = { writtenBy: 'claude-code@rog', to: 'person' };
  expect(handoffLine(note as never)).toBe('Claude Code left this for you');
  expect(handoffLine({ ...note, to: 'any' } as never)).toBe('Claude Code left this for any AI');
  expect(handoffLine({ ...note, takenBy: 'codex@rog' } as never)).toBe('Claude Code left this, and Codex picked it up');
});

it('asks about finished work by its title', () => {
  expect(ready('Sharper pictures.')).toBe('Sharper pictures is ready. Does it look right?');
});

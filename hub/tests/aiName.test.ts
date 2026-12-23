import { describe, expect, it } from 'vitest';
import { aiName, aiNameOn, aiNames } from '../src/lib/aiName';

describe('what an AI is called', () => {
  it.each([
    ['claude-code@rog', 'Claude Code', 'Claude Code on rog'],
    ['codex@atelier-52c6f4', 'Codex', 'Codex on atelier-52c6f4'],
    ['Claude-Code@MacBook_Air', 'Claude Code', 'Claude Code on MacBook_Air'],
    ['agent@rog', 'AI', 'AI on rog'],
    ['claude-code@rog#7f3a', 'Claude Code', 'Claude Code on rog'],
  ])('%s', (name, short, long) => {
    expect(aiName(name)).toBe(short);
    expect(aiNameOn(name)).toBe(long);
  });

  it('reads the names in a line the core wrote', () => {
    expect(aiName('codex@rog finished Export pictures')).toBe('Codex finished Export pictures');
    expect(aiName('Sam asked codex@rog and claude-code@rog.')).toBe('Sam asked Codex and Claude Code.');
    expect(aiName('@claude-code@rog mentioned you')).toBe('@Claude Code mentioned you');
  });

  it.each(['Codex', 'Scout', 'Sam Lee', 'claude@example.com', 'mail codex@example.co.uk today', 'my-claude@rog', 'sam.claude@rog', 'scout@rog', 'claude-code@'])(
    'leaves %s alone',
    (words) => {
      expect(aiName(words)).toBe(words);
      expect(aiNameOn(words)).toBe(words);
    },
  );

  it('gives the device in a menu only to a tool that is there twice', () => {
    const names = ['Sam Lee', 'codex@rog', 'claude-code@rog', 'claude-code@studio'];
    expect(names.map(aiNames(names))).toEqual(['Sam Lee', 'Codex', 'Claude Code on rog', 'Claude Code on studio']);
  });
});

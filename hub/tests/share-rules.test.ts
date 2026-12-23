// The Share window (src/share/levels.ts): what someone loses before a level goes down, and what a typed name means.
import { describe, expect, test } from 'vitest';
import { loss, meant, stopLoss, whom } from '../src/share/levels';
import { isLongName, projectNow } from '../src/pages/projectNow';

describe('what a person loses', () => {
  test('nothing when a level goes up or stays', () => {
    expect(loss('Sam', 'view', 'edit')).toBeNull();
    expect(loss('Sam', 'none', 'view')).toBeNull();
    expect(loss('Sam', 'comment', 'comment')).toBeNull();
  });

  test('going down says what is lost, and agents only when they could start them', () => {
    expect(loss('Sam', 'edit', 'comment')).toMatch(
      /^Sam will still be able to post in chat and comment, but not make or change/,
    );
    expect(loss('Sam', 'comment', 'view')).toMatch(/not post, comment or review\.$/);
    expect(loss('Sam', 'edit', 'view')).not.toMatch(/agents/);
    expect(loss('Sam', 'edit', 'view', 'start')).toMatch(/They will not be able to start agents either\.$/);
    expect(loss('Sam', 'edit', 'comment', 'start')).not.toMatch(/agents/);
  });

  test('a mix of levels says it becomes one', () => {
    expect(loss('Sam', 'custom', 'view')).toMatch(/This sets all four to view\.$/);
  });

  test('a guest may lose the workspace too, a member does not', () => {
    expect(stopLoss(true)).toMatch(/they leave the workspace/);
    expect(stopLoss(false)).toMatch(/stay in the workspace/);
  });
});

describe('who was meant', () => {
  const sam = { name: 'Sam Ito', email: 'sam@example.com' };
  const samira = { name: 'Samira Khan', email: 'samira@example.com' };
  const ana = { name: 'Ana Ito', email: 'ana@example.com' };
  const known = [sam, samira, ana];

  test('a few letters find the start of any name or of an address', () => {
    expect(meant('sam', known)).toEqual([sam, samira]);
    expect(meant('ito', known)).toEqual([sam, ana]);
    expect(meant('ana@', known)).toEqual([ana]);
    expect(meant('  ', known)).toEqual([]);
    expect(meant('a', Array(9).fill(ana))).toHaveLength(4);
  });

  test('an address is taken as it is, and one clear name becomes its address', () => {
    expect(whom(' new@example.com ', known, [])).toEqual({ email: 'new@example.com' });
    expect(whom('ana', known, [])).toEqual({ email: 'ana@example.com' });
    expect(whom('sam ito', known, [])).toEqual({ email: 'sam@example.com' });
  });

  test('anything else says what to do', () => {
    const problem = (typed: string, here: { name: string }[] = []) =>
      (whom(typed, known, here) as { problem: string }).problem;
    expect(problem('')).toBe('Type a name or an email address.');
    expect(problem('sam')).toMatch(/^More than one person/);
    expect(problem('Lee', [{ name: 'Lee' }])).toBe('Lee already has this project.');
    expect(problem('Nobody')).toMatch(/Type their email address to invite them\.$/);
  });
});

describe('the line on a project’s poster', () => {
  const active = { status: 'active' as const, working: [], open: 0 };
  test('says who is working first, then what is open', () => {
    expect(projectNow({ ...active, working: ['Claude'], open: 4 })).toBe('Claude is working');
    expect(projectNow({ ...active, working: ['Claude', 'Codex'] })).toBe('Claude and Codex are working');
    expect(projectNow({ ...active, working: ['A', 'B', 'C'] })).toBe('3 AIs are working');
    expect(projectNow({ ...active, open: 4 })).toBe('4 open');
    expect(projectNow({ ...active, open: 100 })).toBe('99+ open');
    expect(projectNow(active)).toBe('Nothing open');
  });

  test('says nothing it does not know, or may not tell', () => {
    expect(projectNow({ status: 'active' })).toBeUndefined();
    expect(projectNow({ status: 'active', working: [] })).toBeUndefined();
    expect(projectNow({ ...active, open: null })).toBe('');
  });

  test('a project that is over says so, unless something is still working in it', () => {
    expect(projectNow({ ...active, status: 'archived', working: ['Claude'] })).toBe('Archived');
    expect(projectNow({ ...active, status: 'paused', open: 4 })).toBe('Paused');
    expect(projectNow({ ...active, status: 'done', working: ['Claude'] })).toBe('Claude is working');
  });

  test('a name is set smaller when one of its words would break', () => {
    expect(['Personal', 'KRNL Studio', 'Cube Arena'].filter(isLongName)).toEqual([]);
    expect(['ResumeGuru', 'CareerBubble', 'ROG Coordination'].filter(isLongName)).toHaveLength(3);
  });
});

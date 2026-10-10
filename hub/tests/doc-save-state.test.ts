import { describe, expect, it } from 'vitest';
import { normalizeTitle, serverTitleChange, untilSaved } from '../src/docs/saveState';

describe('page title sync (DOC-22)', () => {
  it('treats a blank title as Untitled', () => {
    expect(normalizeTitle('  ')).toBe('Untitled');
    expect(normalizeTitle(' Plan ')).toBe('Plan');
  });

  it('does nothing when the server title did not change', () => {
    expect(serverTitleChange('Typing', 'Plan', 'Plan')).toBe('same');
  });

  it('treats the echo of its own save as nothing new', () => {
    expect(serverTitleChange('Launch plan', 'Plan', 'Launch plan')).toBe('echo');
  });

  it('follows a remote rename while the field is clean', () => {
    expect(serverTitleChange('Plan', 'Plan', 'Launch plan')).toBe('take');
    expect(serverTitleChange('', 'Untitled', 'Launch plan')).toBe('take');
  });

  it('keeps another editor’s change out of an unsaved title and offers it instead', () => {
    expect(serverTitleChange('Typing a new title', 'Plan', 'Launch plan')).toBe('offer');
  });
});

describe('archiving waits for edits (DOC-1)', () => {
  it('resolves at once when nothing is pending', async () => {
    await expect(untilSaved(() => false)).resolves.toBeUndefined();
  });

  it('resolves once the pending edits are acknowledged', async () => {
    let pending = true;
    setTimeout(() => (pending = false), 30);
    await expect(untilSaved(() => pending, 2_000, 5)).resolves.toBeUndefined();
  });

  it('refuses to report saved while edits are still unacknowledged', async () => {
    await expect(untilSaved(() => true, 40, 5)).rejects.toThrow('Some edits have not saved yet');
  });
});

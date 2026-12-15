// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest';
import {
  acknowledgeTitle,
  blurSavesTitle,
  clearBackup,
  normalizeTitle,
  readBackup,
  retryDelay,
  saveStatus,
  serverTitleChange,
  untilSaved,
  writeBackup,
} from '../src/docs/saveState';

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

describe('saving the title while the reader types (KOB-38)', () => {
  it('recognises the echo of an earlier save that arrives after later typing', () => {
    // "Lau" and "Launch" are in flight; the server shows "Lau" first.
    expect(acknowledgeTitle(['Lau', 'Launch'], 'Lau')).toEqual(['Launch']);
    expect(acknowledgeTitle(['Lau', 'Launch'], 'Launch')).toEqual([]);
  });

  it('counts a skipped echo as acknowledged, since writes arrive in order', () => {
    expect(acknowledgeTitle(['Lau', 'Launch', 'Launch plan'], 'Launch')).toEqual(['Launch plan']);
  });

  it('does not take someone else’s rename for one of its own saves', () => {
    expect(acknowledgeTitle(['Lau'], 'Roadmap')).toBeNull();
    expect(acknowledgeTitle([], 'Lau')).toBeNull();
  });

  it('matches a blank title as Untitled, the way the server stores it', () => {
    expect(acknowledgeTitle(['Untitled'], 'Untitled')).toEqual([]);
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

describe('typing that has not saved', () => {
  const now = 1_000_000;

  it('says nothing while saved or for a moment after typing', () => {
    expect(saveStatus({ pendingSince: null, failed: false, online: true, now })).toBe('saved');
    expect(saveStatus({ pendingSince: now - 200, failed: false, online: true, now })).toBe('saved');
    expect(saveStatus({ pendingSince: now - 2_000, failed: false, online: true, now })).toBe('saving');
  });

  it('says when a send failed, stalled or the browser is offline', () => {
    expect(saveStatus({ pendingSince: now - 100, failed: true, online: true, now })).toBe('retrying');
    expect(saveStatus({ pendingSince: now - 6_000, failed: false, online: true, now })).toBe('retrying');
    expect(saveStatus({ pendingSince: now - 100, failed: true, online: false, now })).toBe('offline');
  });

  it('backs off between resends, up to 30 seconds', () => {
    expect([0, 1, 2, 3, 10].map(retryDelay)).toEqual([1_000, 2_000, 4_000, 8_000, 30_000]);
  });
});

describe('unsaved typing kept on this device', () => {
  const memory = () => {
    const items = new Map<string, string>();
    return {
      getItem: (key: string) => items.get(key) ?? null,
      setItem: (key: string, value: string) => void items.set(key, value),
      removeItem: (key: string) => void items.delete(key),
      items,
    };
  };
  const typed = [{ id: 'a', type: 'paragraph', content: 'Typed offline' }];
  const saved = [{ id: 'a', type: 'paragraph', content: 'Before' }];

  it('offers typing back after a reload when the page does not have it', () => {
    const storage = memory();
    writeBackup('doc1', typed, 'local', 10, storage);
    expect(readBackup('doc1', saved, 'local', 20, storage)).toEqual({ blocks: typed, savedAt: 10 });
    expect(readBackup('doc2', saved, 'local', 20, storage)).toBeNull();
  });

  it('drops a copy the page already has, a stale one, or an unreadable one', () => {
    const storage = memory();
    writeBackup('doc1', typed, 'local', 10, storage);
    expect(readBackup('doc1', typed, 'local', 20, storage)).toBeNull();
    expect(storage.items.size).toBe(0);
    writeBackup('doc1', typed, 'local', 10, storage);
    expect(readBackup('doc1', saved, 'local', 10 + 31 * 24 * 60 * 60 * 1000, storage)).toBeNull();
    storage.setItem('atlas.unsaved.doc1', '{not json');
    expect(readBackup('doc1', saved, 'local', 20, storage)).toBeNull();
    expect(storage.items.size).toBe(0);
  });

  it('survives storage that refuses writes', () => {
    const full = {
      ...memory(),
      setItem: () => {
        throw new Error('QuotaExceededError');
      },
    };
    expect(writeBackup('doc1', typed, 'local', 10, full)).toBe(false);
    expect(() => clearBackup('doc1', 'local', full)).not.toThrow();
  });
});

describe('leaving the title field', () => {
  it('saves when the reader goes anywhere but "Use new title"', () => {
    const banner = document.createElement('div');
    banner.innerHTML = '<button data-take-title=""><span>Use new title</span></button><button>Keep mine</button>';
    const [take, keep] = banner.querySelectorAll('button');
    expect(blurSavesTitle(null)).toBe(true);
    expect(blurSavesTitle(keep)).toBe(true);
    expect(blurSavesTitle(take)).toBe(false);
    expect(blurSavesTitle(take.querySelector('span'))).toBe(false);
  });
});

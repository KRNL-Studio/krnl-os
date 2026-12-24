// @vitest-environment happy-dom
import { BlockNoteEditor } from '@blocknote/core';
import { Extension } from '@tiptap/core';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { Schema } from '@tiptap/pm/model';
import { EditorState } from '@tiptap/pm/state';
import { collab, sendableSteps } from 'prosemirror-collab';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DocumentEditor } from '../src/docs/databaseBlock';
import { useEndEditor, useSaveGuard, type GuardedEditor } from '../src/docs/saveGuard';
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

describe('what the page says while someone writes', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  /** Opens a page that always has something on its way, and says how far the server has it. */
  function writing() {
    vi.useFakeTimers();
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const schema = new Schema({ nodes: { doc: { content: 'text*' }, text: {} } });
    const at = (version: number) => EditorState.create({ schema, plugins: [collab({ version })] });
    const tiptap = { state: at(1), emit: vi.fn() };
    let type = () => {};
    const editor = { document: ['typed'], onChange: (told: () => void) => ((type = told), () => {}), _tiptapEditor: tiptap } as unknown as GuardedEditor;
    localStorage.clear();
    let said = '';
    const failed = { current: false };
    function Page() {
      said = useSaveGuard(editor, 'doc', failed, 'local', () => true).status;
      return null;
    }
    const root = createRoot(document.createElement('div'));
    act(() => root.render(createElement(Page)));
    return {
      said: () => said,
      type: () => type(),
      kept: () => localStorage.length > 0,
      sent: tiptap.emit,
      confirm: (version: number) => (tiptap.state = at(version)),
      wait: (ms: number) => act(() => void vi.advanceTimersByTime(ms)),
      close: () => act(() => root.unmount()),
    };
  }

  it('says nothing of someone who types without a stop while every edit arrives', () => {
    const page = writing();
    for (let version = 2; version < 14; version++) {
      page.confirm(version);
      page.wait(1000);
      expect(page.said()).toBe('saved');
    }
    expect(page.sent).not.toHaveBeenCalled();
    page.close();
  });

  it('writes no copy of the page on this device while every edit arrives, and one as soon as an edit does not', () => {
    const page = writing();
    for (let version = 2; version < 6; version++) {
      page.type();
      page.wait(300);
      page.confirm(version);
      page.wait(200);
      expect(page.kept()).toBe(false);
    }
    page.type();
    page.wait(1000);
    expect(page.kept()).toBe(true);
    page.close();
  });

  it('keeps what is on its way when the page closes', () => {
    const page = writing();
    page.type();
    page.confirm(2);
    page.close();
    expect(page.kept()).toBe(true);
  });

  it('says so, and sends again, once nothing has arrived for a while', () => {
    const page = writing();
    page.wait(3000);
    expect(page.said()).toBe('saving');
    page.wait(4000);
    expect(page.said()).toBe('retrying');
    expect(page.sent).toHaveBeenCalled();
    page.close();
  });

  it('stops sending an edit that never arrives once nobody is there, and goes on when somebody is back or the network is', () => {
    const page = writing();
    window.dispatchEvent(new Event('keydown'));
    page.wait(6 * 60_000);
    page.sent.mockClear();
    page.wait(60 * 60_000);
    expect(page.sent).not.toHaveBeenCalled();
    expect(page.said()).toBe('retrying');
    window.dispatchEvent(new Event('keydown'));
    page.wait(1000);
    expect(page.sent).toHaveBeenCalledTimes(1);
    page.wait(6 * 60_000);
    page.sent.mockClear();
    act(() => void window.dispatchEvent(new Event('online')));
    page.wait(60 * 60_000);
    expect(page.sent.mock.calls.length).toBe(8);
    page.close();
  });
});

describe('a page that closes', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  /** Opens a page with an editor that ends as the sync library's does, draws it or not, and leaves. */
  async function leave(draw: boolean) {
    vi.useFakeTimers();
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const ended = vi.fn();
    const sync = Extension.create({
      name: 'sync',
      addProseMirrorPlugins: () => [collab({ version: 1 })],
      onDestroy() {
        ended(!!sendableSteps(this.editor.state));
      },
    });
    const editor = BlockNoteEditor.create({ _tiptapOptions: { extensions: [sync] } }) as unknown as DocumentEditor;
    if (draw) {
      editor.mount(document.body.appendChild(document.createElement('div')));
      editor.insertBlocks([{ type: 'paragraph', content: 'Typed' }], editor.document[0]);
    }
    const Page = () => (useEndEditor(editor), null);
    const root = createRoot(document.createElement('div'));
    await act(async () => root.render(createElement(Page)));
    await act(async () => root.unmount());
    vi.runAllTimers();
    return ended;
  }

  it('ends its editor, which still has what was typed', async () => {
    const ended = await leave(true);
    expect(ended.mock.calls).toEqual([[true]]);
  });

  it('leaves an editor that was never drawn: it has no sync state to end', async () => {
    const ended = await leave(false);
    expect(ended).not.toHaveBeenCalled();
  });
});

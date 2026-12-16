// @vitest-environment happy-dom
// The files on a message or comment (src/attachments/AttachUI.tsx). A picture is framed with its name, size and
// Download, as any other file is, in chat and on issues alike: it showed as a bare preview. A message or comment that
// has been sent never offers a "×" on its files, which read as the composer's "leave this out"; taking one off is in
// the post's own "⋯" menu, asked about first.
import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

vi.mock('../src/backend/react', () => ({
  useQuery: (_: unknown, args: unknown) =>
    args === 'skip' ? undefined : { url: 'https://files.test/launch-board.png' },
  useConvex: () => ({ query: vi.fn() }),
}));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const { AttachedFiles, SentFilesMenu } = await import('../src/attachments/AttachUI');
const { useRemoveFiles } = await import('../src/attachments/useRemoveFiles');

const picture = { storageId: 's1' as never, name: 'launch-board.png', size: 2048, contentType: 'image/png' };
const notes = { storageId: 's2' as never, name: 'launch-notes.txt', size: 13, contentType: 'text/plain' };

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

const render = (node: ReturnType<typeof h>) => act(async () => root.render(node));
const labels = () => [...host.querySelectorAll('button')].map((b) => b.getAttribute('aria-label'));

describe('AttachedFiles', () => {
  test('frames a picture with its name, size and a Download button', async () => {
    await render(h(AttachedFiles, { files: [picture] }));
    const frame = host.querySelector('[data-attached-picture]')!;
    expect(frame).not.toBeNull();
    expect(frame.querySelector('img')?.getAttribute('alt')).toBe('launch-board.png');
    expect(frame.textContent).toContain('launch-board.png');
    expect(frame.textContent).toContain('2 KB');
    expect(labels()).toEqual(['Open launch-board.png', 'Download launch-board.png']);
  });

  test('a sent message’s files offer no removal', async () => {
    await render(h(AttachedFiles, { files: [picture, notes] }));
    expect(labels().some((l) => l?.startsWith('Remove'))).toBe(false);
  });

  test('files still being edited (an issue’s own) each have a Remove button beside Download', async () => {
    const onRemove = vi.fn(async () => null);
    await render(
      h(AttachedFiles, {
        files: [picture, notes],
        onRemove,
        canRemove: (f: typeof notes) => f.name !== 'launch-notes.txt',
      }),
    );
    expect(labels()).toEqual([
      'Open launch-board.png',
      'Download launch-board.png',
      'Remove launch-board.png',
      'Download launch-notes.txt',
    ]);
  });
});

describe('SentFilesMenu', () => {
  test('shows nothing to a reader who may remove none of the files', async () => {
    await render(
      h(SentFilesMenu, { files: [picture], onRemove: vi.fn(), canRemove: () => false, label: 'More actions' }),
    );
    expect(host.querySelector('button')).toBeNull();
    expect(host.innerHTML).toBe('');
  });

  test('offers Remove for the file from the comment’s menu, asked about first', async () => {
    const onRemove = vi.fn(async () => null);
    await render(h(SentFilesMenu, { files: [notes], onRemove, label: 'More actions: Sam' }));
    const trigger = host.querySelector<HTMLButtonElement>('button[aria-label="More actions: Sam"]')!;
    expect(trigger).not.toBeNull();
    await act(async () => {
      trigger.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
      trigger.click();
    });
    const item = [...document.querySelectorAll('[role="menuitem"]')].find(
      (el) => el.textContent === 'Remove launch-notes.txt',
    );
    expect(item).toBeDefined();
    await act(async () => (item as HTMLElement).click());
    const dialog = document.querySelector('[role="alertdialog"]')!;
    expect(dialog.textContent).toContain('Remove launch-notes.txt?');
    expect(onRemove).not.toHaveBeenCalled();
    const confirm = [...dialog.querySelectorAll('button')].find((b) => b.textContent === 'Remove file')!;
    await act(async () => confirm.click());
    expect(onRemove).toHaveBeenCalledWith(notes);
  });
});

describe('useRemoveFiles', () => {
  type Spec = { label: string; items?: Spec[] };
  const itemsFor = async (...args: Parameters<typeof useRemoveFiles<typeof notes>>) => {
    let seen: Spec[] = [];
    const Probe = () => {
      const strip = (items: Spec[]): Spec[] =>
        items.map((i) => (i.items ? { label: i.label, items: strip(i.items) } : { label: i.label }));
      seen = strip(useRemoveFiles(...args).items as Spec[]);
      return null;
    };
    await render(h(Probe));
    return seen;
  };
  const onRemove = async () => null;

  test('offers nothing without a way to remove', async () => {
    expect(await itemsFor([picture, notes], undefined)).toEqual([]);
  });

  test('one file is one item named for it, several are a submenu', async () => {
    expect(await itemsFor([notes], onRemove)).toEqual([{ label: 'Remove launch-notes.txt' }]);
    expect(await itemsFor([picture, notes], onRemove)).toEqual([
      { label: 'Remove a file', items: [{ label: 'launch-board.png' }, { label: 'launch-notes.txt' }] },
    ]);
  });

  test('mounts its dialog only where a file can be removed', async () => {
    // Every chat message calls this hook: one with no file to remove mounts no dialog of its own.
    const dialogFor = async (...args: Parameters<typeof useRemoveFiles<typeof notes>>) => {
      let dialog: unknown = 'unset';
      const Probe = () => {
        dialog = useRemoveFiles(...args).dialog;
        return null;
      };
      await render(h(Probe));
      return dialog;
    };
    expect(await dialogFor([], onRemove)).toBeNull();
    expect(await dialogFor([picture, notes], undefined)).toBeNull();
    expect(await dialogFor([{ ...notes, sending: true }], onRemove)).toBeNull();
    expect(await dialogFor([notes], onRemove, () => false)).toBeNull();
    expect(await dialogFor([notes], onRemove)).not.toBeNull();
  });

  test('keeps its dialog while a file is asked about, even once that file has left the list', async () => {
    let hook!: ReturnType<typeof useRemoveFiles<typeof notes>>;
    const Probe = ({ files }: { files: (typeof notes)[] }) => {
      hook = useRemoveFiles(files, onRemove);
      return null;
    };
    await render(h(Probe, { files: [notes] }));
    await act(async () => hook.ask(notes));
    // Removed by someone else while the question is open: the question stays until it is answered.
    await render(h(Probe, { files: [] }));
    expect(hook.dialog).not.toBeNull();
  });

  test('keeps its dialog mounted, closed, after the last file is removed, and gives focus back to the message', async () => {
    let hook!: ReturnType<typeof useRemoveFiles<typeof notes>>;
    const message = { current: null as HTMLElement | null };
    const Probe = ({ files }: { files: (typeof notes)[] }) => {
      hook = useRemoveFiles(files, onRemove, undefined, message);
      return h('article', { ref: (el: HTMLElement | null) => void (message.current = el), tabIndex: 0 }, hook.dialog);
    };
    await render(h(Probe, { files: [notes] }));
    await act(async () => hook.ask(notes));
    const dialog = document.querySelector('[role="alertdialog"]')!;
    const confirm = [...dialog.querySelectorAll('button')].find((b) => b.textContent === 'Remove file')!;
    // The file goes from the list in the same moment the question closes.
    await act(async () => confirm.click());
    await render(h(Probe, { files: [] }));
    // Not taken away in the render that closes it: it closes, and can fade out.
    expect(hook.dialog).not.toBeNull();
    await vi.waitFor(() => expect(document.querySelector('[role="alertdialog"]')).toBeNull());
    await vi.waitFor(() => expect(document.activeElement).toBe(message.current));
  });

  test('leaves out files still sending and files the reader may not remove', async () => {
    expect(await itemsFor([{ ...picture, sending: true }, notes], onRemove)).toEqual([
      { label: 'Remove launch-notes.txt' },
    ]);
    expect(await itemsFor([picture, notes], onRemove, (f) => f.name === 'launch-board.png')).toEqual([
      { label: 'Remove launch-board.png' },
    ]);
  });
});

test('chat messages and issue comments pass no remove handler to their files', () => {
  for (const file of ['src/chat/ChatView.tsx', 'src/issues/IssueDetail.tsx']) {
    const source = readFileSync(resolve(import.meta.dirname, '..', file), 'utf8');
    const uses = source.match(/<AttachedFiles\b[\s\S]*?\/>/g) ?? [];
    expect(uses.length).toBeGreaterThan(0);
    for (const use of uses) expect(use).not.toContain('onRemove');
  }
});

test('on a phone the comment’s ⋯ stays on the name’s line: the time wraps under it', () => {
  // The time takes a whole line there, and the ⋯ after it in the markup fell to a third line of its own.
  const css = readFileSync(resolve(import.meta.dirname, '../src/mobile.css'), 'utf8');
  expect(css).toMatch(/\.issue-activity-heading time \{[^}]*flex-basis: 100%;[^}]*order: 1;/);
});

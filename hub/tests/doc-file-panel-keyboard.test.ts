// @vitest-environment happy-dom
// The image block's panel from the keyboard, and after an upload. Before, the panel never took the focus (Tab in
// the editor indents, so a keyboard user could not reach it), and once the file arrived its Choose button vanished
// with the panel and took the focus with it: the next keystroke went nowhere. A file of the wrong kind was sent
// anyway, and a failed upload said "Something went wrong. Try again." whatever happened.
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { BlockNoteEditor } from '@blocknote/core';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { DatabaseBlockContext } from '../src/docs/blockContext';
import { accepts, fileProblem } from '../src/docs/filePanelRoom';
import { MAX_UPLOAD_BYTES, UPLOAD_EMPTY, UPLOAD_TOO_LARGE } from '../src/lib/uploadLimits';

const detach = vi.fn().mockResolvedValue(null);
vi.mock('../src/backend/react', async (original) => ({
  ...(await original<typeof import('../src/backend/react')>()),
  useMutation: () => detach,
}));

/** The editor the panel is given, as BlockNote's own context would give it. */
let current: { unmount: () => void } | undefined;
vi.mock('@blocknote/react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@blocknote/react')>()),
  useBlockNoteEditor: () => current,
}));

const { DocumentFilePanel } = await import('../src/docs/FilePanel');
const { atlasDocumentSchema } = await import('../src/docs/databaseBlock');

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  detach.mockClear();
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  current?.unmount();
  document.body.innerHTML = '';
});

/** An editor holding `blocks`, that uploads with `upload`. */
function editorWith(blocks: unknown[], upload?: (file: File) => Promise<string>) {
  const editor = BlockNoteEditor.create({ schema: atlasDocumentSchema, initialContent: blocks as never, uploadFile: upload });
  editor.mount(document.body.appendChild(document.createElement('div')));
  current = editor;
  return editor;
}

const PAGE = [
  { type: 'paragraph', content: 'Before the image.' },
  { type: 'image', props: { url: '' } },
  { type: 'paragraph', content: 'After the image.' },
];

async function open(blockId: string) {
  const value = { docId: 'page', workspaceId: 'workspace', editable: true };
  await act(async () => root.render(createElement(DatabaseBlockContext.Provider, { value: value as never },
    createElement(DocumentFilePanel, { blockId } as never))));

  return document.querySelector<HTMLElement>('[data-slot=file-panel]')!;
}

/** Chooses `file` in the panel's hidden file field, as the browser does once the picker closes. */
async function choose(panel: HTMLElement, file: File) {
  const input = panel.querySelector<HTMLInputElement>('input[type=file]')!;
  Object.defineProperty(input, 'files', { configurable: true, value: [file] });
  await act(async () => {
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

const png = () => new File([new Uint8Array([137, 80, 78, 71])], 'chart.png', { type: 'image/png' });

describe('the image panel from the keyboard', () => {
  test('it takes the focus as it opens, on its first control', async () => {
    const editor = editorWith(PAGE, async () => 'https://files.example/chart.png');
    const panel = await open(editor.document[1].id);
    expect(panel).not.toBeNull();
    expect(panel.contains(document.activeElement)).toBe(true);
    expect(document.activeElement?.textContent).toBe('Upload');
  });

  test('Tab stays among its controls: past the last it comes back to the first, and Shift+Tab goes round the other way', async () => {
    const editor = editorWith(PAGE, async () => 'https://files.example/chart.png');
    const panel = await open(editor.document[1].id);
    const choose = [...panel.querySelectorAll('button')].find((b) => b.textContent?.includes('Choose image'))!;
    const tab = (shiftKey = false) =>
      act(async () => {
        document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey, bubbles: true, cancelable: true }));
      });
    const first = document.activeElement;
    expect(first?.textContent).toBe('Upload');
    choose.focus();
    await tab();
    expect(document.activeElement).toBe(first);
    await tab(true);
    expect(document.activeElement).toBe(choose);
  });

  test('once the image is in, the caret is at the start of the next block and the editor has the focus', async () => {
    const upload = vi.fn(async () => 'https://files.example/chart.png');
    const editor = editorWith(PAGE, upload);
    const [, image, after] = editor.document;
    const focus = vi.spyOn(editor, 'focus');
    const panel = await open(image.id);
    await choose(panel, png());
    expect(upload).toHaveBeenCalledTimes(1);
    expect(editor.getBlock(image.id)?.props).toMatchObject({ url: 'https://files.example/chart.png', name: 'chart.png' });
    expect(editor.getTextCursorPosition().block.id).toBe(after.id);
    expect(focus).toHaveBeenCalled();
    // What is typed next starts the block after the image.
    editor.insertInlineContent(['Then ']);
    expect(editor.getBlock(after.id)?.content).toEqual([{ type: 'text', text: 'Then After the image.', styles: {} }]);
  });

  test('an image inside a list item: the caret goes on to the block after the list, and nothing is added', async () => {
    const editor = editorWith(
      [
        { type: 'bulletListItem', content: 'Item', children: [{ type: 'image', props: { url: '' } }] },
        { type: 'paragraph', content: 'After the list.' },
      ],
      async () => 'https://files.example/chart.png',
    );
    const [item, after] = editor.document;
    const panel = await open(item.children[0].id);
    await choose(panel, png());
    expect(editor.document.map((b) => b.type)).toEqual(['bulletListItem', 'paragraph']);
    expect(editor.getTextCursorPosition().block.id).toBe(after.id);
  });

  test('the first image gives the editor focus before it places the caret in the next paragraph', async () => {
    const editor = editorWith(PAGE.slice(1), async () => 'https://files.example/chart.png');
    const [image, paragraph] = editor.document;
    const panel = await open(image.id);
    const focus = vi.spyOn(editor, 'focus');
    const place = vi.spyOn(editor, 'setTextCursorPosition');
    await choose(panel, png());
    expect(focus).toHaveBeenCalledBefore(place);
    expect(editor.getTextCursorPosition().block.id).toBe(paragraph.id);
  });

  test('an upload that finishes after the panel closed leaves the caret where the person put it', async () => {
    let finish: (url: string) => void = () => {};
    const editor = editorWith(PAGE, () => new Promise<string>((done) => (finish = done)));
    const [first, image] = editor.document;
    const panel = await open(image.id);
    const input = panel.querySelector<HTMLInputElement>('input[type=file]')!;
    Object.defineProperty(input, 'files', { configurable: true, value: [png()] });
    await act(async () => {
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });
    // The person clicks into the first line, which closes the panel, and goes on typing there.
    await act(async () => root.render(null));
    editor.setTextCursorPosition(first.id, 'end');
    const focus = vi.spyOn(editor, 'focus');
    await act(async () => {
      finish('https://files.example/chart.png');
    });
    expect(editor.getBlock(image.id)?.props).toMatchObject({ url: 'https://files.example/chart.png' });
    expect(editor.getTextCursorPosition().block.id).toBe(first.id);
    expect(focus).not.toHaveBeenCalled();
  });

  test('the picker keeps a keyboard stop while it uploads and after a refusal', async () => {
    const pending = Promise.withResolvers<string>();
    const editor = editorWith(PAGE, () => pending.promise);
    const panel = await open(editor.document[1].id);
    const button = panel.querySelector<HTMLButtonElement>('button:not([role])')!;
    button.focus();
    await choose(panel, png());
    expect(button.getAttribute('aria-busy')).toBe('true');
    expect(button.disabled).toBe(false);
    expect(button.getAttribute('aria-disabled')).toBe('true');
    await act(async () => pending.reject(new Error('No room for this file.')));
    expect(document.activeElement).toBe(button);
    expect(panel.querySelector('[role=alert]')?.textContent).toBe('No room for this file.');
  });

  test('an image at the end of the page gets a line after it to type on', async () => {
    const editor = editorWith(PAGE.slice(0, 2), async () => 'https://files.example/chart.png');
    const image = editor.document[1];
    const panel = await open(image.id);
    await choose(panel, png());
    expect(editor.document.map((b) => b.type)).toEqual(['paragraph', 'image', 'paragraph']);
    expect(editor.getTextCursorPosition().block.id).toBe(editor.document[2].id);
  });

  test('a file of the wrong kind is refused before it is sent', async () => {
    const upload = vi.fn(async () => 'https://files.example/notes.txt');
    const editor = editorWith(PAGE, upload);
    const panel = await open(editor.document[1].id);
    await choose(panel, new File(['words'], 'notes.txt', { type: 'text/plain' }));
    expect(upload).not.toHaveBeenCalled();
    expect(panel.querySelector('[role=alert]')?.textContent).toBe('That file is not an image. Choose an image.');
    expect(editor.getBlock(editor.document[1].id)?.props).toMatchObject({ url: '' });
  });

  test("a failed upload keeps the server's own words", async () => {
    const editor = editorWith(PAGE, async () => {
      throw new Error('Sign in again to upload a file.');
    });
    const panel = await open(editor.document[1].id);
    await choose(panel, png());
    expect(panel.querySelector('[role=alert]')?.textContent).toBe('Sign in again to upload a file.');
  });

  test('a failed upload says so in a sentence, and the panel stays for another try', async () => {
    const editor = editorWith(PAGE, async () => {
      throw new TypeError('Failed to fetch');
    });
    const panel = await open(editor.document[1].id);
    await choose(panel, png());
    expect(panel.querySelector('[role=alert]')?.textContent).toBe('Could not upload. Try again.');
    expect(document.querySelector('[data-slot=file-panel]')).not.toBeNull();
  });
});

describe('what the panel takes', () => {
  const file = (name: string, type: string, size = 4) => {
    const f = new File([new Uint8Array(Math.min(size, 4))], name, { type });
    if (size !== 4) Object.defineProperty(f, 'size', { value: size });
    return f;
  };

  test('a kind by type, by family or by extension; any file when the block names none', () => {
    expect(accepts(file('a.png', 'image/png'), 'image/*')).toBe(true);
    expect(accepts(file('a.txt', 'text/plain'), 'image/*')).toBe(false);
    expect(accepts(file('report.PDF', ''), '.pdf')).toBe(true);
    expect(accepts(file('clip.mp4', 'video/mp4'), 'video/webm, video/mp4')).toBe(true);
    expect(accepts(file('a.txt', 'text/plain'), undefined)).toBe(true);
  });

  test('the File block takes any file', () => {
    const kinds = atlasDocumentSchema.blockSpecs.file.implementation.meta!.fileBlockAccept!.join(',');
    for (const any of [file('plan.pdf', 'application/pdf'), file('notes', ''), file('a.png', 'image/png')]) expect(accepts(any, kinds)).toBe(true);
  });

  test('an empty file and one past the upload limit are refused with the reason', () => {
    expect(fileProblem(file('a.png', 'image/png', 0), 'image/*', 'an image')).toBe(UPLOAD_EMPTY);
    expect(fileProblem(file('a.png', 'image/png', MAX_UPLOAD_BYTES + 1), 'image/*', 'an image')).toBe(UPLOAD_TOO_LARGE);
    expect(fileProblem(file('a.png', 'image/png', MAX_UPLOAD_BYTES), 'image/*', 'an image')).toBe('');
    expect(fileProblem(file('a.txt', 'text/plain'), 'image/*', 'an image')).toBe('That file is not an image. Choose an image.');
  });
});

test('a second attempt after a refusal still has a working image block', async () => {
  const upload = vi.fn().mockRejectedValueOnce(new Error('No room.')).mockResolvedValueOnce('https://files.example/chart.png');
  const editor = editorWith(PAGE, upload);
  const image = editor.document[1];
  const panel = await open(image.id);
  await choose(panel, png());
  expect(panel.querySelector('[role=alert]')?.textContent).toBe('No room.');
  await choose(panel, png());
  expect(upload).toHaveBeenCalledTimes(2);
  expect(editor.getBlock(image.id)?.props).toMatchObject({ url: 'https://files.example/chart.png' });
});

test('an old upload cannot overwrite the image chosen after closing its panel', async () => {
  const pending = Promise.withResolvers<string>();
  const editor = editorWith(PAGE, () => pending.promise);
  const image = editor.document[1];
  const panel = await open(image.id);
  await choose(panel, png());
  await act(async () => root.render(null));
  editor.updateBlock(image.id, { props: { url: 'https://files.example/new.png' } });
  await act(async () => pending.resolve('https://files.example/old.png'));
  expect(editor.getBlock(image.id)?.props).toMatchObject({ url: 'https://files.example/new.png' });
});

test.each(['first', 'last'])('the latest image wins when the earlier upload finishes %s', async (order) => {
  const a = Promise.withResolvers<string>();
  const b = Promise.withResolvers<string>();
  const editor = editorWith(PAGE, vi.fn().mockReturnValueOnce(a.promise).mockReturnValueOnce(b.promise));
  const id = editor.document[1].id;
  await choose(await open(id), png());
  await act(async () => root.render(null));
  await choose(await open(id), new File(['b'], 'b.png', { type: 'image/png' }));
  const update = vi.spyOn(editor, 'updateBlock');
  if (order === 'first') {
    await act(async () => a.resolve('atlas://file/old'));
    expect(update).not.toHaveBeenCalled();
  }
  await act(async () => b.resolve('https://files.example/b.png'));
  if (order === 'last') await act(async () => a.resolve('atlas://file/old'));
  expect(update).toHaveBeenCalledTimes(1);
  expect(detach).toHaveBeenCalledExactlyOnceWith({ docId: 'page', storageId: 'old' });
  expect(editor.getBlock(id)?.props).toMatchObject({ name: 'b.png', url: 'https://files.example/b.png' });
});

async function press(key: string) {
  await act(async () => {
    document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
  });
}

test('arrows switch tabs and a link without a host leaves the panel open', async () => {
  const editor = editorWith(PAGE, async () => '');
  const id = editor.document[1].id;
  const panel = await open(id);
  await press('ArrowRight');
  expect(document.activeElement?.textContent).toBe('Link');
  await press('ArrowLeft');
  expect(document.activeElement?.textContent).toBe('Upload');
  await press('ArrowRight');
  const field = panel.querySelector<HTMLInputElement>('input[type=url]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, 'https://?');
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => panel.querySelector<HTMLButtonElement>('button[type=submit]')!.click());
  expect(panel.querySelector('[role=alert]')).not.toBeNull();
  expect(editor.getBlock(id)?.props).toMatchObject({ url: '' });
});

test('Escape closes the panel and returns focus to the editor', async () => {
  const { BlockNoteContext, FilePanelController } = await import('@blocknote/react');
  const { FilePanelExtension } = await import('@blocknote/core/extensions');
  const editor = editorWith(PAGE, async () => '');
  const focus = vi.spyOn(editor, 'focus');
  const extension = editor.getExtension(FilePanelExtension)!;
  await act(async () => {
    root.render(createElement(BlockNoteContext.Provider, { value: { editor: editor as never } },
      createElement(FilePanelController, { filePanel: DocumentFilePanel })));
    extension.showMenu(editor.document[1].id);
  });
  expect(document.activeElement?.textContent).toBe('Upload');
  const panel = document.querySelector('[data-slot=file-panel]')!;
  await press('Escape');
  // BlockNote keeps a copy for the closing animation.
  expect(panel.isConnected).toBe(false);
  expect(extension.store.state).toBeUndefined();
  expect(focus).toHaveBeenCalled();
});

// @vitest-environment happy-dom
import { BlockNoteEditor } from '@blocknote/core';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, useLocation } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { editorLinks, movedLink, useMovedLinks } from '../src/lib/movedLinks';

const WS = 'j5700000000000000000000000000001';
const OTHER = 'j5700000000000000000000000000002';
const HERE = 'https://new.example.test';

describe('movedLink', () => {
  it('finds a link to this workspace at its old address', () => {
    expect(movedLink(`https://old.example.test/w/${WS}/docs/d1?view=x#block`, WS, HERE)?.href).toBe(
      `${HERE}/w/${WS}/docs/d1?view=x#block`,
    );
    expect(movedLink(`https://old.example.test/w/${WS}`, WS, HERE)?.href).toBe(`${HERE}/w/${WS}`);
  });

  it('leaves every other link alone', () => {
    for (const href of [
      `${HERE}/w/${WS}/docs/d1`,
      `https://old.example.test/w/${OTHER}/docs/d1`,
      `https://old.example.test/w/${WS}x/docs/d1`,
      `https://old.example.test/other/w/${WS}/docs/d1`,
      `https://old.example.test/?next=/w/${WS}/docs/d1`,
      `javascript:/w/${WS}/docs/d1`,
      `/w/${WS}/docs/d1`,
      'not a link',
    ])
      expect(movedLink(href, WS, HERE), href).toBeNull();
    expect(movedLink('https://old.example.test/w//docs/d1', '', HERE)).toBeNull();
  });

  it('never leaves this address', () => {
    for (const path of [`/w/${WS}//evil.example/x`, `/w/${WS}/../../evil`, `/w/${WS}/%2e%2e//evil.example`]) {
      const here = movedLink(`https://old.example.test${path}`, WS, HERE);
      if (here) expect(here.origin).toBe(HERE);
    }
  });
});

describe('useMovedLinks', () => {
  let root: Root;
  let box: HTMLElement;
  let at = '';
  function Page() {
    const { pathname, hash } = useLocation();
    at = pathname + hash;
    useMovedLinks(WS);
    return createElement('div', null, [
      createElement('a', { key: 'page', id: 'page', href: `https://old.example.test/w/${WS}/docs/d1#b` }, 'Page'),
      createElement('a', { key: 'tab', id: 'tab', target: '_blank', href: `https://old.example.test/w/${WS}/docs/d2` }, 'Tab'),
      createElement('div', { key: 'edit', contentEditable: true, suppressContentEditableWarning: true }, [
        createElement('a', { key: 'typed', id: 'typed', 'data-inline-content-type': 'link', href: `https://old.example.test/w/${WS}/docs/d3` }, 'Typed'),
      ]),
      createElement('a', { key: 'else', id: 'else', href: 'https://old.example.test/pricing' }, 'Else'),
    ]);
  }
  beforeEach(async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    box = document.body.appendChild(document.createElement('div'));
    root = createRoot(box);
    await act(async () => root.render(createElement(MemoryRouter, null, createElement(Page))));
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    box.remove();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });
  const click = async (id: string) => {
    const event = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 });
    // What a browser does with a link nobody handled is not part of this test.
    box.addEventListener('click', (e) => e.preventDefault(), { once: true });
    let reached = false;
    box.querySelector(`#${id}`)!.addEventListener('click', () => (reached = true), { once: true });
    await act(async () => void box.querySelector(`#${id}`)!.dispatchEvent(event));
    return reached;
  };

  it('opens an old link here, before anything else handles the click', async () => {
    expect(await click('page')).toBe(false);
    expect(at).toBe(`/w/${WS}/docs/d1#b`);
  });

  it('keeps a link that opens a new tab in a new tab', async () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    await click('tab');
    expect(open).toHaveBeenCalledWith(`${location.origin}/w/${WS}/docs/d2`, '_blank', 'noopener,noreferrer');
    expect(at).toBe('/');
  });

  it('leaves a link in the editor to the editor, so it opens once', async () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    expect(await click('typed')).toBe(true);
    expect(open).not.toHaveBeenCalled();
    expect(at).toBe('/');
  });

  it('does not touch other links', async () => {
    expect(await click('else')).toBe(true);
    expect(at).toBe('/');
  });
});

describe('editorLinks', () => {
  afterEach(() => void vi.restoreAllMocks());
  /** What the page's own editor opens for a click on a link in it. */
  const press = (href: string) => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    const editor = BlockNoteEditor.create({
      links: editorLinks(WS),
      initialContent: [{ type: 'paragraph', content: [{ type: 'link', href, content: 'Page' }] }],
    });
    const box = document.body.appendChild(document.createElement('div'));
    editor.mount(box);
    const view = editor.prosemirrorView;
    const event = new MouseEvent('mouseup', { button: 0 });
    Object.defineProperty(event, 'target', { value: view.dom.querySelector('a[href]') });
    expect(view.someProp('handleClick', (handle) => handle.call({} as never, view, 1, event))).toBe(true);
    editor.unmount();
    box.remove();
    return open.mock.calls;
  };

  it('opens an old link here, once', () => {
    expect(press(`https://old.example.test/w/${WS}/docs/d1`)).toEqual([
      [`${location.origin}/w/${WS}/docs/d1`, '_blank', 'noopener,noreferrer'],
    ]);
  });

  it('opens any other link as the editor does', () => {
    expect(press('https://example.test/a')).toEqual([['https://example.test/a', '_blank']]);
  });
});

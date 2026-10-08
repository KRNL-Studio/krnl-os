import { useLayoutEffect, useRef, useState } from 'react';
import { BlockNoteView } from '@blocknote/shadcn';
import { getDefaultReactSlashMenuItems, SuggestionMenuController } from '@blocknote/react';
import { addRowAfter, addColumnAfter, deleteRow, deleteColumn } from '@tiptap/pm/tables';
import { Link2, Plus, Redo2, Undo2 } from 'lucide-react';
import { useTheme } from '@/lib/theme';
import { useIsMobile } from '@/hooks/use-mobile';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { filterSuggestionItems } from '@blocknote/core';
import type { DocumentEditor } from './databaseBlock';
import './editor.css';

type Editor = DocumentEditor;

export function BlockNoteRender({
  editor,
  editable,
  onInsertLink,
  linkPickerOpen,
}: {
  editor: unknown;
  editable: boolean;
  onInsertLink: () => void;
  linkPickerOpen: boolean;
}) {
  const { resolvedTheme } = useTheme();
  const mobile = useIsMobile();
  const container = useRef<HTMLDivElement>(null);
  const focusEditorAfterMenu = useRef(false);
  const [inTable, setInTable] = useState(false);
  const instance = editor as Editor;
  useLayoutEffect(() => {
    const el = container.current;
    const dom = instance.domElement;
    if (!mobile || !editable || !el || !dom) return;
    const viewport = window.visualViewport;
    let frame = 0;
    let watched: Element | null = null;
    const update = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const toolbar = document.querySelector<HTMLElement>('.bn-mobile-formatting-toolbar');
        if (toolbar !== watched) {
          if (watched) size.unobserve(watched);
          if (toolbar) size.observe(toolbar);
          watched = toolbar;
        }
        const keyboard = (viewport?.height ?? innerHeight) < innerHeight * 0.8;
        const space = `${keyboard ? (toolbar?.offsetHeight ?? 0) : 0}px`;
        if (el.style.getPropertyValue('--doc-keyboard-space') !== space)
          el.style.setProperty('--doc-keyboard-space', space);
        const selection = document.getSelection();
        if (
          !keyboard ||
          !dom.contains(document.activeElement) ||
          !selection?.rangeCount ||
          !dom.contains(selection.anchorNode)
        )
          return;
        const scroll = el.closest<HTMLElement>('[data-slot="sidebar-inset"]');
        if (!scroll) return;
        // WebKit can return an empty DOM range at a block boundary. The editor
        // resolves that caret to the adjacent text without changing selection.
        const view = instance.prosemirrorView;
        if (view.composing) return;
        if (
          !selection.focusNode ||
          !dom.contains(selection.focusNode) ||
          view.posAtDOM(selection.focusNode, selection.focusOffset) !== view.state.selection.head
        )
          return;
        const rect = view.coordsAtPos(view.state.selection.head);
        const bounds = scroll.getBoundingClientRect();
        const top =
          Math.max(bounds.top, scroll.querySelector('.atlas-header')?.getBoundingClientRect().bottom ?? bounds.top) +
          12;
        const bottom = Math.min(bounds.bottom, toolbar?.getBoundingClientRect().top ?? bounds.bottom) - 12;
        if (rect.bottom > bottom) scroll.scrollTop += rect.bottom - bottom;
        else if (rect.top < top) scroll.scrollTop -= top - rect.top;
      });
    };
    const size = new ResizeObserver(update);
    size.observe(el);
    const observer = new MutationObserver(() => {
      if (document.querySelector('.bn-mobile-formatting-toolbar') !== watched) update();
    });
    observer.observe(document.body, { childList: true, subtree: true });
    const stopSelection = instance.onSelectionChange(update);
    const stopChange = instance.onChange(update);
    viewport?.addEventListener('resize', update);
    viewport?.addEventListener('scroll', update);
    window.addEventListener('resize', update);
    update();
    return () => {
      cancelAnimationFrame(frame);
      size.disconnect();
      observer.disconnect();
      stopSelection();
      stopChange();
      viewport?.removeEventListener('resize', update);
      viewport?.removeEventListener('scroll', update);
      window.removeEventListener('resize', update);
      el.style.removeProperty('--doc-keyboard-space');
    };
  }, [instance, mobile, editable]);
  useLayoutEffect(() => {
    const el = container.current;
    if (!el) return;
    const label = () => {
      if (instance.domElement?.getAttribute('aria-label') !== 'Document content')
        instance.domElement?.setAttribute('aria-label', 'Document content');
      // BlockNote adds combobox-only aria-expanded to its multiline textbox.
      instance.domElement?.removeAttribute('aria-expanded');
      const menu = document.getElementById('bn-suggestion-menu');
      if (menu && menu.getAttribute('aria-label') !== 'Add a document block') {
        menu.setAttribute('aria-label', 'Add a document block');
        menu.tabIndex = 0;
      }
      for (const select of document.querySelectorAll('.bn-mobile-formatting-toolbar [role="combobox"]')) {
        if (select.getAttribute('aria-label') !== 'Block type') select.setAttribute('aria-label', 'Block type');
      }
      for (const table of (instance.domElement ?? el).querySelectorAll<HTMLElement>('.tableWrapper')) {
        if (table.hasAttribute('aria-label')) continue;
        table.tabIndex = 0;
        table.setAttribute('role', 'region');
        table.setAttribute('aria-label', 'Document table. Scroll horizontally to see all columns');
      }
    };
    label();
    const timer = setTimeout(label, 0);
    const observer = new MutationObserver(label);
    // The slash menu is portalled outside the editor container.
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['aria-expanded'],
    });
    return () => {
      clearTimeout(timer);
      observer.disconnect();
    };
  }, [instance]);

  const add = (type: 'paragraph' | 'heading' | 'bulletListItem' | 'table' | 'codeBlock') => {
    focusEditorAfterMenu.current = true;
    const [block] = instance.insertBlocks([{ type }], instance.getTextCursorPosition().block, 'after');
    instance.setTextCursorPosition(block, 'start');
    instance.focus();
  };
  return (
    <div ref={container} className="document-editor min-w-0">
      {editable && (
        <div className="mb-2 flex items-center gap-1 px-3 sm:px-[54px]" role="toolbar" aria-label="Document tools">
          {mobile && (
            <>
              <DropdownMenu
                onOpenChange={(open) => {
                  if (open) {
                    focusEditorAfterMenu.current = false;
                    setInTable(instance.getTextCursorPosition().block.type === 'table');
                  }
                }}
              >
                <DropdownMenuTrigger render={<Button variant="secondary" size="sm" className="touch-face" />}>
                  <Plus />
                  Add block
                </DropdownMenuTrigger>
                <DropdownMenuContent
                  align="start"
                  finalFocus={() => (focusEditorAfterMenu.current ? instance.domElement : true)}
                >
                  {inTable &&
                    (
                      [
                        ['Add row below', addRowAfter],
                        ['Add column after', addColumnAfter],
                        ['Delete row', deleteRow],
                        ['Delete column', deleteColumn],
                      ] as const
                    ).map(([label, command]) => (
                      <DropdownMenuItem
                        key={label}
                        onClick={() => {
                          focusEditorAfterMenu.current = true;
                          const view = instance.prosemirrorView;
                          command(view.state, (tr) => view.dispatch(tr));
                          instance.focus();
                        }}
                      >
                        {label}
                      </DropdownMenuItem>
                    ))}
                  {(
                    [
                      ['paragraph', 'Paragraph'],
                      ['heading', 'Heading'],
                      ['bulletListItem', 'Bullet list'],
                      ['table', 'Table'],
                      ['codeBlock', 'Code block'],
                    ] as const
                  ).map(([type, label]) => (
                    <DropdownMenuItem key={type} onClick={() => add(type)}>
                      {label}
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuContent>
              </DropdownMenu>
              <Button
                variant="ghost"
                size="icon-sm"
                className="touch-face"
                aria-label="Undo"
                onClick={() => instance.undo()}
              >
                <Undo2 />
              </Button>
              <Button
                variant="ghost"
                size="icon-sm"
                className="touch-face"
                aria-label="Redo"
                onClick={() => instance.redo()}
              >
                <Redo2 />
              </Button>
            </>
          )}
          <Button
            variant="ghost"
            size="sm"
            className="touch-face"
            onClick={onInsertLink}
            aria-expanded={linkPickerOpen}
            aria-controls="document-page-picker"
            aria-label={linkPickerOpen ? 'Close page picker' : 'Insert page link'}
          >
            <Link2 />
            {linkPickerOpen ? 'Close' : 'Page link'}
          </Button>
        </div>
      )}
      <BlockNoteView
        editor={instance}
        editable={editable}
        theme={resolvedTheme === 'dark' ? 'dark' : 'light'}
        slashMenu={false}
        sideMenu={!mobile}
        tableHandles={!mobile}
      >
        <SuggestionMenuController
          triggerCharacter="/"
          getItems={async (query) => filterSuggestionItems([
            ...getDefaultReactSlashMenuItems(instance),
            { title: 'Database view', subtext: 'Embed a live database view', group: 'Knowledge', aliases: ['database', 'timeline', 'linked view'], onItemClick: () => {
              const current = instance.getTextCursorPosition().block;
              const [block] = instance.insertBlocks([{ type: 'databaseView' }], current, 'after');
              instance.setTextCursorPosition(block, 'start');
            } },
          ], query)}
          floatingUIOptions={
            mobile
              ? {
                  elementProps: {
                    style: {
                      maxWidth: 'calc(100vw - 24px)',
                      maxHeight: 'calc(var(--visual-h, 100dvh) * 0.45)',
                      overflowY: 'auto',
                    },
                  },
                }
              : undefined
          }
        />
      </BlockNoteView>
    </div>
  );
}

import { useLayoutEffect, useRef, useState, type ComponentProps } from 'react';
import { BlockNoteView } from '@blocknote/shadcn';
import { SuggestionMenuController } from '@blocknote/react';
import { addRowAfter, addColumnAfter, deleteRow, deleteColumn } from '@tiptap/pm/tables';
import { Plus, Redo2, Undo2 } from 'lucide-react';
import { useTheme } from '@/lib/theme';
import { useIsMobile } from '@/hooks/use-mobile';
import { Button } from '@/components/ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';

type Editor = ComponentProps<typeof BlockNoteView>['editor'];

export function BlockNoteRender({ editor, editable }: { editor: unknown; editable: boolean }) {
  const { resolvedTheme } = useTheme();
  const mobile = useIsMobile();
  const container = useRef<HTMLDivElement>(null);
  const [inTable, setInTable] = useState(false);
  const instance = editor as Editor;
  useLayoutEffect(() => {
    const el = container.current;
    if (!el) return;
    const label = () => {
      if (instance.domElement?.getAttribute('aria-label') !== 'Document content') instance.domElement?.setAttribute('aria-label', 'Document content');
      // BlockNote adds combobox-only aria-expanded to its multiline textbox.
      instance.domElement?.removeAttribute('aria-expanded');
      const menu = document.getElementById('bn-suggestion-menu');
      if (menu && menu.getAttribute('aria-label') !== 'Add a document block') {
        menu.setAttribute('aria-label', 'Add a document block');
        menu.tabIndex = 0;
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
    observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['aria-expanded'] });
    return () => { clearTimeout(timer); observer.disconnect(); };
  }, [instance]);

  const add = (type: 'paragraph' | 'heading' | 'bulletListItem' | 'table' | 'codeBlock') => {
    const [block] = instance.insertBlocks([{ type }], instance.getTextCursorPosition().block, 'after');
    instance.setTextCursorPosition(block, 'start');
    instance.focus();
  };
  return (
    <div ref={container} className="min-w-0">
      {mobile && editable && (
        <div className="mb-4 flex items-center gap-2 px-3" role="toolbar" aria-label="Document tools">
          <DropdownMenu onOpenChange={(open) => { if (open) setInTable(instance.getTextCursorPosition().block.type === 'table'); }}>
            <DropdownMenuTrigger render={<Button variant="outline" size="sm" />}><Plus />Add block</DropdownMenuTrigger>
            <DropdownMenuContent align="start">
              {inTable && ([['Add row below', addRowAfter], ['Add column after', addColumnAfter], ['Delete row', deleteRow], ['Delete column', deleteColumn]] as const).map(([label, command]) => <DropdownMenuItem key={label} onClick={() => { const view = instance.prosemirrorView; command(view.state, (tr) => view.dispatch(tr)); instance.focus(); }}>{label}</DropdownMenuItem>)}
              {([['paragraph', 'Paragraph'], ['heading', 'Heading'], ['bulletListItem', 'Bullet list'], ['table', 'Table'], ['codeBlock', 'Code block']] as const).map(([type, label]) => <DropdownMenuItem key={type} onClick={() => add(type)}>{label}</DropdownMenuItem>)}
            </DropdownMenuContent>
          </DropdownMenu>
          <Button variant="ghost" size="icon-sm" aria-label="Undo" onClick={() => instance.undo()}><Undo2 /></Button>
          <Button variant="ghost" size="icon-sm" aria-label="Redo" onClick={() => instance.redo()}><Redo2 /></Button>
        </div>
      )}
      <BlockNoteView editor={instance} editable={editable} theme={resolvedTheme === 'dark' ? 'dark' : 'light'} slashMenu={false} sideMenu={!mobile} tableHandles={!mobile}>
        <SuggestionMenuController triggerCharacter="/" floatingUIOptions={mobile ? { elementProps: { style: { maxWidth: 'calc(100vw - 24px)', maxHeight: 'calc(var(--visual-h, 100dvh) * 0.45)', overflowY: 'auto' } } } : undefined} />
      </BlockNoteView>
    </div>
  );
}

import { createPortal } from 'react-dom';
import { useCallback, useContext, useLayoutEffect, useRef, useState } from 'react';
import { useConvex } from 'convex/react';
import { toast } from 'sonner';
import { BlockNoteView } from '@blocknote/shadcn';
import {
  FilePanelController,
  FormattingToolbar,
  FormattingToolbarController,
  getDefaultReactSlashMenuItems,
  SuggestionMenuController,
} from '@blocknote/react';
import { addRowAfter, addColumnAfter, deleteRow, deleteColumn } from '@tiptap/pm/tables';
import { AppWindow, Database, LayoutGrid, Link2, Plus, Redo2, Undo2 } from 'lucide-react';
import { useTheme } from '@/lib/theme';
import { observeOncePerFrame } from '@/lib/frameObserver';
import { useIsMobile } from '@/hooks/use-mobile';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { SuggestionMenu } from '@blocknote/core/extensions';
import { errorText } from '@/lib/errors';
import type { Id } from '../../shared/api';
import { createInlineDatabase, DatabaseBlockContext, insertDatabaseBlock, type DocumentEditor } from './databaseBlock';
import { insertAppPageBlock } from './appPageBlock';
import { documentToolbarItems } from './documentToolbar';
import { DocumentToolRow } from './DocumentToolRow';
import { useAppPagesAvailable } from '@/appPages/useAppPages';
import {
  enterForInputMethod,
  insertMention,
  mentionAndPageItems,
  MentionMenu,
  NO_PAGES,
  PageLinkMenu,
  PagesSearchedFor,
  pageItems,
  usePageSearch,
  useDocMentionables,
  type MentionItem,
} from './mention';
import { useIssueKeyLinks } from './issueKeyLinks';
import './blocknote.css';
import { keyCaps } from './keyCaps';
import './editor.css';
import { Hint } from '@/components/Hint';
import { DocumentFilePanel } from './FilePanel';
import { slashMatch } from './slashMatch';
import { tableCues } from './tableCue';
import { phoneMenuOptions } from './phoneMenu';

type Editor = DocumentEditor;

/** The file panel opens under its block and stays there, 8 px below: it never flips up over the block before, and
 *  the blocks after it make room for it (FilePanel.tsx). */
const FILE_PANEL_BELOW = {
  useFloatingOptions: {
    placement: 'bottom' as const,
    middleware: [{ name: 'below', fn: ({ y }: { y: number }) => ({ y: y + 8 }) }],
  },
};

/** The format bar keeps clear of the sides of the page, however far to the right the words are, and scrolls where it is wider. */
const TOOLS_OVER = { elementProps: { style: { zIndex: 40, maxWidth: '100cqi', paddingInline: 12 } } };

/**
 * BlockNote says the size of what is on screen on the root, one value at a time, and reads the next after each: the whole
 * app is restyled five times as a page opens. Said together just before, its own say nothing new.
 */
function ScreenSize() {
  useLayoutEffect(() => {
    const seen = window.visualViewport;
    const [top, left, width, height, scale] = [seen?.offsetTop ?? 0, seen?.offsetLeft ?? 0, seen?.width ?? innerWidth, seen?.height ?? innerHeight, seen?.scale ?? 1];
    const { style } = document.documentElement;
    for (const [name, px] of Object.entries({ top, left, width, height })) style.setProperty(`--bn-vv-${name}`, `${px}px`);
    style.setProperty('--bn-vv-scale', `${scale}`);
  }, []);
  return null;
}

const Tools = () => <FormattingToolbar>{documentToolbarItems()}</FormattingToolbar>;

const SLASH_GROUPS = ['Text', 'Headings', 'Lists', 'Media', 'Database', 'Board', 'Apps', 'Callout', 'Code'] as const;
type SlashGroup = (typeof SLASH_GROUPS)[number];
/** BlockNote's own slash items, by key: the group each one sits in, and any wording changes. */
const SLASH_DEFAULTS: Record<string, { group: SlashGroup; title?: string; subtext?: string; aliases?: string[] }> = {
  // Item titles must not equal a group name: the menu keys group labels and items by these strings.
  paragraph: { group: 'Text', title: 'Paragraph', subtext: 'Plain text' },
  divider: { group: 'Text', title: 'Divider', subtext: 'A line between sections' },
  heading: { group: 'Headings', title: 'Heading 1', subtext: 'Large section heading' },
  heading_2: { group: 'Headings', title: 'Heading 2', subtext: 'Medium section heading' },
  heading_3: { group: 'Headings', title: 'Heading 3', subtext: 'Small section heading' },
  bullet_list: { group: 'Lists', title: 'Bulleted list' },
  numbered_list: { group: 'Lists', title: 'Numbered list' },
  check_list: { group: 'Lists', title: 'To-do list', aliases: ['todo', 'task'] },
  toggle_list: { group: 'Lists', title: 'Toggle list', subtext: 'Content that folds away' },
  image: { group: 'Media', title: 'Image' },
  video: { group: 'Media', title: 'Video' },
  audio: { group: 'Media', title: 'Audio' },
  file: { group: 'Media', title: 'File' },
  table: { group: 'Database', title: 'Table', subtext: 'Rows and columns in this page' },
  quote: {
    group: 'Callout',
    title: 'Highlighted note',
    subtext: 'Set a note apart from the text',
    aliases: ['note', 'info', 'quote', 'highlight'],
  },
  code_block: { group: 'Code', title: 'Code block', subtext: 'Code with syntax highlighting' },
};

/** Opens the list of pages at the caret, as typing [[ does. */
function pickPage(editor: DocumentEditor) {
  editor.focus();
  editor.getExtension(SuggestionMenu)?.openSuggestionMenu('[[');
}

/** The slash menu: BlockNote's blocks grouped for a page, plus the database entries, and App Pages where the
 *  backend has them. */
function documentSlashItems(editor: DocumentEditor, createDatabase: () => void, appPages = false) {
  const defaults = getDefaultReactSlashMenuItems(editor).flatMap((item) => {
    const meta = SLASH_DEFAULTS[(item as { key?: string }).key ?? ''];
    if (!meta) return [];
    return [
      {
        ...item,
        group: meta.group,
        title: meta.title ?? item.title,
        subtext: meta.subtext ?? item.subtext,
        aliases: [...(item.aliases ?? []), ...(meta.aliases ?? [])],
        badge: keyCaps(item.badge),
      },
    ];
  });
  const custom = [
    {
      key: 'page_link',
      title: 'Page link',
      subtext: 'A link to another page. You can also type [[',
      group: 'Text' as SlashGroup,
      aliases: ['link', 'mention', 'reference'],
      icon: <Link2 size={18} />,
      onItemClick: () => pickPage(editor),
    },
    {
      key: 'database_inline',
      title: 'Database (inline)',
      subtext: 'A new database, shown in this page',
      group: 'Database' as SlashGroup,
      aliases: ['database', 'inline', 'collection', 'table'],
      icon: <Database size={18} />,
      onItemClick: createDatabase,
    },
    {
      key: 'database_linked',
      title: 'Linked view of database',
      subtext: 'A live view of a database that stays in sync',
      group: 'Database' as SlashGroup,
      aliases: ['linked', 'view', 'embed'],
      icon: <Link2 size={18} />,
      onItemClick: () => insertDatabaseBlock(editor),
    },
    {
      key: 'board_linked',
      title: 'Board view of database',
      subtext: 'A live board of a database, by status',
      group: 'Board' as SlashGroup,
      aliases: ['board', 'kanban', 'linked'],
      icon: <LayoutGrid size={18} />,
      onItemClick: () => insertDatabaseBlock(editor),
    },
    ...(appPages
      ? [
          {
            key: 'app_page',
            title: 'App',
            subtext: 'A live app or widget, shown in this page',
            group: 'Apps' as SlashGroup,
            aliases: ['app', 'dashboard', 'widget', 'embed', 'intelligent'],
            icon: <AppWindow size={18} />,
            onItemClick: () => insertAppPageBlock(editor),
          },
        ]
      : []),
  ];
  return [...defaults, ...custom].sort((a, b) => SLASH_GROUPS.indexOf(a.group) - SLASH_GROUPS.indexOf(b.group));
}

export function BlockNoteRender({
  editor,
  editable,
  projectId,
}: {
  editor: unknown;
  editable: boolean;
  projectId: Id<'projects'> | null;
}) {
  const { resolvedTheme } = useTheme();
  const mobile = useIsMobile();
  const container = useRef<HTMLDivElement>(null);
  const focusEditorAfterMenu = useRef(false);
  const [inTable, setInTable] = useState(false);
  const [dock, setDock] = useState<HTMLDivElement | null>(null);
  const [focused, setFocused] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const instance = editor as Editor;
  const convex = useConvex();
  const context = useContext(DatabaseBlockContext);
  const mentionables = useDocMentionables(context?.docId, editable);
  const searchPages = usePageSearch(editable ? context?.workspaceId : undefined, context?.docId);
  // @ lists people and agents at once; pages join the list when their search answers, for what is typed then.
  const [pagesFound, setPagesFound] = useState(NO_PAGES);
  const mentionMenuItems = useCallback(
    (typed: string) => mentionAndPageItems(mentionables, typed, pagesFound, searchPages, setPagesFound),
    [mentionables, pagesFound, searchPages],
  );
  const pageLinkItems = useCallback(
    async (typed: string) => {
      const found = await searchPages(typed);
      return found.typed === typed.trim() ? pageItems(found.pages) : [];
    },
    [searchPages],
  );
  useIssueKeyLinks(instance, context?.workspaceId);
  const appPages = useAppPagesAvailable(editable ? context?.workspaceId : undefined);
  // On a phone a menu keeps clear of the screen's edges and the keyboard.
  const menuOnPhone = mobile ? phoneMenuOptions : undefined;
  const createDatabase = () => {
    if (!context) return;
    createInlineDatabase(convex, { workspaceId: context.workspaceId, projectId }).then(
      (props) => insertDatabaseBlock(instance, props),
      (error: unknown) => toast.error(errorText(error)),
    );
  };
  const linkToPage = () => pickPage(instance);
  const showTools = editable && mobile && (focused || menuOpen);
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
        const toolbar = el.querySelector<HTMLElement>('.doc-tools:not([inert])');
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
          Math.max(bounds.top, scroll.querySelector('.page-bar, .atlas-header')?.getBoundingClientRect().bottom ?? bounds.top) +
          12;
        const bottom = Math.min(bounds.bottom, toolbar?.getBoundingClientRect().top ?? bounds.bottom) - 12;
        if (rect.bottom > bottom) scroll.scrollTop += rect.bottom - bottom;
        else if (rect.top < top) scroll.scrollTop -= top - rect.top;
      });
    };
    const size = new ResizeObserver(update);
    size.observe(el);
    const stopWatching = observeOncePerFrame(document.body, { childList: true, subtree: true }, () => {
      if (el.querySelector('.doc-tools:not([inert])') !== watched) update();
    });
    const stopSelection = instance.onSelectionChange(update);
    const stopChange = instance.onChange(update);
    viewport?.addEventListener('resize', update);
    viewport?.addEventListener('scroll', update);
    window.addEventListener('resize', update);
    update();
    return () => {
      cancelAnimationFrame(frame);
      size.disconnect();
      stopWatching();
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
    const cues = tableCues();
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
      cues.watch(instance.domElement ?? el);
    };
    label();
    const timer = setTimeout(label, 0);
    // The slash menu is portalled outside the editor container, so this watches the page: once a frame, since every
    // keystroke, menu and toast anywhere in the app is a mutation here, and label() reads every table.
    const stopWatching = observeOncePerFrame(
      document.body,
      { childList: true, subtree: true, attributes: true, attributeFilter: ['aria-expanded'] },
      label,
    );
    return () => {
      clearTimeout(timer);
      stopWatching();
      cues.stop();
    };
  }, [instance]);

  const add = (type: 'paragraph' | 'heading' | 'bulletListItem' | 'table' | 'codeBlock') => {
    focusEditorAfterMenu.current = true;
    const [block] = instance.insertBlocks([{ type }], instance.getTextCursorPosition().block, 'after');
    instance.setTextCursorPosition(block, 'start');
    instance.focus();
  };
  return (
    <div
      ref={container}
      className="document-editor min-w-0"
      onKeyDownCapture={(event) => {
        const menuOpen = !!instance.getExtension(SuggestionMenu)?.shown();
        if (enterForInputMethod(event.nativeEvent, instance.domElement, menuOpen)) event.stopPropagation();
      }}
      onFocus={() => setFocused(true)}
      onBlur={(event) => {
        const next = event.relatedTarget;
        if (!(next instanceof Node) || !event.currentTarget.contains(next)) setFocused(false);
      }}
    >
      {editable && mobile && (
        <DocumentToolRow
          shown={showTools}
          onDone={() => {
            if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
            setFocused(false);
          }}
        >
          <div ref={setDock} className="bn-container" />
          <DropdownMenu
            onOpenChange={(open) => {
              setMenuOpen(open);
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
          <Hint label="Undo">
            <Button
              variant="ghost"
              size="icon-sm"
              className="touch-face"
              aria-label="Undo"
              onClick={() => instance.undo()}
            >
              <Undo2 />
            </Button>
          </Hint>
          <Hint label="Redo">
            <Button
              variant="ghost"
              size="icon-sm"
              className="touch-face"
              aria-label="Redo"
              onClick={() => instance.redo()}
            >
              <Redo2 />
            </Button>
          </Hint>
          <Button variant="ghost" size="sm" className="touch-face" onClick={linkToPage}>
            <Link2 />
            Page link
          </Button>
        </DocumentToolRow>
      )}
      <ScreenSize />
      <BlockNoteView
        data-kept
        editor={instance}
        editable={editable}
        theme={resolvedTheme === 'dark' ? 'dark' : 'light'}
        slashMenu={false}
        formattingToolbar={false}
        sideMenu={!mobile}
        tableHandles={!mobile}
        filePanel={false}
      >
        {/* The app's own file panel: a button, not the browser's file field, and room made for it (F43). */}
        <FilePanelController filePanel={DocumentFilePanel} floatingUIOptions={FILE_PANEL_BELOW} />
        {/* BlockNote's toolbar, with a file download that works in the desktop app (documentToolbar.tsx). It comes up
            over what is selected. On a phone it stays over the keyboard, where a thumb can reach it. */}
        {!mobile && editable && <FormattingToolbarController formattingToolbar={Tools} floatingUIOptions={TOOLS_OVER} />}
        {dock && showTools && createPortal(<Tools />, dock)}
        <SuggestionMenuController
          triggerCharacter="/"
          getItems={async (query) =>
            slashMatch(documentSlashItems(instance, createDatabase, appPages), query)
          }
          floatingUIOptions={menuOnPhone}
        />
        {editable && (
          <PagesSearchedFor.Provider value={pagesFound.typed}>
            <SuggestionMenuController<(query: string) => Promise<MentionItem[]>>
              triggerCharacter="@"
              getItems={mentionMenuItems}
              suggestionMenuComponent={MentionMenu}
              onItemClick={(item) => insertMention(instance, item)}
              floatingUIOptions={menuOnPhone}
            />
          </PagesSearchedFor.Provider>
        )}
        {editable && (
          <SuggestionMenuController<(query: string) => Promise<MentionItem[]>>
            triggerCharacter="[["
            getItems={pageLinkItems}
            suggestionMenuComponent={PageLinkMenu}
            onItemClick={(item) => insertMention(instance, item)}
            floatingUIOptions={menuOnPhone}
          />
        )}
      </BlockNoteView>
    </div>
  );
}

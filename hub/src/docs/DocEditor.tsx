import { Suspense, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { BlockNoteRender } from '@/lib/lazyPages';
import { BlockNoteEditor, createExtension, docToBlocks } from '@blocknote/core';
import type { Transaction } from '@tiptap/pm/state';
import { useConvex, useMutation, useQuery } from 'convex/react';
import { toast } from 'sonner';
import { atlasDocumentSchema, DatabaseBlockContext, type DocumentEditor } from './databaseBlock';
import { useBlockNoteSync } from '@convex-dev/prosemirror-sync/blocknote';
import { PagePicker } from '@/knowledge/PagePicker';
import { IssueKeyLinks } from './issueKeyLinks';
import { fileId, useDocumentAttachments } from '@/knowledge/attachments';
import { homeScopedKey, saveHomeItem } from '@/homes/scope';
import { filePaste } from './filePaste';
import { startBody } from './startBody';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { retryDelay, untilSaved, type SaveStatus } from './saveState';
import { hasUnsaved, useSaveGuard } from './saveGuard';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import { glideIntoView } from '@/lib/motion';
import { errorText } from '@/lib/errors';
import { saveDownload, saveProblem, toastSaved } from '@/lib/saveDownload';
import { confirmAction } from '@/lib/confirm';
import {
  NativeDocDraft,
  ProfileDraftBackup,
  nativeDrafts,
  nativeHistoryPlugin,
  nativeRead,
  nativeSaveDraft,
  nativeSubmit,
  submitNativeDraft,
  type NativeSnapshot,
} from './nativeSync';

/** What the page chrome can ask of the editor. */
export type DocEditorHandle = {
  /** Resolves once every local edit has been acknowledged by the server; rejects if that takes too long. */
  flush: () => Promise<void>;
  /** Scrolls a block into view: a heading from the outline, or a mention's block from the inbox. */
  jump: (blockId: string) => void;
  /** Puts the caret in the page body. */
  focus: () => void;
  /** Enter in the title: the caret goes to the start of the body, and nothing is written (startBody.ts). */
  startBody: () => void;
};
export type OutlineItem = { id: string; level: number; text: string };

const DATA_LOSS = 'could not be flushed';
/** What the server says of a file pasted in from another page (convex/filesAccess.ts checkFileLinks). */
const FILE_ELSEWHERE = 'That file is attached to another page. Upload it to this page instead.';

type DocEditorProps = {
  docId: Id<'docs'>;
  workspaceId: Id<'workspaces'>;
  projectId?: Id<'projects'> | null;
  editable: boolean;
  onReady?: (handle: DocEditorHandle | null) => void;
  onOutline?: (items: OutlineItem[]) => void;
};

function Opening({ preparing = false }: { preparing?: boolean }) {
  return (
    <p className="px-3 text-base text-muted-foreground sm:px-[54px]">
      {preparing ? 'Preparing the page…' : 'Opening editor…'}
    </p>
  );
}

export function DocEditor(props: DocEditorProps) {
  const desktop = typeof window !== 'undefined' && '__KRNL_LOCAL__' in window;
  const native = useQuery(nativeRead, desktop ? { id: props.docId } : 'skip');
  if (desktop && !native) return <Opening />;
  if (native?.kind === 'snapshot' || native?.kind === 'waiting') {
    return (
      <NativeSharedEditor
        key={props.docId}
        {...props}
        snapshot={native.kind === 'snapshot' ? native : null}
        updateToken={native.baseToken}
      />
    );
  }
  return <StandaloneDocEditor {...props} />;
}

function useAttachmentPaste(docId: Id<'docs'>) {
  const copy = useMutation(api.filesAccess.copyBatch);
  return useMemo(() => createExtension({
    key: 'documentFilePaste',
    prosemirrorPlugins: [filePaste(
      fileId,
      (storageIds) => copy({ docId, storageIds: storageIds as Id<'_storage'>[] }),
      (error) => toast.error(errorText(error)),
    )],
  }), [copy, docId]);
}

function StandaloneDocEditor(props: DocEditorProps) {
  const { docId, editable } = props;
  const failed = useRef(false);
  // The home this editor opened in (its own client's), fixed for its life: see useSaveGuard.
  const client = useConvex();
  const [homeId] = useState(client.homeId);
  const { uploadFile, resolveFileUrl } = useDocumentAttachments(docId);
  const paste = useAttachmentPaste(docId);
  const sync = useBlockNoteSync<DocumentEditor>(api.prosemirror, docId, {
    editorOptions: { uploadFile, resolveFileUrl, schema: atlasDocumentSchema, extensions: [paste, IssueKeyLinks()] },
    onSyncError: (error) => {
      // Lost sends are retried below; the typing is also kept on this device until it saves.
      if (error.message.includes(DATA_LOSS))
        toast.error(
          'Some edits did not reach the server. They are kept on this device: reopen the page to restore them.',
        );
      else {
        failed.current = true;
        // The page does not save until the file is taken out again, so say why (KOB-406).
        if (errorText(error) === FILE_ELSEWHERE) toast.error(FILE_ELSEWHERE, { id: 'file-elsewhere' });
        console.warn('Document sync is retrying', error);
      }
    },
  });
  const editor = sync.editor;
  const { status, retry, backup, restore, discard } = useSaveGuard(editable ? editor : null, docId, failed, homeId);
  const flush = useMemo(() => (editor ? () => settled(editor) : undefined), [editor]);
  if (sync.isLoading || !editor || !flush) return <Opening preparing={!sync.isLoading} />;
  return (
    <EditorSurface {...props} editor={editor} flush={flush} status={status} retry={retry}>
      {backup && (
        <Card role="alert" className="mx-3 mb-3 flex flex-wrap items-center gap-2 px-3 py-2 text-sm sm:mx-[54px]">
          <span className="min-w-0 flex-1">
            This device has edits to this page from{' '}
            {new Date(backup.savedAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })} that did
            not save.
          </span>
          <Button size="sm" variant="secondary" onClick={restore}>
            Restore them
          </Button>
          <Button size="sm" variant="ghost" onClick={discard}>
            Discard
          </Button>
        </Card>
      )}
    </EditorSurface>
  );
}

const NATIVE_SYNC = 'krnl-native-doc-sync';
const NativeHistory = createExtension(() => ({
  key: 'krnl-native-history',
  prosemirrorPlugins: [nativeHistoryPlugin()],
}));

function requestId() {
  return crypto.randomUUID().replace(/-/g, '');
}

function showNativeContent(editor: DocumentEditor, draft: NativeDocDraft) {
  const tiptap = editor._tiptapEditor;
  const content = tiptap.schema.nodeFromJSON(JSON.parse(draft.content));
  if (tiptap.state.doc.eq(content)) return;
  tiptap.view.dispatch(
    tiptap.state.tr.replaceWith(0, tiptap.state.doc.content.size, content.content)
      .setMeta(NATIVE_SYNC, true).setMeta('addToHistory', false),
  );
}

/** A draft's key in this browser, in the home the editor was opened in (src/homes/scope.ts): Local keeps the
 *  key it always had. The home comes from the editor's own client, never the open home read later, so an
 *  editor closing on a switch keeps its typing in its own home. */
function browserDraftKey(homeId: string, user: string, key: string) {
  return homeScopedKey(`${user}.${key}`, homeId);
}

const LEGACY_DRAFT = 'previous-browser-draft';

function savedDraftKey(homeId: string, user: string, docId: string, session: string) {
  if (session === LEGACY_DRAFT) return homeScopedKey(NativeDocDraft.keyFor(docId, '').slice(0, -1), homeId);
  return browserDraftKey(homeId, user, NativeDocDraft.keyFor(docId, session));
}

function browserDraftSessions(homeId: string, user: string, docId: string) {
  try {
    const prefix = browserDraftKey(homeId, user, NativeDocDraft.keyFor(docId, ''));
    const storage = window.localStorage;
    const sessions = Array.from({ length: storage.length }, (_, i) => storage.key(i) ?? '')
      .filter((key) => key.startsWith(prefix))
      .map((key) => key.slice(prefix.length));
    if (storage.getItem(savedDraftKey(homeId, user, docId, LEGACY_DRAFT))) sessions.push(LEGACY_DRAFT);
    return sessions;
  } catch {
    return [];
  }
}

type NativeEditorProps = DocEditorProps & { snapshot: NativeSnapshot | null; updateToken: string };

function NativeSharedEditor({ snapshot, updateToken, ...props }: NativeEditorProps) {
  const client = useConvex();
  const profile = useQuery(nativeDrafts, { id: props.docId });
  const [initial, setInitial] = useState(snapshot?.content ? snapshot : null);
  const [session, setSession] = useState(requestId);
  const [recovered, setRecovered] = useState<{ session: string; value: string }>();
  const [pending, setPending] = useState(false);
  const [handled, setHandled] = useState<string[]>([]);
  if (snapshot?.content && !initial) setInitial(snapshot);
  if (!profile) return <Opening preparing />;

  const sessions = [...new Set([...profile.sessions, ...browserDraftSessions(client.homeId, profile.user, props.docId)])]
    .filter((saved) => saved !== session && !handled.includes(saved));
  const recover = async (session: string) => {
    try {
      let value: string | null = null;
      try {
        value = window.localStorage.getItem(savedDraftKey(client.homeId, profile.user, props.docId, session));
      } catch {
        // The profile journal is independent of the browser's origin or storage settings.
      }
      if (session !== LEGACY_DRAFT) value ??= (await client.query(nativeDrafts, { id: props.docId, session })).draft;
      if (value) {
        setSession(requestId());
        setRecovered({ session, value });
      }
      setHandled((list) => [...list, session]);
    } catch (error) {
      toast.error(errorText(error));
    }
  };

  return (
    <>
      {sessions.length > 0 && (
        <Card role="status" className="mx-3 mb-3 flex flex-wrap items-center gap-2 px-3 py-2 text-sm sm:mx-[54px]">
          <span>This profile has saved edits for this page.</span>
          {sessions.map((session) => (
            <Button key={session} size="sm" variant="secondary" disabled={pending} onClick={() => void recover(session)}>
              {session === LEGACY_DRAFT
                ? 'Recover previous browser draft'
                : sessions.length === 1 ? 'Recover draft' : `Recover draft ${session.slice(0, 6)}`}
            </Button>
          ))}
        </Card>
      )}
      {initial || recovered ? (
        <NativeDocEditor
          key={session}
          {...props}
          session={session}
          onPendingChange={setPending}
          user={profile.user}
          snapshot={initial}
          updateToken={updateToken}
          waiting={!snapshot?.content}
          recovered={recovered}
        />
      ) : <Opening preparing />}
    </>
  );
}

function NativeDocEditor({
  snapshot, updateToken, user, session, waiting, recovered, onPendingChange, ...props
}: NativeEditorProps & {
  user: string;
  session: string;
  waiting: boolean;
  recovered?: { session: string; value: string };
  onPendingChange: (pending: boolean) => void;
}) {
  const { docId, editable } = props;
  const client = useConvex();
  const { uploadFile, resolveFileUrl } = useDocumentAttachments(docId);
  const paste = useAttachmentPaste(docId);
  // The home this editor opened in, fixed for its life: its drafts stay there even when it closes on a switch.
  const [homeId] = useState(() => client.homeId);
  const [{ editor, draft, backup }] = useState(() => {
    const storage = {
      getItem: (key: string) => window.localStorage.getItem(browserDraftKey(homeId, user, key)),
      setItem: (key: string, value: string) => saveHomeItem(window.localStorage, browserDraftKey(homeId, user, key), value),
      removeItem: (key: string) => window.localStorage.removeItem(browserDraftKey(homeId, user, key)),
    };
    const backup = new ProfileDraftBackup(storage, (draft) => client.mutation(nativeSaveDraft, { id: docId, session, draft }));
    if (recovered) backup.seed(NativeDocDraft.keyFor(docId, session), recovered.value);
    const options = { uploadFile, resolveFileUrl, schema: atlasDocumentSchema };
    const headless = BlockNoteEditor.create({ ...options, _headless: true });
    const draft = new NativeDocDraft(headless.pmSchema, backup, docId, session, snapshot);
    const doc = headless.pmSchema.nodeFromJSON(JSON.parse(draft.content));
    const blocks = docToBlocks(doc);
    const editor: DocumentEditor = BlockNoteEditor.create({
      ...options,
      extensions: [NativeHistory(), paste, IssueKeyLinks()],
      initialContent: blocks.length ? blocks : undefined,
    });
    return { editor, draft, backup };
  });
  const [status, setStatus] = useState<SaveStatus>(draft.pending ? 'saving' : 'saved');
  const [conflict, setConflict] = useState(draft.conflicted);
  const [canDiscard, setCanDiscard] = useState(draft.canUseSyncedVersion());
  const [memoryOnly, setMemoryOnly] = useState(backup.memoryOnly);
  const [rejected, setRejected] = useState(draft.rejected);
  const wake = useRef<(delay?: number) => void>(() => {});
  const flush = useMemo(() => () => {
    wake.current();
    return untilSaved(() => draft.pending);
  }, [draft]);

  useEffect(() => {
    let stopped = false;
    let running = false;
    let again = false;
    let failures = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = (delay = 0) => {
      if (running) {
        again = true;
        return;
      }
      clearTimeout(timer);
      timer = setTimeout(() => void pump(), delay);
    };
    const flushBackup = async () => {
      try {
        await backup.flush();
      } finally {
        if (!stopped) setMemoryOnly(backup.memoryOnly || draft.memoryOnly);
      }
    };
    const pump = async () => {
      if (stopped) return;
      running = true;
      let delay: number | undefined;
      try {
        await flushBackup().catch(() => undefined);
        if (stopped) return;
        const view = editor._tiptapEditor.view;
        const send = editable && !draft.conflicted && !draft.rejected && draft.pending;
        let transaction: Transaction | undefined;
        if (send) {
          setStatus('saving');
          const sent = await submitNativeDraft(draft, requestId, async (request) => {
            await flushBackup().catch(() => undefined);
            return client.mutation(nativeSubmit, request);
          }, () => view.state);
          transaction = sent?.transaction;
          delay = sent?.result.kind === 'waiting' ? 1_000 : 0;
        } else if (!draft.pending || (draft.conflicted && !draft.canUseSyncedVersion())) {
          const result = await client.query(
            nativeRead, draft.conflicted ? { id: docId } : { id: docId, baseToken: draft.baseToken },
          );
          if (stopped) return;
          if (result.kind === 'waiting' || (result.kind === 'snapshot' && result.content === null)) {
            delay = 1_000;
          } else if (result.kind !== 'standalone') {
            transaction = draft.receive(result, undefined, view.state);
          }
        }
        if (stopped) return;
        if (transaction) view.dispatch(transaction.setMeta(NATIVE_SYNC, true));
        else showNativeContent(editor, draft);
        setConflict(draft.conflicted);
        setCanDiscard(draft.canUseSyncedVersion());
        setRejected(draft.rejected);
        setStatus(draft.pending ? 'saving' : 'saved');
        onPendingChange(draft.pending);
        failures = 0;
        await flushBackup();
      } catch (error) {
        if (stopped) return;
        setRejected(draft.rejected);
        setStatus('retrying');
        if (errorText(error) === FILE_ELSEWHERE) toast.error(FILE_ELSEWHERE, { id: 'file-elsewhere' });
        await flushBackup().catch(() => undefined);
        if (!draft.rejected) delay = retryDelay(failures++);
      } finally {
        running = false;
        if (!stopped && (delay !== undefined || again)) schedule(delay ?? 0);
        again = false;
      }
    };
    const onTransaction = ({ transaction, appendedTransactions }: {
      transaction: Transaction;
      appendedTransactions: Transaction[];
    }) => {
      if (transaction.getMeta(NATIVE_SYNC) || !editable || draft.conflicted) return;
      const steps = [transaction, ...appendedTransactions].flatMap(({ steps }) => steps);
      if (!steps.length) return;
      try {
        draft.append(steps, editor._tiptapEditor.state.doc);
        setStatus('saving');
        setRejected(draft.rejected);
      } catch {
        setStatus('retrying');
      }
      setMemoryOnly(backup.memoryOnly || draft.memoryOnly);
      onPendingChange(draft.pending);
      void flushBackup().catch(() => undefined);
      schedule(160);
    };
    const reconnect = () => schedule();
    wake.current = schedule;
    showNativeContent(editor, draft);
    editor._tiptapEditor.on('transaction', onTransaction);
    window.addEventListener('online', reconnect);
    window.addEventListener('offline', reconnect);
    schedule();
    return () => {
      stopped = true;
      clearTimeout(timer);
      editor._tiptapEditor.off('transaction', onTransaction);
      window.removeEventListener('online', reconnect);
      window.removeEventListener('offline', reconnect);
    };
  }, [backup, client, docId, draft, editable, editor, onPendingChange]);

  useEffect(() => {
    onPendingChange(draft.pending);
    if (!recovered) return;
    let active = true;
    void backup.flush().then(async () => {
      if (!active) return;
      if (recovered.session !== LEGACY_DRAFT) {
        await client.mutation(nativeSaveDraft, {
          id: docId, session: recovered.session, draft: null, previous: recovered.value,
        });
      }
      try {
        const key = savedDraftKey(homeId, user, docId, recovered.session);
        if (window.localStorage.getItem(key) === recovered.value) window.localStorage.removeItem(key);
      } catch {
        // The recovered copy is already durable in the profile.
      }
    }).catch(() => undefined);
    return () => { active = false; };
  }, [backup, client, docId, draft, homeId, onPendingChange, recovered, user]);

  useEffect(() => wake.current(), [updateToken]);

  const download = async () => {
    try {
      const blob = new Blob([draft.content], { type: 'application/json' });
      const saved = await saveDownload(blob, `document-draft-${docId}.json`);
      // A browser shows its own download, as it always did; the app says where the file went.
      if (saved.where === 'desktop') toastSaved(saved);
    } catch (error) {
      toast.error(saveProblem(error));
    }
  };
  const discard = async () => {
    if (!await confirmAction({
      title: 'Discard this device’s edits?',
      description: 'The editor will open the synced version of the page.',
      confirmLabel: 'Discard edits',
      destructive: true,
    })) return;
    try {
      draft.useSyncedVersion();
      showNativeContent(editor, draft);
      setConflict(draft.conflicted);
      setCanDiscard(draft.canUseSyncedVersion());
      setStatus('saved');
      onPendingChange(draft.pending);
      setMemoryOnly(backup.memoryOnly);
      void backup.flush().catch(() => undefined);
      wake.current();
    } catch (error) {
      toast.error(errorText(error));
    }
  };
  return (
    <EditorSurface
      {...props}
      editable={editable && !conflict && !waiting}
      editor={editor}
      flush={flush}
      status={conflict || memoryOnly || rejected ? 'saved' : status}
      retry={() => wake.current()}
    >
      {(conflict || waiting || rejected || memoryOnly || status === 'retrying') && draft.pending && (
        <Card role="alert" className="mx-3 mb-3 flex flex-wrap items-center gap-2 px-3 py-2 text-sm sm:mx-[54px]">
          {conflict && <span className="min-w-0 flex-1">This page changed on another device. Your draft is available below.</span>}
          {waiting && <span className="min-w-0 flex-1">Waiting for the rest of this page’s changes.</span>}
          {rejected && <span className="min-w-0 flex-1">The last edit was refused. Change or undo it to try again.</span>}
          {memoryOnly && (
            <span className="min-w-0 flex-1">This draft could not be saved on this device. Download it before closing the page.</span>
          )}
          <Button size="sm" variant="secondary" onClick={() => void download()}>Download draft</Button>
          {conflict && canDiscard && editable && <Button size="sm" variant="ghost" onClick={discard}>Discard edits</Button>}
        </Card>
      )}
    </EditorSurface>
  );
}

// Keep this inside the same Suspense boundary as the view. Until it mounts there is
// nowhere to put the caret if the reader has already pressed Enter in the title.
function EditorReady({ editor, flush, onReady }: {
  editor: DocumentEditor;
  flush: () => Promise<void>;
  onReady: DocEditorProps['onReady'];
}) {
  useEffect(() => {
    if (!onReady) return;
    onReady({
      flush,
      jump: (blockId) => scrollToBlock(editor, blockId),
      focus: () => editor.focus(),
      startBody: () => startBody(editor),
    });
    return () => onReady(null);
  }, [editor, flush, onReady]);
  return null;
}

function EditorSurface({
  docId, workspaceId, projectId, editable, onReady, onOutline, editor, flush, status, retry, children,
}: DocEditorProps & {
  editor: DocumentEditor;
  flush: () => Promise<void>;
  status: SaveStatus;
  retry: () => void;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!onOutline) return;
    let last = '';
    const read = () => {
      const items = outlineOf(editor);
      const key = JSON.stringify(items);
      if (key === last) return;
      last = key;
      onOutline(items);
    };
    read();
    return editor.onChange(read);
  }, [editor, onOutline]);
  return (
    <DatabaseBlockContext.Provider value={{ docId, workspaceId, editable }}>
      <Suspense fallback={<Opening />}>
        {children}
        <SaveStatusLine status={status} onRetry={retry} />
        {editable && open && (
          <div id="document-page-picker" className="mx-3 mb-3 border-y py-3 sm:mx-[54px]">
            <PagePicker
              workspaceId={workspaceId}
              excludeId={docId}
              label="Find a page to insert"
              onSelect={(hit) => {
                editor.createLink(new URL(hit.url, location.origin).href, hit.title);
                editor.focus();
                setOpen(false);
              }}
            />
          </div>
        )}
        <BlockNoteRender
          editor={editor}
          editable={editable}
          projectId={projectId ?? null}
          onInsertLink={() => setOpen((value) => !value)}
          linkPickerOpen={open}
        />
        <EditorReady editor={editor} flush={flush} onReady={onReady} />
      </Suspense>
    </DatabaseBlockContext.Provider>
  );
}

const STATUS_TEXT: Record<Exclude<SaveStatus, 'saved'>, string> = {
  saving: 'Saving…',
  retrying: 'Not saved yet. Retrying. Your edits are kept on this device.',
  offline: 'Offline. Your edits are kept on this device and will save when you reconnect.',
};

function SaveStatusLine({ status, onRetry }: { status: SaveStatus; onRetry: () => void }) {
  return (
    <div role="status" aria-live="polite" className="px-3 sm:px-[54px]">
      {status !== 'saved' && (
        <p
          className={`mb-2 flex flex-wrap items-center gap-x-2 text-sm ${status === 'saving' ? 'text-muted-foreground' : 'text-destructive'}`}
        >
          {STATUS_TEXT[status]}
          {status === 'retrying' && (
            <Button size="sm" variant="link" className="h-auto p-0" onClick={onRetry}>
              Retry now
            </Button>
          )}
        </p>
      )}
    </div>
  );
}

/**
 * Resolves when the editor has no local steps the server has not acknowledged. The sync
 * extension sends them on every local change; this only waits for those sends to land.
 */
function settled(editor: DocumentEditor) {
  return untilSaved(() => hasUnsaved(editor));
}

type AnyBlock = { id: string; type: string; props?: Record<string, unknown>; content?: unknown; children?: AnyBlock[] };

function outlineOf(editor: DocumentEditor): OutlineItem[] {
  const items: OutlineItem[] = [];
  const walk = (blocks: AnyBlock[]) => {
    for (const block of blocks) {
      if (block.type === 'heading') {
        const text = inlineText(block.content);
        if (text) items.push({ id: block.id, level: Number(block.props?.level) || 1, text });
      }
      if (block.children?.length) walk(block.children);
    }
  };
  walk(editor.document);
  return items;
}

function inlineText(content: unknown): string {
  if (!Array.isArray(content)) return '';
  return content
    .map((part: unknown) => {
      if (typeof part === 'string') return part;
      const node = part as { text?: unknown; content?: unknown };
      if (typeof node.text === 'string') return node.text;
      return inlineText(node.content);
    })
    .join('')
    .trim();
}

/** Scrolls to a block. The editor's view loads after it, so a page opened at a block waits for it a little. */
function scrollToBlock(editor: DocumentEditor, blockId: string, tries = 180) {
  const element = editor.domElement?.querySelector<HTMLElement>(`[data-id="${CSS.escape(blockId)}"]`);
  if (element) glideIntoView(element, { block: 'start' });
  else if (tries > 0) requestAnimationFrame(() => scrollToBlock(editor, blockId, tries - 1));
}

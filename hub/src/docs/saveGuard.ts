import { useEffect, useMemo, useRef, useState } from 'react';
import { getVersion, sendableSteps } from 'prosemirror-collab';
import { somebodyHere } from '@/lib/attention';
import { holdAwake } from '@/lib/awake';
import type { DocumentEditor } from './databaseBlock';
import {
  clearBackup,
  readBackup,
  retryDelay,
  saveStatus,
  SLOW_SAVE_MS,
  writeBackup,
  type PageBackup,
  type SaveStatus,
} from './saveState';

/** How often a page sends again by itself while nobody is at it: for about two minutes. What a page writes counts as a
 *  person (lib/attention.ts), so one the server never takes would keep a trial in KRNL Cloud awake for good. */
const TRIES_ALONE = 8;

/** Whether the editor holds typing the server does not have yet. */
export function hasUnsaved(editor: DocumentEditor) {
  const view = editor.prosemirrorView;
  if (!view) return false;
  try {
    return !!sendableSteps(view.state);
  } catch {
    // An editor without the sync plugin (the design preview) has nothing to send.
    return false;
  }
}

const open = new WeakSet<DocumentEditor>();

/** An editor gets its plugins, the sync among them, as it is first drawn. Until then nothing is typed in it and it follows no page. */
const drawn = (editor: DocumentEditor) => editor._tiptapEditor.state.plugins.length > 0;

/** Ends an editor as its page closes. Only then does it send what was typed while the last save was on its way, and stop
 *  following the page. One that closed before it was drawn has nothing to end. */
export function useEndEditor(editor: DocumentEditor | null) {
  useEffect(() => {
    if (!editor) return;
    open.add(editor);
    return () => {
      open.delete(editor);
      // React may only be putting the page back, as it does twice over in development.
      setTimeout(() => !open.has(editor) && drawn(editor) && editor._tiptapEditor.destroy());
    };
  }, [editor]);
}

/** How far the server has this page. Every edit it confirms moves this on. */
function confirmed(editor: GuardedEditor) {
  try {
    return getVersion(editor._tiptapEditor.state);
  } catch {
    return 0;
  }
}

/** The parts of the editor the guard uses. */
export type GuardedEditor = Pick<DocumentEditor, 'document' | 'onChange' | 'replaceBlocks' | '_tiptapEditor'>;

/**
 * Keeps typing safe until the server has it. The sync extension only sends again on the next
 * local change or server update, so a failed send would otherwise wait for more typing. This
 * resends with backoff, says when typing is unsaved, and keeps a copy on this device that is
 * offered back if the page closes before it saves.
 *
 * `homeId` is the home the editor was opened in, from its own client (`useConvex().homeId`), never the
 * open home read later: on a switch the next home is already open when this editor's cleanup keeps its
 * typing, and that typing belongs to the home it was typed in.
 */
export function useSaveGuard(
  editor: GuardedEditor | null,
  docId: string,
  failed: { current: boolean },
  homeId: string,
  unsaved: (editor: GuardedEditor) => boolean = hasUnsaved as (editor: GuardedEditor) => boolean,
) {
  const [status, setStatus] = useState<SaveStatus>('saved');
  // What this device kept of the page when it last closed unsaved, read once the editor opens.
  const kept = useMemo(() => (editor ? readBackup(docId, editor.document, homeId) : null), [editor, docId, homeId]);
  const [handled, setHandled] = useState<PageBackup | null>(null);
  const backup = kept && kept !== handled ? kept : null;
  const resend = useRef<() => void>(() => {});
  // The check the guard was opened with, for its life.
  const [isUnsaved] = useState(() => unsaved);
  useEffect(() => {
    if (!editor) return;
    let pendingSince: number | null = null;
    let version = confirmed(editor);
    let attempt = 0;
    let nextTry = 0;
    let backupTimer: ReturnType<typeof setTimeout> | undefined;
    const keep = () => {
      clearTimeout(backupTimer);
      backupTimer = undefined;
      try {
        if (isUnsaved(editor)) writeBackup(docId, editor.document, homeId);
      } catch {
        // The editor is already gone; the backup from the last change stands.
      }
    };
    const nudge = () => {
      // An empty update makes the sync extension send whatever is still unsent.
      const tiptap = editor._tiptapEditor;
      tiptap.emit('update', { editor: tiptap, transaction: tiptap.state.tr, appendedTransactions: [] });
    };
    const check = () => {
      const now = Date.now();
      if (!isUnsaved(editor)) {
        if (pendingSince !== null) clearBackup(docId, homeId);
        pendingSince = null;
        attempt = 0;
        nextTry = 0;
        failed.current = false;
        setStatus('saved');
        return;
      }
      // Someone who types without a stop always has something on its way. While edits arrive, nothing is late.
      if (version !== confirmed(editor)) {
        version = confirmed(editor);
        pendingSince = null;
        failed.current = false;
      }
      pendingSince ??= now;
      const online = navigator.onLine !== false;
      const late = failed.current || now - pendingSince > SLOW_SAVE_MS;
      if (online && late && now >= nextTry && (attempt < TRIES_ALONE || somebodyHere())) {
        nextTry = now + retryDelay(attempt++);
        nudge();
      }
      setStatus(saveStatus({ pendingSince, failed: failed.current, online, now }));
    };
    resend.current = () => {
      attempt = 0;
      nextTry = 0;
      failed.current = true;
      check();
    };
    // Writing down a long page holds up the next key. While the server confirms what is typed there is nothing to write.
    const keepUnlessSaved = (since: number) => {
      const reached = confirmed(editor);
      if (reached === since || !isUnsaved(editor)) return keep();
      backupTimer = setTimeout(keepUnlessSaved, 500, reached);
    };
    const stopChange = editor.onChange(() => {
      backupTimer ??= setTimeout(keepUnlessSaved, 500, confirmed(editor));
    });
    const timer = setInterval(check, 1_000);
    const reconnect = () => resend.current();
    window.addEventListener('online', reconnect);
    window.addEventListener('offline', check);
    window.addEventListener('pagehide', keep);
    return () => {
      // Leaving the page with unsaved typing: keep it here before the editor goes.
      keep();
      stopChange?.();
      clearInterval(timer);
      window.removeEventListener('online', reconnect);
      window.removeEventListener('offline', check);
      window.removeEventListener('pagehide', keep);
    };
  }, [editor, docId, failed, homeId, isUnsaved]);
  useEffect(() => (status === 'saved' ? undefined : holdAwake()), [status]);
  return {
    status,
    backup,
    retry: () => resend.current(),
    restore: () => {
      if (!editor || !backup) return;
      editor.replaceBlocks(editor.document, backup.blocks as DocumentEditor['document']);
      setHandled(backup);
    },
    discard: () => {
      clearBackup(docId, homeId);
      setHandled(backup);
    },
  };
}

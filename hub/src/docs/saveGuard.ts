import { useEffect, useMemo, useRef, useState } from 'react';
import { sendableSteps } from 'prosemirror-collab';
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
      pendingSince ??= now;
      const online = navigator.onLine !== false;
      if (online && (failed.current || now - pendingSince > SLOW_SAVE_MS) && now >= nextTry) {
        nextTry = now + retryDelay(attempt++);
        nudge();
      }
      setStatus(saveStatus({ pendingSince, failed: failed.current, online, now }));
    };
    resend.current = () => {
      nextTry = 0;
      failed.current = true;
      check();
    };
    const stopChange = editor.onChange(() => {
      if (!backupTimer) backupTimer = setTimeout(keep, 500);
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

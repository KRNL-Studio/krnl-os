import { useCallback, useEffect, useRef, useState, type ClipboardEvent, type DragEvent } from 'react';
import { useConvex } from 'convex/react';
import { useAuth } from '@/auth';
import { errorText } from '@/lib/errors';
import { uploadAttachment, type UploadTarget } from '@/knowledge/attachments';
import { isAdmin, useWorkspace } from '@/shell/workspace';
import type { ConvexReactClient } from '../backend/client';
import {
  admit,
  dragsFiles,
  filesIn,
  isImage,
  missingFunction,
  named,
  rememberUpload,
  turns,
  type FileArg,
  type IssueFile,
  type Limits,
} from './files';

/* Whether this backend takes attachments in chat and on issues: asked once per home. A definite answer is
   kept, "no such function" included, so a failed request (the network) asks again next time. */
const asked = new WeakMap<ConvexReactClient, Promise<Limits | null>>();

/** The core's attachment limits: undefined while asking, null where attaching is not offered (today's backend). */
export function useAttachLimits(): Limits | null | undefined {
  const client = useConvex();
  const [limits, setLimits] = useState<{ client: ConvexReactClient; value: Limits | null }>();
  useEffect(() => {
    let live = true;
    let answer = asked.get(client);
    if (!answer) {
      answer = client.query('attachments:limits', {}).then(
        (value: Limits) => value,
        (error: unknown) => {
          // Today's backend has no such function, so nothing is offered, and it is not asked again. Any other
          // failure is asked again on the next mount.
          if (!missingFunction(error)) asked.delete(client);
          return null;
        },
      );
      asked.set(client, answer);
    }
    void answer.then((value) => {
      if (live) setLimits({ client, value });
    });
    return () => {
      live = false;
    };
  }, [client]);
  return limits?.client === client ? limits.value : undefined;
}

/** One file in the box: uploading, ready to go with the post, or refused. */
export type Upload = {
  key: string;
  name: string;
  size: number;
  contentType: string;
  progress: number;
  status: 'uploading' | 'ready' | 'failed';
  /** Waiting for a turn: only a few files go up at once. */
  waiting?: boolean;
  error?: string;
  storageId?: FileArg['storageId'];
  /** A local picture of an image while it waits, revoked when it leaves the box. */
  preview?: string;
};

let next = 0;
// The core keeps at most eight unfinished uploads per person: files go up a few at a time, across every box.
const inTurn = turns(3);

/** Files uploading for `target` until a post carries them: add, cancel, and the ones ready to send. */
export function useUploads(target: UploadTarget | null, limits: Limits | null | undefined) {
  const { getAccessToken } = useAuth();
  const [uploads, setUploads] = useState<Upload[]>([]);
  const [refused, setRefused] = useState<string[]>([]);
  const controllers = useRef(new Map<string, AbortController>());
  const current = useRef(uploads);
  useEffect(() => {
    current.current = uploads;
  });
  const targetKey = target ? JSON.stringify(target) : '';
  const targetRef = useRef(target);
  useEffect(() => {
    targetRef.current = target;
  });

  const patch = (key: string, change: Partial<Upload>) =>
    setUploads((list) => list.map((u) => (u.key === key ? { ...u, ...change } : u)));

  const drop = useCallback((keys: string[]) => {
    for (const key of keys) {
      controllers.current.get(key)?.abort();
      controllers.current.delete(key);
    }
    setUploads((list) => {
      for (const u of list) if (keys.includes(u.key) && u.preview) URL.revokeObjectURL(u.preview);
      return list.filter((u) => !keys.includes(u.key));
    });
  }, []);

  // Another channel or issue starts with an empty box, and nothing of this one keeps uploading.
  useEffect(() => () => drop(current.current.map((u) => u.key)), [targetKey, drop]);

  const add = useCallback(
    (files: File[]) => {
      const where = targetRef.current;
      if (!where || !limits || !files.length) return;
      const { take, refused: no } = admit(
        files.map((f) => named(f)),
        current.current.length,
        limits,
      );
      setRefused(no);
      for (const file of take) {
        const key = `upload-${++next}`;
        const controller = new AbortController();
        controllers.current.set(key, controller);
        const type = file.type || 'application/octet-stream';
        const upload: Upload = {
          key,
          name: file.name,
          size: file.size,
          contentType: type,
          progress: 0,
          status: 'uploading',
          waiting: true,
          preview: isImage(type) ? URL.createObjectURL(file) : undefined,
        };
        setUploads((list) => [...list, upload]);
        inTurn(
          () =>
            uploadAttachment(where, file, getAccessToken, {
              signal: controller.signal,
              onProgress: (p) => patch(key, { progress: p }),
            }),
          () => patch(key, { waiting: false }),
        )
          .then((done) => {
            if (controller.signal.aborted) return;
            rememberUpload(done.storageId, file.size, type);
            patch(key, { status: 'ready', progress: 100, storageId: done.storageId, name: done.name || file.name });
          })
          .catch((error: unknown) => {
            if (controller.signal.aborted) return;
            patch(key, { status: 'failed', error: errorText(error) });
          })
          .finally(() => controllers.current.delete(key));
      }
    },
    [limits, getAccessToken],
  );

  const ready: FileArg[] = uploads
    .filter((u) => u.status === 'ready' && u.storageId)
    .map((u) => ({ storageId: u.storageId!, name: u.name }));
  const busy = uploads.some((u) => u.status === 'uploading');
  const failed = uploads.some((u) => u.status === 'failed');
  const clear = useCallback(() => drop(current.current.map((u) => u.key)), [drop]);
  const cancel = useCallback((key: string) => drop([key]), [drop]);
  // An upload that could not be attached stays in the box, saying why, until it is taken out.
  const fail = useCallback((key: string, error: string) => {
    setUploads((list) => list.map((u) => (u.key === key ? { ...u, status: 'failed', error } : u)));
  }, []);

  return {
    enabled: !!target && !!limits,
    limits,
    uploads,
    refused,
    dismissRefused: () => setRefused([]),
    add,
    cancel,
    fail,
    clear,
    ready,
    busy,
    failed,
  };
}

export type Uploads = ReturnType<typeof useUploads>;

/** Handlers that take files pasted or dropped on an area, and whether a drag with files is over it. */
export function useFileDrop(uploads: Uploads, disabled?: boolean) {
  const [over, setOver] = useState(false);
  const on = uploads.enabled && !disabled;
  return {
    over: on && over,
    onPaste: (e: ClipboardEvent) => {
      if (!on) return;
      const files = filesIn(e.clipboardData);
      if (!files.length) return;
      e.preventDefault();
      uploads.add(files);
    },
    onDragOver: (e: DragEvent) => {
      if (!on || !dragsFiles(e.dataTransfer)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
      setOver(true);
    },
    onDragLeave: (e: DragEvent) => {
      if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
      setOver(false);
    },
    onDrop: (e: DragEvent) => {
      setOver(false);
      if (!on) return;
      const files = filesIn(e.dataTransfer);
      if (!files.length) return;
      e.preventDefault();
      uploads.add(files);
    },
  };
}

/** Who may take a file off an issue: the person who attached it, or an admin (the core checks the same). */
export function useMayRemoveIssueFile() {
  const w = useWorkspace();
  return (file: IssueFile) => file.createdBy === w.me._id || isAdmin(w);
}

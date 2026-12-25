import { useCallback } from 'react';
import { useAuth } from '@/auth';
import { useConvex } from 'convex/react';
import { api } from '../../shared/api';
import type { Id, FileLink } from '../../shared/api';
import { activeHomeClient, activeHomeId, activeHomeOrigin, fetchOn } from '@/homes/active';
import { HOME_BEARER } from '@/homes/transport';
import { eitherSignal, type ConvexReactClient } from '../backend/client';
import { isImage } from '@/attachments/files';
import { pictureAt } from '@/lib/pictures';
import { MAX_UPLOAD_BYTES, UPLOAD_EMPTY, UPLOAD_TOO_LARGE } from '@/lib/uploadLimits';

export type DocumentAttachment = FileLink;
type TokenReader = () => Promise<string | null>;

export function fileId(url: string): Id<'_storage'> | undefined {
  const canonical = /^atlas:\/\/file\/([a-zA-Z0-9_-]+)$/.exec(url);
  if (canonical) return canonical[1] as Id<'_storage'>;
  try {
    const parsed = new URL(url, location.origin);
    const id = parsed.searchParams.get('storageId');
    const apiOrigin = new URL(import.meta.env.VITE_ATLAS_API_URL || location.origin).origin;
    const homeOrigin = activeHomeOrigin();
    // Only Atlas's own signed routes are interpreted as private file references: the page's API, or the open remote home's.
    if (
      (parsed.origin === location.origin || parsed.origin === apiOrigin || parsed.origin === homeOrigin) &&
      parsed.pathname.startsWith('/api/storage/') &&
      id
    )
      return id as Id<'_storage'>;
  } catch {
    /* External URLs remain normal editor URLs. */
  }
  return undefined;
}

const cancelled = () => new DOMException('Upload cancelled', 'AbortError');

/** One request of an upload, to `client`'s home (the page's own API with none). */
async function request(client: ConvexReactClient | null, path: string, init: RequestInit, tokenReader: TokenReader) {
  // A remote home's transport signs the request itself: this page's own token never goes there.
  const token = client?.transport.remote ? HOME_BEARER : await tokenReader();
  if (!token) throw new Error('Sign in again to upload a file.');
  if (client?.isClosed || init.signal?.aborted) throw cancelled();
  const response = await fetchOn(client, path, {
    ...init,
    headers: { ...init.headers, Authorization: `Bearer ${token}` },
  });
  if (!response.ok) {
    let message = `Upload failed (${response.status}).`;
    try {
      const body = (await response.json()) as { message?: string; error?: string | { message?: string } };
      message = body.message ?? (typeof body.error === 'string' ? body.error : body.error?.message) ?? message;
    } catch {
      /* Preserve the HTTP status when the response is not JSON. */
    }
    throw new Error(message);
  }
  return response;
}

/** What an upload is for: a page, which it is attached to at once, or an issue or a channel, whose comment,
 *  attach or message claims it afterwards (the core's own; today's backend takes only pages). */
export type UploadTarget = { docId: Id<'docs'> } | { issueId: Id<'issues'> } | { channelId: Id<'channels'> };

/** An upload for an issue or a channel: stored, but claimed by nothing yet, so it has no link. */
export type PendingUpload = { storageId: Id<'_storage'>; name: string; size: number; contentType: string };

export async function uploadDocumentAttachment(
  docId: Id<'docs'>,
  file: File,
  getAccessToken: TokenReader,
  options: { signal?: AbortSignal; onProgress?: (value: number) => void } = {},
): Promise<DocumentAttachment> {
  const result = await uploadAttachment({ docId }, file, getAccessToken, options);
  if (!('url' in result) || !result.url) throw new Error('The upload service returned an invalid file.');
  return result;
}

/** Upload `file` for `target`, with progress, stopping when `signal` aborts or its home closes. */
export async function uploadAttachment(
  target: UploadTarget,
  file: File,
  getAccessToken: TokenReader,
  options: { signal?: AbortSignal; onProgress?: (value: number) => void } = {},
): Promise<PendingUpload | DocumentAttachment> {
  // The home this upload is for, taken before anything is awaited: every request goes to it, and the upload
  // stops if that home closes (another home opened), so no chunk of it reaches another home.
  const client = activeHomeClient();
  const signal = eitherSignal(options.signal, client?.signal);
  try {
    return await uploadTo(client, client?.homeId ?? activeHomeId(), signal, target, file, getAccessToken, options);
  } catch (e) {
    // However it was stopped (cancelled, or its home closed), it reads as a cancelled upload.
    if (signal.aborted || client?.isClosed) throw cancelled();
    throw e;
  }
}

async function uploadTo(
  client: ConvexReactClient | null,
  homeId: string,
  signal: AbortSignal,
  target: UploadTarget,
  file: File,
  getAccessToken: TokenReader,
  options: { onProgress?: (value: number) => void },
): Promise<PendingUpload | DocumentAttachment> {
  const check = () => {
    if (signal.aborted || client?.isClosed) throw cancelled();
  };
  if (!file.size) throw new Error(UPLOAD_EMPTY);
  if (file.size > MAX_UPLOAD_BYTES) throw new Error(UPLOAD_TOO_LARGE);
  options.onProgress?.(0);
  const digest = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
  check();
  const sha256 = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
  const started = await request(
    client,
    '/api/attachments/start',
    {
      method: 'POST',
      signal,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...target,
        name: file.name,
        size: file.size,
        contentType: file.type || 'application/octet-stream',
        sha256,
      }),
    },
    getAccessToken,
  );
  const session = (await started.json()) as { uploadId: string; uploadKey: string; chunkBytes: number };
  check();
  if (
    !session.uploadId ||
    !session.uploadKey ||
    !Number.isInteger(session.chunkBytes) ||
    session.chunkBytes < 1 ||
    session.chunkBytes > 1024 * 1024
  )
    throw new Error('The upload service returned an invalid session.');
  const root = `/api/attachments/${encodeURIComponent(session.uploadId)}`;
  for (let offset = 0, index = 0; offset < file.size; offset += session.chunkBytes, index++) {
    const end = Math.min(offset + session.chunkBytes, file.size);
    check();
    await request(
      client,
      `${root}/chunk/${index}`,
      {
        method: 'PUT',
        signal,
        headers: { 'Content-Type': 'application/octet-stream', 'x-atlas-upload-key': session.uploadKey },
        body: file.slice(offset, end),
      },
      getAccessToken,
    );
    options.onProgress?.(Math.round((end / file.size) * 95));
  }
  check();
  const finished = await request(
    client,
    `${root}/finish`,
    { method: 'POST', signal, headers: { 'x-atlas-upload-key': session.uploadKey } },
    getAccessToken,
  );
  const result = (await finished.json()) as PendingUpload | DocumentAttachment;
  check();
  if (!result.storageId) throw new Error('The upload service returned an invalid file.');
  options.onProgress?.(100);
  // Named by home as well as page: a page with this id in another home has nothing new.
  if ('docId' in target)
    window.dispatchEvent(new CustomEvent('atlas:attachment-uploaded', { detail: { docId: target.docId, homeId } }));
  return result;
}

export function useDocumentAttachments(docId: Id<'docs'>) {
  const { getAccessToken } = useAuth();
  const backend = useConvex();
  const uploadFile = useCallback(
    async (file: File) => {
      const attachment = await uploadDocumentAttachment(docId, file, getAccessToken);
      return `atlas://file/${attachment.storageId}`;
    },
    [docId, getAccessToken],
  );
  const resolveFileUrl = useCallback(
    async (url: string) => {
      const storageId = fileId(url);
      if (!storageId) return url;
      const attachment = await backend.query(api.filesAccess.read, { storageId });
      if (!attachment) throw new Error('This file is unavailable or you no longer have access.');
      // As wide as the page's column at most (`--docs-width` less its gutters). Opening the file takes it whole (openFile.ts).
      return isImage(attachment.contentType) ? pictureAt(attachment.url, 720) : attachment.url;
    },
    [backend],
  );
  return { uploadFile, resolveFileUrl, getAccessToken };
}

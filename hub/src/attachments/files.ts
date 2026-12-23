import { api, type FileArg, type FileMetadata } from '../../shared/api';
import type { FunctionReturnType } from 'convex/server';

export type { FileArg, IssueFile } from '../../shared/api';

// Only the optimistic copy can still be on its way.
export type AttachedFile = FileMetadata & { sending?: boolean };
export type Limits = FunctionReturnType<typeof api.attachments.limits>;

export const issueFiles = api.attachments.issueFiles;
export const attachToIssue = api.attachments.attachToIssue;
export const removeFromIssue = api.attachments.removeFromIssue;
export const removeFromMessage = api.attachments.removeFromMessage;

/* What this tab knows of its own finished uploads, so a message on its way shows its files at once. */
const uploaded = new Map<string, { size: number; contentType: string }>();

/** Note an upload of this tab's that has finished. */
export function rememberUpload(storageId: string, size: number, contentType: string) {
  uploaded.set(storageId, { size, contentType });
}

/** The files a message on its way carries, as the chat shows them until the server's copy arrives. */
export function sendingFiles(files: FileArg[] | undefined): AttachedFile[] {
  return (files ?? []).map((f) => ({
    ...f,
    size: uploaded.get(f.storageId)?.size ?? 0,
    contentType: uploaded.get(f.storageId)?.contentType ?? 'application/octet-stream',
    sending: true,
  }));
}

/** A line that names a message or comment by its files, for one with no words. */
export function filesLine(files: { name: string }[]): string {
  if (!files.length) return '';
  if (files.length === 1) return `a file: ${files[0].name}`;
  return `${files.length} files: ${files.map((f) => f.name).join(', ')}`;
}

/** A size as a person reads it: bytes, KB or MB. */
export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.ceil(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** Whether a file shows as a picture: an image type a browser draws. Every use draws it in an <img>, where an
 *  SVG runs nothing, and the server sends an SVG under its own type for that. Opened from its
 *  link, an SVG downloads. */
export function isImage(contentType: string): boolean {
  // Read as the server reads it: the type without its parameters (charset and the like).
  return /^image\/(png|jpe?g|gif|webp|avif|bmp|svg\+xml)$/i.test(contentType.split(';')[0].trim());
}

/** Which of `files` may be added beside `held` already in the box, and why each other one may not. */
export function admit(files: File[], held: number, limits: Limits): { take: File[]; refused: string[] } {
  const take: File[] = [];
  const refused: string[] = [];
  for (const file of files) {
    const name = file.name || 'This file';
    if (!file.size) refused.push(`${name} is empty.`);
    else if (file.size > limits.maxBytes)
      refused.push(`${name} is ${formatSize(file.size)}. A file can be ${formatSize(limits.maxBytes)} at most.`);
    else if (held + take.length >= limits.filesAtOnce)
      refused.push(`${name} was left out: attach up to ${limits.filesAtOnce} files at a time.`);
    else take.push(file);
  }
  return { take, refused };
}

/** A pasted picture has no name of its own ("image.png"): give it one that says when it was pasted. */
export function named(file: File, now: Date = new Date()): File {
  if (file.name && file.name !== 'image.png') return file;
  const ext = file.type.split('/')[1]?.replace('jpeg', 'jpg') || 'png';
  const stamp = now.toISOString().slice(0, 19).replace('T', ' ').replace(/:/g, '.');
  return new File([file], `Pasted image ${stamp}.${ext}`, { type: file.type, lastModified: file.lastModified });
}

/** The files a paste or a drop carries, if any. Text alone gives none, so the box takes it as usual. */
export function filesIn(data: DataTransfer | null): File[] {
  if (!data) return [];
  const files = Array.from(data.files ?? []);
  if (files.length) return files;
  return Array.from(data.items ?? [])
    .filter((item) => item.kind === 'file')
    .map((item) => item.getAsFile())
    .filter((file): file is File => file !== null);
}

/** Runs work `atOnce` at a time; the rest wait their turn, in order. `onStart` says when one's turn comes. */
export function turns(atOnce: number) {
  let running = 0;
  const queue: (() => void)[] = [];
  return async <T>(work: () => Promise<T>, onStart?: () => void): Promise<T> => {
    if (running < atOnce) running++;
    else await new Promise<void>((start) => queue.push(start));
    try {
      onStart?.();
      return await work();
    } finally {
      // The turn passes straight to the next one waiting, or frees up.
      const following = queue.shift();
      if (following) following();
      else running--;
    }
  };
}

/** Whether a drag carries files, so the box shows it takes them. */
export function dragsFiles(data: DataTransfer | null): boolean {
  return !!data && Array.from(data.types ?? []).includes('Files');
}

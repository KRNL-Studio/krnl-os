import { ConvexError } from 'convex/values';
import { errorText } from '@/lib/errors';
import { MAX_UPLOAD_BYTES, UPLOAD_EMPTY, UPLOAD_TOO_LARGE } from '@/lib/uploadLimits';

/** The room left between the panel and the block after it: the panel's 8 px offset, then 8 px of air. */
export const PANEL_GAP = 16;

/**
 * The style that moves the blocks after `blockId` down by the panel's height, so the panel sits in that room
 * instead of over them (F43). A style rule rather than a style on the block: ProseMirror owns the block's element.
 */
export function roomBelow(blockId: string, height: number) {
  // Block ids are UUIDs; anything else is not written into a style rule.
  if (!height || !/^[A-Za-z0-9_-]+$/.test(blockId)) return '';
  return `.document-editor .bn-block-outer[data-id="${blockId}"] { margin-bottom: ${Math.ceil(height) + PANEL_GAP}px; }`;
}

/** Only a web address can be shown or played from a link; anything else (`javascript:`, `data:`) is refused. */
export function webLink(value: string) {
  if (!/^https?:\/\/\S+$/i.test(value)) return false;
  try {
    return !!new URL(value).hostname;
  } catch {
    return false;
  }
}

/** Whether `file` is a kind the block takes, by its `accept` list (`image/*`, `.pdf`, `video/mp4`). */
export function accepts(file: File, accept: string | undefined) {
  const kinds = (accept ?? '')
    .split(',')
    .map((kind) => kind.trim().toLowerCase())
    .filter(Boolean);
  // The File block names every kind.
  if (!kinds.length || kinds.includes('*/*')) return true;
  const type = file.type.toLowerCase();
  const name = file.name.toLowerCase();
  return kinds.some((kind) =>
    kind.startsWith('.') ? name.endsWith(kind) : kind.endsWith('/*') ? type.startsWith(kind.slice(0, -1)) : type === kind,
  );
}

/**
 * What is wrong with a chosen file before it is sent, or '' when nothing is: one the block does not show (the
 * picker can be set to any file), an empty one, or one past the upload service's limit (uploadLimits.ts).
 */
export function fileProblem(file: File, accept: string | undefined, kind: string) {
  if (!accepts(file, accept)) return `That file is not ${kind}. Choose ${kind}.`;
  if (!file.size) return UPLOAD_EMPTY;
  if (file.size > MAX_UPLOAD_BYTES) return UPLOAD_TOO_LARGE;
  return '';
}

/**
 * What a failed upload says: the server's own words when it sent some (a sign-in, quota or access message), and
 * otherwise, for a dropped connection, that trying again may work.
 */
export function uploadError(error: unknown) {
  if (error instanceof ConvexError) return errorText(error);
  if (error instanceof Error && !(error instanceof TypeError) && error.name !== 'AbortError' && error.message) return error.message;
  return 'Could not upload. Try again.';
}

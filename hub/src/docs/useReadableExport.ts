import { useCallback } from 'react';
import { useConvex } from 'convex/react';
import { toast } from 'sonner';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import { fileId } from '@/knowledge/attachments';
import { readableMarkdown, type ExportBlock, type LossKind, type Losses } from './markdownExport';

/** What the server says of a stored file: where to read it, and how big it is. */
export type StoredFile = { url: string; size: number | null; contentType: string };

/** How many characters `bytes` of a file take as a `data:` address. */
export const dataLength = (bytes: number, contentType: string) =>
  `data:${contentType};base64,`.length + Math.ceil(bytes / 3) * 4;

/**
 * An image's bytes as a `data:` address: read through the same signed link the page shows it with. An image that
 * would take more than `room` characters is never read: its stored size says so first, and if the server sends
 * more than that the read stops before the body is taken. A phone tab would not survive reading 150 MB to drop it.
 */
export async function imageAsData(
  url: string,
  room: number,
  resolve: (storageId: Id<'_storage'>) => Promise<StoredFile | undefined>,
) {
  const storageId = fileId(url);
  const stored = storageId ? await resolve(storageId) : undefined;
  if (!stored || !stored.contentType.startsWith('image/')) return undefined;
  const size = stored.size;
  const known = typeof size === 'number' && Number.isFinite(size);
  if (typeof size === 'number' && known && dataLength(size, stored.contentType) > room) return undefined;
  const response = await fetch(new URL(stored.url, location.href));
  const sent = Number(response.headers.get('content-length') ?? Number.NaN);
  // With no size from either the store or the server, the read could be any length: it is not started.
  const tooBig = Number.isFinite(sent) ? dataLength(sent, stored.contentType) > room : !known;
  if (!response.ok || tooBig) {
    await response.body?.cancel().catch(() => undefined);
    return undefined;
  }
  const blob = await response.blob();
  if (!blob.type.startsWith('image/') || dataLength(blob.size, blob.type) > room) return undefined;
  return new Promise<string | undefined>((done) => {
    const reader = new FileReader();
    reader.onload = () => done(typeof reader.result === 'string' ? reader.result : undefined);
    reader.onerror = () => done(undefined);
    reader.readAsDataURL(blob);
  });
}

/** How each kind of loss is named, and whether it reads as more than one. Kinds of formatting come first, then
 *  the things left out, counted. */
const NAMES: Record<LossKind, (n: number) => [string, boolean]> = {
  colours: () => ['colours', true],
  underline: () => ['underline', false],
  alignment: () => ['alignment', false],
  toggles: () => ['toggles', true],
  mergedCells: () => ['merged cells', true],
  headerlessTable: () => ['the setting for tables without a header row', false],
  listRestart: () => ['list restarts at one', true],
  headerColumn: () => ['a header column', false],
  columnWidths: () => ['column widths', true],
  lineBreaks: () => ['some line breaks', true],
  indents: () => ['indents', true],
  formatting: () => ['some bold, italic, strikethrough or code', false],
  images: (n) => (n === 1 ? ['one image', false] : [`${n} images`, true]),
  files: (n) => (n === 1 ? ['one file', false] : [`${n} files`, true]),
  views: (n) => (n === 1 ? ['a database view', false] : [`${n} database views`, true]),
  apps: (n) => (n === 1 ? ['an app page', false] : [`${n} app pages`, true]),
  blocks: (n) => (n === 1 ? ['a block', false] : [`${n} blocks`, true]),
};

/**
 * The one warning an export gives when the Markdown leaves something out, naming each kind once: "Some formatting
 * does not fit in Markdown: colours and 2 files were left out." Undefined when nothing was.
 */
export function lossMessage(losses: Losses, copied = false) {
  const named = (Object.keys(NAMES) as LossKind[]).filter((kind) => losses[kind]).map((kind) => NAMES[kind](losses[kind]!));
  if (!named.length) return undefined;
  const words = named.map(([word]) => word);
  const list = words.length === 1 ? words[0] : `${words.slice(0, -1).join(', ')} and ${words[words.length - 1]}`;
  const verb = named.length > 1 || named[0][1] ? 'were' : 'was';
  const after = copied && losses.images ? ' Download Markdown puts the images in.' : '';
  return `Some formatting does not fit in Markdown: ${list} ${verb} left out.${after}`;
}

/**
 * `exportPage` for Download Markdown and Copy as Markdown: the same answer, with `markdown` written for a person
 * (markdownExport.ts) instead of the page's stored form. Download JSON keeps calling `exportPage` itself. Pass
 * `images: false` for the clipboard, where megabytes of image text do not belong.
 */
export function useReadableExport<T extends { markdown: string; blocks: unknown[]; attachments: { storageId: string; name: string }[] }>(
  exportPage: (args: { docId: Id<'docs'> }) => Promise<T>,
) {
  const backend = useConvex();
  return useCallback(
    async ({ images = true, ...args }: { docId: Id<'docs'>; images?: boolean }): Promise<T> => {
      const exported = await exportPage(args);
      const resolve = async (storageId: Id<'_storage'>) =>
        (await backend.query(api.filesAccess.read, { storageId })) ?? undefined;
      const names = new Map(exported.attachments.map((file) => [file.storageId, file.name]));
      const { markdown, losses } = await readableMarkdown(exported.blocks as ExportBlock[], {
        origin: location.origin,
        fileName: (url) => names.get(fileId(url) ?? ''),
        own: (url) => fileId(url) !== undefined,
        image: images ? (url, room) => imageAsData(url, room, resolve) : undefined,
      });
      const warning = lossMessage(losses, !images);
      if (warning) toast.warning(warning);
      return { ...exported, markdown };
    },
    [backend, exportPage],
  );
}

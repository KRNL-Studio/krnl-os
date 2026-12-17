/**
 * Images a Markdown file carries inside itself, as `data:` addresses: what Download Markdown writes
 * (src/docs/markdownExport.ts), and what other tools write too. Import uploads each one to the new page and links
 * it as the page's own file, so the page comes back as it left rather than holding megabytes of text.
 */

import { markdownLength } from '../../shared/markdownLength';
import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';
import type { Root, RootContent } from 'mdast';

/** `![caption](data:image/png;base64,... "name")`, with the title optional. */
const DATA_IMAGE =
  /!\[((?:[^\]\\\n]|\\.)*)\]\((data:image\/[A-Za-z0-9.+-]+;base64,[A-Za-z0-9+/=]+)(?:[ \t]+"((?:[^"\\\n]|\\.)*)")?\)/g;

export type InlineImage = { file: File; marker: string };

const EXTENSION: Record<string, string> = { jpeg: 'jpg' };

function fileOf(dataUrl: string, name: string | undefined, index: number): File | undefined {
  const match = /^data:(image\/([A-Za-z0-9.+-]+));base64,(.*)$/.exec(dataUrl);
  // An SVG can carry script and links, so one from a file is never made into a page's file: it stays inline, where
  // an <img> shows it without running anything.
  if (!match || /^svg/i.test(match[2])) return undefined;
  let binary: string;
  try {
    binary = atob(match[3]);
  } catch {
    return undefined;
  }
  if (!binary.length) return undefined;
  const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
  const extension = EXTENSION[match[2].toLowerCase()] ?? match[2].toLowerCase();
  return new File([bytes], name?.trim() || `image-${index + 1}.${extension}`, { type: match[1] });
}

/**
 * The file's Markdown with each inline image's address swapped for a marker, and the images as files. `place`
 * then puts each uploaded file's address where its marker is. An image that does not decode is left as it was.
 */
export function takeInlineImages(markdown: string): { markdown: string; images: InlineImage[] } {
  const images: InlineImage[] = [];
  if (!markdown.includes('data:image/')) return { markdown, images };

  // Let the Markdown parser distinguish real images from examples in code, including nested fences.
  const offsets = new Set<number>();
  function visit(node: Root | RootContent) {
    const at = node.position?.start.offset;
    if (node.type === 'image' && at !== undefined) offsets.add(at);
    if ('children' in node) node.children.forEach(visit);
  }
  visit(unified().use(remarkParse).use(remarkGfm).parse(markdown));
  const used = new Set(markdown.match(/atlas-import-image-\d+/g));
  let next = 1;
  const body = markdown.replace(DATA_IMAGE, (whole, alt: string, url: string, title: string | undefined, at: number) => {
    if (!offsets.has(at)) return whole;
    const name = title?.replace(/\\(.)/g, '$1');
    const file = fileOf(url, name, images.length);
    if (!file) return whole;
    while (used.has(`atlas-import-image-${next}`)) next++;
    const marker = `atlas-import-image-${next++}`;
    images.push({ file, marker });
    return `![${alt}](${marker}${title !== undefined ? ` "${title}"` : ''})`;
  });
  return { markdown: body, images };
}

/** The Markdown with each marker replaced by its uploaded address (`atlas://file/...`). */
export function placeImages(markdown: string, addresses: Map<string, string>): string {
  return markdown.replace(/\]\((atlas-import-image-\d+)(?=[ \t)])/g, (whole, marker: string) => {
    const address = addresses.get(marker);
    return address ? `](${address}` : whole;
  });
}

/**
 * The Markdown with every image still waiting for its upload written as a note naming it, for the first write of a
 * new page: if the images never arrive, the page says what is missing.
 */
export function withPendingNotes(markdown: string, markers?: ReadonlyMap<string, string>): string {
  return markdown.replace(
    /!\[((?:[^\]\\\n]|\\.)*)\]\((atlas-import-image-\d+)(?:[ \t]+"((?:[^"\\\n]|\\.)*)")?\)/g,
    (whole, alt: string, marker: string, title: string | undefined) => {
      if (markers && !markers.has(marker)) return whole;
      const name = (title ?? '').replace(/\\(.)/g, '$1').trim() || alt.replace(/\\(.)/g, '$1').trim() || 'an image';
      return `*Image not included: ${name.replace(/[\\`*_~[\]#!<>|]/g, '\\$&')}*`;
    },
  );
}

/** The most images one import uploads: each is a request of its own, and a file of thousands would never finish. */
export const MAX_IMPORT_IMAGES = 200;
/** Both servers refuse an import of more than 900,000 characters (`importValid` in each). */
export const MAX_IMPORT_CHARACTERS = 900_000;
/**
 * The core reads at most 2 MiB of a call's body (axum's default limit behind `/api/rpc`), less than Vercel's 4.5 MB,
 * so the text an import sends stays under it with room for the rest of the call.
 */
export const MAX_IMPORT_BYTES = 2 * 1024 * 1024 - 64 * 1024;
export const TOO_MUCH_TEXT = 'This file has too much text to import.';
export const tooManyImages = (count: number) =>
  `This file has ${count} images. Import takes up to ${MAX_IMPORT_IMAGES} at a time.`;

/**
 * Whether `content` is more than either server takes in one import: Markdown, or blocks as JSON (the servers count
 * the characters of `JSON.stringify(blocks)`). `sent` is how it travels in the call: Markdown as a JSON string, blocks
 * as they are.
 */
export function tooMuchText(content: string, sent?: string) {
  const length = sent === undefined ? markdownLength(content) : content.length;
  return length > MAX_IMPORT_CHARACTERS || new TextEncoder().encode(sent ?? JSON.stringify(content)).length > MAX_IMPORT_BYTES;
}

/** The address an uploaded image gets, as long as one can be: what the text of an import is measured with. */
const LONGEST_ADDRESS = `atlas://file/${'x'.repeat(40)}`;

type Imported<Id> = { docId: Id; changed: boolean; revision: number; baseVersion: number };
type ImportArgs = { markdown: string; sourceHash: string; expectedRevision?: number; baseVersion?: number };

type Attachment = { storageId: string; size?: number };

/** A page already imported from this file, as `knowledge.exportPage` describes it. */
export type ImportedPage<Id> = {
  attachments?: Attachment[];
  doc: { _id: Id; sourceHash?: string; sourceRevision?: number; sourceBaseVersion?: number };
  revision: number;
  baseVersion: number;
};

/**
 * What importing Markdown whose images travel inside it came to:
 * - `result` gives the saved or unchanged page. With `failed`, some images are still missing.
 * - `existing`: a page imported from this file before has changed since, so the person must look at it first.
 */
export type ImageImport<Id> = { result: Imported<Id>; failed?: unknown } | { existing: Id };

export async function importHash(data: string | ArrayBuffer) {
  const digest = await crypto.subtle.digest('SHA-256', typeof data === 'string' ? new TextEncoder().encode(data) : data);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** Both servers list files in upload order. A matching list saves reading their bytes again. */
async function pendingHash(hash: string, addresses: string[]) {
  if (!addresses.length) return hash + ':images';
  return hash + ':images:' + await importHash(addresses.join('\n'));
}

/** An upload can reach the page even if its reply never reaches us. Match each file once. */
async function matchUploads(
  images: InlineImage[],
  attachments: Attachment[],
  read: (storageId: string) => Promise<ArrayBuffer>,
) {
  const sizes = new Set(images.map(({ file }) => file.size));
  const byHash = new Map<string, string[]>();
  for (const { storageId, size } of attachments) {
    if (size === undefined || !sizes.has(size)) continue;
    const hash = await importHash(await read(storageId));
    const matches = byHash.get(hash) ?? [];
    matches.push('atlas://file/' + storageId);
    byHash.set(hash, matches);
  }
  const previous = [];
  for (const { file } of images) {
    const hash = await importHash(await file.arrayBuffer());
    previous.push(byHash.get(hash)?.shift());
  }
  return previous;
}

/**
 * Imports Markdown whose images travel inside it. The images become the page's own files, so the page needs an id
 * before they can be uploaded. Nothing is written until it is known what this file already is here:
 *
 * - Replacing a page imported before (`existing`): its id is known, so the images go up first and the page is
 *   written once.
 * - Otherwise `find` reads the page imported from this file, if there is one, without writing anything (no import
 *   call can ask that: the core saves a separate draft when an import collides with a changed page). Past the
 *   lookup limit the first write can still return a conflict for review.
 *   - Unchanged since this very file: nothing to do.
 *   - A partial import still at its saved revision keeps its uploaded images. Only the rest are sent.
 *   - Changed since: `existing`, for the person to review.
 * - With no such page one is made, its images as notes, under a hash of its own (`<hash>:images`), so a page left
 *   that way is never taken for the finished import. The images go up and the page is written again with them in
 *   place, under the file's real hash.
 *
 * Refused before anything is sent: more than `MAX_IMPORT_IMAGES` images, or more text than a server takes.
 */
export async function importWithImages<Id>(
  steps: {
    importDocument: (args: ImportArgs) => Promise<Imported<Id>>;
    upload: (docId: Id, file: File) => Promise<string>;
    detach?: (docId: Id, address: string) => Promise<void>;
    read?: (storageId: string) => Promise<ArrayBuffer>;
    /**
     * The page imported from this file before, read without writing; undefined when there is none, and 'unknown' when
     * the library was too large to read to the end.
     */
    find: () => Promise<ImportedPage<Id> | undefined | 'unknown'>;
  },
  file: { markdown: string; sourceHash: string },
  existing?: { docId: Id; expectedRevision: number; baseVersion: number; attachments?: Attachment[] },
): Promise<ImageImport<Id>> {
  const versions = existing ? { expectedRevision: existing.expectedRevision, baseVersion: existing.baseVersion } : {};
  const inline = takeInlineImages(file.markdown);
  if (inline.images.length > MAX_IMPORT_IMAGES) throw new Error(tooManyImages(inline.images.length));
  const longest = new Map(inline.images.map((image) => [image.marker, LONGEST_ADDRESS]));
  if (tooMuchText(placeImages(inline.markdown, longest))) throw new Error(TOO_MUCH_TEXT);
  if (!inline.images.length) return { result: await steps.importDocument({ ...file, ...versions }) };
  let previous: (string | undefined)[] = [];
  let page: Imported<Id>;
  if (existing) {
    page = { docId: existing.docId, changed: false, revision: existing.expectedRevision, baseVersion: existing.baseVersion };
    if (steps.read && existing.attachments?.length)
      previous = await matchUploads(inline.images, existing.attachments, steps.read);
  } else {
    const found = await steps.find();
    if (found && found !== 'unknown') {
      const docId = found.doc._id;
      page = { docId, changed: false, revision: found.revision, baseVersion: found.baseVersion };
      if (alreadyImported(found, file.sourceHash)) return { result: page };
      const attachments = found.attachments ?? [];
      const ordered = attachments.map((item) => 'atlas://file/' + item.storageId);
      if (alreadyImported(found, await pendingHash(file.sourceHash, ordered))) {
        previous = ordered;
      } else {
        const pending = found.doc.sourceHash;
        const prefix = file.sourceHash + ':images';
        if (!pending || (pending !== prefix && !pending.startsWith(prefix + ':'))) return { existing: docId };
        if (!steps.read || !alreadyImported(found, pending)) return { existing: docId };
        previous = await matchUploads(inline.images, attachments, steps.read);
      }
    } else {
      page = await steps.importDocument({
        markdown: withPendingNotes(inline.markdown, longest),
        sourceHash: await pendingHash(file.sourceHash, []),
      });
    }
  }

  const { docId, revision: expectedRevision, baseVersion } = page;
  const addresses = new Map<string, string>();
  const added: string[] = [];
  const discardUploads = async () => {
    // The server refuses to detach a file that a page still uses. Keep the original error.
    for (const address of added) await steps.detach?.(docId, address).catch(() => undefined);
  };
  try {
    let failed: unknown;
    for (const [index, image] of inline.images.entries()) {
      const reused = previous[index];
      if (reused) {
        addresses.set(image.marker, reused);
        continue;
      }
      try {
        const address = await steps.upload(docId, image.file);
        added.push(address);
        addresses.set(image.marker, address);
      } catch (error) {
        // Never replace an existing page with half an import.
        if (existing || !added.length) throw error;
        failed = error;
        break;
      }
    }
    const markdown = placeImages(inline.markdown, addresses);
    const result = await steps.importDocument({
      markdown: failed ? withPendingNotes(markdown, longest) : markdown,
      sourceHash: failed ? await pendingHash(file.sourceHash, [...addresses.values()]) : file.sourceHash,
      expectedRevision,
      baseVersion,
    });
    if (!result.changed) await discardUploads();
    return failed ? { result, failed } : { result };
  } catch (failed) {
    await discardUploads();
    if (existing) throw failed;
    return { result: page, failed };
  }
}

/**
 * Whether the page an import collided with is this very file, untouched since: then there is nothing to replace.
 */
export function alreadyImported(
  latest: {
    doc: { sourceHash?: string; sourceRevision?: number; sourceBaseVersion?: number };
    revision: number;
    baseVersion: number;
  },
  sourceHash: string,
) {
  return (
    latest.doc.sourceHash === sourceHash &&
    latest.doc.sourceRevision === latest.revision &&
    latest.doc.sourceBaseVersion === latest.baseVersion
  );
}

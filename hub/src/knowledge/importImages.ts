/**
 * Images a Markdown file carries inside itself, as `data:` addresses: what Download Markdown writes
 * (src/docs/markdownExport.ts), and what other tools write too. Import uploads each one to the new page and links
 * it as the page's own file, so the page comes back as it left rather than holding megabytes of text.
 */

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
export function tooMuchText(content: string, sent = JSON.stringify(content)) {
  return content.length > MAX_IMPORT_CHARACTERS || new TextEncoder().encode(sent).length > MAX_IMPORT_BYTES;
}

/** The address an uploaded image gets, as long as one can be: what the text of an import is measured with. */
const LONGEST_ADDRESS = `atlas://file/${'x'.repeat(40)}`;

type Imported<Id> = { docId: Id; changed: boolean; revision: number; baseVersion: number };
type ImportArgs = { markdown: string; sourceHash: string; expectedRevision?: number; baseVersion?: number };

/** A page already imported from this file, as `knowledge.exportPage` describes it. */
export type ImportedPage<Id> = {
  doc: { _id: Id; sourceHash?: string; sourceRevision?: number; sourceBaseVersion?: number };
  revision: number;
  baseVersion: number;
};

/**
 * What importing Markdown whose images travel inside it came to:
 * - `result`: the page written or found unchanged; with `failed`, written but its images are not in it yet.
 * - `existing`: a page imported from this file before has changed since, so the person must look at it first.
 */
export type ImageImport<Id> = { result: Imported<Id>; failed?: unknown } | { existing: Id };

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
 *   - Made by an earlier import of this file whose images never arrived, and untouched since: they are added now.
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
    /**
     * The page imported from this file before, read without writing; undefined when there is none, and 'unknown' when
     * the library was too large to read to the end.
     */
    find: () => Promise<ImportedPage<Id> | undefined | 'unknown'>;
  },
  file: { markdown: string; sourceHash: string },
  existing?: { docId: Id; expectedRevision: number; baseVersion: number },
): Promise<ImageImport<Id>> {
  const versions = existing ? { expectedRevision: existing.expectedRevision, baseVersion: existing.baseVersion } : {};
  const inline = takeInlineImages(file.markdown);
  if (inline.images.length > MAX_IMPORT_IMAGES) throw new Error(tooManyImages(inline.images.length));
  const longest = new Map(inline.images.map((image) => [image.marker, LONGEST_ADDRESS]));
  if (tooMuchText(placeImages(inline.markdown, longest))) throw new Error(TOO_MUCH_TEXT);
  if (!inline.images.length) return { result: await steps.importDocument({ ...file, ...versions }) };
  const uploadAll = async (docId: Id) => {
    const addresses = new Map<string, string>();
    for (const image of inline.images) addresses.set(image.marker, await steps.upload(docId, image.file));
    return placeImages(inline.markdown, addresses);
  };
  const complete = async (docId: Id, page: { revision: number; baseVersion: number }) => {
    const markdown = await uploadAll(docId);
    return steps.importDocument({
      markdown,
      sourceHash: file.sourceHash,
      expectedRevision: page.revision,
      baseVersion: page.baseVersion,
    });
  };
  if (existing)
    return {
      result: await complete(existing.docId, { revision: existing.expectedRevision, baseVersion: existing.baseVersion }),
    };
  const found = await steps.find();
  if (found && found !== 'unknown') {
    const id = found.doc._id;
    const here = { docId: id, changed: false, revision: found.revision, baseVersion: found.baseVersion };
    if (alreadyImported(found, file.sourceHash)) return { result: here };
    if (!alreadyImported(found, `${file.sourceHash}:images`)) return { existing: id };
    try {
      return { result: await complete(id, found) };
    } catch (failed) {
      return { result: here, failed };
    }
  }
  // Even past the lookup limit, use the pending hash. Both servers skip a second write
  // with the same hash. If the first write found an untouched pending page, finish it too.
  const first = await steps.importDocument({
    markdown: withPendingNotes(inline.markdown, longest),
    sourceHash: `${file.sourceHash}:images`,
  });
  try {
    return { result: await complete(first.docId, first) };
  } catch (failed) {
    return { result: first, failed };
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

/**
 * Images a Markdown file carries inside itself, as `data:` addresses: what Download Markdown writes
 * (src/docs/markdownExport.ts), and what other tools write too. Import uploads each one to the new page and links
 * it as the page's own file, so the page comes back as it left rather than holding megabytes of text.
 */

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
  const take = (text: string) =>
    text.replace(DATA_IMAGE, (whole, alt: string, url: string, title: string | undefined) => {
      const name = title?.replace(/\\(.)/g, '$1');
      const file = fileOf(url, name, images.length);
      if (!file) return whole;
      const marker = `atlas-import-image-${images.length + 1}`;
      images.push({ file, marker });
      return `![${alt}](${marker}${title !== undefined ? ` "${title}"` : ''})`;
    });
  // An image written inside a code block or a code span is an example, not an image, so it is left as it is.
  let fence: string | undefined;
  const lines = markdown.split('\n').map((line) => {
    const mark = /^[ \t>]*(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence) {
      if (mark && mark[0] === fence[0] && mark.length >= fence.length) fence = undefined;
      return line;
    }
    if (mark) {
      fence = mark;
      return line;
    }
    let out = '';
    let at = 0;
    for (const span of line.matchAll(CODE_SPAN)) {
      out += take(line.slice(at, span.index)) + span[0];
      at = span.index + span[0].length;
    }
    return out + take(line.slice(at));
  });
  return { markdown: lines.join('\n'), images };
}

/** A code span on one line: a run of backticks, then the same run again. */
const CODE_SPAN = /(?<![`\\])(`+)(?!`)[^\n]*?(?<!`)\1(?!`)/g;

/** The Markdown with each marker replaced by its uploaded address (`atlas://file/...`). */
export function placeImages(markdown: string, addresses: Map<string, string>): string {
  return markdown.replace(/\]\((atlas-import-image-\d+)(?=[ \t)])/g, (whole, marker: string) => {
    const address = addresses.get(marker);
    return address ? `](${address}` : whole;
  });
}

/** The Markdown with every image still waiting for its upload left out, for the first import of the page. */
export function withoutPendingImages(markdown: string): string {
  return markdown.replace(/!\[(?:[^\]\\\n]|\\.)*\]\(atlas-import-image-\d+(?:[ \t]+"(?:[^"\\\n]|\\.)*")?\)/g, '');
}

type Imported<Id> = { docId: Id; changed: boolean; revision: number; baseVersion: number };
type ImportArgs = { markdown: string; sourceHash: string; expectedRevision?: number; baseVersion?: number };

/**
 * Imports Markdown whose images travel inside it. The images become the page's own files, so the page needs an id
 * before they can be uploaded:
 *
 * - Replacing a page imported before: its id is known, so the images go up first and the page is written once.
 * - Otherwise the file is first offered to a page already imported from it, without writing anything new: with
 *   versions given, the server never makes a page, and a page made from this very file and left alone since
 *   answers "unchanged". A page that changed since comes back as a conflict, as any import's would.
 * - Only when no page has this source is one made: without its images, under a hash of its own (`<hash>:images`).
 *   The images go up and the page is written again with them in place, under the file's real hash.
 *
 * `failed` says the new page was made but its images are not in it yet. Without images it is one plain import.
 */
export async function importWithImages<Id>(
  steps: {
    importDocument: (args: ImportArgs) => Promise<Imported<Id>>;
    upload: (docId: Id, file: File) => Promise<string>;
    /** Whether an import failed because no page has this source: the answer to an import with versions. */
    missing: (error: unknown) => boolean;
  },
  file: { markdown: string; sourceHash: string },
  existing?: { docId: Id; expectedRevision: number; baseVersion: number },
): Promise<{ result: Imported<Id>; failed?: unknown }> {
  const versions = existing ? { expectedRevision: existing.expectedRevision, baseVersion: existing.baseVersion } : {};
  const inline = takeInlineImages(file.markdown);
  if (!inline.images.length) return { result: await steps.importDocument({ ...file, ...versions }) };
  const uploadAll = async (docId: Id) => {
    const addresses = new Map<string, string>();
    for (const image of inline.images) addresses.set(image.marker, await steps.upload(docId, image.file));
    return placeImages(inline.markdown, addresses);
  };
  if (existing) {
    const markdown = await uploadAll(existing.docId);
    return { result: await steps.importDocument({ markdown, sourceHash: file.sourceHash, ...versions }) };
  }
  const bare = withoutPendingImages(inline.markdown);
  try {
    // Revision 0 is never a page an import made, so this writes nothing: it answers "unchanged", or fails.
    return {
      result: await steps.importDocument({ markdown: bare, sourceHash: file.sourceHash, expectedRevision: 0, baseVersion: 0 }),
    };
  } catch (error) {
    if (!steps.missing(error)) throw error;
  }
  const first = await steps.importDocument({ markdown: bare, sourceHash: `${file.sourceHash}:images` });
  try {
    const markdown = await uploadAll(first.docId);
    const result = await steps.importDocument({
      markdown,
      sourceHash: file.sourceHash,
      expectedRevision: first.revision,
      baseVersion: first.baseVersion,
    });
    return { result };
  } catch (failed) {
    return { result: first, failed };
  }
}

/**
 * Whether the page an import collided with is this very file, untouched since: then there is nothing to replace.
 * A file with images is first sent under its own hash, which the server reads as a different file.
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

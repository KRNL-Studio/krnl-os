import { ConvexError } from 'convex/values';
import type { Id } from '../../convex/_generated/dataModel';
import { templates, type DocType } from './templates';

/** A stable app route for a document, including workspace-level pages. */
export function documentUrl(doc: { _id: string; workspaceId: string; projectId?: string }) {
  return `/w/${doc.workspaceId}${doc.projectId ? `/p/${doc.projectId}` : ''}/docs/${doc._id}`;
}

export function localDate(value?: number) {
  if (value === undefined) return '';
  const date = new Date(value);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

export function isConflict(error: unknown) {
  return (
    error instanceof ConvexError &&
    typeof error.data === 'object' &&
    error.data !== null &&
    'code' in error.data &&
    error.data.code === 'conflict'
  );
}

export function conflictDocId(error: unknown): Id<'docs'> | undefined {
  if (!isConflict(error) || !(error instanceof ConvexError)) return undefined;
  const data = error.data as { docId?: unknown };
  return typeof data.docId === 'string' ? (data.docId as Id<'docs'>) : undefined;
}

/**
 * The separate draft the core saved when an import collided with a page that changed (shared workspaces keep the
 * file's text that way rather than lose it), or undefined when none was saved.
 */
export function separateDraftId(error: unknown): Id<'docs'> | undefined {
  if (!isConflict(error) || !(error instanceof ConvexError)) return undefined;
  const data = error.data as { conflictDocId?: unknown };
  return typeof data.conflictDocId === 'string' ? (data.conflictDocId as Id<'docs'>) : undefined;
}

type ImportedDocument = {
  title: string;
  markdown?: string;
  blocks?: Record<string, unknown>[];
  docType?: DocType;
  tags?: string[];
  sourceUrl?: string;
  reviewDueAt?: number | null;
};

/**
 * Names for a page of saved revisions, newest first. Every change takes the next number, so a stale
 * expectedRevision is refused, but one person's editing session is kept as one revision that takes each new number
 * as it goes. A list of 1, 3, 4 looked as if revision 2 were lost: it is in 3, so that one is "Revisions 2 to 3".
 * The oldest on a page that is not the last has no neighbour to compare with and keeps its plain name.
 */
export function revisionNames(page: readonly { revision: number }[], isDone: boolean): string[] {
  return page.map(({ revision }, i) => {
    const older = i + 1 < page.length ? page[i + 1].revision : isDone ? 0 : undefined;
    return older !== undefined && revision - older > 1
      ? `Revisions ${older + 1} to ${revision}`
      : `Revision ${revision}`;
  });
}

// A page title is plain text. Escape marks, including a closing run of hashes.
export function markdownHeading(title: string) {
  return '# ' + title.replace(/[\r\n]+/g, ' ').replace(/[\\`*_~[\]#!<>|&]/g, '\\$&');
}

/**
 * A Markdown file that opens with a heading names its page by that heading, and the heading leaves the body so the
 * page does not show its title twice. Download Markdown writes the title this way, so a page comes back as it left.
 */
function markdownTitle(text: string): { title: string; markdown: string } | undefined {
  const match = /^(?:[ \t]*\r?\n)*[ \t]{0,3}#{1,6}[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*(?:\r?\n|$)/.exec(text);
  const title = match?.[1].trim();
  if (!match || !title) return undefined;
  return {
    title: title.replace(/\\([\\`*_~[\]#!<>|&])/g, '$1'),
    markdown: text.slice(match[0].length).replace(/^(?:[ \t]*\r?\n)+/, ''),
  };
}

/** Validate the envelope without converting rich blocks through Markdown. */
export function parseImportedDocument(text: string, filename: string): ImportedDocument {
  const fallbackTitle = filename.replace(/\.[^.]+$/, '') || 'Imported document';
  if (!/\.json$/i.test(filename)) return markdownTitle(text) ?? { title: fallbackTitle, markdown: text };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error('This file is not valid JSON.');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
    throw new Error('JSON imports must contain a document object.');
  const value = parsed as Record<string, unknown>;
  const doc =
    value.doc && typeof value.doc === 'object' && !Array.isArray(value.doc)
      ? (value.doc as Record<string, unknown>)
      : value;
  const blocks = value.blocks !== undefined ? value.blocks : doc.blocks;
  const markdown = value.markdown !== undefined ? value.markdown : doc.markdown;
  if (
    blocks !== undefined &&
    (!Array.isArray(blocks) || blocks.some((block) => !block || typeof block !== 'object' || Array.isArray(block)))
  ) {
    throw new Error('Document blocks must be an array of block objects.');
  }
  if (markdown !== undefined && typeof markdown !== 'string') throw new Error('Document Markdown must be text.');
  if (blocks === undefined && markdown === undefined)
    throw new Error('This JSON file has no Markdown or rich document blocks.');
  if (doc.title !== undefined && typeof doc.title !== 'string') throw new Error('The document title must be text.');
  if (doc.tags !== undefined && (!Array.isArray(doc.tags) || doc.tags.some((tag) => typeof tag !== 'string')))
    throw new Error('Document tags must be an array of text values.');
  if (
    doc.docType !== undefined &&
    (typeof doc.docType !== 'string' || !Object.prototype.hasOwnProperty.call(templates, doc.docType))
  )
    throw new Error('Unknown document type.');
  if (doc.sourceUrl !== undefined && typeof doc.sourceUrl !== 'string') throw new Error('The source URL must be text.');
  if (
    doc.reviewDueAt !== undefined &&
    doc.reviewDueAt !== null &&
    (typeof doc.reviewDueAt !== 'number' || !Number.isFinite(doc.reviewDueAt))
  )
    throw new Error('The review date must be a finite timestamp.');
  return {
    title: doc.title?.trim() || fallbackTitle,
    ...(blocks === undefined && typeof markdown === 'string' ? { markdown } : {}),
    ...(blocks !== undefined ? { blocks: blocks as Record<string, unknown>[] } : {}),
    ...(doc.docType ? { docType: doc.docType as DocType } : {}),
    ...(doc.tags ? { tags: doc.tags as string[] } : {}),
    ...(doc.sourceUrl ? { sourceUrl: doc.sourceUrl } : {}),
    ...(doc.reviewDueAt !== undefined ? { reviewDueAt: doc.reviewDueAt } : {}),
  };
}

export { readableError } from '@/lib/errors';

/**
 * The line a list shows under a hit's title (F11): its search snippet on one line, without the title said again.
 * When only the title matches, the server quotes the title, then the text (`knowledge.search`), so the snippet
 * opens with the title as a block of its own. A channel's title has a `#` its text does not. The blocks of a page
 * come apart by a space. Empty when nothing but the title is left.
 *
 * The title is taken off once, never twice: the server sends the snippet on one line, so a body that opens with
 * the title's words ("Plan for Q1" on a page called "Plan") cannot be told from a first heading that repeats the
 * title, and the body's own words are kept.
 */
export function hitPreview(title: string, snippet: string | undefined): string {
  const line = (snippet ?? '').replace(/\s+/g, ' ').trim();
  const name = title.replace(/\s+/g, ' ').trim();
  const names = [...new Set([name, name.replace(/^#/, '')])].filter(Boolean);
  const found = names.find((n) => {
    const rest = line.slice(n.length);
    return line.slice(0, n.length).toLowerCase() === n.toLowerCase() && (!rest || rest.startsWith(' '));
  });
  return found ? line.slice(found.length).trim() : line;
}

export type KnowledgeHit = {
  type: 'doc' | 'message' | 'issue' | 'board' | 'row';
  id: string;
  title: string;
  snippet: string;
  url: string;
  projectId?: Id<'projects'>;
  folderId?: Id<'folders'>;
};
export type KnowledgePage<T> = { page: T[]; isDone: boolean; continueCursor: string; truncated?: boolean };

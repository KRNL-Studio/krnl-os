import { useState, type ReactNode } from 'react';
import { AppWindow, CircleDot, Database, FileText, Folder as FolderIcon, FolderOpen, Hash, Workflow } from 'lucide-react';
import { toast } from 'sonner';
import { Hint } from '@/components/Hint';
import { errorText } from '@/lib/errors';
import { fullTime, shortAgo } from './time';

/*
 * The cells Knowledge's rows share (docs/design/kernel-ui-spec.md 3.1, 7): the Knowledge list, its Collections and a
 * folder's page draw a page, a database or a folder the same way.
 */

/** The list geometry: a 16 px icon lead, and the updated time (or a count) in a 64 px column. */
export const LEAD = ['16px'];
export const TRAIL = ['64px'];

/** A page's or database's own icon: its emoji if it has one, else a 16 px glyph at text-4. */
export type ItemKind = 'app' | 'doc' | 'database' | 'folder' | 'message' | 'issue' | 'board';
const GLYPH = { app: AppWindow, doc: FileText, database: Database, message: Hash, issue: CircleDot, board: Workflow } as const;

export function ItemIcon({ icon, kind, open }: { icon?: string; kind: ItemKind; open?: boolean }) {
  if (icon)
    return (
      <span className="flex size-4 items-center justify-center text-sm leading-none" aria-hidden>
        {icon}
      </span>
    );
  const Glyph = kind === 'folder' ? (open ? FolderOpen : FolderIcon) : GLYPH[kind];
  return <Glyph className="size-4 text-faint-foreground" aria-hidden />;
}

/** The time column: short ("3h"), with the full time in a Hint. */
export function Updated({ at }: { at?: number }) {
  const [now] = useState(Date.now);
  if (at === undefined) return null;
  return (
    <Hint label={fullTime(at)}>
      <span>{shortAgo(at, now)}</span>
    </Hint>
  );
}

/**
 * A row's inline meta: its place in text-3, then its status tag. A status alone stands as the meta itself, so the
 * list's `KEEP_STATUS` class keeps it whole and the title truncates instead (on a phone, "Approved" was cut mid-word).
 */
export function Meta({ place, status }: { place?: string; status?: ReactNode }) {
  if (!place) return status ?? null;
  return (
    <span className="flex min-w-0 items-center gap-2">
      <span className="truncate">{place}</span>
      {status}
    </span>
  );
}

/** For a `List` whose rows carry a status tag as their whole meta: the tag keeps its width. */
export const KEEP_STATUS = '[&_[data-slot=row-meta]:has(>[data-status])]:shrink-0';

/** A row's place in a flat list: project, then folder path, in text-3. */
export function placeOf(projectName: string | undefined, path: string | undefined) {
  return [projectName, path].filter(Boolean).join(' · ');
}

/** Copies a page's or database's link, from a row's menu. */
export function copyLink(path: string) {
  void navigator.clipboard
    .writeText(new URL(path, window.location.origin).toString())
    .then(() => toast.success('Link copied'))
    .catch((e: unknown) => toast.error(errorText(e)));
}

/** The address of a database: under its project when it has one. */
export function databaseUrl(workspaceId: string, id: string, projectId?: string) {
  return `/w/${workspaceId}${projectId ? `/p/${projectId}` : ''}/databases/${id}`;
}

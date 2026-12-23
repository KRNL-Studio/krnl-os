import { useContext } from 'react';
import { Link } from 'react-router';
import { Empty } from '@/components/ui/empty';
import { Button } from '@/components/ui/button';
import { FrontNote } from './Front';
import type { Crumb } from '@/components/ui/breadcrumb';
import { PageBar } from '@/components/PageBar';
import { PageHeading } from './PageBody';
import { WorkspaceContext } from './workspace';

/**
 * A real not-found page, never a silent jump somewhere else: a way up to the parent, "Not found", one line, and a way back. `kind` picks the line: a route that does not exist, or a record that
 * is missing or was deleted (the record contract: a bad id shape, a null result or an ArgumentValidationError).
 */
export type NotFoundProps = {
  kind?: 'route' | 'record';
  /** For a record: what it is, as in "This issue does not exist or was deleted". */
  noun?: string;
  /** The crumbs before "Not found". */
  parent?: Crumb[];
  back: { label: string; href: string };
  /** In place of the kind's line, for a page that exists but not here: a settings tab this workspace lacks. */
  line?: string;
};

export function notFoundLine(kind: 'route' | 'record', noun = 'page'): string {
  if (kind === 'route') return 'This page does not exist';
  // A link opened with another account lands here too, and must not read as lost work.
  if (noun === 'workspace' || noun === 'project') return `This ${noun} does not exist, or it is not shared with you`;
  return `This ${noun} does not exist or was deleted`;
}

export function NotFound({ kind = 'route', noun, parent = [], back, line }: NotFoundProps) {
  const up = parent[parent.length - 1];
  const to = up?.to ?? up?.href;
  return (
    <>
      {up && to && <PageBar up={{ label: typeof up.label === 'string' ? up.label : 'Back', to }} />}
      <PageHeading title="Not found" />
      <div data-slot="not-found" className="flex-1">
        <Empty page line={line ?? notFoundLine(kind, noun)} action={{ label: back.label, href: back.href }} />
      </div>
    </>
  );
}

/**
 * The catch-all route. Inside a workspace it keeps the shell and offers Today; anywhere else (a mistyped path
 * with no workspace in it) it is a quiet page on the chrome with the way to your workspace.
 */
export function RouteNotFound({ parent, back }: { parent?: Crumb[]; back?: NotFoundProps['back'] }) {
  const w = useContext(WorkspaceContext);
  if (w) return <NotFound parent={parent} back={back ?? { label: 'Go to Today', href: `/w/${w.workspace._id}/today` }} />;
  return <LostPage line={notFoundLine('route')} />;
}

/** Not found with no shell round it: a link to a workspace that is not here, or a path that names nothing. */
export function LostPage({ line }: { line: string }) {
  return <FrontNote title={line} action={<Button render={<Link to="/" />}>Go to your workspace</Button>} />;
}

import { useContext } from 'react';
import { Link } from 'react-router';
import { Empty } from '@/components/ui/empty';
import { Button } from '@/components/ui/button';
import { PageHeader, type Crumb } from './PageHeader';
import { WorkspaceContext } from './workspace';
import { Logo } from './Logo';

/**
 * A real not-found page (docs/design/kernel-ui-spec.md 3.18), never a silent jump to the Inbox: the parent's trail
 * plus "Not found", one line, and a way back. `kind` picks the line: a route that does not exist, or a record that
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
  return kind === 'route' ? 'This page does not exist' : `This ${noun} does not exist or was deleted`;
}

export function NotFound({ kind = 'route', noun, parent = [], back, line }: NotFoundProps) {
  return (
    <>
      <PageHeader trail={[...parent, { label: 'Not found' }]} />
      <div data-slot="not-found" className="relative flex-1">
        <Empty line={line ?? notFoundLine(kind, noun)} action={{ label: back.label, href: back.href }} />
      </div>
    </>
  );
}

/**
 * The catch-all route. Inside a workspace it keeps the shell and offers the Inbox; anywhere else (a mistyped path
 * with no workspace in it) it is a quiet page on the chrome with the way to your workspace.
 */
export function RouteNotFound({ parent, back }: { parent?: Crumb[]; back?: NotFoundProps['back'] }) {
  const w = useContext(WorkspaceContext);
  if (w) return <NotFound parent={parent} back={back ?? { label: 'Go to Inbox', href: `/w/${w.workspace._id}/inbox` }} />;
  return <LostPage line={notFoundLine('route')} />;
}

/** Not found with no shell round it: a link to a workspace that is not here, or a path that names nothing. */
export function LostPage({ line }: { line: string }) {
  return (
    <main className="flex min-h-svh flex-col items-center justify-center gap-4 bg-sidebar px-4 text-center">
      <Logo className="size-8" />
      <h1 className="text-sm text-muted-foreground">{line}</h1>
      <Button variant="ghost" size="sm" render={<Link to="/" />}>
        Go to your workspace
      </Button>
    </main>
  );
}

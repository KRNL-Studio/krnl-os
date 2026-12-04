import { Empty } from '@/components/ui/empty';
import { PageHeader, type Crumb } from './PageHeader';

/**
 * A real not-found page (docs/design/kernel-ui-spec.md 3.18), never a silent jump to the Inbox: the parent's trail
 * plus "Not found", one line, and a way back. `kind` picks the line: a route that does not exist, or a record that
 * is missing or was deleted (the record contract: a bad id shape, a null result or an ArgumentValidationError).
 *
 * Contract from wave 2.0; wave 2a owns it.
 */
export type NotFoundProps = {
  kind?: 'route' | 'record';
  /** For a record: what it is, as in "This issue does not exist or was deleted". */
  noun?: string;
  /** The crumbs before "Not found". */
  parent?: Crumb[];
  back: { label: string; href: string };
};

export function notFoundLine(kind: 'route' | 'record', noun = 'page'): string {
  return kind === 'route' ? 'This page does not exist' : `This ${noun} does not exist or was deleted`;
}

export function NotFound({ kind = 'route', noun, parent = [], back }: NotFoundProps) {
  return (
    <>
      <PageHeader trail={[...parent, { label: 'Not found' }]} />
      <Empty line={notFoundLine(kind, noun)} action={{ label: back.label, href: back.href }} />
    </>
  );
}

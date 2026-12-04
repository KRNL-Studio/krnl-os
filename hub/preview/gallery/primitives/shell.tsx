import { Plus } from 'lucide-react';
import { SidebarProvider } from '@/components/ui/sidebar';
import { Button } from '@/components/ui/button';
import { FilterChip } from '@/components/ui/filter-chip';
import { PageBody, PageHeader, PageSection } from '@/shell/PageHeader';
import { NotFound } from '@/shell/NotFound';
import { List, ListRow } from '@/components/ui/list-row';
import { markColour, PROJECT_COLOURS } from '@/shell/projectColour';
import type { GalleryEntry } from '../entry';
import { Specimen } from '../specimen';

/** The header needs the sidebar's context for its phone trigger. */
function Frame({ children }: { children: React.ReactNode }) {
  return (
    <SidebarProvider className="min-h-0">
      <div className="w-full overflow-hidden rounded-lg border border-border bg-background">{children}</div>
    </SidebarProvider>
  );
}

export const pageHeader: GalleryEntry = {
  id: 'page-header',
  name: 'PageHeader, PageBody, PageSection',
  source: 'shell/PageHeader.tsx',
  owner: '2a',
  stub: true,
  render: () => (
    <Frame>
      <PageHeader
        trail={[{ label: 'Website relaunch', href: '/p/1', markColour: '#4f46e5' }, { label: 'Issues' }]}
        actions={
          <Button variant="ghost" size="sm">
            <Plus aria-hidden /> New issue
          </Button>
        }
        chips={<FilterChip field="Status" op="is" values={['Todo']} onRemove={() => {}} />}
      />
      <PageBody width="read" className="pb-6">
        <PageSection title="Open" count={2} action={<Button variant="ghost" size="xs">View all</Button>}>
          <List aria-label="Open" className="-mx-3">
            <ListRow title="Ship the pricing page" />
            <ListRow title="Fix the stale cursor" />
          </List>
        </PageSection>
      </PageBody>
    </Frame>
  ),
};

export const notFound: GalleryEntry = {
  id: 'not-found',
  name: 'NotFound',
  source: 'shell/NotFound.tsx',
  owner: '2a',
  render: () => (
    <Frame>
      <NotFound kind="record" noun="issue" parent={[{ label: 'Issues', href: '/issues' }]} back={{ label: 'Back to issues', href: '/issues' }} />
    </Frame>
  ),
};

const STORED = ['#b45309', '#be123c', '#9f1239', '#ea580c', ...PROJECT_COLOURS];

export const projectColour: GalleryEntry = {
  id: 'mark-colour',
  name: 'markColour',
  source: 'shell/projectColour.ts',
  owner: '2a',
  render: () => (
    <>
      <Specimen label="stored">
        {STORED.map((c) => (
          <span key={c} className="size-4 rounded-full" style={{ background: c }} />
        ))}
      </Specimen>
      <Specimen label="shown">
        {STORED.map((c) => (
          <span key={c} className="size-4 rounded-full" style={{ background: markColour(c) }} />
        ))}
      </Specimen>
    </>
  ),
};

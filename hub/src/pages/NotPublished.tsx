// What a public page that is not published yet shows (shared/legal.ts `HELD_PAGES`), in place of a sign-in or a
// "does not exist": a link to it may already be out there.
import type { ReactNode } from 'react';
import { Link } from 'react-router';
import { Button } from '@/components/ui/button';
import { FrontNote } from '@/shell/Front';
import type { HeldSlug } from '../../shared/legal';

const RELEASES = 'https://github.com/KRNL-Studio/krnl-os-releases/releases';
const LICENSE = 'https://github.com/KRNL-Studio/krnl-os/blob/main/LICENSE';
const link = 'underline underline-offset-4 hover:no-underline';

const COPY: Record<HeldSlug, { title: string; body: ReactNode }> = {
  'download': {
    title: 'Download KRNL OS',
    body: (
      <>
        This page is not published yet. Builds of the desktop app for macOS and Linux go to the{' '}
        <a href={RELEASES} className={link}>
          KRNL OS releases on GitHub
        </a>
        . If the list there is empty, the first public build is still to come. KRNL OS is source available under the{' '}
        <a href={LICENSE} className={link}>
          Functional Source License 1.1
        </a>
        : you may use it free of charge for anything except offering a competing product or service. To do that, write to{' '}
        <a href="mailto:team@krnl.studio" className={link}>
          team@krnl.studio
        </a>
        .
      </>
    ),
  },
  'docs': { title: 'KRNL Cloud guides', body: 'The KRNL Cloud guides are not published yet.' },
  'docs/billing': { title: 'KRNL Cloud billing', body: 'The KRNL Cloud guides are not published yet.' },
  'docs/export': { title: 'Exporting your workspace', body: 'The KRNL Cloud guides are not published yet.' },
};

/** A public page held back until the legal pages go live: its title, one line saying so, and the way back. */
export function NotPublished({ slug }: { slug: HeldSlug }) {
  const page = COPY[slug];
  return (
    <div data-not-published={slug}>
      <FrontNote kind="form" title={page.title} action={<Button render={<Link to="/" />}>Go to KRNL OS</Button>}>
        {page.body}
      </FrontNote>
    </div>
  );
}

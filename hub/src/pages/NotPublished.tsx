// What a public page that is not published yet shows (shared/legal.ts `HELD_PAGES`), in place of a sign-in or a
// "does not exist": a link to it may already be out there.
import type { ReactNode } from 'react';
import { Link } from 'react-router';
import { Logo } from '@/shell/Logo';
import { PageBody } from '@/shell/PageHeader';
import type { HeldSlug } from '../../shared/legal';

const RELEASES = 'https://github.com/KRNL-Studio/krnl-os-releases/releases';
const LICENSE = 'https://github.com/KRNL-Studio/krnl-os/blob/main/LICENSE';
const link = 'underline underline-offset-4 hover:no-underline';

const COPY: Record<HeldSlug, { title: string; body: ReactNode }> = {
  download: {
    title: 'Download KRNL OS',
    body: (
      <>
        This page is not published yet. Builds of the desktop app for macOS and Linux go to the{' '}
        <a href={RELEASES} className={link}>
          KRNL OS releases on GitHub
        </a>
        . If the list there is empty, the first public build is still to come. KRNL OS is source available under
        the{' '}
        <a href={LICENSE} className={link}>
          PolyForm Noncommercial License 1.0.0
        </a>
        : you may use it free of charge for any noncommercial purpose. Commercial use needs a licence: write to{' '}
        <a href="mailto:team@krnl.studio" className={link}>
          team@krnl.studio
        </a>
        .
      </>
    ),
  },
  docs: { title: 'KRNL Cloud guides', body: 'The KRNL Cloud guides are not published yet.' },
  'docs/billing': { title: 'KRNL Cloud billing', body: 'The KRNL Cloud guides are not published yet.' },
  'docs/export': { title: 'Exporting your workspace', body: 'The KRNL Cloud guides are not published yet.' },
};

/** A public page held back until the legal pages go live: its title, one line saying so, and the way back. */
export function NotPublished({ slug }: { slug: HeldSlug }) {
  const page = COPY[slug];
  return (
    <div className="min-h-dvh bg-background" data-not-published={slug}>
      <PageBody width="read" className="py-0">
        <header className="flex h-14 items-center">
          <Link to="/" className="flex items-center gap-2 text-sm font-medium text-foreground">
            <Logo className="size-5" /> KRNL OS
          </Link>
        </header>
        <main className="pt-10 pb-16">
          <h1 className="type-display text-balance text-foreground">{page.title}</h1>
          <p className="type-doc mt-6 text-muted-foreground">{page.body}</p>
          <p className="type-doc mt-4">
            <Link to="/" className={link}>
              Go to KRNL OS
            </Link>
          </p>
        </main>
      </PageBody>
    </div>
  );
}

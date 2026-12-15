// Public pages. The text is in ./legal/*.md.
import type { ReactNode } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { Link } from 'react-router';
import { Logo } from '@/shell/Logo';
import { PageBody } from '@/shell/PageHeader';
import { LEGAL_LIVE, LEGAL_PAGES, type LegalSlug } from '../../shared/legal';
import { LegalLinks } from '@/shell/LegalLinks';
import privacy from './legal/privacy.md?raw';
import terms from './legal/terms.md?raw';
import refunds from './legal/refunds.md?raw';
import dpa from './legal/dpa.md?raw';
import security from './legal/security.md?raw';
import pricing from './legal/pricing.md?raw';
import contact from './legal/contact.md?raw';
import docs from './legal/docs.md?raw';
import billing from './legal/docs/billing.md?raw';
import exportWorkspace from './legal/docs/export.md?raw';
import download from './legal/download.md?raw';
import { withoutFrontMatter } from './legal/frontMatter';

const TEXT: Record<LegalSlug, string> = {
  privacy,
  terms,
  refunds,
  dpa,
  security,
  pricing,
  contact,
  docs,
  'docs/billing': billing,
  'docs/export': exportWorkspace,
  download,
};

function Anchor({ href, children }: { href?: string; children?: ReactNode }) {
  if (href?.startsWith('/'))
    return (
      <Link to={href} className="underline underline-offset-4 hover:no-underline">
        {children}
      </Link>
    );
  return (
    <a href={href} className="underline underline-offset-4 hover:no-underline">
      {children}
    </a>
  );
}

/**
 * A public document (Terms, Privacy and the rest). Not a working screen: it is read in a browser, often signed out,
 * so it keeps a header back to the start and the site links at its foot. Text on the panel ground at the read width
 * (720), 15/24 for the body like a doc, titles on the type scale.
 */
export function LegalPage({ slug }: { slug: LegalSlug }) {
  const page = LEGAL_PAGES.find((p) => p.slug === slug)!;
  return (
    <div className="min-h-dvh bg-background">
      <PageBody width="read" className="py-0">
        <header className="flex h-14 items-center">
          <Link to="/" className="flex items-center gap-2 text-sm font-medium text-foreground">
            <Logo className="size-5" /> KRNL OS
          </Link>
        </header>
        <main className="pt-10 pb-16">
          {!LEGAL_LIVE && (
            <p role="note" className="mb-8 rounded-md bg-warning-bg px-3 py-2 text-base text-warning-fg">
              Draft for review.
            </p>
          )}
          <h1 className="type-display text-balance text-foreground">{page.title}</h1>
          <div className="type-doc mt-6 space-y-4 text-foreground">
            <ReactMarkdown
              remarkPlugins={[remarkGfm]}
              components={{
                a: Anchor,
                h2: ({ children }) => <h2 className="pt-6 type-title text-foreground">{children}</h2>,
                ul: ({ children }) => <ul className="list-disc space-y-2 pl-6">{children}</ul>,
                ol: ({ children }) => <ol className="list-decimal space-y-3 pl-6">{children}</ol>,
                code: ({ children }) => (
                  <code className="rounded-xs bg-muted px-1 font-mono text-[0.9em]">{children}</code>
                ),
              }}
            >
              {withoutFrontMatter(TEXT[slug])}
            </ReactMarkdown>
          </div>
        </main>
        <footer className="border-t border-border py-8 text-sm text-subtle-foreground">
          <LegalLinks className="sm:justify-start" />
        </footer>
      </PageBody>
    </div>
  );
}
